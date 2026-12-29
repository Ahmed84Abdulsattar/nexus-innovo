import type { SourceModelProjectRef } from '@nexus/connectors-core';
import type { Database, DB, ZoneWorkerInsert, ZoneWorkerUpdate } from '@nexus/db';
import { sql, type Transaction } from 'kysely';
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

/** Which version of each model was read last: `bim.model.id` to the source's version id. */
export type ZoneSyncCursor = Record<string, string>;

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

  /** Stored data, not trusted input: anything that is not text to text is dropped. */
  async loadCursor(): Promise<ZoneSyncCursor> {
    const row = await this.tx((trx) =>
      trx
        .selectFrom('integration.cursor')
        .select('value')
        .where('source_system', '=', this.sourceSystem)
        .where('job', '=', BIM_ZONE_SYNC_JOB)
        .executeTakeFirst(),
    );
    const value: unknown = row?.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
    const done = (value as { done?: unknown }).done;
    if (typeof done !== 'object' || done === null || Array.isArray(done)) return {};
    const cursor: ZoneSyncCursor = {};
    for (const [modelId, versionId] of Object.entries(done)) {
      if (typeof versionId === 'string') cursor[modelId] = versionId;
    }
    return cursor;
  }

  async saveCursor(cursor: ZoneSyncCursor, at: Date): Promise<void> {
    const value = JSON.stringify({ done: cursor });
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

  /** The live levels of a building that carry the level's id inside the model. */
  async levelsByGuid(buildingId: string): Promise<Map<string, string>> {
    const rows = await this.tx((trx) =>
      trx
        .selectFrom('core.level')
        .select(['id', 'model_level_guid'])
        .where('building_id', '=', buildingId)
        .where('retired_at', 'is', null)
        .where('model_level_guid', 'is not', null)
        .execute(),
    );
    return new Map(rows.map((r) => [r.model_level_guid as string, r.id]));
  }

  /**
   * The zones a plan needs: every zone of the model in its project, live or retired, and every zone stored under
   * one of the read keys (the unique key is over all projects).
   */
  async storedZones(
    model: { id: string; projectId: string },
    externalIds: readonly string[],
  ): Promise<StoredZone[]> {
    const rows = await this.tx((trx) =>
      trx
        .selectFrom('core.zone')
        .select([
          'id',
          'project_id',
          'external_id',
          'level_id',
          'name',
          'kind',
          'boundary',
          'bim_ref',
          'retired_at',
        ])
        .where('source_system', '=', ZONE_SOURCE_SYSTEM)
        .where((eb) =>
          eb.or([
            eb.and([
              eb('project_id', '=', model.projectId),
              eb(sql<string>`bim_ref ->> 'modelId'`, '=', model.id),
            ]),
            ...(externalIds.length > 0 ? [eb('external_id', 'in', [...externalIds])] : []),
          ]),
        )
        .execute(),
    );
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
      for (const row of plan.updates) {
        const set: ZoneWorkerUpdate = {
          level_id: row.levelId,
          name: row.name,
          kind: row.kind,
          boundary: json(row.boundary),
          bim_ref: json(row.bimRef),
          retired_at: null,
        };
        await trx.updateTable('core.zone').set(set).where('id', '=', row.id).execute();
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
   * Retires every live zone of a model whose level or building is retired (Q538). The model sync retires a
   * level's zones in the level's own transaction (`retireZonesOfLevels`); this is the net below it, one statement.
   */
  async retireOrphans(at: Date): Promise<number> {
    const result = await this.tx((trx) =>
      trx
        .updateTable('core.zone as z')
        .set({ retired_at: at })
        .where('z.source_system', '=', ZONE_SOURCE_SYSTEM)
        .where('z.retired_at', 'is', null)
        .where('z.level_id', 'is not', null)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('core.level as l')
              .innerJoin('core.building as b', 'b.id', 'l.building_id')
              .select(sql<number>`1`.as('one'))
              .whereRef('l.id', '=', 'z.level_id')
              .where((or) =>
                or.or([or('l.retired_at', 'is not', null), or('b.retired_at', 'is not', null)]),
              ),
          ),
        )
        .executeTakeFirst(),
    );
    return Number(result.numUpdatedRows);
  }
}

/**
 * For the writer that retires a level (the model sync, P2-50): call it in the SAME transaction, with the levels
 * it retires, so a live zone never points to a retired level (Q538). Returns the zones retired.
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
