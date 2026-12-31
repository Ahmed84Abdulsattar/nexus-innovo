import { z } from 'zod';
import type { PermissionKey } from '../permissions.js';
import { safeText } from '../safe-text.js';
import { projectDetailSchema, projectItemSchema } from './projects.js';
import { boundedText, count, orNull } from './phase2-common.js';

/**
 * Phase 2 `modules` contract (docs/proposals/phase2/05-architecture.md section 7.1, openapi-phase2.yaml tag
 * `modules`): the live flag of a project, the modules list and the one-request overview.
 *
 * Request schemas (queries, bodies) are strict: an unknown key is 422. Answer schemas follow the phase 1 style: a key
 * the schema does not name is dropped by the parse, so it never reaches a caller.
 *
 * Viewer answers never show the name of the person who did an action (imported, published, created). The
 * `managerName` of the project header is project information from phase 1, not an action, and stays (Q371).
 */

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
  /** `core.source_system.name`. Show it; never type a source name. Bounded like the other text of an answer. */
  sourceName: boundedText,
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
        /**
         * A label from the data (a status, a company), as reported. The site layout box is the one exception: its
         * lines name what was counted (`buildings`, `levels`, `zones`), like the `assets` of a headline (Q710).
         */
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
 * item fields it names (`type`, `districtId`, `latitude`, `longitude`, `equipmentCount`) are optional (Q370). The
 * API sends them all, read as stored (`type` and `districtId` since P2-INTEG-A, Q710).
 */
export const projectOverviewHeaderSchema = projectDetailSchema
  .pick({
    id: true,
    name: true,
    code: true,
    state: true,
    district: true,
    emirate: true,
  })
  // The same three fields as the project detail. Written as a union with a length bound because they sit below
  // the top level of the answer here: that renders as `anyOf` in OpenAPI (see apps/api common/http/dto.ts).
  .extend({
    clientName: orNull(boundedText),
    consultantName: orNull(boundedText),
    managerName: orNull(boundedText),
  })
  .extend(
    projectItemSchema
      .pick({ type: true, districtId: true, latitude: true, longitude: true, equipmentCount: true })
      .partial().shape,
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

// ---- GET /v1/admin/integrations/health (x-changed) ----

/** The source of the health screen when the query names none. */
export const INTEGRATION_HEALTH_DEFAULT_SOURCE = 'datoms';

/** The query the health endpoint gains: any code of `core.source_system`, enabled or not; 422 for any other (Q670). */
export const integrationHealthQuerySchema = z.strictObject({
  sourceSystem: sourceSystemQuerySchema.default(INTEGRATION_HEALTH_DEFAULT_SOURCE),
});
export type IntegrationHealthQuery = z.infer<typeof integrationHealthQuerySchema>;

// ---- What a sync could not show, in the sync-run detail of integration health (ADR 0026, P2-50) ----

/** The kind of thing an Autodesk job could not show. */
export const SYNC_NOT_SHOWN_KINDS = [
  /** P2-50c (Q692): a hub (account) of the source that was not read at all, so none of its projects is listed. */
  'source_hub',
  'source_project',
  'model_file',
  'model_version',
  'building_shape',
  'zone',
  'floor_plan',
] as const;
export const syncNotShownKindSchema = z.enum(SYNC_NOT_SHOWN_KINDS);
export type SyncNotShownKind = z.infer<typeof syncNotShownKindSchema>;

/** Why it is not shown: fixed words only. The fix is always in the source. */
export const SYNC_NOT_SHOWN_REASONS = [
  /** P2-50c (Q692): the hub reports a region the connector does not know, so it is not read with a guessed one. */
  'hub_region_unknown',
  'no_project_code_match',
  'several_project_code_matches',
  'viewable_not_finished',
  /** P2-50: the source's region of the hub is not one the connector knows, so no viewer reference can be made. */
  'viewable_unknown_region',
  /** P2-50: two live versions of the file have one number (or a version row already holds it): none is made current. */
  'duplicate_version_number',
  /** P2-50 (Q609): the file's model belongs to another Nexus project than the one its source project feeds now. */
  'model_in_other_project',
  /** P2-50 (review M1): the floors shown are not yet those of the newest version; they wait until it is read. */
  'levels_pending_newer_version',
  'level_unit_unknown',
  'no_georeference',
  'outline_not_readable',
  'geometry_invalid',
  'too_far_from_project',
  'no_boundary',
  'no_view_for_level',
  'several_views_for_level',
  /** P2-INTEG-W (Q704): rooms of a model with no level, or on a level the model's building does not have. */
  'unknown_level',
  /**
   * Room outlines (P2-INTEG-W, Q704, Q643) and building outlines (P2-48c, Q767) not stored because the Nexus project
   * has neither a point nor a boundary to measure them from.
   */
  'no_project_point',
  /**
   * P2-OSS (ADR 0027, Q842): a Forge bucket object whose key names no job number (no `/`): it belongs to no project.
   * The fix is the key: `<job number>/<building name>/<file>.rvt` or `<job number>/<file>.rvt`.
   */
  'object_key_no_job_number',
  /** P2-OSS (Q842): a bucket object whose key has more parts, an empty part, `.` or `..`, or is too long. */
  'object_key_not_in_layout',
  'object_key_not_scopable',
  /** P2-OSS (Q842): two or more model files in one building folder of a bucket: none of them is shown. */
  'several_models_for_building',
  /** P2-OSS: a configured bucket that answered "not found" or "not allowed": none of its objects is listed. */
  'bucket_not_readable',
  /**
   * P2-OSS (Q845): the conversion that Nexus ordered for a bucket file failed, or was refused. `sourceState` is the
   * source's own status (`failed`, `timeout`) or the HTTP status of a refusal (`http_403`). Ordered again at most
   * once a day.
   */
  'translation_failed',
] as const;
export const syncNotShownReasonSchema = z.enum(SYNC_NOT_SHOWN_REASONS);
export type SyncNotShownReason = z.infer<typeof syncNotShownReasonSchema>;

/** Most lines one run keeps in `notShown[]`. `notShownCount` is the real number. */
export const SYNC_NOT_SHOWN_MAX = 200;
export const SYNC_NOT_SHOWN_NAME_MAX = 300;

/**
 * One thing an Autodesk job could not show, and why. `name` is the source's own name, shown as text.
 *
 * A COUNTED line (`count` set, P2-INTEG-W, Q703 and Q704) stands for several things of one kind and reason, with no
 * name: the source projects that match no Nexus project (one line for all of them, `projectId` null), and the rooms
 * of one project that are not zones or have no outline (one line per project and reason). A line without `count` is
 * one thing.
 */
export const syncNotShownItemSchema = z.object({
  kind: syncNotShownKindSchema,
  /** The Nexus project, when the thing is linked to one. */
  projectId: orNull(z.uuid()),
  name: orNull(z.string().max(SYNC_NOT_SHOWN_NAME_MAX)),
  reason: syncNotShownReasonSchema,
  /** How many things this line stands for, when it stands for more than a named one. */
  count: z.number().int().min(1).optional(),
  /**
   * P2-OSS: the source's own status word for this line (`translation_failed` only), shown as text, never read as a
   * Nexus state (hard rule 1).
   */
  sourceState: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,100}$/)
    .optional(),
});
export type SyncNotShownItem = z.infer<typeof syncNotShownItemSchema>;

/**
 * What the run details of an Autodesk job gain. Each run writes the job's full current list in a fixed order, so
 * the newest run alone is the whole picture. `notShownTruncated` is true exactly when the count is over the limit.
 */
export const syncNotShownDetailsSchema = z.object({
  notShown: z.array(syncNotShownItemSchema).max(SYNC_NOT_SHOWN_MAX).optional(),
  notShownCount: count.optional(),
  notShownTruncated: z.boolean().optional(),
});
export type SyncNotShownDetails = z.infer<typeof syncNotShownDetailsSchema>;
// In the health answer these fields are typed in `integrationRunDetailsSchema` (admin-integrations.ts, P2-50b).

// The source list (`GET /v1/admin/integrations/sources`) is typed in `admin-integrations.ts` beside the health answer,
// because each source names its health jobs (`SyncRunJob`; P2-50c, Q691).
