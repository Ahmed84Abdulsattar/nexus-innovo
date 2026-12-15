import { z } from 'zod';
import { pageSchema } from '../paging.js';

// Integration health (S3-06, R-61, docs/10). Needs `admin.integrations`. Everything here is read from
// Nexus's own database (`integration.sync_run`, `integration.api_call`, `integration.link_todo`,
// `core.setting`); nothing calls DATOMS, so the number of admins never changes DATOMS call volume.
//
// A property that can be null is written as a union with a bounded type, wherever it sits below the
// top level of a response: that renders as `anyOf` in OpenAPI (see apps/api common/http/dto.ts).

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);

/** The jobs that write `integration.sync_run` rows (the `job` column; `syncRunDetailsSchema` has one member each). */
export const SYNC_RUN_JOBS = [
  'catalogue_sync',
  'asset_state',
  'live_poll',
  'rollup',
  'maintenance',
  // DATOMS Customer Events (ADR 0015). The job itself is D21-03f; until it runs, its card shows "never ran".
  'events_sync',
] as const;
export type SyncRunJob = (typeof SYNC_RUN_JOBS)[number];
export const syncRunJobSchema = z.enum(SYNC_RUN_JOBS);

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
  details: orNull(z.looseObject({})),
});
export type IntegrationRun = z.infer<typeof integrationRunSchema>;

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

export const integrationHealthSchema = z.object({
  /** The database clock when the numbers were read. */
  generatedAt: z.iso.datetime(),
  sourceSystem: z.string().max(50),
  jobs: z.array(jobHealthSchema),
  budget: budgetUsageSchema,
  linkTodos: z.array(linkTodoCountSchema),
});
export type IntegrationHealth = z.infer<typeof integrationHealthSchema>;
