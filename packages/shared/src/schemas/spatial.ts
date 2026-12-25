import { z } from 'zod';
import { safeLabel } from '../safe-text.js';
import { boundedText, int4, lowerUuid, orNull } from './phase2-common.js';

/**
 * Phase 2 `spatial` contract (05-architecture.md sections 7.2 and 8.5, ADR 0018, openapi-phase2.yaml tag `spatial`):
 * buildings and levels as the model gives them, and zones. Since ADR 0026 the worker fills all of them from the
 * model; nobody draws or types one. Request schemas are strict; answer schemas drop a key they do not name.
 *
 * The building shape (P2-48, 05 sections 7.2a and 8.5a): the light outline and heights of a building for the maps,
 * and each level's slice. These schemas hold the shape of the answer only. The rules between the fields (a reason
 * is null exactly when there is an outline, how a slice is worked out) are the API's and are not checked here.
 *
 * Open objects, on purpose: the stored `boundary` of a zone answer is a `looseObject` (GeoJSON as stored, which may
 * carry members such as `bbox`), and the `boundary` of a zone body is any object until the API checks it with
 * `zoneBoundarySchema`.
 */

/** The largest elevation or height, in metres, above or below zero. A bound, not a meaning. */
export const ELEVATION_M_MAX = 100_000;

// ---- The building shape: enums and limits written in the contract (P2-48) ----

/** Where a level's elevation came from (`core.level.elevation_source`). `legacy` = in the table before phase 2. */
export const ELEVATION_SOURCES = ['model', 'legacy'] as const;
export const elevationSourceSchema = z.enum(ELEVATION_SOURCES);
export type ElevationSource = z.infer<typeof elevationSourceSchema>;

/** Why a level has no slice on the map. The first reason that applies, in the order of the contract. */
export const LEVEL_SLICE_MISSING_REASONS = [
  'elevation',
  'below_ground_unknown_base',
  'next_level_unknown',
  'same_elevation',
  'height',
] as const;
export const levelSliceMissingReasonSchema = z.enum(LEVEL_SLICE_MISSING_REASONS);
export type LevelSliceMissingReason = z.infer<typeof levelSliceMissingReasonSchema>;

/** Where an outline came from (`core.building.footprint_source`). The worker reads it from the model; nobody draws. */
export const FOOTPRINT_SOURCES = ['model'] as const;
export const footprintSourceSchema = z.enum(FOOTPRINT_SOURCES);
export type FootprintSource = z.infer<typeof footprintSourceSchema>;

/** What an outline is: the building's own plan outline, or the rectangle around the model (approximate). */
export const FOOTPRINT_KINDS = ['outline', 'bounding_box'] as const;
export const footprintKindSchema = z.enum(FOOTPRINT_KINDS);
export type FootprintKind = z.infer<typeof footprintKindSchema>;

/** Why a building has no outline. `not_read_yet` is worked out by the API; the worker never stores it. */
export const FOOTPRINT_MISSING_REASONS = [
  'not_read_yet',
  'no_georeference',
  'outline_not_readable',
  'geometry_invalid',
  'too_far_from_project',
] as const;
export const footprintMissingReasonSchema = z.enum(FOOTPRINT_MISSING_REASONS);
export type FootprintMissingReason = z.infer<typeof footprintMissingReasonSchema>;

/** What the map can draw for a building. The API decides it. */
export const BUILDING_SHAPE_DISPLAYS = ['none', 'outline', 'block', 'slices'] as const;
export const buildingShapeDisplaySchema = z.enum(BUILDING_SHAPE_DISPLAYS);
export type BuildingShapeDisplay = z.infer<typeof buildingShapeDisplaySchema>;

/** What is not known about a shape, for the screen to say. */
export const BUILDING_SHAPE_MISSING = [
  'footprint',
  'georeference',
  'base_elevation',
  'height',
  'level_elevation',
  'top_level_height',
] as const;
export const buildingShapeMissingSchema = z.enum(BUILDING_SHAPE_MISSING);
export type BuildingShapeMissing = z.infer<typeof buildingShapeMissingSchema>;

/** Every metre value of a shape has 2 decimals. */
export const SHAPE_METRE_STEP = 0.01;
/** A floor's own height, in metres. */
export const LEVEL_HEIGHT_M_MAX = 100;
/** A building's height, in metres: a size, not an elevation. The database has the same limit (building_height_chk). */
export const BUILDING_HEIGHT_M_MAX = 1000;
/** The base elevation of a building, in metres above the ground. */
export const BASE_ELEVATION_M_MIN = -1000;
export const BASE_ELEVATION_M_MAX = 10_000;
/**
 * The top of a slice can be one building height above the largest elevation: the last floor can close at the
 * ground level plus the building's height.
 */
export const SLICE_TOP_M_MAX = ELEVATION_M_MAX + BUILDING_HEIGHT_M_MAX;
/** Most points in one ring, most holes in one polygon and most polygons of one outline. */
export const FOOTPRINT_RING_MAX_POINTS = 500;
export const FOOTPRINT_MAX_HOLES = 10;
export const FOOTPRINT_MAX_POLYGONS = 20;

/** A number of metres with 2 decimals, inside its bounds. */
const metres = (min: number, max: number) =>
  z.number().min(min).max(max).multipleOf(SHAPE_METRE_STEP);

// ---- GET /v1/projects/{projectId}/buildings ----

/**
 * Where one floor sits in the stack, in metres above the building's zero. Worked out by the API from stored values
 * only. On the map the slice stands at `shape.drawOffsetM + bottomM` and is `topM - bottomM` high.
 */
export const levelSliceSchema = z.object({
  bottomM: metres(-ELEVATION_M_MAX, ELEVATION_M_MAX),
  topM: metres(-ELEVATION_M_MAX, SLICE_TOP_M_MAX),
});
export type LevelSlice = z.infer<typeof levelSliceSchema>;

/** One level of a building. Name, order and elevation are as the model gives them; never renamed. */
export const levelSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  /** Metres above the building's zero. Null = not known. */
  elevationM: orNull(metres(-ELEVATION_M_MAX, ELEVATION_M_MAX)),
  /** Null exactly when `elevationM` is null. */
  elevationSource: orNull(elevationSourceSchema),
  /** The floor's own height, when the model gives it. Used for the last floor's slice only. */
  heightM: orNull(metres(SHAPE_METRE_STEP, LEVEL_HEIGHT_M_MAX)),
  sortOrder: int4,
  /** The 2D views of the model that the worker tied to this level. */
  planCount: z.number().int().min(0),
  /** The value for the scene layer's level filter. */
  arcgisLevelValue: orNull(int4).optional(),
  /** Null = this floor has no slice on the map; `sliceMissing` says why. */
  slice: orNull(levelSliceSchema),
  sliceMissing: orNull(levelSliceMissingReasonSchema),
});
export type Level = z.infer<typeof levelSchema>;

// `[longitude, latitude]` in WGS 84: two numbers, no height.
const footprintPosition = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const footprintRing = z.array(footprintPosition).min(4).max(FOOTPRINT_RING_MAX_POINTS);
// The outer ring, then the holes.
const footprintPolygon = z
  .array(footprintRing)
  .min(1)
  .max(FOOTPRINT_MAX_HOLES + 1);

/**
 * A building's outline: a GeoJSON Polygon or MultiPolygon in WGS 84 with no other member. The worker checks the
 * geometry (closed rings, ring direction, no crossing) before it stores an outline; this is the shape only.
 */
export const buildingFootprintSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('Polygon'), coordinates: footprintPolygon }),
  z.object({
    type: z.literal('MultiPolygon'),
    coordinates: z.array(footprintPolygon).min(1).max(FOOTPRINT_MAX_POLYGONS),
  }),
]);
export type BuildingFootprint = z.infer<typeof buildingFootprintSchema>;

/**
 * The light shape of a building for the maps: its outline and heights, read from the Autodesk model by the worker
 * (ADR 0026). It is not the model. No route changes it. Always use `drawOffsetM` for drawing.
 */
export const buildingShapeSchema = z.object({
  /** Null = no outline; nothing is drawn. `footprintMissingReason` says why. */
  footprint: orNull(buildingFootprintSchema),
  footprintSource: orNull(footprintSourceSchema),
  footprintKind: orNull(footprintKindSchema),
  footprintMissingReason: orNull(footprintMissingReasonSchema),
  /** The one model version the whole stored shape was read from. */
  sourceVersionId: orNull(z.uuid()),
  baseElevationM: orNull(metres(BASE_ELEVATION_M_MIN, BASE_ELEVATION_M_MAX)),
  /** The building's physical height: a size, not an elevation. */
  heightM: orNull(metres(SHAPE_METRE_STEP, BUILDING_HEIGHT_M_MAX)),
  /** The smallest level elevation at or above 0. Null when there is none. */
  groundLevelElevationM: orNull(metres(0, ELEVATION_M_MAX)),
  /** What the map adds to a height in the building's frame to get metres above the ground. */
  drawOffsetM: metres(-ELEVATION_M_MAX, BASE_ELEVATION_M_MAX),
  display: buildingShapeDisplaySchema,
  /** Each value at most once (`uniqueItems` in the contract). */
  missing: z
    .array(buildingShapeMissingSchema)
    .refine((values) => new Set(values).size === values.length, {
      message: 'A value is listed at most once.',
    }),
  /** The time of the worker's last write of the shape. */
  updatedAt: orNull(z.iso.datetime()),
});
export type BuildingShape = z.infer<typeof buildingShapeSchema>;

export const buildingSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  modelId: orNull(z.uuid()).optional(),
  shape: buildingShapeSchema,
  /** Live levels, in `sortOrder`, then id. */
  levels: z.array(levelSchema),
});
export type Building = z.infer<typeof buildingSchema>;

/** Buildings with their levels. Retired rows are not listed. */
export const buildingListSchema = z.object({ items: z.array(buildingSchema) });
export type BuildingList = z.infer<typeof buildingListSchema>;

// ---- Zones: GET /v1/projects/{projectId}/zones and the admin routes ----

/** A zone boundary is one GeoJSON geometry of these types, in WGS 84 (05 section 8.5). */
export const ZONE_BOUNDARY_TYPES = ['Polygon', 'MultiPolygon'] as const;
export type ZoneBoundaryType = (typeof ZONE_BOUNDARY_TYPES)[number];

/** Most points (positions, over all rings) one zone boundary may have. */
export const ZONE_BOUNDARY_MAX_POINTS = 2000;

export const ZONE_NAME_MAX = 120;
export const ZONE_KIND_MAX = 60;

// A GeoJSON position: longitude, latitude, and an optional height that is kept as sent.
const position = z
  .tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)])
  .rest(z.number())
  .refine((p) => p.length <= 3, { message: 'A position has two or three numbers.' });

// A linear ring: at least four positions, the last equal to the first, with the same number of numbers.
const linearRing = z
  .array(position)
  .min(4)
  .refine(
    (ring) => {
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (first === undefined || last === undefined) return false;
      return first.length === last.length && first.every((n, i) => n === last[i]);
    },
    { message: 'A ring must be closed.' },
  );

// The arrays have no length bound of their own: the request body limit of the API bounds what is parsed, and the
// point limit below is checked on the parsed rings.
const polygonCoordinates = z.array(linearRing).min(1);

const withinPointLimit = (rings: readonly (readonly unknown[])[]): boolean =>
  rings.reduce((sum, ring) => sum + ring.length, 0) <= ZONE_BOUNDARY_MAX_POINTS;

/**
 * The shape rules of a zone boundary: a GeoJSON Polygon or MultiPolygon, positions inside WGS 84, closed rings, at
 * most ZONE_BOUNDARY_MAX_POINTS points and no other member. The API parses the `boundary` of a zone body with it and
 * answers 422 `zone_boundary_invalid` when it fails. A ring that crosses itself is a geometry check the API adds;
 * it is not decided here.
 */
export const zoneBoundarySchema = z.discriminatedUnion('type', [
  z
    .strictObject({ type: z.literal('Polygon'), coordinates: polygonCoordinates })
    .refine((g) => withinPointLimit(g.coordinates), { message: 'Too many points.' }),
  z
    .strictObject({
      type: z.literal('MultiPolygon'),
      coordinates: z.array(polygonCoordinates).min(1),
    })
    .refine((g) => withinPointLimit(g.coordinates.flat()), { message: 'Too many points.' }),
]);
export type ZoneBoundary = z.infer<typeof zoneBoundarySchema>;

/**
 * One zone as stored. `kind` is the type word the admin typed: colour by it, never give it a meaning and never
 * colour by a status. `boundary` null = no outline.
 */
export const zoneSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: orNull(boundedText),
  levelId: orNull(z.uuid()),
  buildingId: orNull(z.uuid()),
  /** GeoJSON Polygon or MultiPolygon, WGS 84, as stored. */
  boundary: orNull(z.looseObject({ type: z.enum(ZONE_BOUNDARY_TYPES) })),
});
export type Zone = z.infer<typeof zoneSchema>;

export const zoneListSchema = z.object({ items: z.array(zoneSchema) });
export type ZoneList = z.infer<typeof zoneListSchema>;

/** `site` = zones with no level. */
export const ZONE_SCOPES = ['all', 'site', 'level'] as const;
export type ZoneScope = (typeof ZONE_SCOPES)[number];

/** Query of GET /v1/projects/{projectId}/zones. */
export const zoneListQuerySchema = z
  .strictObject({
    /** Only zones of this level. Needed with `scope=level`, refused with `scope=site`. */
    levelId: lowerUuid.optional(),
    scope: z.enum(ZONE_SCOPES).default('all'),
  })
  .superRefine((query, ctx) => {
    if (query.scope === 'level' && query.levelId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['levelId'], message: 'Required with scope=level.' });
    }
    if (query.scope === 'site' && query.levelId !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['levelId'], message: 'Not allowed with scope=site.' });
    }
  });
export type ZoneListQuery = z.infer<typeof zoneListQuerySchema>;

const zoneInputShape = {
  name: safeLabel(ZONE_NAME_MAX),
  kind: orNull(safeLabel(ZONE_KIND_MAX)).optional(),
  levelId: orNull(lowerUuid).optional(),
  boundary: z.record(z.string(), z.unknown()),
};

/**
 * Body of POST /v1/admin/projects/{projectId}/zones. `boundary` is only required to be an object here: the API
 * checks it with `zoneBoundarySchema` and its own geometry check, so a bad boundary is the coded 422
 * `zone_boundary_invalid` and not a plain field error.
 */
export const zoneInputSchema = z.strictObject(zoneInputShape);
export type ZoneInput = z.infer<typeof zoneInputSchema>;

/**
 * Body of PATCH …/zones/{zoneId}: a partial change (Q374). At least one field; a field left out is not changed, so a
 * zone with no outline can be renamed without drawing one. `null` clears the type word or the level. `boundary`
 * cannot be set to null.
 */
export const zonePatchSchema = z
  .strictObject({
    name: zoneInputShape.name.optional(),
    kind: zoneInputShape.kind,
    levelId: zoneInputShape.levelId,
    boundary: zoneInputShape.boundary.optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'At least one field is required.',
  });
export type ZonePatch = z.infer<typeof zonePatchSchema>;

/** Path of the admin zone routes. */
export const adminZoneParamsSchema = z.object({ projectId: lowerUuid, zoneId: lowerUuid });
export type AdminZoneParams = z.infer<typeof adminZoneParamsSchema>;
