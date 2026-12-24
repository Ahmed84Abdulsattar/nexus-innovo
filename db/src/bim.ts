import type { Insertable, Updateable } from 'kysely';
import type { BimElementLink, BimFile, BimModel, BimModelVersion } from './types.js';

/**
 * What each service may write to the model registry (schema `bim`, migration 0028; docs/06 section 3 item 22). The
 * column grants and the triggers `model_version_guard` and `file_guard` refuse anything else at run time (42501);
 * these types make a wrong insert or update fail at compile time first. They follow the grants column by column
 * (`db/test/bim.test.ts` checks the grants, `db/test/bim-types.test.ts` these types).
 *
 * Nobody deletes: a model, a version and an element link are retired.
 */

/** A model. Never `created_at` or `updated_at` (no backdating); `kind` and the project never change. */
export type BimModelApiInsert = Pick<Insertable<BimModel>, 'id' | 'project_id' | 'building_id' | 'name' | 'created_by'> & {
  kind: 'building' | 'site';
};
export type BimModelApiUpdate = Pick<Updateable<BimModel>, 'building_id' | 'name' | 'current_version_id' | 'retired_at' | 'retired_by'>;

/** A new version is always a draft: there is no `status` here. What the admin declared never changes afterwards. */
export type BimModelVersionApiInsert = Pick<
  Insertable<BimModelVersion>,
  'id' | 'model_id' | 'project_id' | 'version_no' | 'provider_ref' | 'georeference' | 'manifest' | 'note' | 'created_by'
> & {
  delivery: 'arcgis_scene_layer' | 'blob_glb' | 'none';
};
/**
 * The API's steps of the state diagram (05 section 10.1): submit a draft, publish a `ready` or `superseded` version,
 * supersede, and retire (a `ready`, `published`, `superseded` or `failed` version). Never `checking`, `ready` or
 * `failed`: those are the check job's. Never `expired`: the worker's maintenance job expires a draft.
 */
export type BimModelVersionApiUpdate = Pick<
  Updateable<BimModelVersion>,
  'submitted_at' | 'published_by' | 'published_at' | 'retired_by' | 'retired_at'
> & {
  status?: 'submitted' | 'published' | 'superseded' | 'retired';
};
/** The check job: the claim, the result and the report, for a version it is checking. And the maintenance job: draft to expired. */
export type BimModelVersionWorkerUpdate = Pick<
  Updateable<BimModelVersion>,
  'check_report' | 'check_claimed_at' | 'check_attempts' | 'checked_at'
> & {
  status?: 'checking' | 'ready' | 'failed' | 'submitted' | 'expired';
};

/** A file row starts `pending`: there is no `state` here. Only while its version is a draft. */
export type BimFileApiInsert = Pick<
  Insertable<BimFile>,
  | 'id'
  | 'model_version_id'
  | 'project_id'
  | 'relative_path'
  | 'level_ref'
  | 'content_type'
  | 'size_bytes'
  | 'sha256'
  | 'blob_container'
  | 'blob_path'
> & {
  role: 'model_3d';
};
export type BimFileApiUpdate = Pick<Updateable<BimFile>, 'blob_container' | 'blob_path' | 'uploaded_at'> & {
  state?: 'uploaded';
};
/** Only while the version is `checking`, and only for a file that is `uploaded`. */
export type BimFileWorkerUpdate = Pick<Updateable<BimFile>, 'reject_reason' | 'blob_container' | 'blob_path'> & {
  state?: 'clean' | 'rejected';
};

export type BimElementLinkApiInsert = Pick<
  Insertable<BimElementLink>,
  | 'id'
  | 'model_id'
  | 'project_id'
  | 'element_key'
  | 'category'
  | 'level_id'
  | 'zone_id'
  | 'asset_id'
  | 'first_version_id'
  | 'last_seen_version_id'
  | 'created_by'
> & {
  key_kind: 'revit_unique_id' | 'ifc_guid' | 'source_element_id';
};
export type BimElementLinkApiUpdate = Pick<
  Updateable<BimElementLink>,
  'category' | 'level_id' | 'zone_id' | 'asset_id' | 'last_seen_version_id' | 'retired_at'
>;
