import type {
  AssetKind,
  AssetPatch,
  AssetPlacement,
  ReportedSite,
  SiteResolution,
  AssetTypeRef,
  CatalogueRepository,
  LinkTodoRow,
  NewAssetRow,
  ProjectWriteResult,
  SiteUpsertResult,
  SourceSite,
  StoredAsset,
  StoredSiteRecord,
  SyncRunRecord,
} from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import type { LinkingSettings } from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { SiteLinker } from '../linking/site-linker.js';

/** Rows per statement. Keeps each statement far below the 65,535-parameter limit and its payload small. */
export const WRITE_BATCH = 1_000;

/**
 * `integration.cursor.job` of the site step's last state (`read`, `forbidden`, `disabled`, `failed`), so the
 * `nexus.datoms.sites_forbidden` log is written once per state change, not once per hourly run (D21-06e).
 */
export const SITES_STATE_CURSOR_JOB = 'catalogue_sites';

function chunks<T>(items: readonly T[], size = WRITE_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Kysely implementation of the catalogue storage (docs/06 section 4, docs/07 sections 5 and 6).
 *
 * - Batched statements: at most `WRITE_BATCH` rows each, so 20,000 assets are a handful of statements.
 * - Never deletes: `retire` sets `retired_at` (CLAUDE.md rule 8).
 * - The safe-retire miss rule needs no per-asset counter: `loadRetireBaseline` reads the start times
 *   of earlier complete runs from `integration.sync_run.details`.
 * - Runs as the `nexus_worker` role: INSERT/UPDATE on core.asset, integration.*; SELECT on core.
 */
export class KyselyCatalogueRepository implements CatalogueRepository {
  /**
   * `signal` aborts between batches (the leader lock was lost, or shutdown): a batch that has
   * committed stays, the next one is not started.
   */
  constructor(
    private readonly db: Database,
    private readonly signal?: AbortSignal,
  ) {}

  /** The same repository bound to a leader-term signal. */
  withSignal(signal: AbortSignal): KyselyCatalogueRepository {
    return new KyselyCatalogueRepository(this.db, signal);
  }

  private *batches<T>(items: readonly T[]): Generator<T[]> {
    for (const batch of chunks(items)) {
      this.signal?.throwIfAborted();
      yield batch;
    }
  }

  /**
   * One batch = one short transaction with its own limits, so a stuck lock or a slow statement
   * fails the batch instead of holding a connection (and blocking the API) for good.
   */
  private tx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
      await sql`SET LOCAL statement_timeout = '60s'`.execute(trx);
      return fn(trx);
    });
  }

  async loadAssetTypes(): Promise<AssetTypeRef[]> {
    const rows = await this.db
      .selectFrom('core.asset_type')
      .select(['id', 'code', 'source_names'])
      .execute();
    return rows.map((r) => ({ id: r.id, code: r.code, sourceNames: r.source_names }));
  }

  async loadAssets(sourceSystem: string): Promise<StoredAsset[]> {
    const rows = await this.db
      .selectFrom('core.asset')
      .select([
        'id',
        'external_id',
        'name',
        'source_type_name',
        'asset_type_id',
        'project_id',
        'asset_info',
        'source_created_at',
        'kind',
        'source_lifecycle_status',
        'source_site_id',
        'source_site_name',
        'make',
        'model',
        'serial_no',
        sql<string | null>`rated_kva::text`.as('rated_kva'),
        'capacity',
        'retired_at',
        'last_seen_at',
      ])
      .where('source_system', '=', sourceSystem)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      externalId: r.external_id,
      name: r.name,
      sourceTypeName: r.source_type_name,
      assetTypeId: r.asset_type_id,
      projectId: r.project_id,
      nameplate: (r.asset_info ?? {}) as Record<string, unknown>,
      sourceCreatedAt: r.source_created_at,
      kind: r.kind as AssetKind,
      sourceLifecycleStatus: r.source_lifecycle_status,
      reportedSite: { externalId: r.source_site_id, name: r.source_site_name },
      nameplateColumns: {
        make: r.make,
        model: r.model,
        serialNo: r.serial_no,
        ratedKva: r.rated_kva,
        capacity: r.capacity,
      },
      retiredAt: r.retired_at,
      lastSeenAt: r.last_seen_at,
    }));
  }

  async insertAssets(sourceSystem: string, rows: NewAssetRow[]): Promise<void> {
    for (const batch of this.batches(rows)) {
      await this.tx(async (trx) => {
        await trx
          .insertInto('core.asset')
          .values(
            batch.map((r) => ({
              source_system: sourceSystem,
              external_id: r.externalId,
              name: r.name,
              source_type_name: r.sourceTypeName,
              asset_type_id: r.assetTypeId,
              project_id: r.projectId,
              asset_info: JSON.stringify(r.nameplate),
              source_created_at: r.sourceCreatedAt,
              source_lifecycle_status: r.sourceLifecycleStatus,
              source_site_id: r.reportedSite.externalId,
              source_site_name: r.reportedSite.name,
              make: r.nameplateColumns.make,
              model: r.nameplateColumns.model,
              serial_no: r.nameplateColumns.serialNo,
              rated_kva: r.nameplateColumns.ratedKva,
              capacity: r.nameplateColumns.capacity,
              first_seen_at: r.seenAt,
              last_seen_at: r.seenAt,
              // Absent means "not stated": the column default ('physical') applies.
              ...(r.kind !== null ? { kind: r.kind } : {}),
            })),
          )
          // The leader lock means no second writer, but an insert must never fail a whole sync.
          .onConflict((oc) => oc.columns(['source_system', 'external_id']).doNothing())
          .execute();
      });
    }
  }

  /** Site linking (S3-02): see `SiteLinker`. */
  resolveSites(
    sourceSystem: string,
    sites: readonly ReportedSite[],
    settings: LinkingSettings,
    at: Date,
    into?: SiteResolution,
  ): Promise<SiteResolution> {
    return new SiteLinker(this.db, this.signal).resolve(sourceSystem, sites, settings, at, into);
  }

  placeAssets(
    sourceSystem: string,
    placements: readonly AssetPlacement[],
    at: Date,
  ): Promise<number> {
    return new SiteLinker(this.db, this.signal).placeAssets(sourceSystem, placements, at);
  }

  retireLinksOfRetiredSites(sourceSystem: string, at: Date): Promise<number> {
    return new SiteLinker(this.db, this.signal).retireLinksOfRetiredSites(sourceSystem, at);
  }

  feedProjectFields(sourceSystem: string, into?: ProjectWriteResult): Promise<ProjectWriteResult> {
    return new SiteLinker(this.db, this.signal).feedProjectFields(sourceSystem, into);
  }

  retireProjects(
    sourceSystem: string,
    at: Date,
    rule: { max: number; afterHours: number },
    into?: ProjectWriteResult,
  ): Promise<ProjectWriteResult> {
    return new SiteLinker(this.db, this.signal).retireProjects(sourceSystem, at, rule, into);
  }

  async updateAssets(patches: AssetPatch[]): Promise<void> {
    for (const batch of this.batches(patches)) {
      // One UPDATE per batch. A key that is absent in a patch leaves the column alone; a key that is
      // present (even null, for the type) sets it. That cannot be said with COALESCE, hence jsonb_exists().
      const payload = JSON.stringify(
        batch.map((p) => ({
          id: p.id,
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.sourceTypeName !== undefined ? { sourceTypeName: p.sourceTypeName } : {}),
          ...(p.assetTypeId !== undefined ? { assetTypeId: p.assetTypeId } : {}),
          ...(p.nameplate !== undefined ? { nameplate: p.nameplate } : {}),
          ...(p.sourceCreatedAt !== undefined
            ? { sourceCreatedAt: p.sourceCreatedAt.toISOString() }
            : {}),
          ...(p.kind !== undefined ? { kind: p.kind } : {}),
          ...(p.sourceLifecycleStatus !== undefined
            ? { sourceLifecycleStatus: p.sourceLifecycleStatus }
            : {}),
          // A group is written whole: its nulls clear the columns (the source stopped sending them, Q67).
          ...(p.reportedSite !== undefined ? { reportedSite: p.reportedSite } : {}),
          ...(p.nameplateColumns !== undefined ? { nameplateColumns: p.nameplateColumns } : {}),
        })),
      );
      await this.tx((trx) =>
        sql`
        UPDATE core.asset AS a SET
          name                    = CASE WHEN jsonb_exists(p, 'name') THEN p->>'name' ELSE a.name END,
          source_type_name        = CASE WHEN jsonb_exists(p, 'sourceTypeName') THEN p->>'sourceTypeName' ELSE a.source_type_name END,
          asset_type_id           = CASE WHEN jsonb_exists(p, 'assetTypeId') THEN (p->>'assetTypeId')::uuid ELSE a.asset_type_id END,
          asset_info              = CASE WHEN jsonb_exists(p, 'nameplate') THEN p->'nameplate' ELSE a.asset_info END,
          source_created_at       = CASE WHEN jsonb_exists(p, 'sourceCreatedAt') THEN (p->>'sourceCreatedAt')::timestamptz ELSE a.source_created_at END,
          kind                    = CASE WHEN jsonb_exists(p, 'kind') THEN p->>'kind' ELSE a.kind END,
          source_lifecycle_status = CASE WHEN jsonb_exists(p, 'sourceLifecycleStatus') THEN p->>'sourceLifecycleStatus' ELSE a.source_lifecycle_status END,
          source_site_id          = CASE WHEN jsonb_exists(p, 'reportedSite') THEN p->'reportedSite'->>'externalId' ELSE a.source_site_id END,
          source_site_name        = CASE WHEN jsonb_exists(p, 'reportedSite') THEN p->'reportedSite'->>'name' ELSE a.source_site_name END,
          make                    = CASE WHEN jsonb_exists(p, 'nameplateColumns') THEN p->'nameplateColumns'->>'make' ELSE a.make END,
          model                   = CASE WHEN jsonb_exists(p, 'nameplateColumns') THEN p->'nameplateColumns'->>'model' ELSE a.model END,
          serial_no               = CASE WHEN jsonb_exists(p, 'nameplateColumns') THEN p->'nameplateColumns'->>'serialNo' ELSE a.serial_no END,
          rated_kva               = CASE WHEN jsonb_exists(p, 'nameplateColumns') THEN (p->'nameplateColumns'->>'ratedKva')::numeric ELSE a.rated_kva END,
          capacity                = CASE WHEN jsonb_exists(p, 'nameplateColumns') THEN p->'nameplateColumns'->>'capacity' ELSE a.capacity END
        FROM jsonb_array_elements(${payload}::jsonb) AS p
        WHERE a.id = (p->>'id')::uuid
      `.execute(trx),
      );
    }
  }

  async loadRetireBaseline(sourceSystem: string, count: number): Promise<Date | undefined> {
    if (count < 1) return undefined;
    // The last `count` complete runs, newest first (index sync_run_job_time_idx). Failed runs never
    // carry details.complete. The oldest of them is the baseline.
    const rows = await this.db
      .selectFrom('integration.sync_run')
      .select('started_at')
      .where('source_system', '=', sourceSystem)
      .where('job', '=', 'catalogue_sync')
      .where('status', 'in', ['ok', 'partial'])
      .where(sql<boolean>`details->>'complete' = 'true'`)
      .orderBy('started_at', 'desc')
      .orderBy('id', 'desc')
      .limit(count)
      .execute();
    if (rows.length < count) return undefined;
    return rows[rows.length - 1]!.started_at;
  }

  async markSeen(sourceSystem: string, externalIds: string[], at: Date): Promise<void> {
    for (const batch of this.batches(externalIds)) {
      await this.tx(async (trx) => {
        await trx
          .updateTable('core.asset')
          // A retired asset that comes back loses its stored DATOMS category id (Q71 second review round, L-c):
          // its category may have changed while it was away, and the id decides whether its position is shown.
          // With no id it is hidden (fail closed) until the next asset-state run writes the current one.
          // SET sees the row as it was, so only rows that were retired are cleared.
          .set({
            last_seen_at: at,
            retired_at: null,
            source_type_id: sql<
              string | null
            >`CASE WHEN retired_at IS NOT NULL THEN NULL ELSE source_type_id END`,
          })
          .where('source_system', '=', sourceSystem)
          .where('external_id', 'in', batch)
          .execute();
      });
    }
  }

  async retire(sourceSystem: string, externalIds: string[], at: Date): Promise<void> {
    for (const batch of this.batches(externalIds)) {
      await this.tx(async (trx) => {
        await trx
          .updateTable('core.asset')
          .set({ retired_at: at })
          .where('source_system', '=', sourceSystem)
          .where('external_id', 'in', batch)
          .where('retired_at', 'is', null)
          .execute();
      });
    }
  }

  // ---- Site records (D21-06e, `core.source_site`; docs/06 section 4) ----

  async loadSiteRecords(sourceSystem: string): Promise<StoredSiteRecord[]> {
    const rows = await this.db
      .selectFrom('core.source_site')
      .select(['external_id', 'name', 'retired_at', 'last_seen_at', 'first_seen_at'])
      .where('source_system', '=', sourceSystem)
      .execute();
    return rows.map((r) => ({
      externalId: r.external_id,
      name: r.name,
      retiredAt: r.retired_at,
      lastSeenAt: r.last_seen_at,
      firstSeenAt: r.first_seen_at,
    }));
  }

  /**
   * One short transaction per batch of at most `WRITE_BATCH` sites, four statements each:
   * 1. insert the new ones (`ON CONFLICT DO NOTHING`), `first_seen_at = last_seen_at = at`;
   * 2. update the reported fields only where they differ (`IS DISTINCT FROM` in the WHERE: an unchanged row is never
   *    written, so the touch trigger never moves its `updated_at`). Positions are compared as `numeric(9,6)`, the
   *    stored precision, so a value with more decimals is not a change on every run;
   * 3. clear `retired_at` on listed retired records (`reappeared`);
   * 4. move `last_seen_at` of every listed record (the miss rule needs it once per run).
   */
  async upsertSites(
    sourceSystem: string,
    sites: readonly SourceSite[],
    at: Date,
  ): Promise<SiteUpsertResult> {
    const result: SiteUpsertResult = { inserted: 0, updated: 0, unchanged: 0, reappeared: 0 };
    for (const batch of this.batches(sites)) {
      // A missing name is left out (never overwrites); the type and the position are always present as pairs
      // (null when the source reports none: the record says what the source says now).
      const payload = JSON.stringify(
        batch.map((s) => ({
          externalId: s.externalId,
          ...(s.name !== undefined ? { name: s.name } : {}),
          siteTypeId: s.siteTypeId ?? null,
          siteTypeName: s.siteTypeName ?? null,
          latitude: s.latitude ?? null,
          longitude: s.longitude ?? null,
        })),
      );
      const ids = batch.map((s) => s.externalId);
      const counts = await this.tx(async (trx) => {
        const inserted = await sql<{ external_id: string }>`
          INSERT INTO core.source_site
            (source_system, external_id, name, site_type_id, site_type_name, latitude, longitude, first_seen_at, last_seen_at)
          SELECT ${sourceSystem}, p->>'externalId', p->>'name', p->>'siteTypeId', p->>'siteTypeName',
                 (p->>'latitude')::numeric(9,6), (p->>'longitude')::numeric(9,6), ${at}::timestamptz, ${at}::timestamptz
            FROM jsonb_array_elements(${payload}::jsonb) AS p
          ON CONFLICT (source_system, external_id) DO NOTHING
          RETURNING external_id
        `.execute(trx);
        const updated = await sql<{ external_id: string }>`
          WITH r AS (
            SELECT p->>'externalId' AS external_id,
                   jsonb_exists(p, 'name') AS has_name,
                   p->>'name' AS name,
                   p->>'siteTypeId' AS site_type_id,
                   p->>'siteTypeName' AS site_type_name,
                   (p->>'latitude')::numeric(9,6) AS latitude,
                   (p->>'longitude')::numeric(9,6) AS longitude
              FROM jsonb_array_elements(${payload}::jsonb) AS p
          )
          UPDATE core.source_site AS s SET
            name           = CASE WHEN r.has_name THEN r.name ELSE s.name END,
            site_type_id   = r.site_type_id,
            site_type_name = r.site_type_name,
            latitude       = r.latitude,
            longitude      = r.longitude
          FROM r
          WHERE s.source_system = ${sourceSystem}
            AND s.external_id = r.external_id
            AND (CASE WHEN r.has_name THEN r.name ELSE s.name END,
                 r.site_type_id, r.site_type_name, r.latitude, r.longitude)
                IS DISTINCT FROM (s.name, s.site_type_id, s.site_type_name, s.latitude, s.longitude)
          RETURNING s.external_id
        `.execute(trx);
        const reappeared = await trx
          .updateTable('core.source_site')
          .set({ retired_at: null })
          .where('source_system', '=', sourceSystem)
          .where('external_id', 'in', ids)
          .where('retired_at', 'is not', null)
          .returning('external_id')
          .execute();
        await trx
          .updateTable('core.source_site')
          .set({ last_seen_at: at })
          .where('source_system', '=', sourceSystem)
          .where('external_id', 'in', ids)
          .where(sql<boolean>`last_seen_at IS DISTINCT FROM ${at}::timestamptz`)
          .execute();
        return {
          inserted: inserted.rows.length,
          updated: updated.rows.length,
          reappeared: reappeared.length,
        };
      });
      result.inserted += counts.inserted;
      result.updated += counts.updated;
      result.unchanged += batch.length - counts.inserted - counts.updated;
      result.reappeared += counts.reappeared;
    }
    return result;
  }

  async loadSiteRetireBaseline(sourceSystem: string, count: number): Promise<Date | undefined> {
    if (count < 1) return undefined;
    // Same as loadRetireBaseline, on the SITE walk's completeness (details.sites.complete). An empty list counts for
    // nothing (Q131, Ahmed 2026-12-15): that run is skipped, so it is no miss and does not reset the count either.
    const rows = await this.db
      .selectFrom('integration.sync_run')
      .select('started_at')
      .where('source_system', '=', sourceSystem)
      .where('job', '=', 'catalogue_sync')
      .where('status', 'in', ['ok', 'partial'])
      .where(sql<boolean>`details->'sites'->>'complete' = 'true'`)
      .where(sql<boolean>`details->'sites'->>'listed' <> '0'`)
      .orderBy('started_at', 'desc')
      .orderBy('id', 'desc')
      .limit(count)
      .execute();
    if (rows.length < count) return undefined;
    return rows[rows.length - 1]!.started_at;
  }

  /**
   * Retires the records and the ACTIVE link of each (`unlinked_at` and `retired_at` NULL) in one transaction. The
   * worker grant allows `UPDATE (retired_at)` on both; never a DELETE, never a project (`retireProjects`). The miss rule is
   * checked again in the UPDATE itself (`last_seen_at < lastSeenBefore`, security review L2), so a site that a
   * concurrent writer saw since the baseline is never retired, and only the links of the rows it returns are retired.
   * `retired_at` is the database's now(): the wait before a project retires is measured on that clock.
   */
  async retireSites(
    sourceSystem: string,
    externalIds: readonly string[],
    _at: Date,
    lastSeenBefore: Date,
  ): Promise<number> {
    let retired = 0;
    for (const batch of this.batches(externalIds)) {
      retired += await this.tx(async (trx) => {
        const rows = await trx
          .updateTable('core.source_site')
          .set({ retired_at: sql<Date>`now()` })
          .where('source_system', '=', sourceSystem)
          .where('external_id', 'in', batch)
          .where('retired_at', 'is', null)
          .where('last_seen_at', '<', lastSeenBefore)
          .returning('external_id')
          .execute();
        if (rows.length === 0) return 0;
        await trx
          .updateTable('core.project_source')
          .set({ retired_at: sql<Date>`now()` })
          .where('source_system', '=', sourceSystem)
          .where(
            'external_id',
            'in',
            rows.map((r) => r.external_id),
          )
          .where('unlinked_at', 'is', null)
          .where('retired_at', 'is', null)
          .execute();
        return rows.length;
      });
    }
    return retired;
  }

  /** The last recorded state of the site step (`integration.cursor` `datoms` / `catalogue_sites`), for logging. */
  async loadSitesState(sourceSystem: string): Promise<string | undefined> {
    const row = await this.db
      .selectFrom('integration.cursor')
      .select('value')
      .where('source_system', '=', sourceSystem)
      .where('job', '=', SITES_STATE_CURSOR_JOB)
      .executeTakeFirst();
    const state = (row?.value as { state?: unknown } | undefined)?.state;
    return typeof state === 'string' ? state : undefined;
  }

  /** Stores the site step's state; called only when it changed (one row, never per run). */
  async saveSitesState(sourceSystem: string, state: string, at: Date): Promise<void> {
    const value = JSON.stringify({ state, since: at.toISOString() });
    await this.db
      .insertInto('integration.cursor')
      .values({ source_system: sourceSystem, job: SITES_STATE_CURSOR_JOB, value, updated_at: at })
      .onConflict((oc) =>
        oc.columns(['source_system', 'job']).doUpdateSet({ value, updated_at: at }),
      )
      .execute();
  }

  async addLinkTodos(sourceSystem: string, rows: LinkTodoRow[]): Promise<void> {
    for (const batch of this.batches(rows)) {
      await this.tx(async (trx) => {
        await trx
          .insertInto('integration.link_todo')
          .values(
            batch.map((r) => ({
              source_system: sourceSystem,
              entity_type: r.entityType,
              external_id: r.externalId,
              payload: JSON.stringify(r.payload),
            })),
          )
          // Never reopens a resolved or ignored row.
          .onConflict((oc) =>
            oc.columns(['source_system', 'entity_type', 'external_id']).doNothing(),
          )
          .execute();
      });
    }
  }

  async writeSyncRun(sourceSystem: string, run: SyncRunRecord): Promise<void> {
    await this.db
      .insertInto('integration.sync_run')
      .values({
        source_system: sourceSystem,
        job: run.job,
        started_at: run.startedAt,
        finished_at: run.finishedAt,
        status: run.status,
        items_read: run.itemsRead,
        items_written: run.itemsWritten,
        details: run.details ? JSON.stringify(run.details) : null,
        error: run.error ? JSON.stringify(run.error) : null,
      })
      .execute();
  }
}
