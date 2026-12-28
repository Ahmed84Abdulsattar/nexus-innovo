import { z } from 'zod';
import { cursorPageQuerySchema, pageSchema } from '../paging.js';
import { safeText } from '../safe-text.js';

/**
 * The minimal project list item the portfolio map needs (S0-09). A project without coordinates has
 * `latitude` and `longitude` null: it is listed but never placed on the map. The full contract is
 * defined by the API in S1-04 and replaces this.
 */
export const projectMapItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Project state key from the API (for example `active`); coloured from the state tokens. */
  state: z.string().min(1),
  latitude: z.number().min(-90).max(90).nullable(),
  longitude: z.number().min(-180).max(180).nullable(),
});
export type ProjectMapItem = z.infer<typeof projectMapItemSchema>;

export const projectMapPageSchema = pageSchema(projectMapItemSchema);
export type ProjectMapPage = z.infer<typeof projectMapPageSchema>;

// ---- GET /v1/projects, GET /v1/projects/summary, GET /v1/projects/{projectId} (S2-01, docs/10) ----

/** Sorts of the project list. A leading `-` is descending (docs/10 "Sorting"). */
export const PROJECT_SORTS = [
  'name',
  '-name',
  'state',
  '-state',
  'updatedAt',
  '-updatedAt',
] as const;
export type ProjectSort = (typeof PROJECT_SORTS)[number];

/**
 * Longest `type` filter of GET /v1/projects. A project's type can be copied from its source site's type, which is
 * stored with up to 512 characters (`core.source_site.site_type_name`), and /v1/projects/summary lists every stored
 * type in `byType`: the filter must accept each of them. An admin can type at most 100.
 */
export const PROJECT_TYPE_FILTER_MAX = 512;

/**
 * Query of GET /v1/projects. `state` is the project state key (Nexus's own fixed list, served by
 * /v1/config `enums.projectStates`), `type` is the project type exactly as stored, `district` is
 * a district id from /v1/projects/summary. `q` matches name or code, case-insensitively, anywhere.
 */
export const projectListQuerySchema = cursorPageQuerySchema.extend({
  state: safeText(40).optional(),
  type: safeText(PROJECT_TYPE_FILTER_MAX).optional(),
  district: z.uuid().optional(),
  q: safeText(100).optional(),
  sort: z.enum(PROJECT_SORTS).default('name'),
});
export type ProjectListQuery = z.infer<typeof projectListQuerySchema>;

// A property that can be null is written as a union here, not `.nullable()`, wherever it sits below
// the top level of a response: that renders as `anyOf` in OpenAPI (see apps/api common/http/dto.ts).
const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
// A bare `z.string()` in that union is rendered as `type: ["string", "null"]`; a length bound keeps `anyOf`.
// 600, as in the admin schemas: above the 512 characters a source site's name or type (also copied to `type`) can have.
const boundedText = z.string().max(600);

/**
 * One project as stored (core.project). Anything the source or an admin has not provided is null:
 * the web shows "—", never 0 or an invented value (CLAUDE.md hard rule 1). `equipmentCount` counts
 * the project's physical, non-retired assets (ADR 0009), site metrics excluded.
 */
export const projectItemSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1),
  code: orNull(boundedText),
  /** Project state key (active, central_store, finished, in_bid, unknown). */
  state: z.string().min(1),
  /** Project type exactly as reported. */
  type: orNull(boundedText),
  districtId: orNull(z.uuid()),
  district: orNull(boundedText),
  emirate: orNull(boundedText),
  latitude: orNull(z.number().min(-90).max(90)),
  longitude: orNull(z.number().min(-180).max(180)),
  equipmentCount: z.number().int().min(0),
});
export type ProjectItem = z.infer<typeof projectItemSchema>;

export const projectPageSchema = pageSchema(projectItemSchema);
export type ProjectPage = z.infer<typeof projectPageSchema>;

/** GET /v1/projects/{projectId}: the list fields plus the details only this page needs. */
export const projectDetailSchema = projectItemSchema.extend({
  address: z.string().nullable(),
  timezone: z.string(),
  /** Optional GeoJSON polygon of the site, as stored. */
  boundary: z.looseObject({ type: z.string() }).nullable(),
  clientName: z.string().nullable(),
  consultantName: z.string().nullable(),
  managerName: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  /**
   * The source sites of this project (D21-06g): its own links in force and not retired, of any source, sorted by name.
   * `name` is the site's name as the source last listed it (`core.source_site`), else the name the source's asset list
   * reported for the link (Q120); a link with neither is left out, so a name is never made up. `siteTypeName` comes
   * only from the site record, null without one. `sourceName` is the source's name as Nexus holds it
   * (`core.source_system.name`, Q180), for the label of the line; optional only for older clients. A link whose site
   * record is retired is left out. Never a source id or the source's code, a position or a link method (ADR 0012 section 6). Empty when the project has no such link. Always sent; optional
   * only for older clients (additive).
   */
  sourceSites: z
    .array(
      z.object({
        name: orNull(boundedText),
        siteTypeName: orNull(boundedText),
        sourceName: orNull(boundedText).optional(),
      }),
    )
    .max(100)
    .optional(),
});
export type ProjectDetail = z.infer<typeof projectDetailSchema>;

const countEntry = <T extends z.ZodRawShape>(shape: T) =>
  z.object({ ...shape, count: z.number().int().min(0) });

/**
 * GET /v1/projects/summary: counts of the projects the caller can see (R-13 tiles and the filter
 * lists). Projects with no district or type are counted in `withoutDistrict` / `withoutType`, not
 * hidden and not given a made-up bucket.
 */
export const projectSummarySchema = z.object({
  total: z.number().int().min(0),
  byState: z.array(countEntry({ state: z.string() })),
  byDistrict: z.array(
    countEntry({ districtId: z.uuid(), district: z.string(), emirate: orNull(boundedText) }),
  ),
  withoutDistrict: z.number().int().min(0),
  byType: z.array(countEntry({ type: z.string() })),
  withoutType: z.number().int().min(0),
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
