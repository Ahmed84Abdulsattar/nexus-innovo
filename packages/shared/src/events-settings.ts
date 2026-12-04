/**
 * The `events.*` settings of `core.setting` (ADR 0015 section 2, migration 0015): how the worker's events-sync job reads
 * DATOMS Customer Events, and how far back the API's unread count looks. All deploy-only (`DEPLOY_ONLY_SETTING_KEYS`
 * in settings.ts; the 0011 database guard refuses them to the API role).
 *
 * The worker reads them at every tick, the API reads `events.unread_window_days`. A bad value never throws and never
 * loosens anything:
 *   - a number outside its range, not whole, or not a number falls back to its default (the production value);
 *   - `events.enabled` falls back to **false** (off) when it is missing or not a boolean. Off makes no DATOMS call, so
 *     it is the safe side; the migration seeds `true` for production and the dev seed sets `false`.
 *   - the sweep pair is also checked together (security review L3): when `sweep_hours * 60 / sweep_interval_minutes`
 *     is above SWEEP_REREAD_MAX (48, each event read again by more than 48 sweeps), both sweep keys fall back to their
 *     defaults and both are reported. A sweep that is off (interval 0) is not checked;
 *   - the poll pair likewise (re-check L-d): when `lookback_minutes * 60 / poll_interval_seconds` is above
 *     SWEEP_REREAD_MAX (each event read again by more than 48 polls), both poll keys fall back to their defaults.
 * Every key that was present but invalid is listed in `invalid` so the caller can log the key name (never the value).
 */

export const EVENTS_SETTING_KEYS = [
  'events.enabled',
  'events.poll_interval_seconds',
  'events.lookback_minutes',
  'events.sweep_interval_minutes',
  'events.sweep_hours',
  'events.backfill_days',
  'events.max_calls_per_tick',
  'events.forbidden_retry_minutes',
  'events.unread_window_days',
] as const;
export type EventsSettingKey = (typeof EVENTS_SETTING_KEYS)[number];

export interface EventsSettings {
  /** Read DATOMS Customer Events at all. */
  enabled: boolean;
  /** Seconds between polls of the recent window (times the budget slow-down). 60 to 86,400. */
  pollIntervalSeconds: number;
  /** Minutes re-read before the end of the last complete window. 1 to 1,440. */
  lookbackMinutes: number;
  /** Minutes between sweeps of the last `sweepHours`. 0 = no sweep; otherwise 15 to 1,440. */
  sweepIntervalMinutes: number;
  /** Length of the sweep window in hours. 1 to 168. */
  sweepHours: number;
  /** Furthest catch-up in days after an outage or on the first run. 1 to 31 (DATOMS allows 31 days per call). */
  backfillDays: number;
  /** DATOMS events calls per tick. 1 to 5 (security review L3: at most 5 calls a minute, a sixth of the 30 per 5 min cap). */
  maxCallsPerTick: number;
  /** Minutes between retries after a 403 (the key lacks `events_read`). 15 to 1,440. */
  forbiddenRetryMinutes: number;
  /** Days the bell and `unread=true` look back. 1 to 365. */
  unreadWindowDays: number;
}

/** What the job uses when nothing valid is stored. The numbers are the production values of migration 0015. */
export const DEFAULT_EVENTS_SETTINGS: Readonly<EventsSettings> = Object.freeze({
  enabled: false,
  pollIntervalSeconds: 60,
  lookbackMinutes: 15,
  sweepIntervalMinutes: 60,
  sweepHours: 24,
  backfillDays: 7,
  maxCallsPerTick: 3,
  forbiddenRetryMinutes: 60,
  unreadWindowDays: 30,
});

type NumericField = Exclude<keyof EventsSettings, 'enabled'>;

/** The whole-number range of each numeric key. `zeroAllowed`: 0 is valid on top of the range (0 = off). */
export const EVENTS_NUMBER_RANGES: Readonly<
  Record<
    Exclude<EventsSettingKey, 'events.enabled'>,
    { field: NumericField; min: number; max: number; zeroAllowed?: true }
  >
> = Object.freeze({
  'events.poll_interval_seconds': { field: 'pollIntervalSeconds', min: 60, max: 86_400 },
  'events.lookback_minutes': { field: 'lookbackMinutes', min: 1, max: 1_440 },
  'events.sweep_interval_minutes': {
    field: 'sweepIntervalMinutes',
    min: 15,
    max: 1_440,
    zeroAllowed: true,
  },
  'events.sweep_hours': { field: 'sweepHours', min: 1, max: 168 },
  'events.backfill_days': { field: 'backfillDays', min: 1, max: 31 },
  'events.max_calls_per_tick': { field: 'maxCallsPerTick', min: 1, max: 5 },
  'events.forbidden_retry_minutes': { field: 'forbiddenRetryMinutes', min: 15, max: 1_440 },
  'events.unread_window_days': { field: 'unreadWindowDays', min: 1, max: 365 },
});

/**
 * The most reads of the same event by one kind of window: sweeps, `sweep_hours * 60 / sweep_interval_minutes`
 * (security review L3), and polls, `lookback_minutes * 60 / poll_interval_seconds` (re-check L-d).
 */
export const SWEEP_REREAD_MAX = 48;

export interface ParsedEventsSettings {
  settings: EventsSettings;
  /** Keys that were present but invalid (a missing number takes its default silently; a missing `events.enabled` means off). */
  invalid: EventsSettingKey[];
}

/** `values`: the stored `core.setting` values by key (jsonb as parsed JSON). Other keys are ignored. */
export function parseEventsSettings(
  values: Readonly<Record<string, unknown>>,
): ParsedEventsSettings {
  const settings: EventsSettings = { ...DEFAULT_EVENTS_SETTINGS };
  const invalid: EventsSettingKey[] = [];

  const enabled = Object.hasOwn(values, 'events.enabled') ? values['events.enabled'] : undefined;
  if (typeof enabled === 'boolean') settings.enabled = enabled;
  else if (enabled !== undefined) invalid.push('events.enabled');

  for (const [key, range] of Object.entries(EVENTS_NUMBER_RANGES) as [
    keyof typeof EVENTS_NUMBER_RANGES,
    (typeof EVENTS_NUMBER_RANGES)[keyof typeof EVENTS_NUMBER_RANGES],
  ][]) {
    const raw = Object.hasOwn(values, key) ? values[key] : undefined;
    if (raw === undefined) continue;
    const ok =
      typeof raw === 'number' &&
      Number.isInteger(raw) &&
      ((raw >= range.min && raw <= range.max) || (raw === 0 && range.zeroAllowed === true));
    if (ok) settings[range.field] = raw;
    else invalid.push(key);
  }
  if (
    settings.sweepIntervalMinutes > 0 &&
    (settings.sweepHours * 60) / settings.sweepIntervalMinutes > SWEEP_REREAD_MAX
  ) {
    settings.sweepHours = DEFAULT_EVENTS_SETTINGS.sweepHours;
    settings.sweepIntervalMinutes = DEFAULT_EVENTS_SETTINGS.sweepIntervalMinutes;
    for (const key of ['events.sweep_hours', 'events.sweep_interval_minutes'] as const) {
      if (!invalid.includes(key)) invalid.push(key);
    }
  }
  if ((settings.lookbackMinutes * 60) / settings.pollIntervalSeconds > SWEEP_REREAD_MAX) {
    settings.lookbackMinutes = DEFAULT_EVENTS_SETTINGS.lookbackMinutes;
    settings.pollIntervalSeconds = DEFAULT_EVENTS_SETTINGS.pollIntervalSeconds;
    for (const key of ['events.lookback_minutes', 'events.poll_interval_seconds'] as const) {
      if (!invalid.includes(key)) invalid.push(key);
    }
  }
  return { settings, invalid };
}
