import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { hasNoControlCharacters, safeLabel, safeText } from '../safe-text.js';
import { ELEVATION_M_MAX } from './spatial.js';
import {
  INT4_MAX,
  boundedText,
  count,
  digits,
  httpsUrl,
  int4,
  lowerUuid,
  orNull,
  webUrl,
} from './phase2-common.js';

/**
 * Phase 2 `bim` contract (05-architecture.md sections 7.2, 8.6 and 8.6a, ADR 0018, openapi-phase2.yaml tag `bim`):
 * the model registry, model delivery, floor plans and the source catalogue. Request schemas are strict; answer
 * schemas drop a key they do not name.
 *
 * The checks the contract answers with a `code` (`model_manifest_invalid`, `model_delivery_not_allowed`,
 * `plan_item_not_pdf`, ...) are the API's own and are not made here: these schemas hold the shape only.
 *
 * Open object, on purpose: `checkReport` of a version is a `looseObject` (the worker's report; its shape is fixed in
 * P2-08). Names of people (`createdByName`, `publishedByName`) are on admin answers only.
 */

// ---- The contract enums ----

/** `bim.model.kind`. */
export const MODEL_KINDS = ['building', 'site'] as const;
export const modelKindSchema = z.enum(MODEL_KINDS);
export type ModelKind = z.infer<typeof modelKindSchema>;

/**
 * Where the 3D part of a version lives (`bim.model_version.delivery`). `aps_viewable` = streamed from Autodesk in
 * the Autodesk viewer (route D, ADR 0025): the only kind the worker makes (ADR 0026). `arcgis_scene_layer` (route
 * A1) and `blob_glb` (route B) are not built. `none` = no 3D part.
 */
export const MODEL_DELIVERIES = ['aps_viewable', 'arcgis_scene_layer', 'blob_glb', 'none'] as const;
export const modelDeliverySchema = z.enum(MODEL_DELIVERIES);
export type ModelDelivery = z.infer<typeof modelDeliverySchema>;

/** `bim.model_version.status` (05 section 10.1). */
export const MODEL_VERSION_STATUSES = [
  'draft',
  'submitted',
  'checking',
  'ready',
  'failed',
  'published',
  'superseded',
  'retired',
  'expired',
] as const;
export const modelVersionStatusSchema = z.enum(MODEL_VERSION_STATUSES);
export type ModelVersionStatus = z.infer<typeof modelVersionStatusSchema>;

/** `bim.file.role`. Source files (RVT, IFC, DWG) are never uploaded or served: their home is the source. */
export const MODEL_FILE_ROLES = ['model_3d'] as const;
export const modelFileRoleSchema = z.enum(MODEL_FILE_ROLES);
export type ModelFileRole = z.infer<typeof modelFileRoleSchema>;

/** `bim.file.state`. */
export const MODEL_FILE_STATES = ['pending', 'uploaded', 'clean', 'rejected'] as const;
export const modelFileStateSchema = z.enum(MODEL_FILE_STATES);
export type ModelFileState = z.infer<typeof modelFileStateSchema>;

/** The host of a scene layer. */
export const ARCGIS_HOSTS = ['online', 'enterprise'] as const;
export const arcgisHostSchema = z.enum(ARCGIS_HOSTS);
export type ArcgisHost = z.infer<typeof arcgisHostSchema>;

/** `bim.element_link.key_kind`. */
export const ELEMENT_KEY_KINDS = ['revit_unique_id', 'ifc_guid', 'source_element_id'] as const;
export const elementKeyKindSchema = z.enum(ELEMENT_KEY_KINDS);
export type ElementKeyKind = z.infer<typeof elementKeyKindSchema>;

/** `bim.floor_plan.format`. A floor plan is a PDF shown in a drawing panel (05 decision A-6). */
export const FLOOR_PLAN_FORMATS = ['pdf'] as const;
export const floorPlanFormatSchema = z.enum(FLOOR_PLAN_FORMATS);
export type FloorPlanFormat = z.infer<typeof floorPlanFormatSchema>;

/** `bim.floor_plan.state`. Written by the worker. */
export const FLOOR_PLAN_STATES = ['pending', 'ready', 'rejected'] as const;
export const floorPlanStateSchema = z.enum(FLOOR_PLAN_STATES);
export type FloorPlanState = z.infer<typeof floorPlanStateSchema>;

/**
 * Why one file of a model version was rejected (`bim.file.reject_reason`): the one fixed list the worker writes
 * and the API returns (Q373). Never file content.
 */
export const MODEL_REJECT_REASONS = ['bad_glb_header', 'too_large', 'hash_mismatch'] as const;
export const modelRejectReasonSchema = z.enum(MODEL_REJECT_REASONS);
export type ModelRejectReason = z.infer<typeof modelRejectReasonSchema>;

/**
 * Why a drawing was rejected (`bim.floor_plan.reject_reason`, 05 section 8.6). `fetch_failed` = it could not be
 * fetched from the source.
 */
export const FLOOR_PLAN_REJECT_REASONS = [
  'too_large',
  'not_pdf',
  'page_missing',
  'fetch_failed',
] as const;
export const floorPlanRejectReasonSchema = z.enum(FLOOR_PLAN_REJECT_REASONS);
export type FloorPlanRejectReason = z.infer<typeof floorPlanRejectReasonSchema>;

/** `bim.source_item.kind`. */
export const BIM_SOURCE_ITEM_KINDS = ['folder', 'file'] as const;
export const bimSourceItemKindSchema = z.enum(BIM_SOURCE_ITEM_KINDS);
export type BimSourceItemKind = z.infer<typeof bimSourceItemKindSchema>;

// ---- Limits written in the contract ----

export const MODEL_NAME_MAX = 120;
export const MODEL_NOTE_MAX = 500;
export const MODEL_LEVEL_NAME_MAX = 60;
export const MODEL_RELATIVE_PATH_MAX = 300;
export const MODEL_CONTENT_TYPE_MAX = 100;
/** Most levels, and most files, one manifest may declare. */
export const MODEL_MANIFEST_MAX_LEVELS = 200;
export const MODEL_MANIFEST_MAX_FILES = 200;
/** Block numbers of a file upload run from 0 to this; a file has at most one more block than it. */
export const MODEL_FILE_MAX_BLOCK_NO = 49_999;
/**
 * The largest size one file of a manifest may declare: the default of `bim.max_version_bytes` (2 GiB, 05 section
 * 8.6), since no file can be larger than its version. The settings `bim.max_file_bytes` and `bim.max_version_bytes`
 * set the real limits and the API checks them (422 `model_manifest_invalid`); raise this with them.
 */
export const MODEL_FILE_SIZE_BYTES_MAX = 2_147_483_648;
export const FLOOR_PLAN_TITLE_MAX = 160;
export const FLOOR_PLAN_SORT_ORDER_MAX = 100_000;
/** Most element keys one element-links request may ask for, and the longest `keys` value. */
export const ELEMENT_LINK_KEYS_MAX = 50;
export const ELEMENT_LINK_KEYS_QUERY_MAX = 4000;

// ---- Small shared pieces ----

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * The path of a file inside a model version, for example `levels/L02.glb`: letters, digits, `-`, `_`, `.` and `/`
 * only, no empty segment and no `.` or `..` segment (05 section 8.6, `bim.file.relative_path`).
 */
export const modelRelativePathSchema = z
  .string()
  .min(1)
  .max(MODEL_RELATIVE_PATH_MAX)
  .regex(/^[A-Za-z0-9_\-./]+$/)
  .refine((path) => path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'), {
    message: 'Must be a relative path with no empty, "." or ".." segment.',
  });

/** The largest scale factor of a model. A bound, not a meaning. */
export const MODEL_SCALE_MAX = 1_000_000;
export const VERTICAL_DATUM_MAX = 60;

const georeferenceShape = {
  headingDeg: z.number().min(0).lt(360),
  scale: z.number().gt(0).max(MODEL_SCALE_MAX),
  /** As the BIM team stated it. For the record only. */
  statedCrsEpsg: orNull(z.number().int().min(1).max(INT4_MAX)).optional(),
};
const anchorShape = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  heightM: z.number().min(-ELEVATION_M_MAX).max(ELEVATION_M_MAX),
};

/** Where a GLB model sits. A scene layer carries its own position, so its version has null here. */
export const georeferenceSchema = z.object({
  anchor: z.object(anchorShape),
  ...georeferenceShape,
  statedVerticalDatum: orNull(z.string().max(VERTICAL_DATUM_MAX)).optional(),
});
export type Georeference = z.infer<typeof georeferenceSchema>;

/** The same, as an admin sends it: an unknown key is refused. */
export const georeferenceInputSchema = z.strictObject({
  anchor: z.strictObject(anchorShape),
  ...georeferenceShape,
  statedVerticalDatum: orNull(safeText(VERTICAL_DATUM_MAX)).optional(),
});

// ---- Path parameters ----

export const projectModelParamsSchema = z.object({ projectId: lowerUuid, modelId: lowerUuid });
export const projectModelVersionParamsSchema = projectModelParamsSchema.extend({
  versionId: lowerUuid,
});
export const projectModelFileParamsSchema = projectModelVersionParamsSchema.extend({
  fileId: lowerUuid,
});
export const projectModelFileBlockParamsSchema = projectModelFileParamsSchema.extend({
  blockNo: digits(0, MODEL_FILE_MAX_BLOCK_NO),
});
export const projectLevelParamsSchema = z.object({ projectId: lowerUuid, levelId: lowerUuid });
export const projectPlanParamsSchema = z.object({ projectId: lowerUuid, planId: lowerUuid });
export const projectBimSourceItemParamsSchema = z.object({
  projectId: lowerUuid,
  itemId: lowerUuid,
});
/** Path of GET /v1/model-content/{versionId}/{path}. */
export const modelContentParamsSchema = z.object({
  versionId: lowerUuid,
  path: modelRelativePathSchema,
});

// ---- GET /v1/projects/{projectId}/models ----

/** One GLB file of a published version. `levelId` null = the shell or the whole model. */
export const modelPartSchema = z.object({
  /** Add to `baseUrl` from the access answer. */
  path: z.string(),
  levelId: orNull(z.uuid()),
  sizeBytes: count,
});
export type ModelPart = z.infer<typeof modelPartSchema>;

/** A model with its published version. Only models that have one are listed. */
export const modelSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: modelKindSchema,
  buildingId: orNull(z.uuid()).optional(),
  buildingCount: count.optional(),
  levelCount: count.optional(),
  currentVersion: z.object({
    id: z.uuid(),
    versionNo: z.number().int().min(1).max(INT4_MAX),
    delivery: modelDeliverySchema,
    publishedAt: z.iso.datetime(),
    georeference: orNull(georeferenceSchema),
    /** Always empty: it held the GLB files of an uploaded version, which is not built (ADR 0026). */
    parts: z.array(modelPartSchema),
  }),
});
export type Model = z.infer<typeof modelSchema>;

export const modelListSchema = z.object({ items: z.array(modelSchema) });
export type ModelList = z.infer<typeof modelListSchema>;

// ---- POST /v1/projects/{projectId}/models/{modelId}/access ----

export const MODEL_URN_MAX = 2000;
export const MODEL_REGION_MAX = 20;

/**
 * The live answer (ADR 0025): the browser gives the URN and the short-lived token to the Autodesk viewer, which
 * streams the model from Autodesk. Never log the token, store it or put it in an address.
 */
export const modelAccessApsSchema = z.object({
  delivery: z.literal('aps_viewable'),
  versionId: z.uuid(),
  /** The viewable of the file version, as Autodesk names it. */
  urn: z.string().min(1).max(MODEL_URN_MAX),
  /** The Autodesk region of the hub, as the hub gives it. */
  region: z.string().min(1).max(MODEL_REGION_MAX),
  token: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type ModelAccessAps = z.infer<typeof modelAccessApsSchema>;

/** Not built (ADR 0026); waits for route A1. A short-lived ArcGIS token for `serviceUrl` only. Never log the token. */
export const modelAccessArcgisSchema = z.object({
  delivery: z.literal('arcgis_scene_layer'),
  versionId: z.uuid(),
  serviceUrl: webUrl,
  token: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type ModelAccessArcgis = z.infer<typeof modelAccessArcgisSchema>;

/** Not built (ADR 0026). A model ticket for GLB files, sent as `Authorization: Bearer`. Never log it. */
export const modelAccessBlobSchema = z.object({
  delivery: z.literal('blob_glb'),
  versionId: z.uuid(),
  baseUrl: webUrl,
  ticket: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type ModelAccessBlob = z.infer<typeof modelAccessBlobSchema>;

/** The answer depends on the version's `delivery`. A version with `delivery: none` is 409 `model_has_no_3d`. */
export const modelAccessSchema = z.discriminatedUnion('delivery', [
  modelAccessApsSchema,
  modelAccessArcgisSchema,
  modelAccessBlobSchema,
]);
export type ModelAccess = z.infer<typeof modelAccessSchema>;

// ---- GET /v1/projects/{projectId}/models/{modelId}/element-links ----

/** What one model element is linked to. A key with no link is left out of the answer. */
export const elementLinkSchema = z.object({
  elementKey: z.string(),
  keyKind: elementKeyKindSchema,
  /** As the model gives it. */
  category: orNull(boundedText).optional(),
  levelId: orNull(z.uuid()).optional(),
  zoneId: orNull(z.uuid()).optional(),
  assetId: orNull(z.uuid()).optional(),
});
export type ElementLink = z.infer<typeof elementLinkSchema>;

export const elementLinkListSchema = z.object({ items: z.array(elementLinkSchema) });
export type ElementLinkList = z.infer<typeof elementLinkListSchema>;

/**
 * Splits the `keys` query value (a comma list) into element keys. Returns null when the list is invalid: an empty
 * key, more than ELEMENT_LINK_KEYS_MAX keys, or a key given twice. Keys are taken as they are (no trimming).
 */
export function parseElementKeys(value: string): string[] | null {
  const keys = value.split(',');
  if (keys.length > ELEMENT_LINK_KEYS_MAX) return null;
  if (keys.some((key) => key === '')) return null;
  return new Set(keys).size === keys.length ? keys : null;
}

/** Query of the element-links route: `keys` = 1 to 50 element keys, comma separated. */
export const elementLinksQuerySchema = z.strictObject({
  keys: safeText(ELEMENT_LINK_KEYS_QUERY_MAX).refine((value) => parseElementKeys(value) !== null, {
    message: `Must be 1 to ${ELEMENT_LINK_KEYS_MAX} different element keys, comma separated.`,
  }),
});
export type ElementLinksQuery = z.infer<typeof elementLinksQuerySchema>;

// ---- The admin registry: models, versions, files ----

/** One declared GLB file of a version, with its upload state. `rejectReason` is one of MODEL_REJECT_REASONS. */
export const modelFileSchema = z.object({
  id: z.uuid(),
  role: modelFileRoleSchema,
  relativePath: z.string().max(MODEL_RELATIVE_PATH_MAX),
  levelRef: orNull(boundedText).optional(),
  contentType: z.string().optional(),
  sizeBytes: z.number().int().min(1),
  sha256: sha256Hex,
  state: modelFileStateSchema,
  rejectReason: orNull(modelRejectReasonSchema).optional(),
});
export type ModelFile = z.infer<typeof modelFileSchema>;

/** Body of POST /v1/admin/projects/{projectId}/models. */
export const adminModelCreateSchema = z.strictObject({
  name: safeLabel(MODEL_NAME_MAX),
  kind: modelKindSchema,
});
export type AdminModelCreate = z.infer<typeof adminModelCreateSchema>;

/**
 * Where a scene layer version is hosted (`bim.model_version.provider_ref`). `credentialRef` is the name of the
 * project's own ArcGIS credential in the secret store, one per project. Never a token or a secret.
 *
 * `serviceUrl` is checked for its form only: https, a named host (never localhost or an IP address), no user name
 * or password and a length limit (`httpsUrl`). Which hosts a scene
 * layer may live on is an allow-list the API keeps (task P2-21): the API sends the project's token there.
 */
export const modelArcgisRefSchema = z.strictObject({
  host: arcgisHostSchema,
  itemId: z.string().regex(/^[0-9a-f]{32}$/),
  serviceUrl: httpsUrl,
  credentialRef: z.string().regex(/^[a-z0-9-]{3,80}$/),
});
export type ModelArcgisRef = z.infer<typeof modelArcgisRefSchema>;

// A level name is kept exactly as it is given (never trimmed or renamed), so a file's `levelRef` can match it.
const levelName = z
  .string()
  .min(1)
  .max(MODEL_LEVEL_NAME_MAX)
  .refine(hasNoControlCharacters, { message: 'Must not contain control characters.' });

const manifestLevelSchema = z.strictObject({
  name: levelName,
  elevationM: orNull(z.number().min(-ELEVATION_M_MAX).max(ELEVATION_M_MAX)).optional(),
  sortOrder: int4,
  arcgisLevelValue: orNull(int4).optional(),
});

const manifestFileSchema = z.strictObject({
  role: modelFileRoleSchema,
  relativePath: modelRelativePathSchema,
  levelRef: levelName.optional(),
  sizeBytes: z.number().int().min(1).max(MODEL_FILE_SIZE_BYTES_MAX),
  sha256: sha256Hex,
  contentType: safeText(MODEL_CONTENT_TYPE_MAX),
});

/**
 * Body of POST …/models/{modelId}/versions: the manifest of a draft version. Only an admin creates a version.
 * `arcgis` is required when `delivery` is `arcgis_scene_layer`. `levels` is needed for a GLB version; for a scene
 * layer the check job reads them. `sourceVersionId` says which source version this one shows (optional).
 *
 * Not checked here (the API answers 422 `model_manifest_invalid` or `model_delivery_not_allowed`): a `levelRef` that
 * is not in `levels`, a path used twice, sizes over the limits, a file in a scene layer version, a `sourceVersionId`
 * of another project, a delivery the setting does not allow.
 */
export const modelVersionManifestSchema = z
  .strictObject({
    delivery: modelDeliverySchema,
    sourceVersionId: orNull(lowerUuid).optional(),
    arcgis: modelArcgisRefSchema.optional(),
    georeference: orNull(georeferenceInputSchema).optional(),
    levels: z.array(manifestLevelSchema).max(MODEL_MANIFEST_MAX_LEVELS).optional(),
    files: z.array(manifestFileSchema).max(MODEL_MANIFEST_MAX_FILES).optional(),
    note: safeText(MODEL_NOTE_MAX).optional(),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.delivery === 'arcgis_scene_layer' && manifest.arcgis === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['arcgis'],
        message: 'Required when delivery is arcgis_scene_layer.',
      });
    }
  });
export type ModelVersionManifest = z.infer<typeof modelVersionManifestSchema>;

/**
 * One version as an admin sees it. `checkReport` is written by the worker: counts, per-file results, warning codes
 * and, for a scene layer, the levels found. Never file content.
 */
export const adminModelVersionSchema = z.object({
  id: z.uuid(),
  modelId: z.uuid(),
  versionNo: z.number().int().min(1).max(INT4_MAX),
  status: modelVersionStatusSchema,
  delivery: modelDeliverySchema,
  georeference: orNull(georeferenceSchema).optional(),
  note: orNull(boundedText).optional(),
  files: z.array(modelFileSchema),
  sourceVersionId: orNull(z.uuid()).optional(),
  checkReport: orNull(z.looseObject({})).optional(),
  createdAt: z.iso.datetime(),
  createdByName: orNull(boundedText).optional(),
  submittedAt: orNull(z.iso.datetime()).optional(),
  checkedAt: orNull(z.iso.datetime()).optional(),
  publishedAt: orNull(z.iso.datetime()).optional(),
  publishedByName: orNull(boundedText).optional(),
  retiredAt: orNull(z.iso.datetime()).optional(),
});
export type AdminModelVersion = z.infer<typeof adminModelVersionSchema>;

/** A version of a file in the source, as the catalogue holds it. */
const sourceVersionRefSchema = z.object({
  id: z.uuid(),
  versionNo: int4,
  sourceCreatedAt: z.iso.datetime(),
});

/** One model with all its versions, retired ones included. */
export const adminModelSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: modelKindSchema,
  buildingId: orNull(z.uuid()).optional(),
  currentVersionId: orNull(z.uuid()),
  /** The tracked file of the source catalogue, if any. */
  sourceItemId: orNull(z.uuid()).optional(),
  /** Set when the source has a version newer than the one the published version shows. */
  newerSourceVersion: orNull(sourceVersionRefSchema.partial()).optional(),
  retiredAt: orNull(z.iso.datetime()).optional(),
  versions: z.array(adminModelVersionSchema),
});
export type AdminModel = z.infer<typeof adminModelSchema>;

export const adminModelListSchema = z.object({ items: z.array(adminModelSchema) });
export type AdminModelList = z.infer<typeof adminModelListSchema>;

/** Body of POST …/files/{fileId}/complete. */
export const modelFileCompleteSchema = z.strictObject({
  blockCount: z
    .number()
    .int()
    .min(1)
    .max(MODEL_FILE_MAX_BLOCK_NO + 1),
});
export type ModelFileComplete = z.infer<typeof modelFileCompleteSchema>;

/**
 * Body of POST …/versions/{versionId}/publish. `expectedCurrentVersionId` is the version the admin saw as live, null
 * when the model has none: a mismatch is 409 `model_version_changed`. `buildingName` only at the first publish of a
 * `building` model; the default is the model name.
 */
export const modelVersionPublishSchema = z.strictObject({
  expectedCurrentVersionId: orNull(lowerUuid),
  buildingName: safeLabel(MODEL_NAME_MAX).optional(),
});
export type ModelVersionPublish = z.infer<typeof modelVersionPublishSchema>;

/** Counts of what one upsert changed. */
export const upsertCountsSchema = z.object({
  created: count.optional(),
  changed: count.optional(),
  retired: count.optional(),
  restored: count.optional(),
});
export type UpsertCounts = z.infer<typeof upsertCountsSchema>;

/** The published version, with the counts of what the publish changed. */
export const modelVersionPublishedSchema = adminModelVersionSchema.extend({
  applied: z
    .object({ levels: upsertCountsSchema.optional(), elementLinksRetired: count.optional() })
    .optional(),
});
export type ModelVersionPublished = z.infer<typeof modelVersionPublishedSchema>;

// ---- Floor plans ----

/**
 * One drawing of a level, ready to show: a stored copy exists, so `planVersion` is at least 1. It goes in `?v=` so
 * the drawing can be cached for good.
 */
export const floorPlanSchema = z.object({
  id: z.uuid(),
  levelId: z.uuid(),
  /** As the source names the file, unless the admin typed one. */
  title: z.string(),
  format: floorPlanFormatSchema,
  pageNo: z.number().int().min(1).max(INT4_MAX),
  planVersion: z.number().int().min(1).max(INT4_MAX),
  sizeBytes: orNull(count).optional(),
  sourceName: z.string().optional(),
  /** When the source version was made. */
  sourceUpdatedAt: orNull(z.iso.datetime()).optional(),
});
export type FloorPlan = z.infer<typeof floorPlanSchema>;

export const floorPlanListSchema = z.object({ items: z.array(floorPlanSchema) });
export type FloorPlanList = z.infer<typeof floorPlanListSchema>;

/**
 * A drawing in any state, as an admin sees it. `rejectReason` is one of FLOOR_PLAN_REJECT_REASONS. `planVersion` is
 * 0 while nothing is stored yet (a `pending` or `rejected` drawing that never had a copy, 05 section 8.6).
 */
export const adminFloorPlanSchema = floorPlanSchema.extend({
  planVersion: z.number().int().min(0).max(INT4_MAX),
  state: floorPlanStateSchema,
  rejectReason: orNull(floorPlanRejectReasonSchema).optional(),
  sourceItemId: z.uuid(),
  sourcePath: z.string().optional(),
  sortOrder: int4.optional(),
  retiredAt: orNull(z.iso.datetime()).optional(),
});
export type AdminFloorPlan = z.infer<typeof adminFloorPlanSchema>;

export const adminFloorPlanListSchema = z.object({ items: z.array(adminFloorPlanSchema) });
export type AdminFloorPlanList = z.infer<typeof adminFloorPlanListSchema>;

/** Body of POST /v1/admin/projects/{projectId}/plans: give a drawing file of the catalogue to a level. */
export const floorPlanAssignSchema = z.strictObject({
  levelId: lowerUuid,
  sourceItemId: lowerUuid,
  title: safeLabel(FLOOR_PLAN_TITLE_MAX).optional(),
  pageNo: z.number().int().min(1).max(INT4_MAX).default(1),
  sortOrder: z.number().int().min(0).max(FLOOR_PLAN_SORT_ORDER_MAX).optional(),
});
export type FloorPlanAssign = z.infer<typeof floorPlanAssignSchema>;

/** Query of GET …/plans/{planId}/content: `v` is the `planVersion`. */
export const floorPlanContentQuerySchema = z.strictObject({
  v: digits(1, INT4_MAX).optional(),
});
export type FloorPlanContentQuery = z.infer<typeof floorPlanContentQuerySchema>;

// ---- The source catalogue (admin) ----

/** One project the connector can see in the source. Names are as the source reports them. */
export const bimSourceProjectSchema = z.object({
  id: z.uuid(),
  sourceSystem: z.string().max(100),
  sourceName: z.string(),
  hubName: z.string(),
  name: z.string(),
  region: orNull(boundedText).optional(),
  /** The Nexus project it is linked to. Null = seen, not linked. */
  projectId: orNull(z.uuid()),
  rootFolderId: orNull(z.uuid()).optional(),
  lastWalkAt: orNull(z.iso.datetime()).optional(),
  lastWalkComplete: orNull(z.boolean()).optional(),
  lastSeenAt: orNull(z.iso.datetime()).optional(),
  retiredAt: orNull(z.iso.datetime()).optional(),
});
export type BimSourceProject = z.infer<typeof bimSourceProjectSchema>;

export const bimSourceProjectPageSchema = pageSchema(bimSourceProjectSchema);
export type BimSourceProjectPage = z.infer<typeof bimSourceProjectPageSchema>;

/** Query of GET /v1/admin/bim-source/projects. `linked` = only linked, or only not linked, source projects. */
export const bimSourceProjectListQuerySchema = z.strictObject({
  ...cursorPageQuerySchema.shape,
  linked: z.enum(['true', 'false']).optional(),
  q: safeText(100).optional(),
});
export type BimSourceProjectListQuery = z.infer<typeof bimSourceProjectListQuerySchema>;

/** The source projects linked to one Nexus project, and the sync state. Empty when none is linked. */
export const projectBimSourceSchema = z.object({
  items: z.array(bimSourceProjectSchema),
  lastSyncAt: orNull(z.iso.datetime()).optional(),
  lastSyncOk: orNull(z.boolean()).optional(),
});
export type ProjectBimSource = z.infer<typeof projectBimSourceSchema>;

/**
 * Body of PUT /v1/admin/projects/{projectId}/bim-source. `linked: false` removes the link. `rootFolderId` limits
 * the walk to one folder and what is under it.
 */
export const bimSourceLinkSchema = z.strictObject({
  sourceProjectId: lowerUuid,
  linked: z.boolean().default(true),
  rootFolderId: orNull(lowerUuid).optional(),
});
export type BimSourceLink = z.infer<typeof bimSourceLinkSchema>;

/** One folder or file of the catalogue. Folders are shown as the BIM team keeps them. */
export const bimSourceItemSchema = z.object({
  id: z.uuid(),
  parentId: orNull(z.uuid()).optional(),
  kind: bimSourceItemKindSchema,
  name: z.string(),
  path: z.string(),
  /** The extension as reported. */
  fileType: orNull(boundedText).optional(),
  versionCount: orNull(count).optional(),
  latestVersion: orNull(
    sourceVersionRefSchema
      .extend({
        sizeBytes: orNull(count),
        authoringVersion: orNull(boundedText),
        /** Whether the source already holds a converted view of this version. Never requested by Nexus. */
        hasDerivative: orNull(z.boolean()),
      })
      .partial(),
  ).optional(),
  tracked: z.boolean(),
  modelId: orNull(z.uuid()).optional(),
  lastSeenAt: orNull(z.iso.datetime()).optional(),
  retiredAt: orNull(z.iso.datetime()).optional(),
});
export type BimSourceItem = z.infer<typeof bimSourceItemSchema>;

export const bimSourceItemPageSchema = pageSchema(bimSourceItemSchema);
export type BimSourceItemPage = z.infer<typeof bimSourceItemPageSchema>;

/** Query of GET …/bim-source/items: one folder level (`parentId`, left out = the top), or a search over names. */
export const bimSourceItemListQuerySchema = z.strictObject({
  ...cursorPageQuerySchema.shape,
  parentId: lowerUuid.optional(),
  q: safeText(100).optional(),
  tracked: z.enum(['true', 'false']).optional(),
});
export type BimSourceItemListQuery = z.infer<typeof bimSourceItemListQuerySchema>;

/**
 * Body of PATCH …/bim-source/items/{itemId}: track a model file as a Nexus model (a new one, or `modelId`), or stop
 * tracking it. Stopping does not retire the model.
 */
export const bimSourceItemTrackSchema = z.strictObject({
  tracked: z.boolean(),
  modelId: lowerUuid.optional(),
  modelName: safeLabel(MODEL_NAME_MAX).optional(),
  kind: modelKindSchema.default('building'),
});
export type BimSourceItemTrack = z.infer<typeof bimSourceItemTrackSchema>;

/** Answer of POST …/bim-source/refresh (202): the worker's next run walks the linked folders again. */
export const bimSourceRefreshSchema = z.object({
  requestedAt: z.iso.datetime(),
  lastWalkAt: orNull(z.iso.datetime()).optional(),
});
export type BimSourceRefresh = z.infer<typeof bimSourceRefreshSchema>;
