import { z } from 'zod';

/** One enum entry served by /v1/config. Labels come from the API, never from the web app. */
const enumEntrySchema = z.object({ key: z.string().min(1), label: z.string().min(1) });

/** A WGS84 (EPSG:4326) bounding box in degrees. */
const extentSchema = z.object({
  xmin: z.number().min(-180).max(180),
  ymin: z.number().min(-90).max(90),
  xmax: z.number().min(-180).max(180),
  ymax: z.number().min(-90).max(90),
});

/**
 * GET /v1/config (docs/10, @AnySignedIn): the ArcGIS key and settings, the enums (project states,
 * display statuses) and the feature flags (docs/11 "coming later" slots).
 *
 * `arcgis.apiKey` is the referrer-restricted browser key (docs/09 section 1). An empty string means
 * "no key configured": the web app then shows "Map key not configured" and never falls back to a
 * built-in key. The key must never be logged, put in a URL or written to storage. It is the only
 * credential this response may ever carry.
 *
 * `arcgis.basemaps` and `arcgis.extent` are additions to the S0-09 shape (additive: a reader that
 * only knows `apiKey` keeps working because zod strips unknown keys).
 */
export const configResponseSchema = z.object({
  arcgis: z.object({
    apiKey: z.string(),
    /** ArcGIS basemap style ids (docs/09 sections 3 and 4). */
    basemaps: z.object({
      map2d: z.string().min(1),
      satellite: z.string().min(1),
      scene3d: z.string().min(1),
    }),
    /** The UAE extent plus a margin the map is constrained to, and the first view (docs/09 section 3). */
    extent: extentSchema,
    initialView: z.object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      zoom: z.number().min(0).max(24),
    }),
  }),
  enums: z.object({
    projectStates: z.array(enumEntrySchema),
    displayStatuses: z.array(enumEntrySchema),
  }),
  featureFlags: z.record(z.string(), z.boolean()),
});
export type ConfigResponse = z.infer<typeof configResponseSchema>;

// ---- Phase 2: the building shape settings of the maps (P2-48, openapi-phase2.yaml `ClientConfig`) ----

export const BUILDING_SHAPES_MIN_SCALE_MIN = 500;
export const BUILDING_SHAPES_MIN_SCALE_MAX = 1_000_000;
export const BUILDING_SHAPES_MAX_PROJECTS_MIN = 1;
export const BUILDING_SHAPES_MAX_PROJECTS_MAX = 20;

/**
 * Settings of the building shapes on the maps. They come from the API's environment with defaults
 * (`MAP_BUILDING_SHAPES_MIN_SCALE`, `MAP_BUILDING_SHAPES_MAX_PROJECTS`); the web app never hard-codes them.
 */
export const buildingShapesConfigSchema = z.object({
  /** The portfolio map shows building outlines only when its scale is closer than 1 to this number. */
  portfolioMinScale: z
    .number()
    .int()
    .min(BUILDING_SHAPES_MIN_SCALE_MIN)
    .max(BUILDING_SHAPES_MIN_SCALE_MAX),
  /** And only when at most this many projects are in view. */
  portfolioMaxProjects: z
    .number()
    .int()
    .min(BUILDING_SHAPES_MAX_PROJECTS_MIN)
    .max(BUILDING_SHAPES_MAX_PROJECTS_MAX),
});
export type BuildingShapesConfig = z.infer<typeof buildingShapesConfigSchema>;

/**
 * GET /v1/config as phase 2 answers it: the phase 1 answer plus `arcgis.buildingShapes`. It is its own schema
 * until P2-48a builds the field, so that the phase 1 endpoint and its readers are not changed by this file.
 */
export const clientConfigSchema = z.object({
  ...configResponseSchema.shape,
  arcgis: configResponseSchema.shape.arcgis.extend({ buildingShapes: buildingShapesConfigSchema }),
});
export type ClientConfig = z.infer<typeof clientConfigSchema>;
