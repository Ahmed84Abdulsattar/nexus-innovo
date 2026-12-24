import { z } from 'zod';

/**
 * Which `core.setting` keys an admin screen or API endpoint may write (S9 settings admin, Q53).
 *
 * Default deny. Only the keys in ADMIN_EDITABLE_SETTINGS can be written through the API, each with its
 * own zod schema (type and bounds). Every other key is deploy-only: set by migrations, seeds and
 * deployment, never by a user. That matters because `nexus_api` has INSERT and UPDATE on
 * `core.setting`, and the DATOMS quota is shared by the whole organisation (ADR 0005): the keys that
 * decide how much of it a worker spends (`budget.*`, `poll.*`) must not be reachable from a request.
 * Retention, privacy, linking and the catalogue retire rules are closed for the same reason.
 *
 * Two layers, so a bug in one is not enough:
 *   1. This allowlist, checked by the settings-write endpoint before it writes. A refused key is a 403
 *      (the key is known, the caller may not change it); an unknown key is a 404; an invalid value is a 422.
 *   2. A database trigger (`core.guard_setting_write`, migration 0011) that refuses writes by any member
 *      of `nexus_api` to the sensitive prefixes, whatever the code does.
 *
 * Adding a key to `core.setting` means classifying it here: the test in
 * packages/shared/test/settings.test.ts parses db/schema.sql and fails on an unclassified key.
 */
export const ADMIN_EDITABLE_SETTINGS = {
  /** Stale label (ADR 0013, Q8). 60 s to 1 h. The API never shows less than twice the asset type's poll interval (ADR 0006), whatever is stored here. */
  'display.stale_after_seconds': z.number().int().min(60).max(3_600),
  /** Offline label: newest packet older than this (ADR 0013, docs/10). 1 h to 30 days; default 24 h. */
  'display.offline_after_seconds': z.number().int().min(3_600).max(2_592_000),
  /** Catalogue sync interval. The worker accepts 5 to 1440 and falls back to 60 otherwise. */
  'catalogue.interval_minutes': z.number().int().min(15).max(1_440),
  /** Minutes between audited sign-ins of one user (docs/08 section 2 step 6). */
  'audit.sign_in_gap_minutes': z.number().int().min(5).max(1_440),
} as const;

export type AdminEditableSettingKey = keyof typeof ADMIN_EDITABLE_SETTINGS;

/**
 * Keys that exist in `core.setting` (db/schema.sql) and are NOT editable through the API. Listed
 * exactly, so a new key cannot slip in unclassified (the test compares this with the seed).
 * The database trigger (migration 0011) goes further: it refuses a `nexus_api` member every key that is not
 * in ADMIN_EDITABLE_SETTINGS, with the same type and bounds (a test compares the two).
 */
export const DEPLOY_ONLY_SETTING_KEYS = [
  'poll.interval_seconds',
  'poll.subset_external_ids',
  'poll.asset_list_interval_seconds',
  'privacy.location_withheld_category_ids',
  // The DATOMS categories whose positions an admin has reviewed (Q71, migration 0013). Deploy-only like the
  // withheld list: it decides which positions are stored and shown, and the database guard (0011) allows the
  // API numbers only. An admin review screen needs its own migration and review (S9 backlog note, docs/06).
  'privacy.location_reviewed_category_ids',
  // Which parameter category feeds the energy box: seeded by migration 0010 from the list Ahmed
  // approved (Q60); a product decision, not an admin setting.
  'display.energy_parameter_category',
  'budget.max_share',
  'rollup.close_grace_intervals',
  'telemetry.expected_packets_per_minute',
  'catalogue.retire_after_misses',
  'catalogue.retire_max_fraction',
  // DATOMS List Sites in the catalogue sync (D21-06, migration 0020; parsed by parseSiteCatalogueSettings below).
  // Deploy-only: the switch decides whether the worker calls DATOMS for sites, and the retire cap guards against a
  // mass retirement. The 0011 guard refuses both to the API role (every catalogue.* key but interval_minutes).
  'catalogue.sites_enabled',
  'catalogue.retire_max_sites_per_run',
  // How long a site's record must be retired before its project is (D21-06f, Ahmed 2026-12-15). Not seeded: the code
  // default (24) applies until a row is added. The 0011 guard refuses it to the API role like the two above.
  'catalogue.retire_project_after_hours',
  'retention.packet_days',
  'retention.rollup_5m_days',
  'retention.rollup_1h_days',
  'retention.api_call_days',
  'retention.sync_run_days',
  'retention.audit_days',
  'retention.event_days',
  'retention.status_history_days',
  'retention.location_history_days',
  'access.admin_check_recent_days',
  'linking.name_match',
  'linking.create_projects_for_new_sites',
  'linking.max_projects_created_per_run',
  'display.timezone',
  'archive.enabled',
  // DATOMS Customer Events (ADR 0015, migration 0015; parsed by parseEventsSettings in events-settings.ts). Deploy-only
  // like budget.* and poll.*: they decide how many DATOMS events calls the worker makes, and the events quota is
  // shared per key and organisation (Q81), so no admin request may raise it. The 0011 guard already refuses them.
  'events.enabled',
  'events.poll_interval_seconds',
  'events.lookback_minutes',
  'events.sweep_interval_minutes',
  'events.sweep_hours',
  'events.backfill_days',
  'events.max_calls_per_tick',
  'events.forbidden_retry_minutes',
  'events.unread_window_days',
  // Which event categories the header bell counts (Q88, Ahmed 2026-12-04; migration 0016; read by the API with
  // bellCategoriesSettingSchema in schemas/events.ts). Deploy-only: a product decision, refused to the API role by 0011.
  'events.bell_categories',
  // Data issue reports (ADR 0016, migration 0021; parsed by parseDataIssueSettings below). Deploy-only: the per-user
  // abuse limits and the unread window must not be liftable by an admin request. The guard refuses the prefix
  // data_issue. to the API role by name (0021), on top of the 0011 allowlist.
  'data_issue.max_per_user_per_hour',
  'data_issue.max_per_user_per_day',
  'data_issue.unread_window_days',
  // Materials (ADR 0021, migration 0029). The four limits are deploy-only: an admin request must not lift the size of
  // an upload or the retire guard. The guard refuses the prefix materials. to the API role by name.
  'materials.max_file_bytes',
  'materials.max_rows',
  'materials.max_cell_chars',
  'materials.retire_confirm_fraction',
  // The column map of the uploaded list is not a setting of the settings screen either: it is an object, and an admin
  // changes it only through PUT /v1/admin/materials/column-map (audited, versioned; P2-12). The database guard opens
  // `materials.column_map.<source>` to the API role by name, with the shape of materialsColumnMapSchema.
  'materials.column_map.materials_sheet',
] as const;

/**
 * Deploy-only keys that no migration seeds (yet): their code default applies while the row is missing. The
 * seed-classification test accepts these as not seeded; remove an entry here once a migration seeds it.
 */
export const DEPLOY_ONLY_NOT_YET_SEEDED: readonly string[] = [
  'catalogue.retire_project_after_hours',
];

const normalise = (key: string): string => key.trim().toLowerCase();

export type SettingClass = 'editable' | 'deploy_only' | 'unknown';

/** Exact (case-insensitive, trimmed) match only: `display.stale_after_seconds.x` is not editable. */
export function classifySettingKey(key: string): SettingClass {
  const k = normalise(key);
  if (Object.hasOwn(ADMIN_EDITABLE_SETTINGS, k)) return 'editable';
  return (DEPLOY_ONLY_SETTING_KEYS as readonly string[]).includes(k) ? 'deploy_only' : 'unknown';
}

/** True only for a key on the allowlist. Deploy-only and unknown keys are refused (default deny). */
export function isAdminEditableSettingKey(key: string): key is AdminEditableSettingKey {
  return Object.hasOwn(ADMIN_EDITABLE_SETTINGS, normalise(key));
}

export type SettingValueResult =
  | { ok: true; key: AdminEditableSettingKey; value: number }
  | { ok: false; reason: 'not_editable' | 'invalid_value'; message: string };

/** Checks `value` against the schema of `key`. Use before writing; the key is normalised. */
export function parseAdminSettingValue(key: string, value: unknown): SettingValueResult {
  const k = normalise(key);
  if (!isAdminEditableSettingKey(k)) {
    return {
      ok: false,
      reason: 'not_editable',
      message: `The setting "${key}" cannot be changed here.`,
    };
  }
  const parsed = ADMIN_EDITABLE_SETTINGS[k].safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid_value',
      message: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  return { ok: true, key: k, value: parsed.data };
}

/**
 * The site settings of the catalogue sync (D21-06, migration 0020), read by the worker at every catalogue run.
 *
 * - `catalogue.sites_enabled`: boolean, seeded `true`. Read the source's site list (DATOMS List Sites) with each sync.
 *   Missing or not a boolean → **false** (fail closed: no sites call, sites come from the asset list as before), like
 *   `events.enabled` (events-settings.ts).
 * - `catalogue.retire_max_sites_per_run`: whole number 0 to 100, seeded and default 1. The most sites one sync may
 *   retire; if more are due, none is retired and the run records `site_retire_blocked`. A count, not a fraction: with a
 *   handful of sites any single retirement is above `catalogue.retire_max_fraction`. Missing → the default 1; present but
 *   invalid → **0** (fail closed: nothing is retired, since the stored value may have meant 0; D21-06e review L4).
 * - `catalogue.retire_project_after_hours`: whole number 24 to 720, default 24, not seeded (D21-06f). A project is
 *   retired only when its site's record has been retired for at least this long, on the database clock. 24 hours is
 *   Ahmed's decision (2026-12-15), so a deployment may only wait longer. Missing → 24; present but invalid → **720**
 *   (fail closed: the longest wait, since the stored value may have meant more than 24).
 *
 * A bad value never throws and never loosens anything. Every key that was present but invalid is listed in `invalid`,
 * so the caller logs the key name only (never the stored value). A missing key is not "invalid": the default applies.
 */
export const SITE_CATALOGUE_SETTING_KEYS = [
  'catalogue.sites_enabled',
  'catalogue.retire_max_sites_per_run',
  'catalogue.retire_project_after_hours',
] as const;

export interface SiteCatalogueSettings {
  sitesEnabled: boolean;
  retireMaxSitesPerRun: number;
  retireProjectAfterHours: number;
}

/** What the sync uses when nothing valid is stored. `sitesEnabled` is false here (fail closed); the migration seeds true. */
export const DEFAULT_SITE_CATALOGUE_SETTINGS: Readonly<SiteCatalogueSettings> = Object.freeze({
  sitesEnabled: false,
  retireMaxSitesPerRun: 1,
  retireProjectAfterHours: 24,
});

/** What an invalid stored `catalogue.retire_max_sites_per_run` reads as: 0, no site is retired (fail closed). */
export const INVALID_RETIRE_MAX_SITES_PER_RUN = 0;

/** Bounds of `catalogue.retire_max_sites_per_run` (inclusive). */
export const RETIRE_MAX_SITES_PER_RUN_RANGE = Object.freeze({ min: 0, max: 100 });

const retireMaxSitesSchema = z
  .number()
  .int()
  .min(RETIRE_MAX_SITES_PER_RUN_RANGE.min)
  .max(RETIRE_MAX_SITES_PER_RUN_RANGE.max);

/** Bounds of `catalogue.retire_project_after_hours` (inclusive). An invalid stored value reads as `max`. */
export const RETIRE_PROJECT_AFTER_HOURS_RANGE = Object.freeze({ min: 24, max: 720 });

const retireProjectAfterSchema = z
  .number()
  .int()
  .min(RETIRE_PROJECT_AFTER_HOURS_RANGE.min)
  .max(RETIRE_PROJECT_AFTER_HOURS_RANGE.max);

export interface ParsedSiteCatalogueSettings {
  settings: SiteCatalogueSettings;
  /** Keys that were present but invalid (log the key name only). */
  invalid: string[];
}

export function parseSiteCatalogueSettings(
  values: Readonly<Record<string, unknown>>,
): ParsedSiteCatalogueSettings {
  const invalid: string[] = [];
  let { sitesEnabled, retireMaxSitesPerRun, retireProjectAfterHours } =
    DEFAULT_SITE_CATALOGUE_SETTINGS;

  const rawEnabled = Object.hasOwn(values, 'catalogue.sites_enabled')
    ? values['catalogue.sites_enabled']
    : undefined;
  if (rawEnabled !== undefined) {
    if (typeof rawEnabled === 'boolean') sitesEnabled = rawEnabled;
    else invalid.push('catalogue.sites_enabled');
  }
  const rawMax = Object.hasOwn(values, 'catalogue.retire_max_sites_per_run')
    ? values['catalogue.retire_max_sites_per_run']
    : undefined;
  if (rawMax !== undefined) {
    const parsed = retireMaxSitesSchema.safeParse(rawMax);
    if (parsed.success) retireMaxSitesPerRun = parsed.data;
    else {
      // Fail closed (D21-06e security review L4): a stored but unreadable value may have meant 0 ("never retire"), so
      // it retires nothing rather than the default 1.
      retireMaxSitesPerRun = INVALID_RETIRE_MAX_SITES_PER_RUN;
      invalid.push('catalogue.retire_max_sites_per_run');
    }
  }
  const rawAfter = Object.hasOwn(values, 'catalogue.retire_project_after_hours')
    ? values['catalogue.retire_project_after_hours']
    : undefined;
  if (rawAfter !== undefined) {
    const parsed = retireProjectAfterSchema.safeParse(rawAfter);
    retireProjectAfterHours = parsed.success ? parsed.data : RETIRE_PROJECT_AFTER_HOURS_RANGE.max;
    if (!parsed.success) invalid.push('catalogue.retire_project_after_hours');
  }
  return { settings: { sitesEnabled, retireMaxSitesPerRun, retireProjectAfterHours }, invalid };
}

/**
 * The data issue settings (ADR 0016, migration 0021), read by the API: the per-user limits of
 * `POST /v1/data-issues` and the window of the unread count. All deploy-only.
 *
 * - `data_issue.max_per_user_per_hour`: whole number 1 to 100, default 10. Reports one user may send in a rolling hour.
 * - `data_issue.max_per_user_per_day`: whole number 1 to 1,000, default 30. The same per rolling 24 hours.
 * - `data_issue.unread_window_days`: whole number 1 to 365, default 30. Unread counts include only open reports this
 *   recent.
 *
 * A value that is present but not a whole number in its range falls back to its default and is listed in `invalid`
 * (the caller logs the key name only, never the value). A missing key takes its default silently.
 *
 * Cross-field rule: the daily limit must be at least the hourly one. When it is not, the hourly limit is lowered to
 * the daily one (the stricter reading: the fallback never raises a stored limit), and both keys are listed in
 * `invalid`. Open question Q109 asks whether both should fall back to their defaults instead.
 */
export const DATA_ISSUE_SETTING_KEYS = [
  'data_issue.max_per_user_per_hour',
  'data_issue.max_per_user_per_day',
  'data_issue.unread_window_days',
  // Materials (ADR 0021, migration 0029). The four limits are deploy-only: an admin request must not lift the size of
  // an upload or the retire guard. The guard refuses the prefix materials. to the API role by name.
  'materials.max_file_bytes',
  'materials.max_rows',
  'materials.max_cell_chars',
  'materials.retire_confirm_fraction',
  // The column map of the uploaded list is not a setting of the settings screen either: it is an object, and an admin
  // changes it only through PUT /v1/admin/materials/column-map (audited, versioned; P2-12). The database guard opens
  // `materials.column_map.<source>` to the API role by name, with the shape of materialsColumnMapSchema.
  'materials.column_map.materials_sheet',
] as const;
export type DataIssueSettingKey = (typeof DATA_ISSUE_SETTING_KEYS)[number];

export interface DataIssueSettings {
  maxPerUserPerHour: number;
  maxPerUserPerDay: number;
  unreadWindowDays: number;
}

/** The production values of migration 0021, used when nothing valid is stored. */
export const DEFAULT_DATA_ISSUE_SETTINGS: Readonly<DataIssueSettings> = Object.freeze({
  maxPerUserPerHour: 10,
  maxPerUserPerDay: 30,
  unreadWindowDays: 30,
});

/** The inclusive whole-number range of each key. */
export const DATA_ISSUE_SETTING_RANGES: Readonly<
  Record<DataIssueSettingKey, { field: keyof DataIssueSettings; min: number; max: number }>
> = Object.freeze({
  'data_issue.max_per_user_per_hour': { field: 'maxPerUserPerHour', min: 1, max: 100 },
  'data_issue.max_per_user_per_day': { field: 'maxPerUserPerDay', min: 1, max: 1_000 },
  'data_issue.unread_window_days': { field: 'unreadWindowDays', min: 1, max: 365 },
});

export interface ParsedDataIssueSettings {
  settings: DataIssueSettings;
  /** Keys that were present but invalid, or broke the cross-field rule (log the key name only). */
  invalid: DataIssueSettingKey[];
}

/** `values`: the stored `core.setting` values by key (jsonb as parsed JSON). Other keys are ignored. */
export function parseDataIssueSettings(
  values: Readonly<Record<string, unknown>>,
): ParsedDataIssueSettings {
  const settings: DataIssueSettings = { ...DEFAULT_DATA_ISSUE_SETTINGS };
  const invalid: DataIssueSettingKey[] = [];
  for (const key of DATA_ISSUE_SETTING_KEYS) {
    const raw = Object.hasOwn(values, key) ? values[key] : undefined;
    if (raw === undefined) continue;
    const range = DATA_ISSUE_SETTING_RANGES[key];
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= range.min && raw <= range.max) {
      settings[range.field] = raw;
    } else {
      invalid.push(key);
    }
  }
  if (settings.maxPerUserPerDay < settings.maxPerUserPerHour) {
    settings.maxPerUserPerHour = settings.maxPerUserPerDay;
    for (const key of [
      'data_issue.max_per_user_per_hour',
      'data_issue.max_per_user_per_day',
    ] as const) {
      if (!invalid.includes(key)) invalid.push(key);
    }
  }
  return { settings, invalid };
}
