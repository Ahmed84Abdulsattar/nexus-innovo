import {
  countDecision,
  decideSite,
  emptySiteLinkCounts,
  type AssetPlacement,
  type MadeLink,
  type ReportedSite,
  type SiteDecision,
  type SiteFacts,
  type SiteResolution,
} from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import { projectNameSchema, type LinkingSettings } from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { shortTx } from '../db/tx.js';

/**
 * The lock the admin projects API takes around "is this name free, create or rename" (S3-09,
 * `apps/api/src/modules/admin-projects/support.ts`). The worker takes the SAME lock around match-or-create, so
 * an admin creating "GHAFWOODS" and the worker matching or creating "GHAFWOODS" are serialised and can never
 * both succeed with a duplicate (ADR 0012, S3-09 note). The name must stay equal to the API's.
 */
export const IDENTITY_LOCK_NAME = 'nexus.admin_projects.identity';

/** Sites per transaction for the ones that are not linked yet: the lock is held for a few statements each. */
const SITES_PER_TRANSACTION = 25;
const READ_BATCH = 1_000;
/** `last_seen_at` of a link is refreshed at most this often (ADR 0012: about once per catalogue interval). */
const SEEN_REFRESH_MS = 30 * 60_000;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A site waiting for a decision: its name already run through `projectNameSchema` (L2). */
interface PendingSite {
  site: ReportedSite;
  /** The source sent a name, but it is not a valid project name. */
  nameInvalid: boolean;
}

function prepare(site: ReportedSite): PendingSite {
  if (site.name === null) return { site, nameInvalid: false };
  const parsed = projectNameSchema.safeParse(site.name);
  return parsed.success
    ? { site: { externalId: site.externalId, name: parsed.data }, nameInvalid: false }
    : { site, nameInvalid: true };
}

interface LinkRow {
  external_id: string;
  project_id: string;
  link_retired_at: Date | null;
  project_retired_at: Date | null;
  source_name: string | null;
  source_payload: unknown;
  first_seen_at: Date | null;
  last_seen_at: Date | null;
}

/**
 * Site linking of the catalogue sync (S3-02, ADR 0012 section 4.1). The rules are `decideSite` (pure); this
 * class gathers the facts and applies the decision in SQL.
 *
 * - Sites that already have an active link (the usual case) are resolved by identity in batches without the
 *   lock; their `source_name`, `source_payload` and `last_seen_at` are refreshed only when they changed (or
 *   the last refresh is older than 30 minutes), never per poll. A retired link that comes back is reopened.
 * - Every other site is resolved inside the advisory lock, in a short transaction of at most 25 sites. The facts
 *   are read again under the lock, so a project an admin created a moment ago is seen.
 * - Nothing is ever deleted and no link is ever moved: only inserts, and `retired_at` / bookkeeping updates.
 */
export class SiteLinker {
  constructor(
    private readonly db: Database,
    private readonly signal?: AbortSignal,
  ) {}

  async resolve(
    sourceSystem: string,
    sites: readonly ReportedSite[],
    settings: LinkingSettings,
    at: Date,
  ): Promise<SiteResolution> {
    const projectIdBySite = new Map<string, string>();
    const counts = emptySiteLinkCounts();
    const links: MadeLink[] = [];
    const pending: PendingSite[] = [];

    for (const batch of chunks(sites, READ_BATCH)) {
      this.signal?.throwIfAborted();
      const active = await this.activeLinks(this.db, sourceSystem, batch);
      const refresh: { site: ReportedSite; row: LinkRow }[] = [];
      for (const site of batch) {
        const row = active.get(site.externalId);
        if (!row) {
          pending.push(prepare(site));
          continue;
        }
        const decision = decideSite(site, factsOf(row), settings);
        countDecision(counts, decision);
        if (decision.kind === 'identity') {
          projectIdBySite.set(site.externalId, decision.projectId);
          refresh.push({ site, row });
        } else if (decision.kind === 'todo') {
          // The site's project is retired: never un-retired by the worker; the admin sees it again, even if
          // the item was dismissed (the facts changed).
          await this.upsertSiteTodo(this.db, sourceSystem, site, decision, true);
        }
      }
      await this.refreshLinks(sourceSystem, refresh, at);
    }

    // Sites that share a normalised name with another pending site (this walk, or an open to-do item of a site
    // this walk did not name) are ambiguous: none of them is linked or created automatically.
    const duplicates = await this.duplicatePendingNames(sourceSystem, pending);
    const run = { created: 0, capped: 0 };
    for (const batch of chunks(pending, SITES_PER_TRANSACTION)) {
      await shortTx(this.db, this.signal, async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${IDENTITY_LOCK_NAME}, 0))`.execute(
          trx,
        );
        for (const item of batch) {
          const outcome = await this.resolveOne(
            trx,
            sourceSystem,
            item,
            duplicates.has(item.site.externalId),
            settings,
            run,
            at,
          );
          if (outcome.projectId) projectIdBySite.set(item.site.externalId, outcome.projectId);
          if (outcome.link) links.push(outcome.link);
          countDecision(counts, outcome.decision);
        }
      });
    }
    return { projectIdBySite, counts, links, creationsCapped: run.capped };
  }

  /** Under the lock. */
  private async resolveOne(
    trx: Transaction<DB>,
    sourceSystem: string,
    item: PendingSite,
    duplicatePending: boolean,
    settings: LinkingSettings,
    run: { created: number; capped: number },
    at: Date,
  ): Promise<{ decision: SiteDecision; projectId?: string; link?: MadeLink }> {
    const { site } = item;
    const link = (await this.activeLinks(trx, sourceSystem, [site])).get(site.externalId);
    const todo = await trx
      .selectFrom('integration.link_todo')
      .select(['status', 'created_at'])
      .where('source_system', '=', sourceSystem)
      .where('entity_type', '=', 'site')
      .where('external_id', '=', site.externalId)
      .executeTakeFirst();
    const name = site.name?.trim() ?? '';
    const lookup = link || item.nameInvalid || !name || todo?.status === 'ignored';
    const candidates = lookup
      ? []
      : await this.nameCandidates(trx, sourceSystem, name, todo?.created_at);
    const previouslyUnlinked = link
      ? false
      : await this.hasUnlinkedHistory(trx, sourceSystem, site);
    let decision = decideSite(
      site,
      {
        ...(link ? factsOf(link) : {}),
        nameCandidates: candidates,
        previouslyUnlinked,
        duplicatePending,
        nameInvalid: item.nameInvalid,
        ...(todo ? { todoStatus: todo.status as 'open' | 'linked' | 'ignored' } : {}),
      },
      settings,
    );
    // The creation cap of the run (linking.max_projects_created_per_run): the rest wait in the to-do list.
    if (decision.kind === 'create' && run.created >= settings.maxProjectsCreatedPerRun) {
      run.capped++;
      decision = { kind: 'todo', reason: 'site_not_linked' };
    }

    switch (decision.kind) {
      case 'identity':
        // Linked by an admin since the unlocked read: the next run refreshes its bookkeeping.
        return { decision, projectId: decision.projectId };
      case 'auto_link': {
        const linked = await this.insertLink(
          trx,
          sourceSystem,
          site,
          decision.projectId,
          'auto_name',
          at,
        );
        if (!linked) return this.conflict(trx, sourceSystem, site);
        await this.resolveSiteTodo(trx, sourceSystem, site.externalId, at);
        return {
          decision,
          projectId: decision.projectId,
          link: {
            siteExternalId: site.externalId,
            projectId: decision.projectId,
            method: 'auto_name',
          },
        };
      }
      case 'create': {
        // A savepoint: should the link conflict, the project row of this attempt goes away with it (the
        // worker has no DELETE) and the site becomes a to-do item instead of failing the whole batch.
        await sql`SAVEPOINT linker_create`.execute(trx);
        const project = await trx
          .insertInto('core.project')
          // Only the name: state 'unknown' / state_origin 'source' are the column defaults (07 section 6).
          .values({ name })
          .returning('id')
          .executeTakeFirstOrThrow();
        const linked = await this.insertLink(trx, sourceSystem, site, project.id, 'created', at);
        if (!linked) {
          await sql`ROLLBACK TO SAVEPOINT linker_create`.execute(trx);
          return this.conflict(trx, sourceSystem, site);
        }
        await sql`RELEASE SAVEPOINT linker_create`.execute(trx);
        run.created++;
        await this.resolveSiteTodo(trx, sourceSystem, site.externalId, at);
        return {
          decision,
          projectId: project.id,
          link: { siteExternalId: site.externalId, projectId: project.id, method: 'created' },
        };
      }
      case 'todo':
        await this.upsertSiteTodo(trx, sourceSystem, site, decision, false);
        return { decision };
    }
  }

  /** The unique "one active link per site id" index said no: somebody linked the site first. It is a to-do item. */
  private async conflict(
    trx: Transaction<DB>,
    sourceSystem: string,
    site: ReportedSite,
  ): Promise<{ decision: SiteDecision }> {
    const decision: SiteDecision = { kind: 'todo', reason: 'site_not_linked' };
    await this.upsertSiteTodo(trx, sourceSystem, site, decision, false);
    return { decision };
  }

  /** An admin unlinked this exact site from a project at some time (the link row stays as history). */
  private async hasUnlinkedHistory(
    trx: Transaction<DB>,
    sourceSystem: string,
    site: ReportedSite,
  ): Promise<boolean> {
    const row = await trx
      .selectFrom('core.project_source')
      .select('id')
      .where('source_system', '=', sourceSystem)
      .where('external_id', '=', site.externalId)
      .where('unlinked_at', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * External ids of the pending sites that share their normalised name with another pending site, or with a site
   * whose to-do item is open (a site this walk did not name). Read before the locked loop, in one statement.
   */
  private async duplicatePendingNames(
    sourceSystem: string,
    pending: readonly PendingSite[],
  ): Promise<Set<string>> {
    const named = pending
      .filter((p) => !p.nameInvalid && p.site.name?.trim())
      .map((p) => ({ externalId: p.site.externalId, name: p.site.name }));
    const out = new Set<string>();
    for (const batch of chunks(named, READ_BATCH)) {
      this.signal?.throwIfAborted();
      const payload = JSON.stringify(batch);
      const { rows } = await sql<{ ext: string }>`
        WITH p AS (
          SELECT e->>'externalId' AS ext, core.normalise_name(e->>'name') AS n
            FROM jsonb_array_elements(${payload}::jsonb) AS e
        ), o AS (
          SELECT t.external_id AS ext, core.normalise_name(t.payload->>'name') AS n
            FROM integration.link_todo t
           WHERE t.source_system = ${sourceSystem} AND t.entity_type = 'site' AND t.status = 'open'
             AND t.payload->>'name' IS NOT NULL
             AND t.external_id NOT IN (SELECT ext FROM p)
        )
        SELECT p.ext FROM p
         WHERE (SELECT count(*) FROM p p2 WHERE p2.n = p.n)
             + (SELECT count(*) FROM o WHERE o.n = p.n) > 1`.execute(this.db);
      for (const r of rows) out.add(r.ext);
    }
    // Names that only collide across read batches (more than 1,000 named pending sites): compare in memory too.
    if (named.length > READ_BATCH) {
      const seen = new Map<string, string>();
      for (const n of named) {
        const key = (n.name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
        const other = seen.get(key);
        if (other !== undefined) {
          out.add(other);
          out.add(n.externalId);
        } else seen.set(key, n.externalId);
      }
    }
    return out;
  }

  private async activeLinks(
    executor: Database | Transaction<DB>,
    sourceSystem: string,
    sites: readonly ReportedSite[],
  ): Promise<Map<string, LinkRow>> {
    const ids = sites.map((s) => s.externalId);
    const rows = await executor
      .selectFrom('core.project_source as s')
      .innerJoin('core.project as p', 'p.id', 's.project_id')
      .select([
        's.external_id',
        's.project_id',
        's.retired_at as link_retired_at',
        'p.retired_at as project_retired_at',
        's.source_name',
        's.source_payload',
        's.first_seen_at',
        's.last_seen_at',
      ])
      .where('s.source_system', '=', sourceSystem)
      .where('s.unlinked_at', 'is', null)
      .where('s.external_id', 'in', ids)
      .execute();
    return new Map(rows.map((r) => [r.external_id, r as LinkRow]));
  }

  /** Active projects whose normalised name equals the site's, and whether this source already links them. */
  private async nameCandidates(
    trx: Transaction<DB>,
    sourceSystem: string,
    name: string,
    todoCreatedAt: Date | undefined,
  ): Promise<SiteFacts['nameCandidates']> {
    const since = todoCreatedAt ?? null;
    const { rows } = await sql<{ id: string; blocked: boolean; renamed: boolean }>`
      SELECT p.id,
             EXISTS (SELECT 1 FROM core.project_source s
                      WHERE s.project_id = p.id AND s.source_system = ${sourceSystem}
                        AND s.unlinked_at IS NULL) AS blocked,
             (${since}::timestamptz IS NOT NULL AND p.name_changed_at >= ${since}::timestamptz) AS renamed
        FROM core.project p
       WHERE p.retired_at IS NULL
         AND core.normalise_name(p.name) = core.normalise_name(${name})
       ORDER BY p.created_at, p.id`.execute(trx);
    return rows.map((r) => ({
      projectId: r.id,
      blockedBySameSource: r.blocked,
      renamedAfterSiteSeen: r.renamed,
    }));
  }

  private async insertLink(
    trx: Transaction<DB>,
    sourceSystem: string,
    site: ReportedSite,
    projectId: string,
    method: 'auto_name' | 'created',
    at: Date,
  ): Promise<boolean> {
    const inserted = await trx
      .insertInto('core.project_source')
      .values({
        project_id: projectId,
        source_system: sourceSystem,
        external_id: site.externalId,
        link_method: method,
        // A link to an EXISTING project never feeds its fields (an admin's entries stay); a project the
        // worker created from the site is fed by it (ADR 0012 section 4.4).
        feeds_fields: method === 'created',
        source_name: site.name,
        source_payload: JSON.stringify(payloadOf(site)),
        first_seen_at: at,
        last_seen_at: at,
      })
      // The one active link per site id: an admin may have linked it a moment ago.
      .onConflict((oc) => oc.doNothing())
      .returning('id')
      .executeTakeFirst();
    return inserted !== undefined;
  }

  /** A link made for this site closes its open to-do. */
  private async resolveSiteTodo(
    trx: Transaction<DB>,
    sourceSystem: string,
    externalId: string,
    at: Date,
  ): Promise<void> {
    await trx
      .updateTable('integration.link_todo')
      .set({ status: 'linked', resolved_at: at })
      .where('source_system', '=', sourceSystem)
      .where('entity_type', '=', 'site')
      .where('external_id', '=', externalId)
      .where('status', '=', 'open')
      .execute();
  }

  /**
   * One `site` to-do per site: created when absent, updated while it is open and something changed, never
   * touched once an admin linked or ignored it. `reopen`: the site's project was retired, so a `linked` item
   * goes back to `open` for the admin.
   */
  private async upsertSiteTodo(
    executor: Database | Transaction<DB>,
    sourceSystem: string,
    site: ReportedSite,
    decision: Extract<SiteDecision, { kind: 'todo' }>,
    reopen: boolean,
  ): Promise<void> {
    const payload = JSON.stringify({
      reason: decision.reason,
      siteExternalId: site.externalId,
      name: site.name,
      ...(decision.candidateProjectIds
        ? { candidateProjectIds: decision.candidateProjectIds }
        : {}),
    });
    const suggested = decision.suggestedProjectId ?? null;
    await sql`
      INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id)
      VALUES (${sourceSystem}, 'site', ${site.externalId}, ${payload}::jsonb, ${suggested}::uuid)
      ON CONFLICT (source_system, entity_type, external_id) DO UPDATE
         SET payload = EXCLUDED.payload,
             suggested_project_id = EXCLUDED.suggested_project_id,
             status = CASE WHEN ${reopen} AND integration.link_todo.status IN ('linked', 'ignored')
                           THEN 'open' ELSE integration.link_todo.status END,
             resolved_by = CASE WHEN ${reopen} AND integration.link_todo.status IN ('linked', 'ignored')
                                THEN NULL ELSE integration.link_todo.resolved_by END,
             resolved_at = CASE WHEN ${reopen} AND integration.link_todo.status IN ('linked', 'ignored')
                                THEN NULL ELSE integration.link_todo.resolved_at END
       WHERE (integration.link_todo.status = 'open'
              AND (integration.link_todo.payload IS DISTINCT FROM EXCLUDED.payload
                   OR integration.link_todo.suggested_project_id IS DISTINCT FROM EXCLUDED.suggested_project_id))
          OR (${reopen} AND integration.link_todo.status IN ('linked', 'ignored'))
    `.execute(executor);
  }

  /** Bookkeeping of links resolved by identity: only what changed, in one statement per batch. */
  private async refreshLinks(
    sourceSystem: string,
    items: { site: ReportedSite; row: LinkRow }[],
    at: Date,
  ): Promise<void> {
    const due = items.filter(({ site, row }) => {
      const nameChanged = site.name !== null && site.name !== row.source_name;
      const payloadChanged = !samePayload(row.source_payload, payloadOf(site, row));
      const stale =
        row.last_seen_at === null || at.getTime() - row.last_seen_at.getTime() >= SEEN_REFRESH_MS;
      return (
        nameChanged ||
        payloadChanged ||
        stale ||
        row.link_retired_at !== null ||
        row.first_seen_at === null
      );
    });
    for (const batch of chunks(due, READ_BATCH)) {
      const payload = JSON.stringify(
        batch.map(({ site, row }) => ({
          externalId: site.externalId,
          name: site.name ?? row.source_name,
          payload: payloadOf(site, row),
        })),
      );
      await shortTx(this.db, this.signal, (trx) =>
        sql`
          UPDATE core.project_source s SET
            source_name    = p.name,
            source_payload = p.payload,
            first_seen_at  = coalesce(s.first_seen_at, ${at}),
            last_seen_at   = ${at},
            retired_at     = NULL
          FROM jsonb_to_recordset(${payload}::jsonb) AS p("externalId" text, name text, payload jsonb)
          WHERE s.source_system = ${sourceSystem} AND s.external_id = p."externalId" AND s.unlinked_at IS NULL
        `.execute(trx),
      );
    }
  }

  /**
   * Puts unassigned assets on their site's project and the trigger of S3-09 opens
   * their `core.asset_project_period` (this code never writes the period table; ADR 0012 section 4.2). Only an asset that has no project and has NEVER had a period is placed: an asset
   * an admin took out of a project has a closed period and stays out, so the source never undoes an admin.
   * Also resolves the open `no_site` / `site_not_linked` to-do of each placed asset.
   */
  async placeAssets(
    sourceSystem: string,
    placements: readonly AssetPlacement[],
    at: Date,
  ): Promise<number> {
    let placed = 0;
    for (const batch of chunks(placements, READ_BATCH)) {
      const payload = JSON.stringify(batch);
      placed += await shortTx(this.db, this.signal, async (trx) => {
        const { rows } = await sql<{ placed: string }>`
          WITH req AS (
            SELECT e->>'externalId' AS external_id, (e->>'projectId')::uuid AS project_id,
                   e->>'siteExternalId' AS site_id
              FROM jsonb_array_elements(${payload}::jsonb) AS e
          ),
          -- The site-to-project map of this run may be stale: lock the active link rows first. An admin
          -- unlink takes FOR UPDATE on the same row, so the two serialise and an unlinked site places nothing.
          locked AS (
            SELECT req.external_id, req.project_id
              FROM req
              JOIN core.project_source s
                ON s.source_system = ${sourceSystem} AND s.external_id = req.site_id
               AND s.project_id = req.project_id AND s.unlinked_at IS NULL
               FOR SHARE OF s
          ),
          placed AS (
            UPDATE core.asset a SET project_id = locked.project_id
              FROM locked
              JOIN core.project p ON p.id = locked.project_id AND p.retired_at IS NULL
             WHERE a.source_system = ${sourceSystem} AND a.external_id = locked.external_id
               AND a.project_id IS NULL AND a.retired_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM core.asset_project_period ap WHERE ap.asset_id = a.id)
            RETURNING a.id, a.external_id, a.project_id
          ),
          todos AS (
            UPDATE integration.link_todo t SET status = 'linked', resolved_at = ${at}
              FROM placed
             WHERE t.source_system = ${sourceSystem} AND t.entity_type = 'asset'
               AND t.external_id = placed.external_id AND t.status = 'open'
               AND t.payload->>'reason' IN ('no_site', 'site_not_linked')
            RETURNING 1
          )
          SELECT (SELECT count(*) FROM placed) AS placed,
                 (SELECT count(*) FROM todos) AS todos`.execute(trx);
        return Number(rows[0]?.placed ?? 0);
      });
    }
    return placed;
  }
}

function factsOf(row: LinkRow): SiteFacts {
  return {
    activeLink: {
      projectId: row.project_id,
      projectRetired: row.project_retired_at !== null,
      linkRetired: row.link_retired_at !== null,
    },
    nameCandidates: [],
  };
}

/** The site as last reported; the name falls back to the stored one when this run has none (absent never clears). */
function payloadOf(site: ReportedSite, row?: LinkRow): { externalId: string; name: string | null } {
  return { externalId: site.externalId, name: site.name ?? row?.source_name ?? null };
}

function samePayload(stored: unknown, next: { externalId: string; name: string | null }): boolean {
  if (typeof stored !== 'object' || stored === null) return false;
  const s = stored as Record<string, unknown>;
  return s['externalId'] === next.externalId && (s['name'] ?? null) === next.name;
}
