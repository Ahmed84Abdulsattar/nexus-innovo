import { z } from 'zod';
import type { PermissionKey } from '../permissions.js';
import { safeText } from '../safe-text.js';
import { projectDetailSchema, projectItemSchema } from './projects.js';

/**
 * Phase 2 `modules` contract (docs/proposals/phase2/05-architecture.md section 7.1, openapi-phase2.yaml tag
 * `modules`): the live flag of a project, the modules list and the one-request overview.
 *
 * Request schemas (queries, bodies) are strict: an unknown key is 422. Answer schemas follow the phase 1 style: a key
 * the schema does not name is dropped by the parse, so it never reaches a caller.
 */

// A property that can be null is written as a union, not `.nullable()`: that renders as `anyOf` in OpenAPI (see
// apps/api common/http/dto.ts). A length bound on a string in that union keeps `anyOf` too.
const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const boundedText = z.string().max(600);

/**
 * The module keys: a short technical list owned by Nexus, like `core.asset.kind` (05 section 7.1, the CHECK of
 * `core.project_module.module_key`). The order here means nothing: the tab order is the order of the list the API
 * returns. A display name and a source name always come from the API, never from this list.
 */
export const MODULE_KEYS = [
  'site_layout',
  'equipment',
  'energy',
  'manpower',
  'trips',
  'materials',
  'cctv',
] as const;
export const moduleKeySchema = z.enum(MODULE_KEYS);
export type ModuleKey = z.infer<typeof moduleKeySchema>;

export function isModuleKey(value: string): value is ModuleKey {
  return (MODULE_KEYS as readonly string[]).includes(value);
}

/** What kind of feed a module is (`core.project_module.feed_kind`). Only `live` can make a pin blink. */
export const FEED_KINDS = ['live', 'catalogue', 'static'] as const;
export const feedKindSchema = z.enum(FEED_KINDS);
export type FeedKind = z.infer<typeof feedKindSchema>;

/** The feed kind of each module (the table of 05 section 7.1). */
export const MODULE_FEED_KINDS = {
  site_layout: 'static',
  equipment: 'live',
  energy: 'live',
  manpower: 'live',
  trips: 'live',
  materials: 'static',
  cctv: 'catalogue',
} as const satisfies Record<ModuleKey, FeedKind>;

/**
 * The feature flag (`core.feature_flag`) that turns each module on (05 section 11.6). Equipment and energy are
 * phase 1 and have none. While a flag is off its routes answer 404 and the module is not listed.
 */
export const MODULE_FEATURE_FLAGS = {
  site_layout: 'project.bim',
  equipment: null,
  energy: null,
  manpower: 'project.manpower',
  trips: 'project.trips',
  materials: 'project.materials',
  cctv: 'project.cctv',
} as const satisfies Record<ModuleKey, string | null>;

/**
 * The permission a caller needs to have a module listed (ADR 0022: two roles, no new key). Every module is read
 * with `project.read`; CCTV keeps its own, existing key.
 */
export const MODULE_PERMISSIONS = {
  site_layout: 'project.read',
  equipment: 'project.read',
  energy: 'project.read',
  manpower: 'project.read',
  trips: 'project.read',
  materials: 'project.read',
  cctv: 'cctv.view',
} as const satisfies Record<ModuleKey, PermissionKey>;

/**
 * Where a figure comes from (ADR 0020 decision 8). `source` = the source reported it. `counted` = Nexus counted rows
 * the source reported; the answer and the screen say so. Nothing else is ever worked out.
 */
export const VALUE_ORIGINS = ['source', 'counted'] as const;
export const valueOriginSchema = z.enum(VALUE_ORIGINS);
export type ValueOrigin = z.infer<typeof valueOriginSchema>;

/** A `core.source_system` code in an answer, for example the `sourceSystem` of a module. */
const sourceSystemText = z.string().max(100);

/** A `core.source_system` code in a query (`?sourceSystem=`): at most 60 characters, as the contract says. */
export const sourceSystemQuerySchema = safeText(60);

// ---- GET /v1/projects, GET /v1/projects/{projectId}: the live fields (x-changed) ----

/**
 * The fields the project list item and the project detail gain. The API works them out from `core.project_module`
 * with the ADR 0013 rule; the web never decides.
 */
export const projectLiveFieldsSchema = z.object({
  /** True when at least one live feed of the project is not stale. The pin blinks. */
  live: z.boolean(),
  /** The newest data time over the project's live feeds. Null when none ever delivered. */
  lastDataAt: orNull(z.iso.datetime()),
  /** Names (`core.source_system.name`) of the sources that are reporting now. Empty when `live` is false. */
  liveSources: z.array(boundedText),
});
export type ProjectLiveFields = z.infer<typeof projectLiveFieldsSchema>;

/** GET /v1/projects item in phase 2: the phase 1 item plus the live fields. */
export const projectLiveItemSchema = projectItemSchema.extend(projectLiveFieldsSchema.shape);
export type ProjectLiveItem = z.infer<typeof projectLiveItemSchema>;

export const projectLivePageSchema = z.object({
  items: z.array(projectLiveItemSchema),
  nextCursor: z.string().nullable(),
});
export type ProjectLivePage = z.infer<typeof projectLivePageSchema>;

/** GET /v1/projects/{projectId} in phase 2: the phase 1 detail plus the live fields. */
export const projectLiveDetailSchema = projectDetailSchema.extend(projectLiveFieldsSchema.shape);
export type ProjectLiveDetail = z.infer<typeof projectLiveDetailSchema>;

// ---- GET /v1/projects/{projectId}/modules ----

/** One connected module of a project: a tab. */
export const projectModuleSchema = z.object({
  key: moduleKeySchema,
  /** Display name of the module. */
  name: z.string(),
  sourceSystem: sourceSystemText,
  /** `core.source_system.name`. Show it; never type a source name. */
  sourceName: z.string(),
  feedKind: feedKindSchema,
  /** Null means connected, no data yet. */
  lastDataAt: orNull(z.iso.datetime()),
  /** Always false for catalogue and static modules. */
  stale: z.boolean(),
  countsForLive: z.boolean(),
});
export type ProjectModule = z.infer<typeof projectModuleSchema>;

/** The modules of a project, in tab order. A module that is not listed has no tab and no box. */
export const projectModulesSchema = z.object({
  projectId: z.uuid(),
  generatedAt: z.iso.datetime(),
  live: z.boolean(),
  lastDataAt: orNull(z.iso.datetime()),
  modules: z.array(projectModuleSchema),
});
export type ProjectModules = z.infer<typeof projectModulesSchema>;

// ---- GET /v1/projects/{projectId}/overview ----

/** `no_data` = connected, nothing delivered yet. `error` = this summary failed; the others did not. */
export const MODULE_SUMMARY_STATES = ['ok', 'no_data', 'error'] as const;
export const moduleSummaryStateSchema = z.enum(MODULE_SUMMARY_STATES);
export type ModuleSummaryState = z.infer<typeof moduleSummaryStateSchema>;

/** Most lines one summary carries. */
export const MODULE_SUMMARY_MAX_LINES = 6;

/**
 * One small summary of a module for the panel under the map. A value is a figure the source reported or a plain
 * count of reported rows (`valueOrigin` says which); never a total, a ratio or a score Nexus worked out. Null is "—".
 */
export const moduleSummarySchema = z.object({
  state: moduleSummaryStateSchema,
  headline: z.object({ value: orNull(z.number().int()), label: z.string() }).optional(),
  valueOrigin: valueOriginSchema.optional(),
  asOf: orNull(z.iso.datetime()).optional(),
  lines: z
    .array(
      z.object({
        /** A label from the data (a status, a company), as reported. */
        label: z.string(),
        value: orNull(z.number().int()),
      }),
    )
    .max(MODULE_SUMMARY_MAX_LINES)
    .optional(),
});
export type ModuleSummary = z.infer<typeof moduleSummarySchema>;

/**
 * The project header of the overview. The fields the contract's example carries are required; the other phase 1
 * item fields it names (`latitude`, `longitude`, `equipmentCount`) are optional (open question Q370).
 */
export const projectOverviewHeaderSchema = projectDetailSchema
  .pick({
    id: true,
    name: true,
    code: true,
    state: true,
    district: true,
    emirate: true,
    clientName: true,
    consultantName: true,
    managerName: true,
  })
  .extend(
    projectItemSchema.pick({ latitude: true, longitude: true, equipmentCount: true }).partial()
      .shape,
  )
  .extend(projectLiveFieldsSchema.shape);
export type ProjectOverviewHeader = z.infer<typeof projectOverviewHeaderSchema>;

/**
 * The header, the modules list and one summary per listed module, keyed by the module key as it is (`site_layout`).
 * A module that is not listed has no entry; a key that is not a module key is refused.
 */
export const projectOverviewSchema = z.object({
  project: projectOverviewHeaderSchema,
  modules: z.array(projectModuleSchema),
  summaries: z.partialRecord(moduleKeySchema, moduleSummarySchema),
});
export type ProjectOverview = z.infer<typeof projectOverviewSchema>;

// ---- GET /v1/admin/integrations/health (x-changed), GET /v1/admin/integrations/sources ----

/** The source of the health screen when the query names none. */
export const INTEGRATION_HEALTH_DEFAULT_SOURCE = 'datoms';

/** The query the health endpoint gains: any enabled code of `core.source_system`. */
export const integrationHealthQuerySchema = z.strictObject({
  sourceSystem: sourceSystemQuerySchema.default(INTEGRATION_HEALTH_DEFAULT_SOURCE),
});
export type IntegrationHealthQuery = z.infer<typeof integrationHealthQuerySchema>;

/** One source system Nexus knows, with the result of its last run. */
export const integrationSourceSchema = z.object({
  sourceSystem: sourceSystemText,
  sourceName: z.string(),
  enabled: z.boolean(),
  lastRunAt: orNull(z.iso.datetime()).optional(),
  lastRunOk: orNull(z.boolean()).optional(),
});
export type IntegrationSource = z.infer<typeof integrationSourceSchema>;

export const integrationSourceListSchema = z.object({ items: z.array(integrationSourceSchema) });
export type IntegrationSourceList = z.infer<typeof integrationSourceListSchema>;
