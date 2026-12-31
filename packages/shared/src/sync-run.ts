import { z } from 'zod';
import { SYNC_NOT_SHOWN_MAX, syncNotShownItemSchema } from './schemas/modules.js';

/**
 * `integration.sync_run.details` (the catalogue_sync_details migration): the typed summary of one job run, one shape per
 * `job`. The health API (R-61) reads it through `syncRunDetailsSchema`. `sync_run.error` stays for
 * failures only. Later jobs add their own members to the union.
 */

/**
 * Nexus operational warnings of the catalogue sync. They are NOT DATOMS alerts: they never go to
 * `events.event` (alerts exactly as the source reports them) or `integration.link_todo`. A run with
 * a warning is `status = 'partial'`. Each one is also logged as `nexus.sync.warning` and counted in
 * the metric of the same name (attribute `code`); alert rules on repeats belong to S8-02.
 */
export const retireBlockedWarningSchema = z.object({
  code: z.literal('retire_blocked'),
  /** Assets that met the miss rule in this walk. */
  wouldRetire: z.number().int().min(0),
  /** Active assets before the sync. */
  active: z.number().int().min(0),
  fraction: z.number().min(0),
  maxFraction: z.number().min(0),
});

export const incompleteWalkWarningSchema = z.object({
  code: z.literal('incomplete_walk'),
  seen: z.number().int().min(0),
  total: z.number().int().min(0).nullable(),
});

/** The walk contained the same id more than once. A duplicate never stands in for a missing asset. Count only. */
export const duplicateIdsWarningSchema = z.object({
  code: z.literal('duplicate_ids'),
  count: z.number().int().min(1),
});

/** Rows that failed validation (bad id, text or nameplate too large) and were dropped. Count only. */
export const invalidRowsWarningSchema = z.object({
  code: z.literal('invalid_rows'),
  count: z.number().int().min(1),
});

/** A row, page or total cap was hit (the response is not trusted): the walk is incomplete. */
export const cappedWarningSchema = z.object({ code: z.literal('capped') });

/** Sites that would have created a project were left in the to-do list: `linking.max_projects_created_per_run` was reached. Count only. */
export const creationCappedWarningSchema = z.object({
  code: z.literal('creation_capped'),
  count: z.number().int().min(1),
});

/**
 * The source's site list answered 403 (DATOMS List Sites: the key lacks the sites read permission, Q77). The run went on
 * with the sites the asset list reports, as before D21-06, and nothing was retired.
 */
export const sitesForbiddenWarningSchema = z.object({ code: z.literal('sites_forbidden') });

/** The site walk was not complete (a page, row or total check failed, or the cap was hit): no site was retired. Counts only. */
export const sitesIncompleteWarningSchema = z.object({
  code: z.literal('sites_incomplete'),
  /** Valid sites the walk returned. */
  listed: z.number().int().min(0),
  /** The total the source reported; null when it gave none. */
  total: z.number().int().min(0).nullable(),
});

/**
 * Why a catalogue run retired no site although the site retire rule was reached (D21-06e):
 * - `over_cap`: more sites were due than `catalogue.retire_max_sites_per_run`;
 * - `empty_walk`: a complete site walk listed 0 sites while active site records of the source exist (security review
 *   M1: an empty answer never retires anything);
 * - `last_site`: retiring the due sites would leave the source with no active site seen together with them (M1);
 * - `no_overlap`: the walk lists none of the active sites seen together with the due sites before they went missing
 *   (first seen no later than the earliest last sighting of a due site; only ids that appeared after), so it cannot
 *   be trusted to say which known site is gone. It repeats on every run while that holds (D21-06e security review
 *   L1).
 */
export const SITE_RETIRE_BLOCKED_REASONS = [
  'over_cap',
  'empty_walk',
  'last_site',
  'no_overlap',
] as const;

/** The site retire rule was stopped (see `SITE_RETIRE_BLOCKED_REASONS`): none was retired. Counts and a code only. */
export const siteRetireBlockedWarningSchema = z.object({
  code: z.literal('site_retire_blocked'),
  /**
   * Sites that met the miss rule in this run; for `empty_walk`, the active site records the walk did not list (all of
   * them, so at least 1).
   */
  wouldRetire: z.number().int().min(1),
  /** `catalogue.retire_max_sites_per_run` in force. */
  maxPerRun: z.number().int().min(0),
  /** Absent only on runs written before D21-06e. */
  reason: z.enum(SITE_RETIRE_BLOCKED_REASONS).optional(),
});

/**
 * The site step failed (a budget skip, a 429, a 5xx, a network or database error): nothing was retired and the asset
 * walk went on (D21-06e security review L3). `errorCode` is the error's name and HTTP status only, never a message or
 * a response body (the same value as `details.sites.errorCode`).
 */
export const sitesFailedWarningSchema = z.object({
  code: z.literal('sites_failed'),
  errorCode: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
});

/**
 * The database's owner trigger refused a change of a project (its position, type or retirement) that the worker thought
 * was allowed, for example because an admin changed the project or its links at that moment (D21-06f). The project was
 * left as it is and the run went on. Count only.
 */
export const projectWriteRefusedWarningSchema = z.object({
  code: z.literal('project_write_refused'),
  count: z.number().int().min(1),
});

/**
 * A project could not be written because another session held its lock (a lock timeout or a deadlock, D21-06f). It was
 * left as it is; the next run tries again. Count only.
 */
export const projectWriteBusyWarningSchema = z.object({
  code: z.literal('project_write_busy'),
  count: z.number().int().min(1),
});

/**
 * Projects were retired in this run because the source stopped listing their site (ADR 0012 section 5), so they left
 * the users' maps and lists. Not a fault, but a person should know (D21-06f security review M1). Count only; the ids
 * are in `details.linking.retiredProjectIds`.
 */
export const projectsRetiredWarningSchema = z.object({
  code: z.literal('projects_retired'),
  count: z.number().int().min(1),
});

export const catalogueWarningSchema = z.discriminatedUnion('code', [
  retireBlockedWarningSchema,
  incompleteWalkWarningSchema,
  duplicateIdsWarningSchema,
  invalidRowsWarningSchema,
  cappedWarningSchema,
  creationCappedWarningSchema,
  sitesForbiddenWarningSchema,
  sitesIncompleteWarningSchema,
  siteRetireBlockedWarningSchema,
  sitesFailedWarningSchema,
  projectWriteRefusedWarningSchema,
  projectWriteBusyWarningSchema,
  projectsRetiredWarningSchema,
]);
export type CatalogueWarning = z.infer<typeof catalogueWarningSchema>;
export type CatalogueWarningCode = CatalogueWarning['code'];

/** The metric / log event name for a warning (fixed: the S8-02 alert rules use it). */
export const SYNC_WARNING_METRIC = 'nexus.sync.warning';

/**
 * What the site linking of one catalogue run did (S3-02, ADR 0012 section 4.1). Counts only: no names, no ids.
 * Absent on runs written before S3-02.
 */
export const catalogueLinkingDetailsSchema = z.object({
  /** Distinct sites resolved: those the site list gave (D21-06f) and those the assets name. */
  sites: z.number().int().min(0),
  /** Sites that already had an active link (the identity rule). */
  byIdentity: z.number().int().min(0),
  /** Links made by the exact-name rule (`linking.name_match = auto`). */
  autoLinked: z.number().int().min(0),
  /** Projects created from a site (`linking.create_projects_for_new_sites`). */
  created: z.number().int().min(0),
  /** Sites put in the to-do list with a suggested project (an exact-name match an admin confirms). */
  suggested: z.number().int().min(0),
  /** Sites put in the to-do list without a suggestion (no match, several matches, or no name). */
  unmatched: z.number().int().min(0),
  /** Links of the source that came back after being retired (`retired_at` cleared). */
  reappeared: z.number().int().min(0),
  /** Assets placed on a project (`project_id` set and a period opened). */
  assetsPlaced: z.number().int().min(0),
  /** Assets whose project differs from the one their site resolves to: left alone (an admin set it). */
  assetsKept: z.number().int().min(0),
  /**
   * Projects whose source-owned position or type the feeding link changed in this run (D21-06f; ADR 0012 section 4.4
   * as amended). Absent on runs written before D21-06.
   */
  fieldsFed: z.number().int().min(0).optional(),
  /**
   * Links retired because their site record was already retired (Q102: reopened before D21-06f). Links retired together
   * with their record are counted in `sites.retired`.
   */
  linksRetired: z.number().int().min(0).optional(),
  /** Projects retired because their `created` link was retired and no other active link exists (ADR 0012 section 5). */
  projectsRetired: z.number().int().min(0).optional(),
  /**
   * The ids of those projects (at most 100). Like `links`, this is information across projects: the health API returns
   * `details.linking` only to a caller with all projects (D21-06g).
   */
  retiredProjectIds: z.array(z.string().max(100)).max(100).optional(),
  /** The links made in this run (at most 100): site id and project id, never names. */
  links: z
    .array(
      z.object({
        siteExternalId: z.string().max(300),
        projectId: z.string().max(100),
        method: z.enum(['auto_name', 'created']),
      }),
    )
    .max(100)
    .optional(),
});
export type CatalogueLinkingDetails = z.infer<typeof catalogueLinkingDetailsSchema>;

/** What the site step of the catalogue sync did (`read` the list, `forbidden` by a 403, `disabled` by the setting, `failed`). */
export const CATALOGUE_SITES_STATES = ['read', 'forbidden', 'disabled', 'failed'] as const;

/**
 * The site step of one catalogue run (D21-06e: the source's site list, written to `core.source_site` on change only).
 * Counts and codes only: never a site id, name, type or position. Absent on runs written before D21-06.
 */
export const catalogueSitesDetailsSchema = z.object({
  state: z.enum(CATALOGUE_SITES_STATES),
  /** Valid sites the walk returned (0 unless `read`). */
  listed: z.number().int().min(0),
  /** The total the source reported; null when it gave none or nothing was read. */
  total: z.number().int().min(0).nullable(),
  /** True only for a complete walk (`read`); only complete walks count for the site retire rule. */
  complete: z.boolean(),
  inserted: z.number().int().min(0),
  updated: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  /** Retired site records that came back (`retired_at` cleared). */
  reappeared: z.number().int().min(0),
  retired: z.number().int().min(0),
  /** Rows dropped as invalid (bad id, text too long, row too large). */
  invalid: z.number().int().min(0),
  /** For `failed`: the sanitised error code (an error name or HTTP status), never a message or a response body. */
  errorCode: z
    .string()
    .regex(/^[A-Za-z0-9_.:-]{1,64}$/)
    .optional(),
});
export type CatalogueSitesDetails = z.infer<typeof catalogueSitesDetailsSchema>;

export const catalogueSyncDetailsSchema = z.object({
  job: z.literal('catalogue_sync'),
  /** Assets the source returned (duplicates included). */
  seen: z.number().int().min(0),
  /** The total the source reported (DATOMS: pagination.total); null when it gave none. */
  total: z.number().int().min(0).nullable(),
  /**
   * True only when the walk reached the last page and seen equals total. The safe-retire rule reads
   * this from the last `catalogue.retire_after_misses` runs (docs/07 section 6).
   */
  complete: z.boolean(),
  inserted: z.number().int().min(0),
  updated: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  /** Retired assets that came back (`retired_at` cleared). */
  reappeared: z.number().int().min(0),
  /** Active assets not in this walk (counted on a complete walk only). */
  missed: z.number().int().min(0),
  retired: z.number().int().min(0),
  /** Link to-do rows created or confirmed by this run. */
  linkTodos: z.number().int().min(0),
  warnings: z.array(catalogueWarningSchema),
  /** Site and asset linking (S3-02). */
  linking: catalogueLinkingDetailsSchema.optional(),
  /** The source's site list (D21-06). */
  sites: catalogueSitesDetailsSchema.optional(),
  /** Where the data came from. Absent on runs written before this field existed. */
  mode: z.enum(['live', 'fixtures']).optional(),
});
export type CatalogueSyncDetails = z.infer<typeof catalogueSyncDetailsSchema>;

/**
 * Maintenance job (S3-08, docs/07 section 5). Warnings are Nexus operational warnings like the
 * catalogue ones: a named log event and the `nexus.sync.warning` metric (attributes `code`, `job`).
 */
export const partitionMissingWarningSchema = z.object({
  code: z.literal('partition_missing'),
  /** For example 'telemetry.packet'. */
  table: z.string().max(100),
  /** The partition that should exist after the run, for example 'packet_p20261020'. */
  partition: z.string().max(100),
});

export const maintenanceStepFailedWarningSchema = z.object({
  code: z.literal('step_failed'),
  step: z.enum(['create', 'drop', 'prune_sync_run', 'analyze', 'settings', 'health']),
  table: z.string().max(100).optional(),
  /** Error name and SQLSTATE (or a redacted, capped message); never connection details. */
  message: z.string().max(200),
});

export const maintenanceWarningSchema = z.discriminatedUnion('code', [
  partitionMissingWarningSchema,
  maintenanceStepFailedWarningSchema,
]);
export type MaintenanceWarning = z.infer<typeof maintenanceWarningSchema>;

export const maintenanceDetailsSchema = z.object({
  job: z.literal('maintenance'),
  /** Partitions created in this run, per table (only tables where something was created). */
  created: z.array(z.object({ table: z.string().max(100), count: z.number().int().min(1) })),
  /** Partitions dropped in this run, per table, by name. */
  dropped: z.array(
    z.object({ table: z.string().max(100), partitions: z.array(z.string().max(100)) }),
  ),
  /** Retention settings whose configured value was unsafe or invalid; `used` is what was applied. */
  clamped: z.array(
    z.object({
      setting: z.string().max(100),
      // Stays `unknown` until the worker bounds the value it stores (a worker change; see the S3-06 report). The health API caps the whole details object at 20,000 characters.
      configured: z.unknown(),
      used: z.number(),
      reason: z.enum(['below_minimum', 'invalid', 'rounded', 'above_maximum']),
    }),
  ),
  /** Rows deleted from integration.sync_run (the newest complete catalogue runs are always kept). */
  syncRunsPruned: z.number().int().min(0),
  /**
   * Partitioned parents analysed in this run (`core.analyze_event_parents`, Q734): autovacuum analyses the leaf
   * partitions, never a parent. Absent on runs written before this field existed, and when the step failed.
   */
  analyzed: z.array(z.string().max(100)).optional(),
  /** How long the ANALYZE step took, in ms, also when it failed (capped by its 120 s statement timeout). */
  analyzeMs: z.number().int().min(0).optional(),
  warnings: z.array(maintenanceWarningSchema),
});
export type MaintenanceDetails = z.infer<typeof maintenanceDetailsSchema>;

/**
 * Live poll (S3-03, docs/07 section 5). One row per poll tick. Counts only: no values, no ids of
 * rows, nothing from the DATOMS response. Warnings are Nexus operational warnings (a log event and
 * the `nexus.sync.warning` metric), like the catalogue ones.
 */
export const livePollWarningSchema = z.discriminatedUnion('code', [
  /** Packets whose `data.time` is more than 10 minutes ahead of the server clock were rejected. */
  z.object({ code: z.literal('future_ts'), count: z.number().int().min(1) }),
  /** The bulk response named ids the catalogue does not know; an early catalogue sync was requested. */
  z.object({ code: z.literal('unknown_ids'), count: z.number().int().min(1) }),
  /** Rows that failed validation (no id, bad time, too many keys, row too large). */
  z.object({ code: z.literal('invalid_rows'), count: z.number().int().min(1) }),
  /** Packets older than the oldest partition: the latest value was written, the history row was not. */
  z.object({ code: z.literal('history_skipped'), count: z.number().int().min(1) }),
  /** New parameter keys were not added to the dictionary because a growth limit was reached (count of keys). */
  z.object({ code: z.literal('parameter_flood'), count: z.number().int().min(1) }),
  /** A poll tick slower than the interval (the next tick is skipped by the scheduler). */
  z.object({ code: z.literal('slow_poll'), durationMs: z.number().int().min(0) }),
  /** More than 100 closed buckets got late packets in one tick; only the oldest 100 are recorded in `lateBuckets`. Count of the rest. */
  z.object({ code: z.literal('late_truncated'), count: z.number().int().min(1) }),
]);
export type LivePollWarning = z.infer<typeof livePollWarningSchema>;

export const livePollDetailsSchema = z.object({
  job: z.literal('live_poll'),
  /** `fleet` = fleet-mode pages, `ids` = id mode, `none` = nothing was read (skipped). */
  requestMode: z.enum(['fleet', 'ids', 'none']),
  /** Set when nothing was read: why. */
  skipped: z.enum(['budget', 'no_assets', 'nothing_due', 'auth']).optional(),
  /** Assets asked for (id mode) or known and due (fleet mode). */
  requested: z.number().int().min(0),
  /** Rows with a usable packet. */
  rows: z.number().int().min(0),
  /** Packets written to `telemetry.packet` and `telemetry.latest_packet`. */
  written: z.number().int().min(0),
  /** Rows whose `data.time` was not newer than the stored one (not written). */
  unchanged: z.number().int().min(0),
  rejectedFuture: z.number().int().min(0),
  /** Rows for ids the catalogue does not know (skipped). */
  unknownIds: z.number().int().min(0),
  /** Rows for retired assets (skipped). */
  retiredSkipped: z.number().int().min(0),
  /** Rows with `success: false`. */
  noData: z.number().int().min(0),
  invalid: z.number().int().min(0),
  /** Written packets whose history row was skipped (older than the oldest partition). */
  historySkipped: z.number().int().min(0),
  /**
   * Written readings with no values (an empty parameter set, Q86, or only nulls, Q92): only the "last seen" time of
   * `latest_packet` moved (freshness) and the last real values stayed (Q93); no history row was written. Optional:
   * older rows do not have it. Expected for categories with no parameters, so not a warning.
   */
  emptySkipped: z.number().int().min(0).optional(),
  newParameters: z.number().int().min(0),
  newAssetParameters: z.number().int().min(0),
  /** Oldest `ts` among the packets written, or null when none. */
  oldestTsWritten: z.string().nullable(),
  /** Starts of CLOSED 5-minute buckets that received a late packet (at most 100); the rollup job re-runs only these. */
  lateBuckets: z.array(z.string().max(100)).max(100),
  /** The interval multiplier in force (1, 2 or 5; docs/07 section 4 item 3). */
  slowdown: z.union([z.literal(1), z.literal(2), z.literal(5)]),
  durationMs: z.number().int().min(0),
  warnings: z.array(livePollWarningSchema),
  mode: z.enum(['live', 'fixtures']).optional(),
});
export type LivePollDetails = z.infer<typeof livePollDetailsSchema>;

/**
 * Asset state sync (S3-03): status and location from the DATOMS asset list, written on change only.
 * Counts only.
 */
export const assetStateDetailsSchema = z.object({
  job: z.literal('asset_state'),
  /** Assets in the walk. */
  seen: z.number().int().min(0),
  complete: z.boolean(),
  /** Assets in the walk that the catalogue does not know (skipped). */
  unknown: z.number().int().min(0),
  statusChanged: z.number().int().min(0),
  locationChanged: z.number().int().min(0),
  /** New status labels (each got a `link_todo` of type `status_value`). */
  newStatusLabels: z.number().int().min(0),
  /** New status labels beyond the per-run to-do cap (not recorded this run). */
  skippedStatusLabels: z.number().int().min(0).optional(),
  mode: z.enum(['live', 'fixtures']).optional(),
});
export type AssetStateDetails = z.infer<typeof assetStateDetailsSchema>;

/**
 * Rollup job (S4-01, ADR 0007, docs/07 section 5). One row per tick that did work or hit a problem (an idle
 * tick writes nothing). Counts and watermarks only: no values, no asset ids. Warnings are Nexus operational
 * warnings (a log event and the `nexus.sync.warning` metric), like the other jobs.
 */
export const rollupWarningSchema = z.discriminatedUnion('code', [
  /** Closed periods older than the surviving source rows were skipped, never recomputed (docs/06 section 6a, I6). */
  z.object({
    code: z.literal('retention_skipped'),
    level: z.enum(['5m', '1h', '1d']),
    count: z.number().int().min(1),
  }),
  /** More late buckets were queued than the pending limit; the NEWEST requests were dropped (the queue was full). Count of buckets. */
  z.object({ code: z.literal('late_overflow'), count: z.number().int().min(1) }),
  /** The saved progress could not be read (damaged value); the job started again from the retention floors. */
  z.object({ code: z.literal('cursor_invalid') }),
  /** The retry list was full: the oldest parked period was dropped and will not be retried. Count of periods. */
  z.object({ code: z.literal('retry_overflow'), count: z.number().int().min(1) }),
  /**
   * A unit failed with a permanent error (SQLSTATE 22, 23 or 42) five ticks in a row, or kept failing with a
   * transient one for more than 24 h. It is parked and retried about once an hour (`retrying`); S8-02 alerts on it.
   */
  z.object({
    code: z.literal('unit_parked'),
    level: z.enum(['5m', '1h', '1d']),
    kind: z.enum(['normal', 'late']),
    from: z.string().max(100),
  }),
  /** After this tick closed buckets still wait (a restart or a long outage). Catch-up continues next tick. */
  z.object({ code: z.literal('backlog'), buckets: z.number().int().min(1) }),
  /** One step failed (error name and SQLSTATE only); the next tick retries from the same watermark. */
  z.object({
    code: z.literal('step_failed'),
    level: z.enum(['5m', '1h', '1d']),
    message: z.string().max(200),
  }),
  /** The tick took longer than its budget allows. */
  z.object({ code: z.literal('slow_tick'), durationMs: z.number().int().min(0) }),
]);
export type RollupWarning = z.infer<typeof rollupWarningSchema>;

export const rollupDetailsSchema = z.object({
  job: z.literal('rollup'),
  /** Closed 5-minute buckets refreshed for the first time, and rollup_5m rows they wrote. */
  buckets: z.number().int().min(0),
  bucketRows: z.number().int().min(0),
  /** Closed buckets refreshed again because they got a late packet, and the rows they wrote. */
  lateBuckets: z.number().int().min(0),
  lateRows: z.number().int().min(0),
  /**
   * Closed buckets the hourly repair found with packets missing from their rollup rows and queued as late ones (Q57);
   * they are counted in `lateBuckets` when refreshed. Optional: older rows do not have it.
   */
  repairBuckets: z.number().int().min(0).optional(),
  /** Closed hours and Dubai days combined (first time or after a late packet), and the rows written. */
  hours: z.number().int().min(0),
  hourRows: z.number().int().min(0),
  days: z.number().int().min(0),
  dayRows: z.number().int().min(0),
  /** Everything before these instants is done (5-minute: bucket end; hour: hour end; day: Dubai day end). Null before the first run. */
  doneThrough: z.object({
    fiveMin: z.string().nullable(),
    hour: z.string().nullable(),
    day: z.string().nullable(),
  }),
  /** Late buckets still waiting for the next tick. */
  pendingLate: z.number().int().min(0),
  /** Units parked in this tick, and units now waiting in the hourly retry list (older rows: 0). */
  parked: z.number().int().min(0).default(0),
  retrying: z.number().int().min(0).default(0),
  /** The tick stopped starting new work because its time budget was used. */
  budgetReached: z.boolean(),
  durationMs: z.number().int().min(0),
  warnings: z.array(rollupWarningSchema),
});
export type RollupDetails = z.infer<typeof rollupDetailsSchema>;

/**
 * Events sync (ADR 0015, D21-03f; schema D21-03d): one row per tick that read DATOMS Customer Events or changed state.
 * Counts, windows and codes only: never an event id, message, rule value or anything else from a DATOMS body.
 * Warnings are Nexus operational warnings (a log event and the `nexus.sync.warning` metric), like the other jobs; they
 * are never written to `events.event`.
 */
export const eventsSyncWarningSchema = z.discriminatedUnion('code', [
  /** The events endpoint answered 403 (the key lacks `events_read`, Q77): the job is off and retries now and then. */
  z.object({ code: z.literal('events_forbidden') }),
  /** `events.enabled` is false: the job reads nothing. */
  z.object({ code: z.literal('events_disabled') }),
  /** Events whose asset or site Nexus does not know yet: stored with no link (visible to nobody) and counted. */
  z.object({ code: z.literal('unresolved_entities'), count: z.number().int().min(1) }),
  /** Events older than the oldest `events.event` partition: not stored. */
  z.object({ code: z.literal('history_skipped'), count: z.number().int().min(1) }),
  /** A window was halved after a 504, a timeout, or because it did not fit a tick's calls (how many times in this run). */
  z.object({ code: z.literal('window_shrunk'), count: z.number().int().min(1) }),
  /** A window reported `total_capped` and was split (how many times in this run). */
  z.object({ code: z.literal('total_capped'), count: z.number().int().min(1) }),
  /** Events or `rule_params` elements failed validation and were dropped (events dropped). */
  z.object({ code: z.literal('invalid_events'), count: z.number().int().min(1) }),
  /** A known event id came back with another `generated_at`: both rows are kept (count of such events). */
  z.object({ code: z.literal('event_time_changed'), count: z.number().int().min(1) }),
  /** The catch-up started at `now - events.backfill_days`, later than the last complete window: older events are not read. */
  z.object({ code: z.literal('backfill_limited') }),
  /** The saved cursor could not be read (damaged value) and was replaced (D21-03f, like the rollup job). */
  z.object({ code: z.literal('cursor_invalid') }),
  /**
   * A due sweep made no progress for a whole `events.sweep_interval_minutes` (D21-03f security re-check N2): events
   * DATOMS records late may be missing until it catches up.
   */
  z.object({ code: z.literal('sweep_starved') }),
  /**
   * The sweep met a stretch DATOMS caps even at the shortest window or at one instant (more than 100,000 events there:
   * `totalCapped`) and went on past it (D21-03f re-check 3 L1): events there may be missing (count of such stretches).
   * A stretch that is only more than a tick's pages is read page by page instead, never skipped.
   */
  z.object({ code: z.literal('sweep_instant_skipped'), count: z.number().int().min(1) }),
  /**
   * A page write (or the resolve pass) was rolled back because its transaction ran past the store's time limit (90 s,
   * under the API's 120 s "as of" margin; D21-04h security re-check Low-1): nothing of it was stored, and it is read
   * again next tick (count of such rollbacks).
   */
  z.object({ code: z.literal('store_too_slow'), count: z.number().int().min(1) }),
]);
export type EventsSyncWarning = z.infer<typeof eventsSyncWarningSchema>;

/** The kinds of window one run reads (ADR 0015 section 2): the recent poll, the hourly sweep, the catch-up. */
export const EVENTS_WINDOW_KINDS = ['poll', 'sweep', 'catchup'] as const;

export const eventsSyncDetailsSchema = z.object({
  job: z.literal('events_sync'),
  mode: z.enum(['live', 'fixtures']),
  /** `on` = reading; `forbidden` = switched off by a 403 (retrying); `disabled` = `events.enabled` is false. */
  state: z.enum(['on', 'forbidden', 'disabled']),
  /** The windows read (or started) in this run, in order. */
  windows: z
    .array(
      z.object({
        kind: z.enum(EVENTS_WINDOW_KINDS),
        /** ISO 8601 with an offset (security review L7). */
        from: z.iso.datetime({ offset: true }),
        to: z.iso.datetime({ offset: true }),
        pages: z.number().int().min(0),
        /** Every page of the window was read. Only a complete window moves `readThrough`. */
        complete: z.boolean(),
      }),
    )
    .max(20),
  /** DATOMS events calls made. */
  calls: z.number().int().min(0),
  /** Events in the pages read (valid ones). */
  received: z.number().int().min(0),
  /** New rows in `events.event`. */
  inserted: z.number().int().min(0),
  /** Events read again that were already stored (nothing written). */
  alreadyStored: z.number().int().min(0),
  /** Stored events whose empty asset or project link was filled in this run. */
  linked: z.number().int().min(0),
  /** Events stored with no link (unknown asset or site, or another entity type). */
  unresolved: z.number().int().min(0),
  /** Events rejected whole (no usable id or time, too large). */
  invalid: z.number().int().min(0),
  /** `rule_params` elements dropped as invalid. */
  paramsDropped: z.number().int().min(0),
  /** `rule_params` elements removed as positions before storing (ADR 0015 section 7). */
  positionRedacted: z.number().int().min(0),
  /** Events older than the oldest partition (not stored). */
  historySkipped: z.number().int().min(0),
  /** Known ids that came back with another `generated_at`. */
  timeChanged: z.number().int().min(0),
  /** End of the last window read completely (ISO); null before the first one. */
  readThrough: z.iso.datetime({ offset: true }).nullable(),
  warnings: z.array(eventsSyncWarningSchema),
});
export type EventsSyncDetails = z.infer<typeof eventsSyncDetailsSchema>;

/**
 * `bim_source_sync` (P2-28): the worker job that copies the model source's projects, folders, files and versions
 * into the catalogue (`bim.source_*`). Counts and fixed codes only: never a name, a path or an id of the source.
 *
 * Nexus operational warnings, not alerts of a source. A run with a warning, or one that was cut, is `partial`.
 */
export const BIM_SOURCE_SYNC_JOB = 'bim_source_sync';

export const BIM_SOURCE_SYNC_PARTS = ['projects', 'walks', 'versions', 'steps'] as const;

export const bimSourceSyncWarningSchema = z.discriminatedUnion('code', [
  /** Settings that were missing or invalid; the default in code was used. Key names only. */
  z.object({ code: z.literal('settings_invalid'), keys: z.array(z.string().max(100)).max(20) }),
  /** `catalogue.retire_after_misses` is missing or invalid: this run counted no miss and retired nothing. */
  z.object({ code: z.literal('retire_disabled') }),
  /** The request budget of the source refused a call: the part stopped and goes on at a later run. */
  z.object({ code: z.literal('budget'), part: z.enum(BIM_SOURCE_SYNC_PARTS) }),
  /** The maximum run time was reached: what was complete is kept, the rest goes on at the next run. */
  z.object({ code: z.literal('time_limit'), part: z.enum(BIM_SOURCE_SYNC_PARTS) }),
  /** The project list could not be read to its end, or dropped rows: no project was counted as missed. */
  z.object({ code: z.literal('projects_incomplete') }),
  /** A complete read came back empty where rows were known: it counts for nothing (no miss). */
  z.object({
    code: z.literal('empty_read'),
    part: z.enum(BIM_SOURCE_SYNC_PARTS),
    count: z.number().int().min(1),
  }),
  /** Folder walks that ended incomplete (a depth limit, a dropped row) or failed: nothing of them was retired. */
  z.object({ code: z.literal('walks_incomplete'), count: z.number().int().min(1) }),
  /** Rows of the source that were dropped as unusable (too long, no parent, a changed kind). Count only. */
  z.object({ code: z.literal('invalid_rows'), count: z.number().int().min(1) }),
  /** Tracked files whose version list could not be read. Count only. */
  z.object({ code: z.literal('versions_failed'), count: z.number().int().min(1) }),
  /** A step of another task (mark tracked, levels and views) threw. Its name is a fixed code of the worker. */
  z.object({ code: z.literal('step_failed'), step: z.string().regex(/^[a-z0-9_-]{1,64}$/) }),
  /**
   * P2-INTEG-W (Q705): a step stopped early and goes on at the next run (`steps[].status = 'cut'`): the source's
   * request budget refused a read, or the run's time was up. The run is `partial`, so a step that is cut at every
   * run shows on integration health.
   */
  z.object({
    code: z.literal('step_cut'),
    step: z.string().regex(/^[a-z0-9_-]{1,64}$/),
    reason: z.enum(['budget', 'time_limit']),
  }),
  /**
   * P2-INTEG-W (Q702): the folder walks are behind. `projects` live linked projects last finished a walk longer ago
   * than twice `bim.source_linked_walk_hours`, and at least 24 hours (P2-50c follow-up F1); `oldestWalkHours` is the
   * age, in whole hours, of the oldest of those walks. At the design target
   * the folder budget, not `bim.source_linked_walk_hours`, sets how often a project is walked, so the lag is shown
   * and the run is `partial`. A linked project never walked is not counted: it is walked first.
   */
  z.object({
    code: z.literal('walks_behind'),
    oldestWalkHours: z.number().int().min(24),
    projects: z.number().int().min(1),
  }),
  /**
   * P2-50 (review M3): model files whose rows the database refused, in this run or in an earlier one whose 24 hour
   * back-off has not ended yet. What they showed before stays. Count only.
   */
  z.object({ code: z.literal('model_files_failed'), count: z.number().int().min(1) }),
  /**
   * P2-50 (review M2): source projects that report the code of a Nexus project that another source project already
   * feeds. The link stays where it was (`kept`), the others are not linked. The source's own project ids.
   */
  z.object({
    code: z.literal('source_project_ambiguous'),
    kept: z.string().min(1).max(500),
    others: z.array(z.string().min(1).max(500)).min(1).max(10),
  }),
  /**
   * P2-50 (re-check L5): the Nexus projects with such a newcomer beyond the first 10 `source_project_ambiguous`
   * warnings of a run. Count only, so the other warnings of the run are never pushed out of the list.
   */
  z.object({ code: z.literal('source_project_ambiguous_more'), count: z.number().int().min(1) }),
]);
export type BimSourceSyncWarning = z.infer<typeof bimSourceSyncWarningSchema>;

const count = z.number().int().min(0);
/** What one part wrote: new rows, changed rows, rows retired after the miss rule, retired rows listed again. */
const bimSourceWrittenSchema = z.object({
  seen: count,
  inserted: count,
  updated: count,
  retired: count,
  revived: count,
});

export const bimSourceSyncDetailsSchema = z.object({
  job: z.literal(BIM_SOURCE_SYNC_JOB),
  /** The project list. `listed` false: not due in this run (it is read once a day). */
  projects: bimSourceWrittenSchema.extend({ listed: z.boolean(), complete: z.boolean() }),
  /** The folder walks: how many projects were due, walked to the end, complete, and left for a later run. */
  walks: bimSourceWrittenSchema.extend({ due: count, done: count, complete: count, left: count }),
  /** The version lists of the tracked files. */
  versions: bimSourceWrittenSchema.extend({ files: count, read: count, left: count }),
  /** The steps of other tasks, in the order they ran. */
  steps: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9_-]{1,64}$/),
        status: z.enum(['ok', 'cut', 'failed', 'skipped']),
        read: count,
        written: count,
      }),
    )
    .max(10),
  /** Requests the connector reported for this run (retries included where the connector counts them). */
  calls: count,
  warnings: z.array(bimSourceSyncWarningSchema).max(30),
  /**
   * What the model sync could not show, and why (ADR 0026, P2-50; `SyncNotShownItem`): the job's FULL current
   * list, in a fixed order, at most `SYNC_NOT_SHOWN_MAX` lines. `notShownCount` is the real number and
   * `notShownTruncated` is true exactly when it is over the limit. Absent when no step of the run made the list
   * (the model sync is not part of the run, or it did not finish): then the newest run that has it still holds.
   */
  notShown: z.array(syncNotShownItemSchema).max(SYNC_NOT_SHOWN_MAX).optional(),
  notShownCount: count.optional(),
  notShownTruncated: z.boolean().optional(),
});
export type BimSourceSyncDetails = z.infer<typeof bimSourceSyncDetailsSchema>;

export const syncRunDetailsSchema = z.discriminatedUnion('job', [
  catalogueSyncDetailsSchema,
  maintenanceDetailsSchema,
  livePollDetailsSchema,
  assetStateDetailsSchema,
  rollupDetailsSchema,
  eventsSyncDetailsSchema,
  bimSourceSyncDetailsSchema,
]);
export type SyncRunDetails = z.infer<typeof syncRunDetailsSchema>;
