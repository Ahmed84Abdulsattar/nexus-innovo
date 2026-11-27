import {
  countDecision,
  decideSite,
  emptySiteLinkCounts,
  type AssetPlacement,
  type ReportedSite,
  type SiteDecision,
  type SiteFacts,
  type SiteResolution,
} from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import type { LinkingSettings } from '@nexus/shared';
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
    const pending: ReportedSite[] = [];

    for (const batch of chunks(sites, READ_BATCH)) {
      this.signal?.throwIfAborted();
      const links = await this.activeLinks(this.db, sourceSystem, batch);
      const refresh: { site: ReportedSite; row: LinkRow }[] = [];
      for (const site of batch) {
        const row = links.get(site.externalId);
        if (!row) {
          pending.push(site);
          continue;
        }
        const decision = decideSite(site, factsOf(row), settings);
        countDecision(counts, decision);
        if (decision.kind === 'identity') {
          projectIdBySite.set(site.externalId, decision.projectId);
          refresh.push({ site, row });
        } else if (decision.kind === 'todo') {
          // The site's project is retired: never un-retired by the worker; the admin sees it again.
          await this.upsertSiteTodo(this.db, sourceSystem, site, decision, true);
        }
      }
      await this.refreshLinks(sourceSystem, refresh, at);
    }

    for (const batch of chunks(pending, SITES_PER_TRANSACTION)) {
      await shortTx(this.db, this.signal, async (trx) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${IDENTITY_LOCK_NAME}, 0))`.execute(
          trx,
        );
        for (const site of batch) {
          const outcome = await this.resolveOne(trx, sourceSystem, site, settings, at);
          if (outcome.projectId) projectIdBySite.set(site.externalId, outcome.projectId);
          countDecision(counts, outcome.decision);
        }
      });
    }
    return { projectIdBySite, counts };
  }

  /** Under the lock. */
  private async resolveOne(
    trx: Transaction<DB>,
    sourceSystem: string,
    site: ReportedSite,
    settings: LinkingSettings,
    at: Date,
  ): Promise<{ decision: SiteDecision; projectId?: string }> {
    const link = (await this.activeLinks(trx, sourceSystem, [site])).get(site.externalId);
    const name = site.name?.trim() ?? '';
    const candidates = link || !name ? [] : await this.nameCandidates(trx, sourceSystem, name);
    const decision = decideSite(
      site,
      { ...(link ? factsOf(link) : { nameCandidates: [] }), nameCandidates: candidates },
      settings,
    );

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
        if (!linked) return { decision: { kind: 'todo', reason: 'site_not_linked' } };
        await this.resolveSiteTodo(trx, sourceSystem, site.externalId, at);
        return { decision, projectId: decision.projectId };
      }
      case 'create': {
        const project = await trx
          .insertInto('core.project')
          // state 'unknown' / state_origin 'source' are the column defaults: the source states no state yet
          // (07 section 6), and an admin's later choice sets state_origin = 'admin'.
          .values({ name: name })
          .returning('id')
          .executeTakeFirstOrThrow();
        const linked = await this.insertLink(trx, sourceSystem, site, project.id, 'created', at);
        if (!linked) throw new Error('a new project cannot have an active link already');
        await this.resolveSiteTodo(trx, sourceSystem, site.externalId, at);
        return { decision, projectId: project.id };
      }
      case 'todo':
        await this.upsertSiteTodo(trx, sourceSystem, site, decision, false);
        return { decision };
    }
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
  ): Promise<SiteFacts['nameCandidates']> {
    const { rows } = await sql<{ id: string; blocked: boolean }>`
      SELECT p.id,
             EXISTS (SELECT 1 FROM core.project_source s
                      WHERE s.project_id = p.id AND s.source_system = ${sourceSystem}
                        AND s.unlinked_at IS NULL) AS blocked
        FROM core.project p
       WHERE p.retired_at IS NULL
         AND core.normalise_name(p.name) = core.normalise_name(${name})
       ORDER BY p.created_at, p.id`.execute(trx);
    return rows.map((r) => ({ projectId: r.id, blockedBySameSource: r.blocked }));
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
             status = CASE WHEN ${reopen} AND integration.link_todo.status = 'linked'
                           THEN 'open' ELSE integration.link_todo.status END,
             resolved_by = CASE WHEN ${reopen} AND integration.link_todo.status = 'linked'
                                THEN NULL ELSE integration.link_todo.resolved_by END,
             resolved_at = CASE WHEN ${reopen} AND integration.link_todo.status = 'linked'
                                THEN NULL ELSE integration.link_todo.resolved_at END
       WHERE (integration.link_todo.status = 'open'
              AND (integration.link_todo.payload IS DISTINCT FROM EXCLUDED.payload
                   OR integration.link_todo.suggested_project_id IS DISTINCT FROM EXCLUDED.suggested_project_id))
          OR (${reopen} AND integration.link_todo.status = 'linked')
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
   * Puts unassigned assets on their site's project and opens their `core.asset_project_period` (ADR 0012
   * section 4.2; S3-09). Only an asset that has no project and has NEVER had a period is placed: an asset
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
            SELECT e->>'externalId' AS external_id, (e->>'projectId')::uuid AS project_id
              FROM jsonb_array_elements(${payload}::jsonb) AS e
          ),
          placed AS (
            UPDATE core.asset a SET project_id = req.project_id
              FROM req
              JOIN core.project p ON p.id = req.project_id AND p.retired_at IS NULL
             WHERE a.source_system = ${sourceSystem} AND a.external_id = req.external_id
               AND a.project_id IS NULL AND a.retired_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM core.asset_project_period ap WHERE ap.asset_id = a.id)
            RETURNING a.id, a.external_id, a.project_id
          ),
          periods AS (
            INSERT INTO core.asset_project_period (asset_id, project_id, valid_from)
            SELECT id, project_id, ${at} FROM placed
            RETURNING 1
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
                 (SELECT count(*) FROM periods) AS periods,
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
