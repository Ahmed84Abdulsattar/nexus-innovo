import { z } from 'zod';
import { safeText } from '../safe-text.js';
import { ELEVATION_M_MAX } from './spatial.js';
import { INT4_MAX, boundedText, count, lowerUuid, orNull, webUrl } from './phase2-common.js';

/**
 * Phase 2 `bim` contract (05-architecture.md sections 7.2 and 8.6, ADR 0018, ADR 0025, ADR 0026,
 * openapi-phase2.yaml tag `bim`): the models the worker syncs from Autodesk Forma and their delivery to the Autodesk
 * viewer. Answer schemas drop a key they do not name.
 *
 * ADR 0026: nobody uploads, publishes or links a model. The admin registry, the manifest, the file upload, the
 * stored drawings, the source catalogue forms and the uploaded GLB delivery are gone from the contract and from this
 * file (P2-01d). Two things are kept as "not built": the `arcgis_scene_layer` delivery with its access answer
 * (route A1, P2-21) and the element links (P2-43), which wait and are not dropped.
 */

// ---- The contract enums ----

/** `bim.model.kind`. */
export const MODEL_KINDS = ['building', 'site'] as const;
export const modelKindSchema = z.enum(MODEL_KINDS);
export type ModelKind = z.infer<typeof modelKindSchema>;

/**
 * Where the 3D part of a version lives (`bim.model_version.delivery`). `aps_viewable` = streamed from Autodesk in
 * the Autodesk viewer (route D, ADR 0025): the only kind the worker makes (ADR 0026). `arcgis_scene_layer` (route
 * A1) is not built. `none` = no 3D part.
 */
export const MODEL_DELIVERIES = ['aps_viewable', 'arcgis_scene_layer', 'none'] as const;
export const modelDeliverySchema = z.enum(MODEL_DELIVERIES);
export type ModelDelivery = z.infer<typeof modelDeliverySchema>;

/** `bim.element_link.key_kind`. */
export const ELEMENT_KEY_KINDS = ['revit_unique_id', 'ifc_guid', 'source_element_id'] as const;
export const elementKeyKindSchema = z.enum(ELEMENT_KEY_KINDS);
export type ElementKeyKind = z.infer<typeof elementKeyKindSchema>;

// ---- Limits written in the contract ----

/** Most element keys one element-links request may ask for, and the longest `keys` value. */
export const ELEMENT_LINK_KEYS_MAX = 50;
export const ELEMENT_LINK_KEYS_QUERY_MAX = 4000;

/** The largest scale factor of a model. A bound, not a meaning. */
export const MODEL_SCALE_MAX = 1_000_000;
export const VERTICAL_DATUM_MAX = 60;

/**
 * Where the model sits on the earth, as the worker read it from the model's own georeference. Nobody types it.
 */
export const georeferenceSchema = z.object({
  anchor: z.object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    heightM: z.number().min(-ELEVATION_M_MAX).max(ELEVATION_M_MAX),
  }),
  headingDeg: z.number().min(0).lt(360),
  scale: z.number().gt(0).max(MODEL_SCALE_MAX),
  /** As the BIM team stated it. For the record only. */
  statedCrsEpsg: orNull(z.number().int().min(1).max(INT4_MAX)).optional(),
  statedVerticalDatum: orNull(z.string().max(VERTICAL_DATUM_MAX)).optional(),
});
export type Georeference = z.infer<typeof georeferenceSchema>;

// ---- Path parameters ----

export const projectModelParamsSchema = z.object({ projectId: lowerUuid, modelId: lowerUuid });

// ---- GET /v1/projects/{projectId}/models ----

/** A model with its current version. Only models that have one are listed. The worker makes the versions. */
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

/** The answer depends on the version's `delivery`. A version with `delivery: none` is 409 `model_has_no_3d`. */
export const modelAccessSchema = z.discriminatedUnion('delivery', [
  modelAccessApsSchema,
  modelAccessArcgisSchema,
]);
export type ModelAccess = z.infer<typeof modelAccessSchema>;

// ---- GET /v1/projects/{projectId}/models/{modelId}/element-links (not built: waits for P2-43) ----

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
