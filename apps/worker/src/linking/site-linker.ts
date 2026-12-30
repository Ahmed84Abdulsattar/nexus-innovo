import {
  countDecision,
  decideSite,
  emptyProjectWrites,
  emptySiteResolution,
  type AssetPlacement,
  type MadeLink,
  type ProjectWriteResult,
  type ReportedSite,
  type SiteDecision,
  type SiteFacts,
  type SiteResolution,
} from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import { projectNameSchema, type LinkingSettings } from '@nexus/shared';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { shortTx } from '../db/tx.js';

/**
 * The lock the admin projects API takes around "is this name free, create or rename" (S3-09,
 * `apps/api/src/modules/admin-projects/support.ts`). The worker takes the SAME lock around match-or-create, so
 * an admin creating a project and the worker matching or creating one of the same name are serialised and can never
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
    ? { site: { ...site, name: parsed.data }, nameInvalid: false }
    : { site, nameInvalid: true };
}

/**
 * A resolved item that a retired project brings back: `linked` always; `ignored` only when it was not already about a
 * retired project, so an admin who dismisses the `project_retired` item again silences it for good.
 */
const REOPENABLE = sql`(integration.link_todo.status = 'linked'
  OR (integration.link_todo.status = 'ignored'
      AND integration.link_todo.payload->>'reason' IS DISTINCT FROM 'project_retired'))`;

/**
 * When a resolved item goes back to `open`: `linked` items only, or dismissed ones too (REOPENABLE). A site whose
 * record is retired (Q102) reopens a `linked` item only: the admin who dismissed it is not asked again.
 */
type Reopen = 'never' | 'linked' | 'linked_or_dismissed';
const REOPEN_WHEN = {
  never: sql`false`,
  linked: sql`(integration.link_todo.status = 'linked')`,
  linked_or_dismissed: REOPENABLE,
} as const satisfies Record<Reopen, unknown>;

/** The type and position keys of a payload. Absent when the site list did not give them in this run. */
const LISTED_KEYS = ['siteTypeId', 'siteTypeName', 'latitude', 'longitude'] as const;

const INSUFFICIENT_PRIVILEGE = '42501';
/** lock_not_available (the `lock_timeout` of `shortTx`) and deadlock_detected: another session holds the project. */
const BUSY_CODES: readonly unknown[] = ['55P03', '40P01'];

/** The reasons of an item that is done once its site is back and its link is in force again. */
const SITE_GONE_REASONS = sql.join(['site_retired', 'project_has_equipment']);

/** What was done for one site without a link. */
interface SiteOutcome {
  decision: SiteDecision;
  projectId?: string;
  link?: MadeLink;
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
 * - A to-do item is written only inside the advisory lock, on a link read again FOR SHARE.
 * - Every other site is resolved inside the advisory lock, in a short transaction of at most 25 sites. The facts
 *   are read again under the lock, so a project an admin created a moment ago is seen.
 * - Nothing is ever deleted and no link is ever moved: only inserts, and `retired_at` / bookkeeping updates.
 * - D21-06f (ADR 0012 sections 4.4 and 5): `feedProjectFields` feeds the source-owned position and type,
 *   `retireLinksOfRetiredSites` and `retireProjects` finish a site retirement. The owner trigger of migration 0020
 *   checks every project write again; a refusal or a lock held by another session is counted, never an error of the
 *   run.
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
    into: SiteResolution = emptySiteResolution(),
  ): Promise<SiteResolution> {
    const { projectIdBySite, counts } = into;
    const links = (into.links ??= []);
    const pending: PendingSite[] = [];
    await this.reopenLostTodos(sourceSystem);

    for (const batch of chunks(sites, READ_BATCH)) {
      this.signal?.throwIfAborted();
      const active = await this.activeLinks(this.db, sourceSystem, batch);
      const refresh: { site: ReportedSite; row: LinkRow }[] = [];
      const decisions = new Map<string, SiteDecision>();
      for (const site of batch) {
        const row = active.get(site.externalId);
        if (!row) {
          pending.push(prepare(site));
          continue;
        }
        const decision = decideSite(site, factsOf(row), settings);
        decisions.set(site.externalId, decision);
        if (decision.kind === 'identity') refresh.push({ site, row });
      }
      await this.refreshLinks(sourceSystem, refresh, at);

      // A to-do item is written only for a link read again under the lock: an admin may have unlinked or moved the site
      // since the read above. Needed by the linked sites that became a to-do, and by those that are back in force
      // while their `site_retired` item is still open.
      const back = await this.openSiteRetiredTodos(
        sourceSystem,
        refresh.filter(({ site }) => !site.recordRetired).map(({ site }) => site.externalId),
      );
      const recheck = batch.filter(
        (s) => decisions.get(s.externalId)?.kind === 'todo' || back.has(s.externalId),
      );
      for (const part of chunks(recheck, SITES_PER_TRANSACTION)) {
        const again = await this.writeLinkedTodos(sourceSystem, part, settings, at);
        for (const site of part) {
          const decision = again.get(site.externalId);
          if (!decision) {
            // Unlinked a moment ago: the site goes the way of every site without a link.
            decisions.delete(site.externalId);
            pending.push(prepare(site));
          } else if (decision.kind !== decisions.get(site.externalId)?.kind) {
            decisions.set(site.externalId, decision);
          }
        }
      }
      for (const [externalId, decision] of decisions) {
        countDecision(counts, decision);
        if (decision.kind === 'identity') projectIdBySite.set(externalId, decision.projectId);
      }
    }

    // Sites that share a normalised name with another pending site (this walk, or an open to-do item of a site
    // this walk did not name) are ambiguous: none of them is linked or created automatically.
    const duplicates = await this.duplicatePendingNames(sourceSystem, pending);
    const run = { created: 0, capped: 0 };
    for (const batch of chunks(pending, SITES_PER_TRANSACTION)) {
      const outcomes = await shortTx(this.db, this.signal, async (trx) => {
        await lockIdentity(trx);
        const out: { externalId: string; outcome: SiteOutcome }[] = [];
        for (const item of batch) {
          const { externalId } = item.site;
          const outcome = await this.resolveOne(
            trx,
            sourceSystem,
            item,
            duplicates.has(externalId),
            settings,
            run,
            at,
          );
          out.push({ externalId, outcome });
        }
        return out;
      });
      // Only now, after the commit: `into` never names a link or a project that was rolled back.
      for (const { externalId, outcome } of outcomes) {
        if (outcome.projectId) projectIdBySite.set(externalId, outcome.projectId);
        if (outcome.link) links.push(outcome.link);
        countDecision(counts, outcome.decision);
      }
      into.creationsCapped = run.capped;
    }
    return into;
  }

  /**
   * The to-do items of sites that had an active link in the unlocked read, under the identity lock. Every link is read
   * again FOR SHARE (an admin unlink holds the row FOR UPDATE and does not take the identity lock) and decided again,
   * so an item never says something about a link that is gone. Returns the decisions; a site with no active link any
   * more has none.
   */
  private async writeLinkedTodos(
    sourceSystem: string,
    sites: readonly ReportedSite[],
    settings: LinkingSettings,
    at: Date,
  ): Promise<Map<string, SiteDecision>> {
    return shortTx(this.db, this.signal, async (trx) => {
      await lockIdentity(trx);
      const rows = await this.activeLinks(trx, sourceSystem, sites);
      const decisions = new Map<string, SiteDecision>();
      const inForce: string[] = [];
      for (const site of sites) {
        const row = rows.get(site.externalId);
        if (!row) continue;
        const decision = decideSite(site, factsOf(row), settings);
        decisions.set(site.externalId, decision);
        if (decision.kind === 'todo') {
          // The site's project is retired: never un-retired by the worker; the admin sees it again, even if
          // the item was dismissed (the facts changed). The site's record is retired (Q102): the link stays retired
          // and a dismissed item stays dismissed.
          await this.upsertSiteTodo(
            trx,
            sourceSystem,
            site,
            decision,
            decision.reason === 'site_retired' ? 'linked' : 'linked_or_dismissed',
          );
        } else if (!site.recordRetired && row.link_retired_at === null) {
          inForce.push(site.externalId);
        }
      }
      await this.closeSiteRetiredTodos(trx, sourceSystem, inForce, at);
      return decisions;
    });
  }

  /**
   * A site item that says `linked` while the site has no active link is lost to the admin: nothing would ever show it
   * again. It goes back to `open`. Under the identity lock no admin link is half done, and an unlink writes the link
   * and the item in one transaction, so one statement sees both or neither.
   */
  private async reopenLostTodos(sourceSystem: string): Promise<void> {
    const lost = sql`
      t.source_system = ${sourceSystem} AND t.entity_type = 'site' AND t.status = 'linked'
      AND NOT EXISTS (SELECT 1 FROM core.project_source s
                       WHERE s.source_system = t.source_system AND s.external_id = t.external_id
                         AND s.unlinked_at IS NULL)`;
    const { rows } = await sql`
      SELECT 1 FROM integration.link_todo t WHERE ${lost} LIMIT 1`.execute(this.db);
    if (rows.length === 0) return;
    await shortTx(this.db, this.signal, async (trx) => {
      await lockIdentity(trx);
      await sql`
        UPDATE integration.link_todo t SET status = 'open', resolved_by = NULL, resolved_at = NULL
         WHERE ${lost}`.execute(trx);
    });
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
  ): Promise<SiteOutcome> {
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
        firstSighting: todo === undefined,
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
          // The name, plus the type and the position the site list gave (a missing one stays null). State 'unknown' /
          // state_origin 'source' are the column defaults (07 section 6); the 0020 trigger makes the source the
          // owner of the type and the position.
          .values({ name, ...projectFieldsOf(site) })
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
        await this.upsertSiteTodo(trx, sourceSystem, site, decision, 'never');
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
    await this.upsertSiteTodo(trx, sourceSystem, site, decision, 'never');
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
    // One statement for the whole walk (a few hundred KB at most): names are compared by SQL only, so a
    // collision across what would have been two batches is seen too.
    if (named.length > 0) {
      this.signal?.throwIfAborted();
      const payload = JSON.stringify(named);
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
    return out;
  }

  /** The active links of these sites; inside a transaction their rows are locked FOR SHARE until it ends. */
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
      .$if(executor.isTransaction, (qb) => qb.forShare('s'))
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
   * touched once an admin linked or ignored it, unless `reopen` says so; an open `project_has_equipment` item is not
   * turned back into `site_retired` (`retireProjects` owns it) (the site's project or record was retired).
   * The type and the position the site list gave are in the payload for the admin; a run whose site list did not give
   * them keeps the stored ones. `recordRetired: true` says the site list no longer has the site (absent otherwise).
   */
  private async upsertSiteTodo(
    trx: Transaction<DB>,
    sourceSystem: string,
    site: ReportedSite,
    decision: Extract<SiteDecision, { kind: 'todo' }>,
    reopen: Reopen,
  ): Promise<void> {
    const payload = JSON.stringify({
      reason: decision.reason,
      siteExternalId: site.externalId,
      name: site.name,
      ...site.listed,
      ...(site.recordRetired ? { recordRetired: true } : {}),
      ...(decision.candidateProjectIds
        ? { candidateProjectIds: decision.candidateProjectIds }
        : {}),
    });
    const suggested = decision.suggestedProjectId ?? null;
    const when = REOPEN_WHEN[reopen];
    const next = site.listed
      ? sql`EXCLUDED.payload`
      : sql`(coalesce((SELECT jsonb_object_agg(k.key, k.value) FROM jsonb_each(integration.link_todo.payload) AS k
                        WHERE k.key IN (${sql.join(LISTED_KEYS)})), '{}'::jsonb) || EXCLUDED.payload)`;
    await sql`
      INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id)
      VALUES (${sourceSystem}, 'site', ${site.externalId}, ${payload}::jsonb, ${suggested}::uuid)
      ON CONFLICT (source_system, entity_type, external_id) DO UPDATE
         SET payload = ${next},
             suggested_project_id = EXCLUDED.suggested_project_id,
             status = CASE WHEN ${when} THEN 'open' ELSE integration.link_todo.status END,
             resolved_by = CASE WHEN ${when} THEN NULL ELSE integration.link_todo.resolved_by END,
             resolved_at = CASE WHEN ${when} THEN NULL ELSE integration.link_todo.resolved_at END
       WHERE (integration.link_todo.status = 'open'
              AND NOT (${decision.reason === 'site_retired'}
                       AND coalesce(integration.link_todo.payload->>'reason', '') = 'project_has_equipment')
              AND (integration.link_todo.payload IS DISTINCT FROM ${next}
                   OR integration.link_todo.suggested_project_id IS DISTINCT FROM EXCLUDED.suggested_project_id))
          OR ${when}
    `.execute(trx);
  }

  /** Which of these sites have an open item about the site being gone (SITE_GONE_REASONS). */
  private async openSiteRetiredTodos(
    sourceSystem: string,
    externalIds: readonly string[],
  ): Promise<Set<string>> {
    if (externalIds.length === 0) return new Set();
    const rows = await this.db
      .selectFrom('integration.link_todo')
      .select('external_id')
      .where('source_system', '=', sourceSystem)
      .where('entity_type', '=', 'site')
      .where('external_id', 'in', externalIds)
      .where('status', '=', 'open')
      .where(sql<boolean>`payload->>'reason' IN (${SITE_GONE_REASONS})`)
      .execute();
    return new Set(rows.map((r) => r.external_id));
  }

  /** The site is back and its link is in force again: its open SITE_GONE_REASONS item is done. Under the lock. */
  private async closeSiteRetiredTodos(
    trx: Transaction<DB>,
    sourceSystem: string,
    externalIds: readonly string[],
    at: Date,
  ): Promise<void> {
    if (externalIds.length === 0) return;
    await trx
      .updateTable('integration.link_todo')
      .set({ status: 'linked', resolved_at: at })
      .where('source_system', '=', sourceSystem)
      .where('entity_type', '=', 'site')
      .where('external_id', 'in', externalIds)
      .where('status', '=', 'open')
      .where(sql<boolean>`payload->>'reason' IN (${SITE_GONE_REASONS})`)
      .execute();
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
      await shortTx(this.db, this.signal, async (trx) => {
        // The links are locked in a statement of their own: an admin who is retiring a site (D21-06j) holds its link, and
        // only a statement that starts after that commit sees the site record retired. No deadlock with that or any
        // other admin change of a link: this transaction waits for link rows only, in one order, and takes nothing else.
        await trx
          .selectFrom('core.project_source')
          .select('id')
          .where('source_system', '=', sourceSystem)
          .where(
            'external_id',
            'in',
            batch.map(({ site }) => site.externalId),
          )
          .where('unlinked_at', 'is', null)
          .orderBy('external_id')
          .forUpdate()
          .execute();
        await sql`
          UPDATE core.project_source s SET
            source_name    = p.name,
            source_payload = p.payload,
            first_seen_at  = coalesce(s.first_seen_at, ${at}),
            last_seen_at   = ${at},
            -- A link of a retired site record is never reopened (Q102; decideSite already kept it out).
            retired_at     = CASE WHEN EXISTS (
                                    SELECT 1 FROM core.source_site r
                                     WHERE r.source_system = s.source_system AND r.external_id = s.external_id
                                       AND r.retired_at IS NOT NULL)
                                  THEN s.retired_at END
          FROM jsonb_to_recordset(${payload}::jsonb) AS p("externalId" text, name text, payload jsonb)
          WHERE s.source_system = ${sourceSystem} AND s.external_id = p."externalId" AND s.unlinked_at IS NULL
        `.execute(trx);
      });
    }
  }

  /** `CatalogueRepository.retireLinksOfRetiredSites`. One statement: the rows are a handful (500 sites at most). */
  async retireLinksOfRetiredSites(sourceSystem: string, at: Date): Promise<number> {
    return shortTx(this.db, this.signal, async (trx) => {
      const { rows } = await sql`
        UPDATE core.project_source s SET retired_at = ${at}
          FROM core.source_site r
         WHERE s.source_system = ${sourceSystem} AND s.unlinked_at IS NULL AND s.retired_at IS NULL
           AND r.source_system = s.source_system AND r.external_id = s.external_id
           AND r.retired_at IS NOT NULL AND s.linked_at <= r.retired_at
        RETURNING s.id`.execute(trx);
      return rows.length;
    });
  }

  /** `CatalogueRepository.feedProjectFields`. */
  async feedProjectFields(
    sourceSystem: string,
    into: ProjectWriteResult = emptyProjectWrites(),
  ): Promise<ProjectWriteResult> {
    const { rows } = await sql<{ id: string }>`
      SELECT p.id FROM core.project p
        ${FEEDING_SITE(sourceSystem)}
       WHERE ${FIELDS_DIFFER}
       ORDER BY p.id`.execute(this.db);
    // The project row is locked first, as every admin change of a project or its links does; the conditions are then
    // read again in the UPDATE, so an admin edit or unlink that commits first always wins.
    return this.writeProjects(
      into,
      rows.map((r) => r.id),
      (trx, id) =>
        sql`
          UPDATE core.project p SET
            latitude     = CASE WHEN f.feed_position THEN f.latitude ELSE p.latitude END,
            longitude    = CASE WHEN f.feed_position THEN f.longitude ELSE p.longitude END,
            project_type = CASE WHEN f.feed_type THEN f.site_type_name ELSE p.project_type END
          FROM (SELECT p.id, r.latitude, r.longitude, r.site_type_name,
                       ${POSITION_DIFFERS} AS feed_position, ${TYPE_DIFFERS} AS feed_type
                  FROM core.project p
                    ${FEEDING_SITE(sourceSystem)}
                 WHERE p.id = ${id}::uuid AND ${FIELDS_DIFFER}) AS f
          WHERE p.id = f.id
          RETURNING p.id`.execute(trx),
    );
  }

  /** `CatalogueRepository.retireProjects`. */
  async retireProjects(
    sourceSystem: string,
    at: Date,
    { max, afterHours }: { max: number; afterHours: number },
    into: ProjectWriteResult = emptyProjectWrites(),
  ): Promise<ProjectWriteResult> {
    if (max < 1) return into;
    const origin = RETIRED_ORIGIN(sourceSystem, afterHours);
    const due = sql`${NO_SITE_LEFT(afterHours)} AND NOT ${EQUIPMENT_NOT_OF(GONE_FOR(afterHours))}`;
    const { rows } = await sql<{ id: string }>`
      SELECT p.id FROM core.project p
        ${origin}
       WHERE ${due}
       ORDER BY r.retired_at, p.id
       LIMIT ${max}`.execute(this.db);
    await this.writeProjects(
      into,
      rows.map((r) => r.id),
      (trx, id) =>
        // One statement decides and writes, after the project row is locked: an admin who assigns an asset to the
        // project locks that row first, so the asset is seen here or the assignment is refused (project retired).
        // The trigger stamps its own now() as retired_at and checks the rule once more.
        sql`
          UPDATE core.project SET retired_at = ${at}
           WHERE id IN (SELECT p.id FROM core.project p
                          ${origin}
                         WHERE p.id = ${id}::uuid AND ${due})
          RETURNING id`.execute(trx),
      true,
    );
    await this.keepEquipmentTodos(sourceSystem, at, afterHours);
    return into;
  }

  /**
   * The `project_has_equipment` items (Q130): one per project whose own site is gone and that only equipment of a site
   * that is not gone keeps. It is the item of the gone site. Nothing is read for update or written while nothing
   * changes: an open or a dismissed item is left alone.
   */
  private async keepEquipmentTodos(
    sourceSystem: string,
    at: Date,
    afterHours: number,
  ): Promise<void> {
    const origin = RETIRED_ORIGIN(sourceSystem, afterHours);
    const kept = sql`
      SELECT c.external_id, coalesce(c.source_name, r.name) AS name
        FROM core.project p
        ${origin}
       WHERE ${NO_SITE_LEFT(afterHours)} AND ${EQUIPMENT_NOT_OF(sql`g.retired_at IS NOT NULL`)}
         AND NOT EXISTS (
           SELECT 1 FROM integration.link_todo t
            WHERE t.source_system = c.source_system AND t.entity_type = 'site' AND t.external_id = c.external_id
              AND (t.status = 'ignored'
                   OR (t.status = 'open' AND t.payload->>'reason' = 'project_has_equipment')))`;
    type Kept = { external_id: string; name: string | null };
    const found = await sql<Kept>`${kept} ORDER BY c.external_id`.execute(this.db);
    for (const batch of chunks(found.rows, SITES_PER_TRANSACTION)) {
      await shortTx(this.db, this.signal, async (trx) => {
        await lockIdentity(trx);
        // Read again with the link locked: an admin unlink does not take the identity lock.
        const { rows } = await sql<Kept>`
          ${kept} AND c.external_id IN (${sql.join(batch.map((b) => b.external_id))})
          FOR SHARE OF c`.execute(trx);
        for (const row of rows) {
          await this.upsertSiteTodo(
            trx,
            sourceSystem,
            { externalId: row.external_id, name: row.name, recordRetired: true },
            { kind: 'todo', reason: 'project_has_equipment' },
            'linked',
          );
        }
      });
    }

    // No longer so: the project retired, or another site keeps it (a project that is due but waits for the cap keeps
    // its item). Without an active link the item cannot be `linked`: it says that an admin unlinked the site.
    const stale = sql`
      t.source_system = ${sourceSystem} AND t.entity_type = 'site' AND t.status = 'open'
      AND t.payload->>'reason' = 'project_has_equipment'
      AND NOT EXISTS (SELECT 1 FROM core.project p ${origin}
                       WHERE c.external_id = t.external_id AND ${NO_SITE_LEFT(afterHours)})`;
    const { rows } = await sql`
      SELECT 1 FROM integration.link_todo t WHERE ${stale} LIMIT 1`.execute(this.db);
    if (rows.length === 0) return;
    await shortTx(this.db, this.signal, async (trx) => {
      await lockIdentity(trx);
      await sql`
        UPDATE integration.link_todo t SET
          status      = CASE WHEN l.linked THEN 'linked' ELSE t.status END,
          resolved_at = CASE WHEN l.linked THEN ${at}::timestamptz ELSE t.resolved_at END,
          payload     = CASE WHEN l.linked THEN t.payload
                             ELSE t.payload || '{"reason": "previously_unlinked"}'::jsonb END
         FROM (SELECT i.id, EXISTS (SELECT 1 FROM core.project_source s
                                     WHERE s.source_system = i.source_system AND s.external_id = i.external_id
                                       AND s.unlinked_at IS NULL) AS linked
                 FROM integration.link_todo i) AS l
         WHERE l.id = t.id AND ${stale}`.execute(trx);
    });
  }

  /**
   * One short transaction per project: optionally the shared identity lock (an admin link takes it, so a link made
   * at that moment is either seen here or made after the project was retired, and then refused by the API), then the
   * project row, then `write`, which reads its conditions again. A refusal by the owner trigger (42501) or a lock
   * another session holds (BUSY_CODES) rolls back that project only and is counted; the next run finds it again.
   */
  private async writeProjects(
    out: ProjectWriteResult,
    projectIds: readonly string[],
    write: (trx: Transaction<DB>, id: string) => Promise<{ rows: unknown[] }>,
    identityLock = false,
  ): Promise<ProjectWriteResult> {
    for (const id of projectIds) {
      try {
        const written = await shortTx(this.db, this.signal, async (trx) => {
          if (identityLock) await lockIdentity(trx);
          await sql`SELECT 1 FROM core.project WHERE id = ${id}::uuid FOR UPDATE`.execute(trx);
          return (await write(trx, id)).rows.length > 0;
        });
        if (written) out.ids.push(id);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === INSUFFICIENT_PRIVILEGE) out.refused++;
        else if (BUSY_CODES.includes(code)) out.busy++;
        else throw error;
      }
    }
    return out;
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

/** The lock of match-or-create and of every admin link (`IDENTITY_LOCK_NAME`), until the transaction ends. */
async function lockIdentity(trx: Transaction<DB>): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${IDENTITY_LOCK_NAME}, 0))`.execute(trx);
}

// ---- The conditions of field feeding and project retirement (p = core.project), used to find and to write ----

/** The link that feeds project p and its site record, both in force. */
const FEEDING_SITE = (sourceSystem: string) => sql`
  JOIN core.project_source s ON s.project_id = p.id AND s.source_system = ${sourceSystem}
   AND s.feeds_fields AND s.unlinked_at IS NULL AND s.retired_at IS NULL
  JOIN core.source_site r ON r.source_system = s.source_system AND r.external_id = s.external_id
   AND r.retired_at IS NULL`;
/** The source owns the field, the record has a value and it differs. A null record value never clears. */
const POSITION_DIFFERS = sql`(p.location_origin = 'source' AND r.latitude IS NOT NULL AND r.longitude IS NOT NULL
   AND (p.latitude, p.longitude) IS DISTINCT FROM (r.latitude, r.longitude))`;
const TYPE_DIFFERS = sql`(p.type_origin = 'source' AND r.site_type_name IS NOT NULL
   AND p.project_type IS DISTINCT FROM r.site_type_name)`;
const FIELDS_DIFFER = sql`p.retired_at IS NULL AND (${POSITION_DIFFERS} OR ${TYPE_DIFFERS})`;

/** A site record retired before this moment has been gone for the whole wait (the database's clock). */
const WAIT_ENDED = (afterHours: number) => sql`now() - make_interval(hours => ${afterHours}::int)`;

/**
 * The retired link project p was created with, behind a site record that has been retired for at least `afterHours`
 * on the database clock, which also stamped it (ADR 0012 section 5). A site that came back has no `retired_at`.
 */
const RETIRED_ORIGIN = (sourceSystem: string, afterHours: number) => sql`
  JOIN core.project_source c ON c.project_id = p.id AND c.source_system = ${sourceSystem}
   AND c.link_method = 'created' AND c.linked_at = p.created_at
   AND c.unlinked_at IS NULL AND c.retired_at IS NOT NULL
  JOIN core.source_site r ON r.source_system = c.source_system AND r.external_id = c.external_id
   AND r.retired_at <= ${WAIT_ENDED(afterHours)}`;
/**
 * No site keeps project p: no link in force, and no retired link whose site is alive or not gone for the whole wait.
 * Alive happens when a site came back in a run that failed before its link was reopened; the next run that lists it
 * reopens the link. Without the wait here, a short fault that hides a second site would hide the project.
 */
const NO_SITE_LEFT = (afterHours: number) => sql`(p.retired_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM core.project_source o
   WHERE o.project_id = p.id AND o.unlinked_at IS NULL
     AND (o.retired_at IS NULL OR EXISTS (
       SELECT 1 FROM core.source_site live
        WHERE live.source_system = o.source_system AND live.external_id = o.external_id
          AND (live.retired_at IS NULL OR live.retired_at > ${WAIT_ENDED(afterHours)})))))`;

/** For `EQUIPMENT_NOT_OF`: the site has been gone for the whole wait. */
const GONE_FOR = (afterHours: number) => sql`g.retired_at <= ${WAIT_ENDED(afterHours)}`;

/**
 * Project p has live equipment (Q130): a non-retired physical asset, unless its own site g is `gone`. An asset that
 * names no site, or a site without a record, counts as live: nothing says that it is gone. Uses `asset_project_idx`
 * and the unique key of `core.source_site`; measured at 20,000 assets, no further index is needed.
 */
const EQUIPMENT_NOT_OF = (gone: RawBuilder<unknown>) => sql`EXISTS (
  SELECT 1 FROM core.asset a
   WHERE a.project_id = p.id AND a.retired_at IS NULL AND a.kind = 'physical'
     AND NOT EXISTS (
       SELECT 1 FROM core.source_site g
        WHERE g.source_system = a.source_system AND g.external_id = a.source_site_id AND ${gone}))`;

/** What a project created from the site gets besides its name: only what the site list reported. */
function projectFieldsOf(site: ReportedSite): {
  latitude?: number;
  longitude?: number;
  project_type?: string;
} {
  const { siteTypeName = null, latitude = null, longitude = null } = site.listed ?? {};
  return {
    ...(latitude !== null && longitude !== null ? { latitude, longitude } : {}),
    ...(siteTypeName !== null ? { project_type: siteTypeName } : {}),
  };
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

/** A site as reported: `{ externalId, name }`, plus the type and the position once the site list gave them. */
type SitePayload = { externalId: string; name: string | null } & Partial<
  Record<(typeof LISTED_KEYS)[number], unknown>
>;

/** The site as last reported; what this run does not give falls back to the stored value (absent never clears). */
function payloadOf(site: ReportedSite, row?: LinkRow): SitePayload {
  const stored = isRecord(row?.source_payload) ? row.source_payload : {};
  const kept = Object.fromEntries(
    LISTED_KEYS.filter((k) => k in stored).map((k) => [k, stored[k]]),
  );
  return {
    externalId: site.externalId,
    name: site.name ?? row?.source_name ?? null,
    ...(site.listed ?? kept),
  };
}

function samePayload(stored: unknown, next: SitePayload): boolean {
  if (!isRecord(stored)) return false;
  return Object.entries(next).every(([key, value]) => (stored[key] ?? null) === value);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
