import type { SourceModelProjectRef } from '@nexus/connectors-core';
import type { Database, DB, ZoneWorkerInsert } from '@nexus/db';
import type { SyncNotShownReason } from '@nexus/shared';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { shortTx } from '../../db/tx.js';
import type { StoredZone, ZonePlan, ZoneRow } from './bim-zone-plan.js';

/**
 * The database side of the zone sync (P2-51). Role `nexus_worker`: it writes `core.zone` rows of the model
 * (`source_system = 'bim'`) with the column grants of migration 0028, and nothing else but its own cursor.
 *
 * - Every write is a short transaction with a lock and a statement timeout (`shortTx`).
 * - Nothing is deleted. A zone that is gone gets `retired_at`; one that is back gets `retired_at = NULL` on the
 *   same row.
 * - One model's zones are written in ONE transaction, so a reader never sees half a model.
 */

export const BIM_ZONE_SYNC_JOB = 'bim-zone-sync';
/** `core.zone.source_system` of every zone of a model (migration 0028). */
export const ZONE_SOURCE_SYSTEM = 'bim';
const INSERT_CHUNK = 500;

/** A model with its current version, as the zone sync needs it. */
export interface CurrentModel {
  modelId: string;
  projectId: string;
  buildingId: string;
  /** The source's id of the file (`bim.source_item.external_id`, the key of the model). */
  sourceItemExternalId: string;
  /** The source's id of the current version (`bim.model_version.source_version_id`). */
  sourceVersionId: string;
  project: SourceModelProjectRef;
  projectPoint?: { longitude: number; latitude: number };
}

/** One read of a model whose zones are stored: the source's version id and the hash of its inputs (`zoneInputHash`). */
export interface ZoneSyncDone {
  v: string;
  h: string;
  /**
   * The rooms of that read that are not zones, or zones with no outline, by the reason of integration health
   * (`notShown[]`, Q704). Absent when there are none. Counts only.
   */
  n?: ZoneNotShownCounts;
}

/**
 * The `notShown[]` reasons of the zone sync (kind `zone`, Q704), from what it already logged per model: a room on no
 * level or one the building does not have; an outline the shape check refused; an outline far from the project; no
 * project point to measure from (Q643).
 */
export const ZONE_NOT_SHOWN_REASONS = [
  'unknown_level',
  'geometry_invalid',
  'too_far_from_project',
  'no_project_point',
] as const satisfies readonly SyncNotShownReason[];
export type ZoneNotShownReason = (typeof ZONE_NOT_SHOWN_REASONS)[number];
export type ZoneNotShownCounts = Partial<Record<ZoneNotShownReason, number>>;

/** A read of a version that gave nothing to store (it failed, there was no room list, the write failed), and when. */
export interface ZoneSyncTried {
  v: string;
  at: string;
}

/**
 * What the zone sync remembers, by `bim.model.id` (`integration.cursor`, job `bim-zone-sync`):
 * - `done`: the read whose zones are stored. The same version with the same inputs is not read again; a new
 *   version, or the same version with other inputs (the levels, the building, the project point), is;
 * - `tried`: the version of the last read that stored nothing. That version is not read again before
 *   `ZONE_RETRY_MS` is over. A new version is read at once.
 */
export interface ZoneSyncCursor {
  done: Record<string, ZoneSyncDone>;
  tried: Record<string, ZoneSyncTried>;
}

const json = (value: unknown): string | null => (value === null ? null : JSON.stringify(value));

export class BimZoneStore {
  constructor(
    private readonly db: Database,
    private readonly sourceSystem: string,
    private readonly signal?: AbortSignal,
  ) {}

  private tx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return shortTx(this.db, this.signal, fn);
  }

  /**
   * Every live model of this source with a current (`ready`) version, in a live project, and how many of them
   * have no live building yet (those have no levels, so they are skipped and counted).
   *
   * THE KEYS ARE P2-50'S, and this is the one place that knows them:
   * - `bim.model` is keyed by (`source_system`, `external_id`): the source project's own source system (for
   *   example `autodesk_forma`, not `bim`) and the `external_id` of the file (`bim.source_item`);
   * - `bim.model.building_id` is NULL until the model has a `ready` version;
   * - the file is read through live catalogue rows only.
   */
  async currentModels(): Promise<{ models: CurrentModel[]; noBuilding: number }> {
    const rows = await this.tx((trx) =>
      trx
        .selectFrom('bim.model as m')
        .innerJoin('bim.model_version as v', (join) =>
          join.onRef('v.model_id', '=', 'm.id').on('v.status', '=', 'ready'),
        )
        .innerJoin('bim.source_project as sp', (join) =>
          join
            .onRef('sp.project_id', '=', 'm.project_id')
            .onRef('sp.source_system', '=', 'm.source_system')
            .on('sp.retired_at', 'is', null),
        )
        .innerJoin('bim.source_item as si', (join) =>
          join
            .onRef('si.source_project_id', '=', 'sp.id')
            .onRef('si.external_id', '=', 'm.external_id')
            .on('si.retired_at', 'is', null),
        )
        .innerJoin('core.project as pr', 'pr.id', 'm.project_id')
        .leftJoin('core.building as b', (join) =>
          join.onRef('b.id', '=', 'm.building_id').on('b.retired_at', 'is', null),
        )
        .select([
          'm.id as model_id',
          'm.project_id',
          'b.id as building_id',
          'm.external_id',
          'v.source_version_id',
          'sp.external_id as project_external_id',
          'sp.hub_external_id',
          'sp.region',
          'pr.latitude',
          'pr.longitude',
        ])
        .where('m.source_system', '=', this.sourceSystem)
        .where('m.retired_at', 'is', null)
        .where('pr.retired_at', 'is', null)
        .orderBy('m.id')
        .execute(),
    );
    const models: CurrentModel[] = [];
    let noBuilding = 0;
    for (const r of rows) {
      if (r.building_id === null) {
        noBuilding += 1;
        continue;
      }
      const longitude = r.longitude === null ? Number.NaN : Number(r.longitude);
      const latitude = r.latitude === null ? Number.NaN : Number(r.latitude);
      models.push({
        modelId: r.model_id,
        projectId: r.project_id,
        buildingId: r.building_id,
        sourceItemExternalId: r.external_id,
        sourceVersionId: r.source_version_id,
        project: {
          externalId: r.project_external_id,
          hubExternalId: r.hub_external_id,
          ...(r.region !== null ? { region: r.region } : {}),
        },
        ...(Number.isFinite(longitude) && Number.isFinite(latitude)
          ? { projectPoint: { longitude, latitude } }
          : {}),
      });
    }
    return { models, noBuilding };
  }

  /** Stored data, not trusted input: anything that is not of the expected shape is dropped (and read again). */
  async loadCursor(): Promise<ZoneSyncCursor> {
    const row = await this.tx((trx) =>
      trx
        .selectFrom('integration.cursor')
        .select('value')
        .where('source_system', '=', this.sourceSystem)
        .where('job', '=', BIM_ZONE_SYNC_JOB)
        .executeTakeFirst(),
    );
    const cursor: ZoneSyncCursor = { done: {}, tried: {} };
    const value: unknown = row?.value;
    const entries = (part: unknown): [string, Record<string, unknown>][] =>
      typeof part === 'object' && part !== null && !Array.isArray(part)
        ? Object.entries(part).filter(
            (entry): entry is [string, Record<string, unknown>] =>
              typeof entry[1] === 'object' && entry[1] !== null && !Array.isArray(entry[1]),
          )
        : [];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return cursor;
    const stored = value as { done?: unknown; tried?: unknown };
    for (const [modelId, mark] of entries(stored.done)) {
      if (typeof mark['v'] === 'string' && typeof mark['h'] === 'string') {
        const n = notShownCountsOf(mark['n']);
        cursor.done[modelId] = { v: mark['v'], h: mark['h'], ...(n ? { n } : {}) };
      }
    }
    for (const [modelId, mark] of entries(stored.tried)) {
      if (
        typeof mark['v'] === 'string' &&
        typeof mark['at'] === 'string' &&
        Number.isFinite(Date.parse(mark['at']))
      ) {
        cursor.tried[modelId] = { v: mark['v'], at: mark['at'] };
      }
    }
    return cursor;
  }

  async saveCursor(cursor: ZoneSyncCursor, at: Date): Promise<void> {
    const value = JSON.stringify(cursor);
    await this.tx((trx) =>
      trx
        .insertInto('integration.cursor')
        .values({ source_system: this.sourceSystem, job: BIM_ZONE_SYNC_JOB, value, updated_at: at })
        .onConflict((oc) =>
          oc.columns(['source_system', 'job']).doUpdateSet({ value, updated_at: at }),
        )
        .execute(),
    );
  }

  /**
   * The live levels of the given buildings that carry the level's id inside the model: per building, that id to
   * `core.level.id`. One statement for the whole run.
   */
  async levelsOfBuildings(
    buildingIds: readonly string[],
  ): Promise<Map<string, Map<string, string>>> {
    const byBuilding = new Map<string, Map<string, string>>();
    if (buildingIds.length === 0) return byBuilding;
    const rows = await this.tx((trx) =>
      trx
        .selectFrom('core.level')
        .select(['id', 'building_id', 'model_level_guid'])
        .where('building_id', '=', sql<string>`ANY(${sql.val([...buildingIds])}::uuid[])`)
        .where('retired_at', 'is', null)
        .where('model_level_guid', 'is not', null)
        .execute(),
    );
    for (const r of rows) {
      const levels = byBuilding.get(r.building_id) ?? new Map<string, string>();
      levels.set(r.model_level_guid as string, r.id);
      byBuilding.set(r.building_id, levels);
    }
    return byBuilding;
  }

  /**
   * The zones a plan needs: every zone of the model in its project, live or retired (`zone_bim_model_idx`), and
   * every zone stored under one of the read keys that is not among them (the unique key is over all projects: a
   * key can be under another project). The second read is usually empty (only new rooms are not among the
   * model's zones), and it asks `ZONE_KEY_LOOKUP_CHUNK` keys at a time, so each part stays an index read: with a
   * thousand keys in one list the planner rightly reads the whole table instead.
   *
   * The reads share a READ COMMITTED transaction, so each statement sees its own snapshot, not one for all; nor
   * does `apply` see the same one. That is safe because only the leader worker writes the zones of the model, one
   * step and one model after another: nothing else changes these rows between the reads and the write.
   */
  async storedZones(
    model: { id: string; projectId: string },
    externalIds: readonly string[],
  ): Promise<StoredZone[]> {
    const rows = await this.tx(async (trx) => {
      const ofModel = await storedZonesOfModelQuery(trx, model).execute();
      const known = new Set(ofModel.map((r) => r.external_id));
      const missing = [...new Set(externalIds)].filter((key) => !known.has(key));
      for (let i = 0; i < missing.length; i += ZONE_KEY_LOOKUP_CHUNK) {
        ofModel.push(
          ...(await storedZonesByKeyQuery(
            trx,
            missing.slice(i, i + ZONE_KEY_LOOKUP_CHUNK),
          ).execute()),
        );
      }
      return ofModel;
    });
    return rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      externalId: r.external_id as string,
      levelId: r.level_id,
      name: r.name,
      kind: r.kind,
      boundary: r.boundary,
      bimRef: r.bim_ref,
      retired: r.retired_at !== null,
    }));
  }

  /** One model's changes, in one transaction. Returns the rows written. */
  async apply(plan: ZonePlan, projectId: string, at: Date): Promise<number> {
    if (plan.inserts.length + plan.updates.length + plan.retires.length === 0) return 0;
    const insertOf = (row: ZoneRow): ZoneWorkerInsert => ({
      project_id: projectId,
      level_id: row.levelId,
      name: row.name,
      kind: row.kind,
      boundary: json(row.boundary),
      bim_ref: json(row.bimRef),
      source_system: ZONE_SOURCE_SYSTEM,
      external_id: row.externalId,
    });
    return this.tx(async (trx) => {
      for (let i = 0; i < plan.inserts.length; i += INSERT_CHUNK) {
        await trx
          .insertInto('core.zone')
          .values(plan.inserts.slice(i, i + INSERT_CHUNK).map(insertOf))
          .execute();
      }
      // Many rows in one statement. Every value is a parameter; the casts give the VALUES list its types.
      for (let i = 0; i < plan.updates.length; i += INSERT_CHUNK) {
        const values = sql.join(
          plan.updates
            .slice(i, i + INSERT_CHUNK)
            .map(
              (row) =>
                sql`(${row.id}::uuid, ${row.levelId}::uuid, ${row.name}::text, ${row.kind}::text, ${json(row.boundary)}::jsonb, ${json(row.bimRef)}::jsonb)`,
            ),
        );
        await sql`
          UPDATE core.zone AS z
             SET level_id = v.level_id, name = v.name, kind = v.kind, boundary = v.boundary, bim_ref = v.bim_ref,
                 retired_at = NULL
            FROM (VALUES ${values}) AS v (id, level_id, name, kind, boundary, bim_ref)
           WHERE z.id = v.id`.execute(trx);
      }
      for (let i = 0; i < plan.retires.length; i += INSERT_CHUNK) {
        await trx
          .updateTable('core.zone')
          .set({ retired_at: at })
          .where('id', 'in', plan.retires.slice(i, i + INSERT_CHUNK))
          .where('retired_at', 'is', null)
          .execute();
      }
      return plan.inserts.length + plan.updates.length + plan.retires.length;
    });
  }

  /**
   * THE RETIRE NET (Q538): retires every live zone of a model whose level, building, model or project is retired.
   * The model sync (P2-50) retires a model, its building and its levels and never touches zones, so the zones are
   * retired here, from the state, at every run. One transaction, no outside call (`RETIRE_NET`): for each reason,
   * the retired parents that still have a live zone, then, only when there are some, their live zones.
   */
  retireOrphans(at: Date): Promise<number> {
    return this.tx(async (trx) => {
      let retired = 0;
      for (const part of RETIRE_NET) {
        const parents = (await part.find.execute(trx)).rows.map((r) => r.id);
        if (parents.length === 0) continue;
        retired += Number((await part.retire(parents, at).execute(trx)).numAffectedRows ?? 0);
      }
      return retired;
    });
  }
}

/** `core.zone.source_system` as a constant of the statement, so the partial index `zone_bim_model_idx` applies. */
const BIM = sql.lit(ZONE_SOURCE_SYSTEM);

/** Keys asked in one read of `storedZonesByKeyQuery`: few enough that the planner keeps to the unique key. */
export const ZONE_KEY_LOOKUP_CHUNK = 100;

const STORED_ZONE_COLUMNS = [
  'id',
  'project_id',
  'external_id',
  'level_id',
  'name',
  'kind',
  'boundary',
  'bim_ref',
  'retired_at',
] as const;

/** The zones of one model in its project, live or retired, by `zone_bim_model_idx`. On its own for EXPLAIN. */
export function storedZonesOfModelQuery(db: Kysely<DB>, model: { id: string; projectId: string }) {
  return db
    .selectFrom('core.zone')
    .select(STORED_ZONE_COLUMNS)
    .where('source_system', '=', BIM)
    .where('project_id', '=', model.projectId)
    .where(sql<string>`bim_ref ->> 'modelId'`, '=', model.id);
}

/** The zones stored under some keys, in any project, by the unique key. On its own for EXPLAIN. */
export function storedZonesByKeyQuery(db: Kysely<DB>, externalIds: readonly string[]) {
  return (
    db
      .selectFrom('core.zone')
      .select(STORED_ZONE_COLUMNS)
      .where('source_system', '=', BIM)
      // One array parameter.
      .where('external_id', '=', sql<string>`ANY(${sql.val([...externalIds])}::text[])`)
  );
}

/**
 * One reason of the retire net: `find` lists the retired parents (levels, models, projects) that still have a live
 * zone of the model, and `retire` retires the live zones of the parents found.
 *
 * `find` runs at every run, and is usually empty: the retired parents are few, and each is probed with EXISTS by
 * an index (`zone_live_level_idx`, `zone_bim_model_idx`, `zone_live_project_level_idx`), so it never reads every
 * zone, however many there are (a test holds it with EXPLAIN on 100,000 zones). `retire` runs only when a parent
 * was retired since the last run, with the parents' ids as one array; when that is a whole project, reading the
 * table may be the cheaper plan, once.
 */
export interface RetireNetPart {
  readonly reason: 'level' | 'model' | 'project';
  readonly find: RawBuilder<{ id: string }>;
  retire(parentIds: readonly string[], at: Date): RawBuilder<unknown>;
}

const LIVE_ZONE = sql`z.source_system = ${BIM} AND z.retired_at IS NULL`;

export const RETIRE_NET: readonly RetireNetPart[] = [
  {
    // A retired level, or a level of a retired building.
    reason: 'level',
    find: sql<{ id: string }>`
      SELECT l.id FROM core.level AS l JOIN core.building AS b ON b.id = l.building_id
       WHERE (l.retired_at IS NOT NULL OR b.retired_at IS NOT NULL)
         AND EXISTS (SELECT 1 FROM core.zone AS z WHERE z.level_id = l.id AND ${LIVE_ZONE})`,
    retire: (ids, at) => sql`
      UPDATE core.zone AS z SET retired_at = ${at}
       WHERE z.level_id = ANY(${sql.val([...ids])}::uuid[]) AND ${LIVE_ZONE}`,
  },
  {
    // A retired model, whose building and levels may still be live.
    reason: 'model',
    find: sql<{ id: string }>`
      SELECT m.id::text AS id FROM bim.model AS m
       WHERE m.retired_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM core.zone AS z WHERE (z.bim_ref ->> 'modelId') = m.id::text AND ${LIVE_ZONE})`,
    retire: (ids, at) => sql`
      UPDATE core.zone AS z SET retired_at = ${at}
       WHERE (z.bim_ref ->> 'modelId') = ANY(${sql.val([...ids])}::text[]) AND ${LIVE_ZONE}`,
  },
  {
    // A retired project.
    reason: 'project',
    find: sql<{ id: string }>`
      SELECT p.id FROM core.project AS p
       WHERE p.retired_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM core.zone AS z WHERE z.project_id = p.id AND ${LIVE_ZONE})`,
    retire: (ids, at) => sql`
      UPDATE core.zone AS z SET retired_at = ${at}
       WHERE z.project_id = ANY(${sql.val([...ids])}::uuid[]) AND ${LIVE_ZONE}`,
  },
];

/**
 * For a writer that retires levels and wants their zones retired in the SAME transaction. Nothing requires it:
 * the zones step retires them from the state at its next run (`retireOrphans`, Q538). Returns the zones retired.
 */
export async function retireZonesOfLevels(
  trx: Transaction<DB>,
  levelIds: readonly string[],
  at: Date,
): Promise<number> {
  if (levelIds.length === 0) return 0;
  const result = await trx
    .updateTable('core.zone')
    .set({ retired_at: at })
    .where('source_system', '=', ZONE_SOURCE_SYSTEM)
    .where('retired_at', 'is', null)
    .where('level_id', 'in', [...levelIds])
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/** The stored counts of a `done` mark: known reasons with a whole count of 1 or more only; anything else is left out. */
function notShownCountsOf(value: unknown): ZoneNotShownCounts | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const counts: ZoneNotShownCounts = {};
  for (const reason of ZONE_NOT_SHOWN_REASONS) {
    const count = (value as Record<string, unknown>)[reason];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 1)
      counts[reason] = count;
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}
