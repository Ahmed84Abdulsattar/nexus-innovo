import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  ELEVATION_M_MAX,
  ELEVATION_SOURCES,
  MODEL_LEVEL_GUID_MAX,
  MODULE_FEATURE_FLAGS,
  type Building,
  type ElevationSource,
  type Level,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { projectModuleIsOpen } from '../../common/db/project-gate.js';
import { CURRENT_VERSION_DELIVERIES, CURRENT_VERSION_STATUS } from '../bim/current-version.js';
import { buildingShapeOf } from './building-shape.js';
import { levelPlanOf, PLAN_LINK_READER, type PlanLinkReader } from './level-plan.js';
import { OncePerInterval } from '../../common/logging/once-per-interval.js';

export const BUILDINGS_REPOSITORY = Symbol('BUILDINGS_REPOSITORY');

/**
 * Reads of `core.building` and `core.level` for the site layout (P2-09; `05` section 7.2). The rows are a read copy
 * that the worker fills from the Autodesk model (ADR 0026); the API only reads them. Every query goes through
 * withProjectScope (CLAUDE.md rule 6). Retired rows are never returned.
 */
export interface BuildingsRepository {
  /**
   * The live buildings of a project, by name then id, each with its live levels in `sort_order`, then id.
   * null when the project does not exist, is retired or is out of the caller's scope, or the site layout module
   * is off (the feature flag `project.bim`).
   */
  buildings(access: AccessContext, projectId: string): Promise<Building[] | null>;
}

/** The bounds of a PostgreSQL `int`, which the contract gives `arcgisLevelValue` (`format: int32`). */
const INT4_MAX = 2_147_483_647;

/** A stored numeric as a number, or null. PostgreSQL's numeric can hold NaN: that is "not known", so null. */
function num(value: string | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

const isElevationSource = (value: string | null): value is ElevationSource =>
  (ELEVATION_SOURCES as readonly (string | null)[]).includes(value);

/**
 * `elevationM` and `elevationSource` of a level, null together. The column has no bound of its own, so an elevation
 * outside the contract's range (100 km above or below zero) is answered as "not known": one bad row must not fail
 * the whole list, and such a value is never a real floor. The same for a stored NaN, which the column also takes.
 */
function elevationOf(
  stored: string | null,
  source: string | null,
): Pick<Level, 'elevationM' | 'elevationSource'> {
  const elevationM = num(stored);
  if (
    elevationM === null ||
    !Number.isFinite(elevationM) ||
    Math.abs(elevationM) > ELEVATION_M_MAX ||
    !isElevationSource(source)
  ) {
    return { elevationM: null, elevationSource: null };
  }
  return { elevationM, elevationSource: source };
}

/**
 * `core.level.model_level_guid` as stored (P2-50b, Q616). The column takes up to 500 characters and the contract 100
 * (`MODEL_LEVEL_GUID_MAX`): a longer one is answered as "not known" (null) and logged, never cut, because a cut guid
 * would name another level or none.
 */
function modelLevelGuidOf(stored: string | null): string | null {
  return stored !== null && stored.length >= 1 && stored.length <= MODEL_LEVEL_GUID_MAX
    ? stored
    : null;
}

/** `bim_ref.arcgisLevelValue` when it is a whole number that fits the contract (a scene layer level, route A1). */
function arcgisLevelValueOf(stored: string | null): number | null {
  if (stored === null) return null;
  const value = Number(stored);
  return Number.isInteger(value) && Math.abs(value) <= INT4_MAX ? value : null;
}

@Injectable()
export class PostgresBuildingsRepository implements BuildingsRepository {
  private readonly logger = new Logger(PostgresBuildingsRepository.name);
  /** The warn line below is written at most once per building per hour in this process (common/logging/once-per-interval.ts). */
  private readonly shapeWarnings = new OncePerInterval();

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PLAN_LINK_READER) private readonly planLinks: PlanLinkReader,
  ) {}

  async buildings(access: AccessContext, projectId: string): Promise<Building[] | null> {
    if (
      !(await projectModuleIsOpen(this.db, access, projectId, MODULE_FEATURE_FLAGS.site_layout))
    ) {
      return null;
    }
    // One query for the buildings and one for all their levels, whatever their number (never one per building).
    // The gate above and these reads are separate statements with no shared snapshot: a sync that commits between
    // them can give a level whose building is not in the list (it is then left out below) or a building without
    // its newest levels. The next read is whole again, and the ETag differs, so nothing stale is kept.
    const [buildingRows, levelRows, links] = await Promise.all([
      this.buildingRows(access, projectId),
      this.levelRows(access, projectId),
      this.planLinks.plansOfProject(access, projectId),
    ]);

    const levelsOf = new Map<string, typeof levelRows>();
    for (const row of levelRows) {
      const list = levelsOf.get(row.building_id);
      if (list) list.push(row);
      else levelsOf.set(row.building_id, [row]);
    }

    return buildingRows.map((b): Building => {
      // A building has a model only when that model has a current version: the one the models list shows and
      // that a viewer can open.
      const currentVersionId = b.version_id;
      const rows = levelsOf.get(b.id) ?? [];
      // What the answer says about each level is also what the slices are worked out from: an elevation the
      // answer gives as "not known" gives no slice.
      const stored = rows.map((l) => ({
        ...elevationOf(l.elevation_m, l.elevation_source),
        heightM: num(l.height_m),
      }));
      // The shape columns as stored, and the slices worked out from the stored levels (P2-48a).
      const { shape, slices, refused } = buildingShapeOf(b, stored);
      // The safety nets (P2-48a review, N3): a stored value that the answer could not give as stored. One line
      // per building, with the names of the columns and never a value, and at most once an hour: the list is
      // polled by many users, and one bad row must not flood the log.
      const notAsStored: string[] = [...refused];
      if (rows.some((l, i) => l.elevation_m !== null && stored[i]!.elevationM === null)) {
        notAsStored.push('level.elevation_m');
      }
      if (rows.some((l, i) => l.height_m !== null && stored[i]!.heightM === null)) {
        notAsStored.push('level.height_m');
      }
      if (
        rows.some(
          (l) => l.model_level_guid !== null && modelLevelGuidOf(l.model_level_guid) === null,
        )
      ) {
        notAsStored.push('level.model_level_guid');
      }
      if (notAsStored.length > 0 && this.shapeWarnings.allow(b.id)) {
        this.logger.warn(
          `Building ${b.id}: stored values not answered as stored (${notAsStored.join(', ')})`,
        );
      }
      const levels = rows.map((l, index): Level => {
        const known = stored[index]!;
        const slice = slices[index]!;
        return {
          id: l.id,
          name: l.name,
          elevationM: known.elevationM,
          elevationSource: known.elevationSource,
          heightM: known.heightM,
          sortOrder: l.sort_order,
          // As the worker stored it from the model (P2-50); null for a level that did not come from a model. Never
          // a guess from the name.
          modelLevelGuid: modelLevelGuidOf(l.model_level_guid),
          ...levelPlanOf(currentVersionId, l.id, links),
          arcgisLevelValue: arcgisLevelValueOf(l.arcgis_level_value),
          slice: slice.slice,
          sliceMissing: slice.sliceMissing,
        };
      });
      return {
        id: b.id,
        name: b.name,
        modelId: currentVersionId === null ? null : b.model_id,
        shape,
        levels,
      };
    });
  }

  /**
   * The live buildings of the project, each with its model and that model's current version when it has one.
   * At most one row per building: a building belongs to one model (`model_building_uq`) and a model has one
   * current version (`model_version_current_uq`).
   */
  private buildingRows(access: AccessContext, projectId: string) {
    return withProjectScope(
      this.db
        .selectFrom('core.building as b')
        .leftJoin('bim.model as m', (join) =>
          join
            .onRef('m.building_id', '=', 'b.id')
            .onRef('m.project_id', '=', 'b.project_id')
            .on('m.retired_at', 'is', null),
        )
        .leftJoin('bim.model_version as v', (join) =>
          join
            .onRef('v.model_id', '=', 'm.id')
            .on('v.status', '=', CURRENT_VERSION_STATUS)
            .on('v.delivery', 'in', CURRENT_VERSION_DELIVERIES),
        )
        .where('b.project_id', '=', projectId)
        .where('b.retired_at', 'is', null),
      access,
      'b.project_id',
    )
      .select([
        'b.id',
        'b.name',
        'm.id as model_id',
        'v.id as version_id',
        // The shape, as the worker stored it (P2-48a). The API reads these columns and writes none of them.
        'b.footprint',
        'b.footprint_source',
        'b.footprint_kind',
        'b.footprint_missing_reason',
        'b.base_elevation_m',
        'b.height_m',
        'b.shape_updated_at',
        'b.shape_source_version_id',
      ])
      .orderBy('b.name')
      .orderBy('b.id')
      .execute();
  }

  /** Every live level of every live building of the project, in the order of the answer. */
  private levelRows(access: AccessContext, projectId: string) {
    return withProjectScope(
      this.db
        .selectFrom('core.level as l')
        .innerJoin('core.building as b', 'b.id', 'l.building_id')
        .where('b.project_id', '=', projectId)
        .where('b.retired_at', 'is', null)
        .where('l.retired_at', 'is', null),
      access,
      'b.project_id',
    )
      .select([
        'l.id',
        'l.building_id',
        'l.name',
        'l.elevation_m',
        'l.elevation_source',
        'l.height_m',
        'l.sort_order',
        'l.model_level_guid',
        sql<
          string | null
        >`CASE WHEN jsonb_typeof(l.bim_ref -> 'arcgisLevelValue') = 'number' THEN l.bim_ref ->> 'arcgisLevelValue' END`.as(
          'arcgis_level_value',
        ),
      ])
      .orderBy('l.sort_order')
      .orderBy('l.id')
      .execute();
  }
}
