import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema, sourceNameCursorSchema } from '../paging.js';
import { projectNameSchema, safeLabel, safeText } from '../safe-text.js';

// Admin projects (S3-09, R-63, docs/10, ADR 0012). Everything here needs `admin.projects.manage`.
// Projects are created and edited by an admin until DATOMS sends site data (Q21, Q22), retired and never
// deleted (CLAUDE.md rule 8). A project's source ids are links (core.project_source), never columns.

// A property that can be null is written as a union here, not `.nullable()`, wherever it sits below
// the top level of a response: that renders as `anyOf` in OpenAPI (see apps/api common/http/dto.ts).
const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
// A bare `z.string()` in that union is rendered as `type: ["string", "null"]`; a length bound keeps `anyOf`.
const boundedText = z.string().max(600);

/** A UUID lower-cased on the way in (inputs only; responses hold lower-case ids). */
const lowerUuid = z.uuid().toLowerCase();

/**
 * The project states Nexus stores: the CHECK constraint on core.project.state (a test compares the two). Labels
 * are made from the key, never typed here (CLAUDE.md rule 3).
 */
export const PROJECT_STATES = ['active', 'central_store', 'finished', 'in_bid', 'unknown'] as const;
export type ProjectStateKey = (typeof PROJECT_STATES)[number];

// ---- Field rules ----

/** Largest polygon accepted, counted in positions over all rings (a site boundary needs a few dozen). */
export const MAX_BOUNDARY_POSITIONS = 2000;
const MAX_BOUNDARY_RINGS = 10;

/** A GeoJSON position: `[longitude, latitude]` in WGS84 degrees, nothing else (no altitude). */
const positionSchema = z
  .array(z.number().min(-180).max(180))
  .length(2)
  .refine(([, lat]) => lat !== undefined && lat >= -90 && lat <= 90, {
    message: 'Latitude must be between -90 and 90.',
  });

/**
 * A strict GeoJSON Polygon: `{ type: "Polygon", coordinates: [ring, ...] }` and no other member (no `crs`,
 * `bbox`, `properties`). Every ring has at least four positions and is closed (first equals last). At most
 * 10 rings and 2,000 positions in total.
 */
export const geoJsonPolygonSchema = z
  .strictObject({
    type: z.literal('Polygon'),
    coordinates: z
      .array(z.array(positionSchema).min(4).max(MAX_BOUNDARY_POSITIONS))
      .min(1)
      .max(MAX_BOUNDARY_RINGS),
  })
  .superRefine((polygon, ctx) => {
    let total = 0;
    polygon.coordinates.forEach((ring, i) => {
      total += ring.length;
      const first = ring[0];
      const last = ring[ring.length - 1];
      if (!first || !last || first[0] !== last[0] || first[1] !== last[1]) {
        ctx.addIssue({
          code: 'custom',
          path: ['coordinates', i],
          message: 'A ring must be closed: its last position must equal its first.',
        });
      }
    });
    if (total > MAX_BOUNDARY_POSITIONS) {
      ctx.addIssue({
        code: 'custom',
        path: ['coordinates'],
        message: `A boundary may have at most ${MAX_BOUNDARY_POSITIONS} positions in total.`,
      });
    }
  });
export type GeoJsonPolygon = z.infer<typeof geoJsonPolygonSchema>;

/**
 * An IANA time zone name as the database knows it (for example `Asia/Dubai`). The shape is checked here; the API
 * checks the name against pg_timezone_names, so a made-up name is a 422, not a stored value.
 */
export const timeZoneSchema = z
  .string()
  .max(64)
  .regex(
    /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/,
    'Must be an IANA time zone name such as "Asia/Dubai".',
  );

const latitudeSchema = z.number().min(-90).max(90);
const longitudeSchema = z.number().min(-180).max(180);

/** A project code as Innovo writes it (for example `GHAF-01`). Unique over all projects, ignoring case. */
export const projectCodeSchema = safeLabel(50);

// ---- Responses ----

export const adminProjectSourceSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  /** `core.source_system.code`, for example `datoms`. */
  sourceSystem: z.string().max(100),
  /** The site id exactly as the source gives it. */
  externalId: z.string().max(300),
  /** `created`: a source or a seed made the project; `auto_name`: the exact-name rule; `admin`: an admin linked it. */
  linkMethod: z.enum(['created', 'auto_name', 'admin']),
  /** Whether this source may update the project's descriptive fields (ADR 0012 section 4.4). */
  feedsFields: z.boolean(),
  /** The site name as the source last reported it; null until it did. */
  sourceName: orNull(boundedText),
  /** When the source first / last reported this id; null while an admin has registered it and the source has not. */
  firstSeenAt: orNull(z.iso.datetime()),
  lastSeenAt: orNull(z.iso.datetime()),
  /** The source stopped reporting this id (worker). The link still holds the identity. */
  retiredAt: orNull(z.iso.datetime()),
  linkedAt: z.iso.datetime(),
  linkedBy: orNull(z.uuid()),
  /** Nexus removed the link (an admin decision). The row stays as history. */
  unlinkedAt: orNull(z.iso.datetime()),
  unlinkedBy: orNull(z.uuid()),
  unlinkReason: orNull(boundedText),
  /** True while the link is in force (`unlinkedAt` is null). */
  active: z.boolean(),
  /**
   * The site as the source last listed it (`core.source_site`, D21-06), for comparison with the project's own fields;
   * null when Nexus holds no site record for this id (the source has not listed it, or the key may not read sites), and
   * always null for an unlinked (history) link, whose site may now belong to another project. Each field is as reported, null when the source gave none. Always sent; optional only for older clients (additive).
   */
  sourceSite: orNull(
    z.object({
      name: orNull(boundedText),
      siteTypeName: orNull(boundedText),
      latitude: orNull(z.number().min(-90).max(90)),
      longitude: orNull(z.number().min(-180).max(180)),
      /** The source stopped listing the site. */
      retiredAt: orNull(z.iso.datetime()),
    }),
  ).optional(),
});
export type AdminProjectSource = z.infer<typeof adminProjectSourceSchema>;

/** Who owns a project field: `source` while the source feeds it, `admin` once an admin set it (for good). */
export const FIELD_ORIGINS = ['source', 'admin'] as const;
export type FieldOrigin = (typeof FIELD_ORIGINS)[number];

/** One project in the admin list: the stored fields without the boundary (see `hasBoundary`). */
export const adminProjectListItemSchema = z.object({
  id: z.uuid(),
  name: boundedText,
  code: orNull(boundedText),
  state: z.enum(PROJECT_STATES),
  /** `admin` once an admin has set the state; `source` while a source owns it (R-63). */
  stateOrigin: z.enum(['source', 'admin']),
  type: orNull(boundedText),
  districtId: orNull(z.uuid()),
  district: orNull(boundedText),
  emirate: orNull(boundedText),
  address: orNull(boundedText),
  latitude: orNull(latitudeSchema),
  longitude: orNull(longitudeSchema),
  /**
   * Who owns the position (D21-06, ADR 0012 amendment): `source` while the feeding link may update it, `admin` once
   * an admin set or cleared it. Editing the position makes it admin-owned; the source never changes it again.
   */
  locationOrigin: z.enum(FIELD_ORIGINS),
  /** Who owns `type`, the same rule as `locationOrigin`. */
  typeOrigin: z.enum(FIELD_ORIGINS),
  hasBoundary: z.boolean(),
  timezone: z.string().max(64),
  clientName: orNull(boundedText),
  consultantName: orNull(boundedText),
  managerName: orNull(boundedText),
  /** Set when the project is retired; the project is kept and its history stays readable. */
  retiredAt: orNull(z.iso.datetime()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** Links in force (`unlinkedAt` null). 0 = created in Nexus and still awaiting a source. */
  activeSourceCount: z.number().int().min(0),
  /** Assets assigned to the project that are not retired (any kind). */
  assetCount: z.number().int().min(0),
  awaitingSource: z.boolean(),
});
export type AdminProjectListItem = z.infer<typeof adminProjectListItemSchema>;

export const adminProjectSchema = adminProjectListItemSchema.omit({ hasBoundary: true }).extend({
  /** The optional site polygon as stored. */
  boundary: orNull(geoJsonPolygonSchema),
  /** Every link of the project, newest first, including unlinked history. */
  sources: z.array(adminProjectSourceSchema),
});
export type AdminProject = z.infer<typeof adminProjectSchema>;

export const adminProjectPageSchema = pageSchema(adminProjectListItemSchema);
export type AdminProjectPage = z.infer<typeof adminProjectPageSchema>;

export const adminProjectSourcesSchema = z.object({ items: z.array(adminProjectSourceSchema) });
export type AdminProjectSources = z.infer<typeof adminProjectSourcesSchema>;

// ---- Queries and bodies ----

/** Query of GET /v1/admin/projects, sorted by name then id. */
export const adminProjectListQuerySchema = cursorPageQuerySchema.extend({
  /** Name or code, case-insensitive, anywhere in the text. */
  q: safeLabel(100).optional(),
  state: z.enum(PROJECT_STATES).optional(),
  /** `active` (default): not retired; `retired`: only retired; `all`. */
  status: z.enum(['active', 'retired', 'all']).default('active'),
  /** `true`: only projects with no link in force; `false`: only those with one. */
  awaitingSource: z.enum(['true', 'false']).optional(),
});
export type AdminProjectListQuery = z.infer<typeof adminProjectListQuerySchema>;

export const adminProjectParamsSchema = z.object({ projectId: lowerUuid });
export const adminProjectSourceParamsSchema = z.object({
  projectId: lowerUuid,
  linkId: lowerUuid,
});

const projectFields = {
  name: projectNameSchema,
  code: orNull(projectCodeSchema),
  state: z.enum(PROJECT_STATES),
  type: orNull(safeLabel(100)),
  districtId: orNull(lowerUuid),
  address: orNull(safeText(500)),
  latitude: orNull(latitudeSchema),
  longitude: orNull(longitudeSchema),
  boundary: orNull(geoJsonPolygonSchema),
  timezone: timeZoneSchema,
  clientName: orNull(safeLabel(200)),
  consultantName: orNull(safeLabel(200)),
  managerName: orNull(safeLabel(200)),
};

const bothOrNeither = (v: { latitude?: number | null; longitude?: number | null }): boolean =>
  (v.latitude === undefined) === (v.longitude === undefined) &&
  (v.latitude === null) === (v.longitude === null);

const COORDINATES_MESSAGE = 'Give latitude and longitude together, or neither.';

/**
 * POST /v1/admin/projects. Only `name` is required. A project made here has `stateOrigin: admin`; `state`
 * defaults to `unknown` and the time zone to `Asia/Dubai`. Latitude and longitude are given together or not at all.
 */
export const adminProjectCreateSchema = z
  .object({
    name: projectFields.name,
    code: projectFields.code.optional(),
    state: projectFields.state.optional(),
    type: projectFields.type.optional(),
    districtId: projectFields.districtId.optional(),
    address: projectFields.address.optional(),
    latitude: projectFields.latitude.optional(),
    longitude: projectFields.longitude.optional(),
    boundary: projectFields.boundary.optional(),
    timezone: projectFields.timezone.optional(),
    clientName: projectFields.clientName.optional(),
    consultantName: projectFields.consultantName.optional(),
    managerName: projectFields.managerName.optional(),
  })
  .refine(bothOrNeither, { message: COORDINATES_MESSAGE, path: ['latitude'] });
export type AdminProjectCreate = z.infer<typeof adminProjectCreateSchema>;

/**
 * PATCH /v1/admin/projects/{projectId}. Two kinds of change, never mixed in one call:
 *  - fields: any of the fields of POST, `null` clears an optional one; `name`, `state` and `timezone` cannot be null;
 *  - `retired`: `true` retires the project, `false` restores it (never a delete).
 * Setting `state` marks `stateOrigin` as `admin`. Changing the position or `type` makes that field admin-owned
 * (`locationOrigin` / `typeOrigin` = `admin`, set by the database): DATOMS never changes it again.
 */
export const adminProjectUpdateSchema = z
  .object({
    name: projectFields.name.optional(),
    code: projectFields.code.optional(),
    state: projectFields.state.optional(),
    type: projectFields.type.optional(),
    districtId: projectFields.districtId.optional(),
    address: projectFields.address.optional(),
    latitude: projectFields.latitude.optional(),
    longitude: projectFields.longitude.optional(),
    boundary: projectFields.boundary.optional(),
    timezone: projectFields.timezone.optional(),
    clientName: projectFields.clientName.optional(),
    consultantName: projectFields.consultantName.optional(),
    managerName: projectFields.managerName.optional(),
    retired: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Give at least one field to change.',
  })
  .refine(
    (v) =>
      v.retired === undefined ||
      Object.keys(v).every((k) => k === 'retired' || v[k as keyof typeof v] === undefined),
    {
      message: 'Retire or restore a project on its own, not together with other fields.',
      path: ['retired'],
    },
  )
  .refine(bothOrNeither, { message: COORDINATES_MESSAGE, path: ['latitude'] });
export type AdminProjectUpdate = z.infer<typeof adminProjectUpdateSchema>;

/** `core.source_system.code` as typed by an admin. The API checks that it exists and is enabled. */
export const sourceSystemCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,49}$/, 'Must be a source code such as "datoms".');

/** POST /v1/admin/projects/{projectId}/sources: link a source site id to the project (R-63). */
export const adminProjectSourceCreateSchema = z.object({
  sourceSystem: sourceSystemCodeSchema,
  /** The site id exactly as the source gives it. */
  externalId: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,200}$/, 'Letters, digits and . _ : - only, 1 to 200 characters.'),
  /** Let this source update the project's descriptive fields (ADR 0012 section 4.4). Default false. */
  feedsFields: z.boolean().default(false),
});
export type AdminProjectSourceCreate = z.infer<typeof adminProjectSourceCreateSchema>;

/** PATCH /v1/admin/projects/{projectId}/sources/{linkId}. */
export const adminProjectSourceUpdateSchema = z.object({ feedsFields: z.boolean() });
export type AdminProjectSourceUpdate = z.infer<typeof adminProjectSourceUpdateSchema>;

/** POST /v1/admin/projects/{projectId}/sources/{linkId}/unlink. Send `{}` when there is no reason. */
export const adminProjectSourceUnlinkSchema = z.object({ reason: safeLabel(500).optional() });
export type AdminProjectSourceUnlink = z.infer<typeof adminProjectSourceUnlinkSchema>;

// ---- Assets ----

/** Largest id list of one assign or unassign call. */
export const MAX_ASSET_IDS_PER_CALL = 500;

/** POST /v1/admin/projects/{projectId}/assets/remove, and the ids of an assign call. */
export const adminProjectAssetIdsSchema = z.object({
  assetIds: z
    .array(lowerUuid)
    .min(1)
    .max(MAX_ASSET_IDS_PER_CALL)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'Each asset id may appear once.',
    }),
});
export type AdminProjectAssetIds = z.infer<typeof adminProjectAssetIdsSchema>;

/**
 * POST /v1/admin/projects/{projectId}/assets. `expectedProjects` is optional, also per asset: the project the caller
 * believes an asset is in (null: in none). When one is somewhere else by now, the call is a 409
 * `asset_project_changed` and nothing changes, so nobody moves an asset out of a project they did not know about.
 * Strict, so a misspelt `expectedProjects` is a 422 and not a call without the check.
 */
export const adminProjectAssetsAssignSchema = adminProjectAssetIdsSchema
  .extend({
    expectedProjects: z
      .array(z.strictObject({ assetId: lowerUuid, projectId: orNull(lowerUuid) }))
      .max(MAX_ASSET_IDS_PER_CALL)
      .optional(),
  })
  .strict()
  .superRefine(({ assetIds, expectedProjects = [] }, ctx) => {
    const asked = new Set(assetIds);
    const seen = new Set<string>();
    expectedProjects.forEach(({ assetId }, index) => {
      const refuse = (message: string) =>
        ctx.addIssue({ code: 'custom', path: ['expectedProjects', index, 'assetId'], message });
      if (seen.has(assetId)) refuse('Each asset id may appear once.');
      else if (!asked.has(assetId)) refuse('The asset must also be in assetIds.');
      seen.add(assetId);
    });
  });
export type AdminProjectAssetsAssign = z.infer<typeof adminProjectAssetsAssignSchema>;

/** Which assets the call changed and which were already as asked. */
export const adminProjectAssetsResultSchema = z.object({
  changed: z.array(z.uuid()),
  unchanged: z.array(z.uuid()),
});
export type AdminProjectAssetsResult = z.infer<typeof adminProjectAssetsResultSchema>;

/** One asset as the admin assignment screen needs it (the linking to-do for assets, R-62, R-63). */
export const adminAssetSchema = z.object({
  id: z.uuid(),
  name: boundedText,
  kind: z.enum(['physical', 'site_metric']),
  sourceSystem: z.string().max(100),
  externalId: z.string().max(300),
  /** The type as the source names it. */
  sourceTypeName: orNull(boundedText),
  /** Null: not assigned to any project yet. */
  projectId: orNull(z.uuid()),
  projectName: orNull(boundedText),
  /** The source stopped reporting this asset. */
  retired: z.boolean(),
});
export type AdminAsset = z.infer<typeof adminAssetSchema>;

/** Most asset ids one GET /v1/admin/assets takes. */
export const ADMIN_ASSET_IDS_MAX = 100;

/**
 * Splits the `ids` query value (a comma list) into lower-case UUIDs. Returns null when the list is invalid: empty, more
 * than ADMIN_ASSET_IDS_MAX, anything but UUIDs (no trimming), or an id given twice, in any case.
 */
export function parseAssetIdsFilter(value: string): string[] | null {
  const parts = value.split(',');
  if (parts.length > ADMIN_ASSET_IDS_MAX) return null;
  const ids: string[] = [];
  for (const part of parts) {
    const id = lowerUuid.safeParse(part);
    if (!id.success) return null;
    ids.push(id.data);
  }
  return new Set(ids).size === ids.length ? ids : null;
}

const assetIdsFilterSchema = z
  .string()
  .min(1)
  .max(ADMIN_ASSET_IDS_MAX * 37)
  .refine((v) => parseAssetIdsFilter(v) !== null, {
    message: `A comma list of 1 to ${ADMIN_ASSET_IDS_MAX} asset ids (UUIDs), each once.`,
  })
  .describe(
    `Comma list of 1 to ${ADMIN_ASSET_IDS_MAX} asset ids, each once. An id that does not exist or is outside the caller's projects is not in the answer.`,
  );

/** Query of GET /v1/admin/assets, sorted by name then id. */
export const adminAssetListQuerySchema = cursorPageQuerySchema.extend({
  cursor: sourceNameCursorSchema,
  /** Only these assets. It narrows the list like any other filter; `limit` still sets the page size. */
  ids: assetIdsFilterSchema.optional(),
  /** Only the assets of this project. */
  projectId: lowerUuid.optional(),
  /** `true`: only assets with no project; `false`: only assigned ones. */
  unassigned: z.enum(['true', 'false']).optional(),
  /** Name, case-insensitive, anywhere in the text. */
  q: safeLabel(100).optional(),
  kind: z.enum(['physical', 'site_metric']).optional(),
  /** Retired assets are left out unless `true`. */
  includeRetired: z.enum(['true', 'false']).optional(),
});
export type AdminAssetListQuery = z.infer<typeof adminAssetListQuerySchema>;

export const adminAssetPageSchema = pageSchema(adminAssetSchema);
export type AdminAssetPage = z.infer<typeof adminAssetPageSchema>;

// ---- Districts ----

export const adminDistrictSchema = z.object({
  id: z.uuid(),
  name: boundedText,
  emirate: orNull(boundedText),
});
export type AdminDistrict = z.infer<typeof adminDistrictSchema>;

/** GET /v1/admin/districts: every district, for the project form. */
export const adminDistrictListSchema = z.object({ items: z.array(adminDistrictSchema) });
export type AdminDistrictList = z.infer<typeof adminDistrictListSchema>;
