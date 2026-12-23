import { z } from 'zod';
import { safeLabel } from '../safe-text.js';
import { boundedText, int4, lowerUuid, orNull } from './phase2-common.js';

/**
 * Phase 2 `spatial` contract (05-architecture.md sections 7.2 and 8.5, ADR 0018, openapi-phase2.yaml tag `spatial`):
 * buildings and levels as the model gives them, and zones an admin draws. Request schemas are strict; answer schemas
 * drop a key they do not name.
 *
 * Open objects, on purpose: the stored `boundary` of a zone answer is a `looseObject` (GeoJSON as stored, which may
 * carry members such as `bbox`), and the `boundary` of a zone body is any object until the API checks it with
 * `zoneBoundarySchema`.
 */

/** The largest elevation or height, in metres, above or below zero. A bound, not a meaning. */
export const ELEVATION_M_MAX = 100_000;

// ---- GET /v1/projects/{projectId}/buildings ----

/** One level of a building. Name, order and elevation are as the model gives them; never renamed. */
export const levelSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  elevationM: orNull(z.number().min(-ELEVATION_M_MAX).max(ELEVATION_M_MAX)).optional(),
  sortOrder: int4,
  /** Drawings of this level that are ready to show. */
  planCount: z.number().int().min(0),
  /** The value for the scene layer's level filter. */
  arcgisLevelValue: orNull(int4).optional(),
});
export type Level = z.infer<typeof levelSchema>;

export const buildingSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  modelId: orNull(z.uuid()).optional(),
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
