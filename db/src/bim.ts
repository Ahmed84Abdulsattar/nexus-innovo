import type { Insertable, Updateable } from 'kysely';
import type { BimModel, BimModelVersion, CoreBuilding, CoreLevel, CoreZone } from './types.js';

/**
 * What the worker may write to the model registry (schema `bim`, migrations 0029 and 0031) and to the spatial tables
 * (migration 0028); docs/06 section 3 items 21 and 22. ADR 0026: these are read copies that the worker fills from the
 * model. The API has SELECT only on all of them, so there is no API write type. The column grants and the triggers
 * `model_guard`, `model_version_guard` and `spatial_source_guard` refuse anything else at run time (42501); these
 * types make a wrong insert or update fail at
 * compile time first. They follow the grants column by column (`db/test/bim.test.ts` and
 * `db/test/spatial-phase2.test.ts` check the grants, `db/test/bim-types.test.ts` these types).
 *
 * Nobody deletes: a model, a version and a zone are retired.
 */

/**
 * A model. Never `created_at` or `updated_at` (no backdating); `kind`, the project and the source key never change.
 * The source key is required. `building_id` is a building of the model (source system `bim`) of the same project.
 * There is no pointer to the current version: it is the model's one `ready` version.
 */
export type BimModelWorkerInsert = Pick<
  Insertable<BimModel>,
  'id' | 'project_id' | 'building_id' | 'name' | 'source_system' | 'external_id'
> & {
  kind: 'building' | 'site';
};
export type BimModelWorkerUpdate = Pick<Updateable<BimModel>, 'building_id' | 'name' | 'retired_at'>;

/**
 * `provider_ref` of a version: where Autodesk keeps the viewable (`apsProviderRefSchema` of @nexus/shared, and the
 * CHECK `model_version_provider_ref_chk` of migration 0031). Never a token.
 */
export interface BimProviderRef {
  urn: string;
  region: string;
}

/**
 * A new version is always `syncing`: there is no `status` here. What was read from the source never changes
 * afterwards. The delivery is the Autodesk viewer, and `provider_ref` is required: pass it as JSON text
 * (`JSON.stringify` of a `BimProviderRef`), as the pg driver wants a jsonb value.
 */
export type BimModelVersionWorkerInsert = Pick<
  Insertable<BimModelVersion>,
  'id' | 'model_id' | 'project_id' | 'version_no' | 'source_version_id'
> & {
  delivery: 'aps_viewable';
  provider_ref: string;
};
/**
 * The JSON text of a `provider_ref`, with exactly its two keys. It checks nothing: the worker parses what the source
 * gave with `apsProviderRefSchema` of @nexus/shared FIRST, and passes only a parsed value here. (`@nexus/db` does not
 * depend on `@nexus/shared`, so the check cannot live in this file; the CHECK of the table is the last line.)
 */
export const bimProviderRefJson = (ref: BimProviderRef): string =>
  JSON.stringify({ urn: ref.urn, region: ref.region });
/**
 * The steps of the sync: `syncing` to `ready`, `failed` or `retired`; `failed` back to `syncing` or to `retired`;
 * `ready` to `superseded` or `retired`; `superseded` to `ready` (the newest version is gone from the source) or
 * `retired`. The trigger checks the step itself. `retired_at` is set exactly when the status is `retired`. Only a
 * `failed` version has a `failure_reason` (it stays when that version is retired): clear it on `failed` to `syncing`.
 */
export type BimModelVersionWorkerUpdate = Pick<Updateable<BimModelVersion>, 'failure_reason' | 'ready_at' | 'retired_at'> & {
  status?: 'syncing' | 'ready' | 'failed' | 'superseded' | 'retired';
};

/**
 * A building and a level of a model (the model sync upserts them and retires the ones that are gone). The trigger
 * `spatial_source_guard` lets the worker write only rows whose source system is `bim`, so the source key is required.
 */
export type BuildingWorkerInsert = Pick<Insertable<CoreBuilding>, 'id' | 'project_id' | 'name' | 'code' | 'bim_ref'> & {
  source_system: 'bim';
  external_id: string;
};
export type BuildingWorkerUpdate = Pick<Updateable<CoreBuilding>, 'name' | 'bim_ref' | 'retired_at'>;
export type LevelWorkerInsert = Pick<
  Insertable<CoreLevel>,
  'id' | 'building_id' | 'name' | 'elevation_m' | 'sort_order' | 'bim_ref' | 'height_m'
> & {
  source_system: 'bim';
  external_id: string;
  elevation_source?: 'model' | null;
};
export type LevelWorkerUpdate = Pick<Updateable<CoreLevel>, 'name' | 'sort_order' | 'bim_ref' | 'retired_at'> & LevelShapeWorkerUpdate;

/**
 * The shape of a building, read from the model. Never its project or its identity. No outline and no
 * `footprint_missing_reason` means "not read yet": the API says so, nothing stores it. The 64 KB limit of `footprint`
 * is measured on the jsonb text form PostgreSQL stores: simplify the outline until it fits, never fail on the size.
 */
export type BuildingShapeWorkerUpdate = Pick<
  Updateable<CoreBuilding>,
  'footprint' | 'base_elevation_m' | 'height_m' | 'shape_updated_at' | 'shape_source_version_id'
> & {
  footprint_missing_reason?:
    | 'no_georeference'
    | 'outline_not_readable'
    | 'geometry_invalid'
    | 'too_far_from_project'
    | 'no_project_point'
    | null;
  footprint_source?: 'model' | null;
  footprint_kind?: 'outline' | 'bounding_box' | null;
};

/** A level's elevation, with its source in the same statement (both set or both null), and its height. */
export type LevelShapeWorkerUpdate = Pick<Updateable<CoreLevel>, 'elevation_m' | 'height_m'> & {
  elevation_source?: 'model' | null;
};

/** A zone read from the model's rooms and areas. Never `created_at` or `updated_at`. The source key is required. */
export type ZoneWorkerInsert = Pick<Insertable<CoreZone>, 'id' | 'project_id' | 'level_id' | 'name' | 'kind' | 'boundary' | 'bim_ref'> & {
  source_system: 'bim';
  external_id: string;
};
export type ZoneWorkerUpdate = Pick<Updateable<CoreZone>, 'level_id' | 'name' | 'kind' | 'boundary' | 'bim_ref' | 'retired_at'>;
