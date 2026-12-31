import { z } from 'zod';
import { pageSchema } from '../paging.js';
import { SYNC_NOT_SHOWN_MAX, syncNotShownItemSchema } from './modules.js';

// Integration health (S3-06, R-61, docs/10). Needs `admin.integrations`. Everything here is read from
// Nexus's own database (`integration.sync_run`, `integration.api_call`, `integration.link_todo`,
// `core.setting`); nothing calls DATOMS, so the number of admins never changes DATOMS call volume.
//
// A property that can be null is written as a union with a bounded type, wherever it sits below the
// top level of a response: that renders as `anyOf` in OpenAPI (see apps/api common/http/dto.ts).

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);

/**
 * `core.source_system.code` of the model source (Autodesk Platform Services / Forma, P2-28). One constant for the
 * health jobs below, the API's job-to-source map and the connector (`AUTODESK_FORMA_SOURCE_SYSTEM`, checked equal in
 * `apps/worker/test/p2-integ-w-autodesk-config.test.ts`: the connector does not depend on this package).
 */
export const AUTODESK_SOURCE_SYSTEM = 'autodesk_forma';

/**
 * `core.source_system.code` of the second model source: Revit models uploaded to Forge (Autodesk Platform Services
 * object storage) buckets (P2-OSS, ADR 0027, migration 0041). Equal to the connector's `AUTODESK_OSS_SOURCE_SYSTEM`
 * (checked in `apps/worker/test/p2-oss-config.test.ts`).
 */
export const AUTODESK_OSS_SOURCE_SYSTEM = 'autodesk_oss';

/**
 * `core.source_system.code` of the BIM model registry (migration 0028): the buildings, levels and zones that Nexus
 * takes from a model carry it. Its rows come from a model, never from a site of a source.
 */
export const BIM_REGISTRY_SOURCE_SYSTEM = 'bim';

/**
 * The sources whose rows are models, not sites (P2-50c follow-up F3, Q723): a project is never linked to one of them
 * by hand (`POST /v1/admin/projects/{id}/sources` is 422 `source_system_not_linkable`). The model source links its
 * projects by the project code (Q701), and the registry is Nexus's own. No stored fact tells them apart from a
 * source of sites yet (`core.source_system` holds only code, name and enabled), so this is the minimum list of codes
 * the decision allows, kept beside the constants it names.
 */
export const MODEL_SOURCE_SYSTEMS: readonly string[] = [
  BIM_REGISTRY_SOURCE_SYSTEM,
  AUTODESK_SOURCE_SYSTEM,
  AUTODESK_OSS_SOURCE_SYSTEM,
];

/** Whether a project can be linked by hand to a site of this source (Q723): every source but the model ones. */
export const isSiteLinkSource = (sourceSystem: string): boolean =>
  !MODEL_SOURCE_SYSTEMS.includes(sourceSystem);

/** The jobs that write `integration.sync_run` rows (the `job` column; `syncRunDetailsSchema` has one member each). */
export const SYNC_RUN_JOBS = [
  'catalogue_sync',
  'asset_state',
  'live_poll',
  'rollup',
  'maintenance',
  // DATOMS Customer Events (ADR 0015). The job itself is D21-03f; until it runs, its card shows "never ran".
  'events_sync',
  // The model source's catalogue and its steps: link and track, levels and plans, the model sync, the zones (P2-28,
  // P2-39, P2-50, P2-51; Q601). Its rows carry the model source's own code (`autodesk_forma`), not `datoms`.
  'bim_source_sync',
] as const;
export type SyncRunJob = (typeof SYNC_RUN_JOBS)[number];
export const syncRunJobSchema = z.enum(SYNC_RUN_JOBS);

/**
 * The jobs the health answer lists for each source system (`?sourceSystem=`, P2-50b, Q670), in this order. The
 * maintenance and rollup jobs are Nexus's own (their rows have `source_system = 'nexus'`); they are listed with
 * DATOMS, as in phase 1. A known source system with no entry here lists no job. Code wiring, not data: a job is code.
 */
export const INTEGRATION_HEALTH_JOBS: Readonly<Record<string, readonly SyncRunJob[]>> = {
  datoms: ['catalogue_sync', 'asset_state', 'live_poll', 'rollup', 'maintenance', 'events_sync'],
  [AUTODESK_SOURCE_SYSTEM]: ['bim_source_sync'],
  // P2-OSS: the same job, run once per model source; each source's rows carry its own code.
  [AUTODESK_OSS_SOURCE_SYSTEM]: ['bim_source_sync'],
};

/**
 * The jobs whose `sync_run` rows carry the code of the source they ran for (P2-OSS): one job, one run per model
 * source. For them the source of a row is the source asked about, when that source lists the job.
 */
export const PER_SOURCE_JOBS: readonly SyncRunJob[] = ['bim_source_sync'];

/**
 * The source systems whose calls the worker records in `integration.api_call` (the DATOMS budget tracker, ADR 0005).
 * The health answer's `budget` is null for every other source (P2-50b review L3, Q676): it records no call, so its
 * call counts are not known, never 0. Code wiring, like the jobs above.
 */
export const API_CALL_SOURCES: readonly string[] = ['datoms'];

/** The jobs of one source system for the health answer; none for a source with no entry. */
export function integrationHealthJobsOf(sourceSystem: string): readonly SyncRunJob[] {
  return Object.prototype.hasOwnProperty.call(INTEGRATION_HEALTH_JOBS, sourceSystem)
    ? INTEGRATION_HEALTH_JOBS[sourceSystem]!
    : [];
}

/** The values of the `integration.sync_run.status` CHECK constraint. */
export const SYNC_RUN_STATUSES = ['running', 'ok', 'partial', 'failed', 'skipped'] as const;
export type SyncRunStatus = (typeof SYNC_RUN_STATUSES)[number];
export const syncRunStatusSchema = z.enum(SYNC_RUN_STATUSES);

/** The values of the `integration.link_todo.entity_type` CHECK constraint. */
export const LINK_TODO_KINDS = ['site', 'asset', 'asset_type', 'status_value'] as const;
export type LinkTodoKind = (typeof LINK_TODO_KINDS)[number];

/** Longest time range the run list reads (days). `sync_run` is kept 90 days (`retention.sync_run_days`). */
export const RUNS_MAX_RANGE_DAYS = 92;
export const RUNS_DEFAULT_RANGE_DAYS = 7;
export const RUNS_MAX_LIMIT = 100;
export const RUNS_DEFAULT_LIMIT = 25;

/** Why the `details` of a run are shown or not: there are none (older rows), they did not match the typed shape, or they are too large. */
export const runDetailsStateSchema = z.enum(['ok', 'none', 'unreadable', 'too_large']);

/**
 * Most JSON characters of a run's `details` in an answer. `bim_source_sync` may carry 200 `notShown` lines with the
 * source's own names (up to 300 characters each), so its newest run in the health answer gets more room: that answer
 * is the one place where an admin reads the list (P2-50b, Q671). A list that still does not fit is cut from its end
 * and says so with `notShownTruncated: true`; `notShownCount` stays the real number.
 */
export const RUN_DETAILS_MAX_CHARS = 20_000;
export const HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS = 100_000;

/**
 * A run's `details` in an answer: the typed `SyncRunDetails` of its job (`packages/shared` sync-run.ts), checked
 * against that schema before it leaves the API. Every job's own members pass as they are (a loose object); this
 * names the members that the jobs share and that the model source's job adds (P2-50, ADR 0026):
 * - `warnings`: the job's typed warnings, each with its fixed `code`. `bim_source_sync` adds `model_files_failed`
 *   (`count`), `source_project_ambiguous` (`kept`, `others`: the source's own project ids),
 *   `source_project_ambiguous_more` (`count`), `step_cut` (`step`, `reason`, Q705) and `walks_behind`
 *   (`oldestWalkHours`, `projects`, Q702).
 * - `notShown`, `notShownCount`, `notShownTruncated`: what the model sync could not show, and why
 *   (`SyncNotShownItem`). The job's full current list, in a fixed order, at most 200 lines.
 */
export const integrationRunDetailsSchema = z.looseObject({
  warnings: z.array(z.looseObject({ code: z.string().max(64) })).optional(),
  notShown: z.array(syncNotShownItemSchema).max(SYNC_NOT_SHOWN_MAX).optional(),
  /** How many lines the full list has, also when it is over 200. */
  notShownCount: z.number().int().min(0).optional(),
  /** True when lines were left out: by the worker (over 200) or by this answer (over its size limit). */
  notShownTruncated: z.boolean().optional(),
});
export type IntegrationRunDetails = z.infer<typeof integrationRunDetailsSchema>;

/**
 * One job run as stored. `details` is the typed `SyncRunDetails` of the job (packages/shared sync-run.ts),
 * checked against that schema before it leaves the API; it carries counts and codes only, never a DATOMS
 * body. `error` holds the sanitised message the worker stored for a failed run, cut to 300 characters.
 */
export const integrationRunSchema = z.object({
  /** integration.sync_run.id (bigint) as text. */
  id: z.string().regex(/^\d{1,19}$/),
  job: syncRunJobSchema,
  status: syncRunStatusSchema,
  startedAt: z.iso.datetime(),
  finishedAt: orNull(z.iso.datetime()),
  /** finished_at - started_at; null while the run has no finish time. */
  durationMs: orNull(z.number().int().min(0)),
  itemsRead: z.number().int().min(0),
  itemsWritten: z.number().int().min(0),
  apiCalls: z.number().int().min(0),
  creditsUsed: z.number().int().min(0),
  /** As the poll stored it: now minus the newest packet time at the end of that run. Null when the run had none. */
  lagSeconds: orNull(z.number().int().min(0)),
  error: orNull(z.object({ message: orNull(z.string().max(300)) })),
  detailsState: runDetailsStateSchema,
  details: orNull(integrationRunDetailsSchema),
});
export type IntegrationRun = z.infer<typeof integrationRunSchema>;

/**
 * The newest `notShown[]` list of a job, when its newest run wrote none (P2-50b review M1, Q675): a `bim_source_sync`
 * run cut by its time limit or its budget, or whose model sync step failed, makes no list, and the list of the run
 * before it still says what is not shown. Read from the newest run of the last 92 days whose details have
 * `notShown`, with the same 100,000 character limit and the same cutting as `lastRun` (Q671).
 */
export const notShownRunSchema = z.object({
  /** integration.sync_run.id (bigint) as text: the run that wrote the list. */
  id: z.string().regex(/^\d{1,19}$/),
  startedAt: z.iso.datetime(),
  /** Left out for a caller without all projects, as in `lastRun.details` (Q672); the counts stay. */
  notShown: z.array(syncNotShownItemSchema).max(SYNC_NOT_SHOWN_MAX).optional(),
  /** How many lines the full list has, also when it is over 200. */
  notShownCount: z.number().int().min(0),
  /** True when lines were left out: by the worker (over 200) or by this answer (over its size limit). */
  notShownTruncated: z.boolean(),
});
export type NotShownRun = z.infer<typeof notShownRunSchema>;

/** Query of GET /v1/admin/integrations/runs. Always time-bounded: without `from` the range starts 7 days before `to`. Newest first. */
export const integrationRunsQuerySchema = z.object({
  job: syncRunJobSchema,
  status: syncRunStatusSchema.optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(RUNS_MAX_LIMIT).default(RUNS_DEFAULT_LIMIT),
  cursor: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe('Opaque; copy `nextCursor` from the last page.'),
  /**
   * P2-OSS: the source whose runs are listed, for a job that runs once per model source (`bim_source_sync`: Forma
   * or the Forge buckets). Left out: the job's first source (`autodesk_forma`), as before. Ignored for other jobs.
   */
  sourceSystem: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,59}$/)
    .optional()
    .describe(
      'For bim_source_sync: the model source (autodesk_forma or autodesk_oss). Default autodesk_forma.',
    ),
});
export type IntegrationRunsQuery = z.infer<typeof integrationRunsQuerySchema>;
export const integrationRunPageSchema = pageSchema(integrationRunSchema);
export type IntegrationRunPage = z.infer<typeof integrationRunPageSchema>;

/** A warning code seen in the runs of the last 24 hours, with how many runs carried it. */
export const jobWarningCountSchema = z.object({
  code: z.string().regex(/^[a-z][a-z0-9_]{0,49}$/),
  /** Runs in the last 24 h whose `details.warnings` hold this code. */
  runs: z.number().int().min(1),
  lastSeenAt: z.iso.datetime(),
});

/** Live poll lag as the newest run that reported one stored it (not recomputed). */
export const pollLagSchema = z.object({
  lagSeconds: orNull(z.number().int().min(0)),
  /** `started_at` of the run that stored it. */
  measuredAt: z.iso.datetime(),
  /** The oldest packet time written by that run (`details.oldestTsWritten`). */
  oldestTsWritten: orNull(z.iso.datetime()),
});

/** Rollup progress from the newest rollup run that has details (an idle tick writes no row). */
export const rollupProgressSchema = z.object({
  measuredAt: z.iso.datetime(),
  doneThroughFiveMin: orNull(z.iso.datetime()),
  doneThroughHour: orNull(z.iso.datetime()),
  doneThroughDay: orNull(z.iso.datetime()),
  pendingLate: z.number().int().min(0),
  retrying: z.number().int().min(0),
  budgetReached: z.boolean(),
  /** Buckets still waiting as the `backlog` warning of that run reported; null when the run carried none. */
  backlogBuckets: orNull(z.number().int().min(0)),
});

export const jobHealthSchema = z.object({
  job: syncRunJobSchema,
  /** The newest run by `started_at`, whatever its status; null when the job never ran. */
  lastRun: orNull(integrationRunSchema),
  /** `finished_at` of the newest run with status `ok`. */
  lastSuccessAt: orNull(z.iso.datetime()),
  /** `finished_at` of the newest run with status `ok` or `partial` (it ran to the end, with warnings). */
  lastCompletedAt: orNull(z.iso.datetime()),
  runs24h: z.number().int().min(0),
  failed24h: z.number().int().min(0),
  partial24h: z.number().int().min(0),
  skipped24h: z.number().int().min(0),
  /** Only for `live_poll`; null for the other jobs and when no run stored a lag. */
  lag: orNull(pollLagSchema),
  /** Only for `rollup`; null for the other jobs and before the first rollup run with details. */
  rollup: orNull(rollupProgressSchema),
  /** Warning codes of the last 24 h, most frequent first (at most 20). */
  warnings24h: z.array(jobWarningCountSchema),
  /**
   * Only for `bim_source_sync`, and only when `lastRun` has no `notShown[]`: the newest list of the last 92 days and
   * the run that wrote it (Q675). null otherwise; the list is then in `lastRun.details`, or there is none.
   */
  notShownRun: orNull(notShownRunSchema),
});
export type JobHealth = z.infer<typeof jobHealthSchema>;

export const BUDGET_WINDOWS = ['1h', '24h', '30d'] as const;

/**
 * The logical endpoint names the worker stores in `integration.api_call.endpoint`, by which the budget windows split
 * the calls. The API may not import the DATOMS client, so a datoms-client test keeps these equal to its `ENDPOINT_*`
 * constants (`health-endpoint-names.test.ts`).
 */
export const API_CALL_ENDPOINTS = {
  assetsList: 'assets.list',
  eventsList: 'events.list',
  sitesList: 'sites.list',
} as const;

/** `integration.api_call` summed over one window. Numbers as stored; no caps are invented. */
export const budgetWindowSchema = z.object({
  window: z.enum(BUDGET_WINDOWS),
  calls: z.number().int().min(0),
  /** Calls to `assets.list` (counted against the request limit, no bulk credits). */
  listCalls: z.number().int().min(0),
  /**
   * `calls` minus `listCalls`, `eventCalls` and `siteCalls`: the bulk reads (`telemetry.bulk`), and any other
   * endpoint that has no count of its own here. The parts add up to `calls`.
   */
  bulkCalls: z.number().int().min(0),
  /** Calls to `events.list` (DATOMS Customer Events, ADR 0015; their own request limits, no bulk credits). */
  eventCalls: z.number().int().min(0),
  /**
   * Calls to `sites.list` (DATOMS List Sites, D21-06: its own request limit, no credits), as the worker recorded them.
   * Not part of `bulkCalls`. Always sent; optional only for older clients (additive).
   */
  siteCalls: z.number().int().min(0).optional(),
  /** Sum of `credits` as the worker recorded it (as charged, or the estimate for a timeout). */
  credits: z.number().int().min(0),
  /** `http_status` 0 or 400 and above, or an `error_code`. */
  errors: z.number().int().min(0),
  /** `http_status` 429. */
  rateLimited: z.number().int().min(0),
});
export type BudgetWindow = z.infer<typeof budgetWindowSchema>;

/** The `X-RateLimit-*` values of the newest call, as the worker stored them (a missing value is null). */
export const latestRateLimitSchema = z.object({
  at: z.iso.datetime(),
  endpoint: z.string().max(100),
  unit: orNull(z.string().max(50)),
  limit: orNull(z.number().min(0)),
  remaining: orNull(z.number().min(0)),
  reset: orNull(z.number().min(0)),
});

export const budgetUsageSchema = z.object({
  windows: z.array(budgetWindowSchema),
  /** `core.setting` `budget.max_share`. The worker also applies `DATOMS_MAX_SHARE_CEILING` from its own environment, which is not visible here. */
  configuredShare: orNull(z.number().min(0)),
  /** The newest `api_call` within 30 days. */
  lastCallAt: orNull(z.iso.datetime()),
  latestRateLimit: orNull(latestRateLimitSchema),
});
export type BudgetUsage = z.infer<typeof budgetUsageSchema>;

export const linkTodoCountSchema = z.object({
  entityType: z.enum(LINK_TODO_KINDS),
  /** Rows with status `open`. */
  open: z.number().int().min(0),
});

/**
 * Most characters of a source code in the health and source answers: the same 60 as `?sourceSystem=`
 * (`sourceSystemQuerySchema`), so every code health takes it can also answer, and every listed code can be asked for
 * (P2-50c review N2; the health answer said 50 before, so a code of 51 to 60 was a 500). A longer code is not listed.
 */
export const INTEGRATION_SOURCE_CODE_MAX = 60;

export const integrationHealthSchema = z.object({
  /** The database clock when the numbers were read. */
  generatedAt: z.iso.datetime(),
  sourceSystem: z.string().max(INTEGRATION_SOURCE_CODE_MAX),
  /**
   * `core.source_system.enabled` as stored, the same value as in the source list (P2-50c follow-up F2). False: the
   * source is switched off (for the model source the deploy kill switch, Q717). Its job then skips each run and
   * writes no run row, so `jobs` alone cannot show it.
   */
  enabled: z.boolean(),
  jobs: z.array(jobHealthSchema),
  /** null for a source that records no `integration.api_call` rows (`API_CALL_SOURCES`; Q676): shown as "—", never 0. */
  budget: orNull(budgetUsageSchema),
  linkTodos: z.array(linkTodoCountSchema),
});
export type IntegrationHealth = z.infer<typeof integrationHealthSchema>;

// ---- GET /v1/admin/integrations/sources (P2-50c, Q691) ----

/** Most characters of `core.source_system.name` in the source list (the rows come from migrations; all are short). */
export const INTEGRATION_SOURCE_NAME_MAX = 200;

/**
 * The newest run of the source's OWN jobs (`INTEGRATION_HEALTH_JOBS` whose rows carry the source's code), by
 * `started_at`, whatever its status. The status is the stored one, never a yes or no worked out from it (Q691). For
 * `datoms`, Nexus's own `rollup` and `maintenance` (rows of `nexus`) are listed in `jobs` but never taken here, so a
 * Nexus job never hides a failing DATOMS poll (review N1).
 */
export const integrationSourceLastRunSchema = z.object({
  job: syncRunJobSchema,
  status: syncRunStatusSchema,
  startedAt: z.iso.datetime(),
});
export type IntegrationSourceLastRun = z.infer<typeof integrationSourceLastRunSchema>;

/**
 * One source system Nexus knows (`core.source_system`), enabled or not, as the health route takes it (Q670): its
 * code, its name, whether it is enabled, the jobs its health answer lists (none for a source with no entry in
 * `INTEGRATION_HEALTH_JOBS`) and its newest run (null when none of those jobs ever ran).
 */
export const integrationSourceSchema = z.object({
  sourceSystem: z.string().max(INTEGRATION_SOURCE_CODE_MAX),
  sourceName: z.string().max(INTEGRATION_SOURCE_NAME_MAX),
  enabled: z.boolean(),
  jobs: z.array(syncRunJobSchema),
  lastRun: orNull(integrationSourceLastRunSchema),
});
export type IntegrationSource = z.infer<typeof integrationSourceSchema>;

/** Every source system, by code. */
export const integrationSourceListSchema = z.object({ items: z.array(integrationSourceSchema) });
export type IntegrationSourceList = z.infer<typeof integrationSourceListSchema>;
