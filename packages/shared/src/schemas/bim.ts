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
 * A1) is not built. A version becomes current only when its viewable is ready, so there is no kind for "no 3D".
 */
export const MODEL_DELIVERIES = ['aps_viewable', 'arcgis_scene_layer'] as const;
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
    /** When the worker made this version current. Nobody publishes (ADR 0026). */
    currentSince: z.iso.datetime(),
    georeference: orNull(georeferenceSchema),
  }),
});
export type Model = z.infer<typeof modelSchema>;

export const modelListSchema = z.object({ items: z.array(modelSchema) });
export type ModelList = z.infer<typeof modelListSchema>;

// ---- POST /v1/projects/{projectId}/models/{modelId}/access ----

/**
 * How many times one user may call model access in a minute, over all models (P2-38). A fixed number, not a setting:
 * a panel needs one call when it opens and one near each token's end. Past it: 429 `model_access_rate_limited` with
 * `Retry-After`, and nothing is asked of Autodesk.
 */
export const MODEL_ACCESS_MAX_PER_USER_PER_MINUTE = 30;

export const MODEL_URN_MAX = 2000;
export const MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX = 86_400;
/** A URN is base64url with no padding (as the Autodesk viewer takes it): no `=`, `+`, `/`, `:` or space. */
export const MODEL_URN_PATTERN = /^[A-Za-z0-9_-]+$/;
export const MODEL_REGION_MAX = 20;
/** A region is a short ASCII code (`US`, `EMEA`): letters, digits, `_` and `-`. The database CHECK has the same. */
export const MODEL_REGION_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;

/**
 * `bim.model_version.provider_ref` of an `aps_viewable` version (ADR 0025): where Autodesk keeps the viewable. The
 * worker writes it when it makes the version, and the API reads it for the access answer. Strict: it never holds a
 * token, a secret or anything else.
 */
export const apsProviderRefSchema = z.strictObject({
  /** The viewable of the file version, as Autodesk names it. */
  urn: z.string().min(1).max(MODEL_URN_MAX).regex(MODEL_URN_PATTERN),
  /** The Autodesk region of the hub, as the hub gives it. */
  region: z.string().min(1).max(MODEL_REGION_MAX).regex(MODEL_REGION_PATTERN),
});
export type ApsProviderRef = z.infer<typeof apsProviderRefSchema>;

/**
 * The live answer (ADR 0025): the browser gives the URN and the short-lived token to the Autodesk viewer, which
 * streams the model from Autodesk. `urn` and `region` are the version's `provider_ref`. Never log the token, store
 * it or put it in an address.
 */
export const modelAccessApsSchema = z.object({
  delivery: z.literal('aps_viewable'),
  versionId: z.uuid(),
  ...apsProviderRefSchema.shape,
  token: z.string().min(1),
  expiresAt: z.iso.datetime(),
  /**
   * The seconds the token still lives, counted by the server when it answered. The browser gives it to the viewer's
   * token callback as it is, so the browser's clock plays no part.
   */
  expiresInSeconds: z.number().int().min(1).max(MODEL_ACCESS_EXPIRES_IN_SECONDS_MAX),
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

/** The answer depends on the version's `delivery`. Every current version has a viewable, so there is always one. */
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
