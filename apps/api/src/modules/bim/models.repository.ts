import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  MODEL_DELIVERIES,
  MODEL_KINDS,
  MODULE_FEATURE_FLAGS,
  type Model,
  type ModelDelivery,
  type ModelKind,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { projectModuleIsOpen } from '../../common/db/project-gate.js';
import { CURRENT_VERSION_DELIVERIES, CURRENT_VERSION_STATUS } from './current-version.js';

export const MODELS_REPOSITORY = Symbol('MODELS_REPOSITORY');

/**
 * Reads of the model registry (`bim.model`, `bim.model_version`; P2-09, `05` section 8.6). The worker syncs the
 * rows from Autodesk Forma (ADR 0026); the API only reads them. Every query goes through withProjectScope
 * (CLAUDE.md rule 6). No person is named: the tables hold none.
 */
export interface ModelsRepository {
  /**
   * The live models of a project that have a current version, by name then id.
   * null when the project does not exist, is retired or is out of the caller's scope, or the site layout module
   * is off (the feature flag `project.bim`).
   */
  models(access: AccessContext, projectId: string): Promise<Model[] | null>;

  /**
   * What model access needs of one model (P2-38): its current `aps_viewable` version, where Autodesk keeps the
   * viewable, and the token timeout setting.
   * null when the project does not exist, is retired or is out of the caller's scope, the module is off, or the
   * model is not a live model of THAT project with a current version. The caller answers 404 for all of them.
   */
  accessTarget(
    access: AccessContext,
    projectId: string,
    modelId: string,
  ): Promise<ModelAccessTarget | null>;
}

export interface ModelAccessTarget {
  versionId: string;
  /** `bim.model_version.source_version_id`: the file version's id as Autodesk lists it. */
  sourceVersionId: string;
  /** `provider_ref` as stored (jsonb). The caller checks its form. */
  providerRef: unknown;
  /** The stored `bim.autodesk_token_timeout_ms` (jsonb as parsed JSON), or undefined when there is no row. */
  tokenTimeoutSetting: unknown;
}

/** The delivery kind model access is built for (ADR 0025). `arcgis_scene_layer` is not built (ADR 0026). */
const ACCESS_DELIVERY = 'aps_viewable';
/** Deploy-only (migration 0031_bim_delivery). */
const TOKEN_TIMEOUT_SETTING = 'bim.autodesk_token_timeout_ms';

const isKind = (value: string): value is ModelKind =>
  (MODEL_KINDS as readonly string[]).includes(value);
const isDelivery = (value: string): value is ModelDelivery =>
  (MODEL_DELIVERIES as readonly string[]).includes(value);

@Injectable()
export class PostgresModelsRepository implements ModelsRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  async models(access: AccessContext, projectId: string): Promise<Model[] | null> {
    if (
      !(await projectModuleIsOpen(this.db, access, projectId, MODULE_FEATURE_FLAGS.site_layout))
    ) {
      return null;
    }
    // One query: a model has at most one current version (model_version_current_uq) and at most one building.
    const rows = await withProjectScope(
      this.db
        .selectFrom('bim.model as m')
        .innerJoin('bim.model_version as v', (join) =>
          join
            .onRef('v.model_id', '=', 'm.id')
            .on('v.status', '=', CURRENT_VERSION_STATUS)
            .on('v.delivery', 'in', CURRENT_VERSION_DELIVERIES),
        )
        .leftJoin('core.building as b', (join) =>
          join.onRef('b.id', '=', 'm.building_id').on('b.retired_at', 'is', null),
        )
        .where('m.project_id', '=', projectId)
        .where('m.retired_at', 'is', null),
      access,
      'm.project_id',
    )
      .select([
        'm.id',
        'm.name',
        'm.kind',
        'b.id as building_id',
        'v.id as version_id',
        'v.version_no',
        'v.delivery',
        'v.ready_at',
        sql<number>`(SELECT count(*)::int FROM core.level l WHERE l.building_id = b.id AND l.retired_at IS NULL)`.as(
          'level_count',
        ),
      ])
      .orderBy('m.name')
      .orderBy('m.id')
      .execute();

    return rows.flatMap((r): Model[] => this.modelOf(r));
  }

  async accessTarget(
    access: AccessContext,
    projectId: string,
    modelId: string,
  ): Promise<ModelAccessTarget | null> {
    if (
      !(await projectModuleIsOpen(this.db, access, projectId, MODULE_FEATURE_FLAGS.site_layout))
    ) {
      return null;
    }
    // One query. The model must be a live model of the project in the path (never only "a model the caller may
    // see"), and its current version must be one the Autodesk viewer opens.
    const row = await withProjectScope(
      this.db
        .selectFrom('bim.model as m')
        .innerJoin('bim.model_version as v', (join) =>
          join
            .onRef('v.model_id', '=', 'm.id')
            .onRef('v.project_id', '=', 'm.project_id')
            .on('v.status', '=', CURRENT_VERSION_STATUS)
            .on('v.delivery', '=', ACCESS_DELIVERY),
        )
        .where('m.id', '=', modelId)
        .where('m.project_id', '=', projectId)
        .where('m.retired_at', 'is', null),
      access,
      'm.project_id',
    )
      .select((eb) => [
        'v.id as version_id',
        'v.source_version_id',
        'v.provider_ref',
        eb
          .selectFrom('core.setting as s')
          .select('s.value')
          .where('s.key', '=', TOKEN_TIMEOUT_SETTING)
          .as('token_timeout'),
        // Tells "no row" (undefined for the parser: the fallback, silently) from a stored JSON null.
        eb
          .exists(
            eb
              .selectFrom('core.setting as s')
              .select('s.key')
              .where('s.key', '=', TOKEN_TIMEOUT_SETTING),
          )
          .as('token_timeout_set'),
      ])
      .executeTakeFirst();
    if (!row) return null;
    return {
      versionId: row.version_id,
      sourceVersionId: row.source_version_id,
      providerRef: row.provider_ref,
      tokenTimeoutSetting: row.token_timeout_set ? (row.token_timeout as unknown) : undefined,
    };
  }

  private modelOf(r: {
    id: string;
    name: string;
    kind: string;
    building_id: string | null;
    version_id: string;
    version_no: number;
    delivery: string;
    ready_at: Date | null;
    level_count: number;
  }): Model[] {
    // The database CHECKs keep both to these lists, and a ready version always has its time
    // (model_version_ready_chk); a row that still disagrees is left out, not answered as a 500.
    if (!isKind(r.kind) || !isDelivery(r.delivery) || r.ready_at === null) return [];
    return [
      {
        id: r.id,
        name: r.name,
        kind: r.kind,
        // The model's building while that building is live; a site model has none.
        buildingId: r.building_id,
        // The counts are known only through the model's own live building. Without one (a site model, or a
        // building that is retired) they are not known, and the contract lets them be left out: never a 0 that
        // would read as "this model has no building" (Q536).
        ...(r.building_id === null ? {} : { buildingCount: 1, levelCount: r.level_count }),
        currentVersion: {
          id: r.version_id,
          versionNo: r.version_no,
          delivery: r.delivery,
          currentSince: r.ready_at.toISOString(),
          // The registry has no georeference column yet: the worker has read none (the contract's "not read
          // yet"). The task that stores it (P2-48b, P2-50) reads it here.
          georeference: null,
        },
      },
    ];
  }
}
