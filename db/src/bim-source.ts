import type { Insertable, Updateable } from 'kysely';
import type {
  BimFloorPlan,
  BimSourceItem,
  BimSourceLevel,
  BimSourceProject,
  BimSourceVersion,
  BimSourceView,
} from './types.js';

/**
 * What the worker may write to the source catalogue (schema `bim`, migration 0032; docs/06 section 3 item 24). ADR
 * 0026: the catalogue is a read copy that the worker fills from the model source. The API reads four of the six
 * tables and writes none, so there is no API write type. The column grants and the triggers
 * `source_catalogue_guard` and `floor_plan_guard` refuse anything else at run time (42501); these types make a wrong
 * insert or update fail at compile time first. They follow the grants column by column (`db/test/bim-source.test.ts`
 * checks the grants, `db/test/bim-source-types.test.ts` these types).
 *
 * Nobody deletes: a row is retired. The key of a row (source system, external id, the project or file it belongs to,
 * the kind of an item) never changes, and the worker never chooses `first_seen_at`, `created_at` or `updated_at`.
 */

/** A project the source lists. `hub_name` and `region` are as reported, null when the source sends none. */
export type BimSourceProjectWorkerInsert = Pick<
  Insertable<BimSourceProject>,
  'id' | 'source_system' | 'external_id' | 'hub_external_id' | 'hub_name' | 'name' | 'region' | 'job_number'
>;
/**
 * What the source can change, the link to a Nexus project (by a key of the source, never by a similar name), the walk
 * bookkeeping (`last_walk_at` and `last_walk_complete` are set together; `walk_started_at` and `last_walk_attempt_at`
 * belong to a walk that takes more than one run), the miss count and `retired_at`.
 */
export type BimSourceProjectWorkerUpdate = Pick<
  Updateable<BimSourceProject>,
  | 'hub_external_id'
  | 'hub_name'
  | 'name'
  | 'region'
  | 'project_id'
  | 'walk_requested_at'
  | 'last_walk_at'
  | 'last_walk_complete'
  | 'walk_started_at'
  | 'last_walk_attempt_at'
  | 'walk_failed_runs'
  | 'missed_reads'
  | 'retired_at'
  | 'job_number'
  | 'job_number_misses'
>;

/** A folder or a file. A folder has no `file_type` and no `latest_version_no`. A new item is never tracked. */
export type BimSourceItemWorkerInsert = Pick<
  Insertable<BimSourceItem>,
  'id' | 'source_project_id' | 'external_id' | 'parent_id' | 'name' | 'path' | 'file_type' | 'latest_version_no'
> & {
  kind: 'folder' | 'file';
};
/**
 * A move changes `parent_id` and `path`. `tracked` is set by the worker's own rule (files only). `walk_seen_at` and
 * `walk_listed_at` are the marks of a walk that takes more than one run.
 */
export type BimSourceItemWorkerUpdate = Pick<
  Updateable<BimSourceItem>,
  | 'parent_id'
  | 'name'
  | 'path'
  | 'file_type'
  | 'latest_version_no'
  | 'tracked'
  | 'walk_seen_at'
  | 'walk_listed_at'
  | 'missed_reads'
  | 'retired_at'
  | 'model_sync_failed_at'
>;

/** A version of a file. `has_derivative` and `derivative_state` are read from the source, never requested. */
export type BimSourceVersionWorkerInsert = Pick<
  Insertable<BimSourceVersion>,
  | 'id'
  | 'source_item_id'
  | 'external_id'
  | 'version_no'
  | 'source_created_at'
  | 'size_bytes'
  | 'authoring_version'
  | 'has_derivative'
  | 'derivative_state'
>;
export type BimSourceVersionWorkerUpdate = Pick<
  Updateable<BimSourceVersion>,
  | 'version_no'
  | 'source_created_at'
  | 'size_bytes'
  | 'authoring_version'
  | 'has_derivative'
  | 'derivative_state'
  | 'missed_reads'
  | 'retired_at'
  | 'detail_read_at'
  | 'detail_tried_at'
>;

/**
 * P2-OSS (migration 0041, ADR 0027): what the model-translate step writes of a version, the bookkeeping of the
 * conversion order of a Forge bucket file. Fixed words only (`translate_result`); the source's own status word as text.
 */
export type BimSourceVersionTranslateUpdate = Pick<
  Updateable<BimSourceVersion>,
  'translate_requested_at' | 'translate_checked_at' | 'translate_source_state' | 'translate_tries'
> & {
  translate_result?: 'ordered' | 'unconfirmed' | 'refused' | 'waiting' | 'ready' | 'failed' | null;
};

/** A sheet or a view. `kind` is null when the source does not say which: it is never guessed from a name. */
export type BimSourceViewWorkerInsert = Pick<
  Insertable<BimSourceView>,
  'id' | 'source_item_id' | 'external_id' | 'name' | 'first_seen_version_id' | 'last_seen_version_id'
> & {
  kind?: 'sheet' | 'view' | null;
  dimension: '2d' | '3d';
};
export type BimSourceViewWorkerUpdate = Pick<Updateable<BimSourceView>, 'name' | 'last_seen_version_id' | 'retired_at'> & {
  kind?: 'sheet' | 'view' | null;
  dimension?: '2d' | '3d';
};

/**
 * A level of a model file. `elevation` and `height` are exactly as the source reports them and `elevation_unit` is
 * the unit the source states: null when it states none, never a guess and never a converted value.
 */
export type BimSourceLevelWorkerInsert = Pick<
  Insertable<BimSourceLevel>,
  | 'id'
  | 'source_item_id'
  | 'level_guid'
  | 'name'
  | 'elevation'
  | 'elevation_unit'
  | 'height'
  | 'building_story'
  | 'first_seen_version_id'
  | 'last_seen_version_id'
  | 'plan_view_id'
>;
export type BimSourceLevelWorkerUpdate = Pick<
  Updateable<BimSourceLevel>,
  | 'level_guid'
  | 'name'
  | 'elevation'
  | 'elevation_unit'
  | 'height'
  | 'building_story'
  | 'last_seen_version_id'
  | 'retired_at'
  | 'plan_view_id'
>;

/**
 * A floor plan link: a level and the 2D view that is its plan. One live link per level. A link is inserted and
 * retired, never changed: to change a level's plan, retire the link and insert the new one in one transaction.
 */
export type BimFloorPlanWorkerInsert = Pick<
  Insertable<BimFloorPlan>,
  'id' | 'project_id' | 'level_id' | 'source_view_id' | 'source_item_id'
>;
export type BimFloorPlanWorkerUpdate = Pick<Updateable<BimFloorPlan>, 'retired_at'>;
