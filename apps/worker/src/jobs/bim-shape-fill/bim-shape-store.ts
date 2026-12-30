import type { SourceModelProjectRef } from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import { SYNC_NOT_SHOWN_REASONS, type SyncNotShownReason } from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { shortTx } from '../../db/tx.js';
import type { ShapeLevel, ShapeUnit, StoredFootprintReason } from './bim-shape-plan.js';

/**
 * The database side of the shape fill (P2-48b). Role `nexus_worker`: it writes the shape columns of `core.building`
 * rows of the model (`source_system = 'bim'`) with the column grants of migration 0028, and nothing else but its own
 * cursor. Every write is a short transaction with a lock and a statement timeout (`shortTx`). Nothing is deleted.
 */

export const BIM_SHAPE_FILL_JOB = 'bim-shape-fill';
/** `core.building.source_system` of a building of a model (P2-50). */
const BIM = 'bim';

/** A model with its current version and its building, as the shape fill needs it. */
export interface ShapeModel {
  modelId: string;
  projectId: string;
  buildingId: string;
  /** The building's name (the file's, cut to 300 by P2-50): the `name` of a `notShown[]` line. */
  buildingName: string;
  /** `bim.model_version.id` of the current version: `shape_source_version_id` of what is written. */
  versionId: string;
  /** The source's id of the current version (`bim.model_version.source_version_id`): what the reader is asked. */
  sourceVersionId: string;
  project: SourceModelProjectRef;
  projectPoint?: { longitude: number; latitude: number };
  /** `core.project.boundary` as stored (any JSON), or null. */
  projectBoundary: unknown;
  /**
   * The stored shape: is there an outline, the stored reason, the version it came from, and whether that version is
   * retired (the source took it away; Q685 as changed by the P2-48b review, L3).
   */
  stored: {
    hasFootprint: boolean;
    reason: StoredFootprintReason | null;
    versionId: string | null;
    versionRetired: boolean;
  };
}

export interface ShapeModels {
  models: ShapeModel[];
  /** Live models with a current version and no live building yet: no shape, counted once per run. */
  noBuilding: number;
  /**
   * Models whose stored levels are not those of the version shown yet (P2-50 review M1, `levels_pending_newer_
   * version`): the shape waits, so a height is never worked out from one version's box and another's levels.
   */
  levelsPending: ShapeModel[];
}

/** One read whose result is written (or kept): the source's version id and the hash of its inputs. */
export interface ShapeFillDone {
  v: string;
  h: string;
}

/** A read of a version that gave nothing to write (it failed, the source could not answer, the write failed). */
export interface ShapeFillTried {
  v: string;
  at: string;
}

/**
 * What the shape fill remembers, by `bim.model.id` (`integration.cursor`, job `bim-shape-fill`):
 * - `done`: the read whose result is in the building row. The same version with the same inputs is not read again.
 * - `tried`: the version of the last read that gave nothing to write, and when. Not read again before
 *   `SHAPE_RETRY_MS`; a new version is read at once.
 * - `why`: why the model's current outline is not on the map, from its last read (`notShown[]`). Absent: it is,
 *   or nothing was read yet.
 */
export interface ShapeFillCursor {
  done: Record<string, ShapeFillDone>;
  tried: Record<string, ShapeFillTried>;
  why: Record<string, SyncNotShownReason>;
}

const STORED_REASONS: readonly string[] = [
  'no_georeference',
  'outline_not_readable',
  'geometry_invalid',
  'too_far_from_project',
  'no_project_point',
] satisfies StoredFootprintReason[];

interface ModelRow {
  model_id: string;
  project_id: string;
  building_id: string | null;
  building_name: string | null;
  version_id: string;
  source_version_id: string;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
  latitude: string | null;
  longitude: string | null;
  boundary: unknown;
  has_footprint: boolean | null;
  footprint_missing_reason: string | null;
  shape_source_version_id: string | null;
  stored_version_retired: boolean;
  levels_shown: boolean;
}

export class BimShapeStore {
  constructor(
    private readonly db: Database,
    private readonly sourceSystem: string,
    private readonly signal?: AbortSignal,
  ) {}

  private tx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return shortTx(this.db, this.signal, fn);
  }

  /**
   * Every live model of this source with a current (`ready`) version, in a live project, through live catalogue
   * rows (the keys of P2-50, as `BimZoneStore.currentModels`), with its live building and its stored shape.
   *
   * THE LEVELS OF THE VERSION SHOWN (P2-50 review M1): P2-50 writes `core.level` only when the current version is
   * the newest live source version of the file and the catalogue has read it to the end. The same test is made here
   * (`levels_shown`, newest by `version_no DESC, external_id COLLATE "C" DESC`, as P2-50 orders them); a model that
   * fails it waits, so its height is never worked out from one version's box and another version's levels.
   */
  async currentModels(): Promise<ShapeModels> {
    const rows = await this.tx(
      async (trx) =>
        (
          await sql<ModelRow>`
          SELECT m.id AS model_id, m.project_id, b.id AS building_id, b.name AS building_name,
                 v.id AS version_id, v.source_version_id,
                 sp.external_id AS project_external_id, sp.hub_external_id, sp.region,
                 pr.latitude::text AS latitude, pr.longitude::text AS longitude, pr.boundary,
                 b.footprint IS NOT NULL AS has_footprint, b.footprint_missing_reason,
                 b.shape_source_version_id,
                 EXISTS (SELECT 1 FROM bim.model_version AS sv
                          WHERE sv.id = b.shape_source_version_id
                            AND (sv.status = 'retired' OR sv.retired_at IS NOT NULL)) AS stored_version_retired,
                 coalesce(newest.external_id = v.source_version_id AND newest.read, false) AS levels_shown
            FROM bim.model AS m
            JOIN bim.model_version AS v ON v.model_id = m.id AND v.status = 'ready'
            JOIN bim.source_project AS sp
              ON sp.project_id = m.project_id AND sp.source_system = m.source_system AND sp.retired_at IS NULL
            JOIN bim.source_item AS si
              ON si.source_project_id = sp.id AND si.external_id = m.external_id AND si.retired_at IS NULL
            JOIN core.project AS pr ON pr.id = m.project_id
            LEFT JOIN core.building AS b
              ON b.id = m.building_id AND b.retired_at IS NULL AND b.source_system = ${BIM}
            LEFT JOIN LATERAL (
                   SELECT sv.external_id, sv.detail_read_at IS NOT NULL AS read
                     FROM bim.source_version AS sv
                    WHERE sv.source_item_id = si.id AND sv.retired_at IS NULL
                    ORDER BY sv.version_no DESC, sv.external_id COLLATE "C" DESC
                    LIMIT 1) AS newest ON true
           WHERE m.source_system = ${this.sourceSystem}
             AND m.retired_at IS NULL
             AND pr.retired_at IS NULL
           ORDER BY m.id`.execute(trx)
        ).rows,
    );
    const result: ShapeModels = { models: [], noBuilding: 0, levelsPending: [] };
    for (const r of rows) {
      if (r.building_id === null) {
        result.noBuilding += 1;
        continue;
      }
      const longitude = r.longitude === null ? Number.NaN : Number(r.longitude);
      const latitude = r.latitude === null ? Number.NaN : Number(r.latitude);
      const reason = r.footprint_missing_reason;
      const model: ShapeModel = {
        modelId: r.model_id,
        projectId: r.project_id,
        buildingId: r.building_id,
        buildingName: r.building_name ?? '',
        versionId: r.version_id,
        sourceVersionId: r.source_version_id,
        project: {
          externalId: r.project_external_id,
          hubExternalId: r.hub_external_id,
          ...(r.region !== null ? { region: r.region } : {}),
        },
        ...(Number.isFinite(longitude) && Number.isFinite(latitude)
          ? { projectPoint: { longitude, latitude } }
          : {}),
        projectBoundary: r.boundary ?? null,
        stored: {
          hasFootprint: r.has_footprint === true,
          reason:
            reason !== null && STORED_REASONS.includes(reason)
              ? (reason as StoredFootprintReason)
              : null,
          versionId: r.shape_source_version_id,
          versionRetired: r.stored_version_retired === true,
        },
      };
      if (r.levels_shown) result.models.push(model);
      else result.levelsPending.push(model);
    }
    return result;
  }

  /** The live levels of the given buildings, with what the height needs. One statement for the whole run. */
  async levelsOfBuildings(buildingIds: readonly string[]): Promise<Map<string, ShapeLevel[]>> {
    const byBuilding = new Map<string, ShapeLevel[]>();
    if (buildingIds.length === 0) return byBuilding;
    const rows = await this.tx(
      async (trx) =>
        (
          await sql<{
            id: string;
            building_id: string;
            sort_order: number;
            elevation_m: string | null;
            height_m: string | null;
          }>`
          SELECT id, building_id, sort_order, elevation_m::text AS elevation_m, height_m::text AS height_m
            FROM core.level
           WHERE building_id = ANY(${sql.val([...buildingIds])}::uuid[]) AND retired_at IS NULL`.execute(
            trx,
          )
        ).rows,
    );
    const metres = (value: string | null): number | null => {
      if (value === null) return null;
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    };
    for (const r of rows) {
      const levels = byBuilding.get(r.building_id) ?? [];
      levels.push({
        id: r.id,
        sortOrder: r.sort_order,
        elevationM: metres(r.elevation_m),
        heightM: metres(r.height_m),
      });
      byBuilding.set(r.building_id, levels);
    }
    return byBuilding;
  }

  /**
   * THE UNIT, IN ONE STATEMENT: the outline or its reason, the kind, the source, the height, the version and the
   * time, together (migration 0037 holds them together). Only on the live building of the model (the model live and
   * still linked to that building, review L2), only while the version is still the model's current one, and only
   * when something differs from what is stored (jsonb compares by value), so the same read twice writes nothing and
   * `shape_updated_at` is the time of the last real change.
   * `base_elevation_m` is never written. Returns the rows written (0 or 1).
   */
  async writeUnit(model: ShapeModel, unit: ShapeUnit, at: Date): Promise<number> {
    const footprint = unit.footprint === null ? null : JSON.stringify(unit.footprint);
    const source = unit.footprint === null ? null : 'model';
    const height = unit.heightM === null ? null : unit.heightM.toFixed(2);
    return this.tx(async (trx) => {
      const result = await sql`
        UPDATE core.building AS b
           SET footprint = ${footprint}::jsonb,
               footprint_source = ${source}::text,
               footprint_kind = ${unit.kind}::text,
               footprint_missing_reason = ${unit.reason}::text,
               height_m = ${height}::numeric,
               shape_updated_at = ${at}::timestamptz,
               shape_source_version_id = ${unit.versionId}::uuid
         WHERE b.id = ${model.buildingId}::uuid
           AND b.retired_at IS NULL
           AND b.source_system = ${BIM}
           AND EXISTS (SELECT 1 FROM bim.model AS m
                        WHERE m.id = ${model.modelId}::uuid AND m.building_id = b.id AND m.retired_at IS NULL)
           AND EXISTS (SELECT 1 FROM bim.model_version AS mv
                        WHERE mv.id = ${unit.versionId}::uuid AND mv.model_id = ${model.modelId}::uuid
                          AND mv.status = 'ready')
           AND (b.footprint IS DISTINCT FROM ${footprint}::jsonb
                OR b.footprint_source IS DISTINCT FROM ${source}::text
                OR b.footprint_kind IS DISTINCT FROM ${unit.kind}::text
                OR b.footprint_missing_reason IS DISTINCT FROM ${unit.reason}::text
                OR b.height_m IS DISTINCT FROM ${height}::numeric
                OR b.shape_source_version_id IS DISTINCT FROM ${unit.versionId}::uuid)`.execute(
        trx,
      );
      return Number(result.numAffectedRows ?? 0);
    });
  }

  /** Stored data, not trusted input: anything that is not of the expected shape is dropped (and read again). */
  async loadCursor(): Promise<ShapeFillCursor> {
    const row = await this.tx((trx) =>
      trx
        .selectFrom('integration.cursor')
        .select('value')
        .where('source_system', '=', this.sourceSystem)
        .where('job', '=', BIM_SHAPE_FILL_JOB)
        .executeTakeFirst(),
    );
    const cursor: ShapeFillCursor = { done: {}, tried: {}, why: {} };
    const value: unknown = row?.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return cursor;
    const isRecord = (part: unknown): part is Record<string, unknown> =>
      typeof part === 'object' && part !== null && !Array.isArray(part);
    const stored = value as { done?: unknown; tried?: unknown; why?: unknown };
    for (const [modelId, mark] of Object.entries(isRecord(stored.done) ? stored.done : {})) {
      if (isRecord(mark) && typeof mark['v'] === 'string' && typeof mark['h'] === 'string') {
        cursor.done[modelId] = { v: mark['v'], h: mark['h'] };
      }
    }
    for (const [modelId, mark] of Object.entries(isRecord(stored.tried) ? stored.tried : {})) {
      if (
        isRecord(mark) &&
        typeof mark['v'] === 'string' &&
        typeof mark['at'] === 'string' &&
        Number.isFinite(Date.parse(mark['at']))
      ) {
        cursor.tried[modelId] = { v: mark['v'], at: mark['at'] };
      }
    }
    for (const [modelId, reason] of Object.entries(isRecord(stored.why) ? stored.why : {})) {
      if ((SYNC_NOT_SHOWN_REASONS as readonly unknown[]).includes(reason)) {
        cursor.why[modelId] = reason as SyncNotShownReason;
      }
    }
    return cursor;
  }

  async saveCursor(cursor: ShapeFillCursor, at: Date): Promise<void> {
    const value = JSON.stringify(cursor);
    await this.tx((trx) =>
      trx
        .insertInto('integration.cursor')
        .values({
          source_system: this.sourceSystem,
          job: BIM_SHAPE_FILL_JOB,
          value,
          updated_at: at,
        })
        .onConflict((oc) =>
          oc.columns(['source_system', 'job']).doUpdateSet({ value, updated_at: at }),
        )
        .execute(),
    );
  }
}
