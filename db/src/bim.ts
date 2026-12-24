import type { Insertable, Updateable } from 'kysely';
import type { BimModel, BimModelVersion, CoreBuilding, CoreLevel, CoreZone } from './types.js';

/**
 * What the worker may write to the model registry (schema `bim`, migration 0028) and to the spatial tables
 * (migration 0027); docs/06 section 3 items 21 and 22. ADR 0026: these are read copies that the worker fills from the
 * model. The API has SELECT only, so there is no API write type. The column grants and the trigger
 * `model_version_guard` refuse anything else at run time (42501); these types make a wrong insert or update fail at
 * compile time first. They follow the grants column by column (`db/test/bim.test.ts` and
 * `db/test/spatial-phase2.test.ts` check the grants, `db/test/bim-types.test.ts` these types).
 *
 * Nobody deletes: a model, a version and a zone are retired.
 */

/** A model. Never `created_at` or `updated_at` (no backdating); `kind`, the project and the source key never change. */
export type BimModelWorkerInsert = Pick<
  Insertable<BimModel>,
  'id' | 'project_id' | 'building_id' | 'name' | 'source_system' | 'external_id'
> & {
  kind: 'building' | 'site';
};
export type BimModelWorkerUpdate = Pick<Updateable<BimModel>, 'building_id' | 'name' | 'current_version_id' | 'retired_at'>;

/** A new version is always `syncing`: there is no `status` here. What was read from the source never changes afterwards. */
export type BimModelVersionWorkerInsert = Pick<
  Insertable<BimModelVersion>,
  'id' | 'model_id' | 'project_id' | 'version_no' | 'source_version_id' | 'provider_ref'
> & {
  delivery: 'arcgis_scene_layer' | 'blob_glb' | 'none';
};
/**
 * The steps of the sync: `syncing` to `ready`, `failed` or `retired`; `failed` back to `syncing` or to `retired`;
 * `ready` to `superseded` or `retired`; `superseded` to `retired`. The trigger checks the step itself.
 */
export type BimModelVersionWorkerUpdate = Pick<Updateable<BimModelVersion>, 'failure_reason' | 'ready_at' | 'retired_at'> & {
  status?: 'syncing' | 'ready' | 'failed' | 'superseded' | 'retired';
};

/** The shape of a building, read from the model. Never its name, its project or its identity. */
export type BuildingShapeWorkerUpdate = Pick<
  Updateable<CoreBuilding>,
  'footprint' | 'footprint_missing_reason' | 'base_elevation_m' | 'height_m' | 'shape_updated_at' | 'shape_source_version_id'
> & {
  footprint_source?: 'model' | null;
  footprint_kind?: 'outline' | 'bounding_box' | null;
};

/** A level's elevation, with its source in the same statement (both set or both null), and its height. */
export type LevelShapeWorkerUpdate = Pick<Updateable<CoreLevel>, 'elevation_m' | 'height_m'> & {
  elevation_source?: 'model' | null;
};

/** A zone read from the model's rooms and areas. Never `created_at` or `updated_at`. */
export type ZoneWorkerInsert = Pick<
  Insertable<CoreZone>,
  'id' | 'project_id' | 'level_id' | 'name' | 'kind' | 'boundary' | 'bim_ref' | 'source_system' | 'external_id'
>;
export type ZoneWorkerUpdate = Pick<Updateable<CoreZone>, 'level_id' | 'name' | 'kind' | 'boundary' | 'bim_ref' | 'retired_at'>;
