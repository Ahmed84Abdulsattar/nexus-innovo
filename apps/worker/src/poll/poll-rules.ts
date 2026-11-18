/**
 * Pure rules of the live poll (docs/06 section 4, docs/07 section 4). No database, no clock of
 * their own: everything that decides "write or skip" is here so it can be tested without either.
 */

/** A `data.time` more than this far ahead of the server clock is rejected (docs/06 section 4). */
export const FUTURE_TOLERANCE_MS = 10 * 60_000;
/** Rollup buckets (ADR 0007). */
export const BUCKET_MS = 5 * 60_000;
/** A due check tolerates this much scheduler drift (a tick that starts a moment early). */
export const DUE_SLACK_MS = 2_000;
/** `last_seen_at` of parameter dictionary rows and asset/parameter pairs is refreshed at most this often. */
export const TOUCH_INTERVAL_MS = 24 * 60 * 60_000;

export function isTooFarInFuture(ts: Date, nowMs: number): boolean {
  return ts.getTime() > nowMs + FUTURE_TOLERANCE_MS;
}

/** Only a packet strictly newer than the stored one is written (change detection on `data.time`). */
export function isNewer(ts: Date, storedMs: number | undefined): boolean {
  return storedMs === undefined || ts.getTime() > storedMs;
}

export function bucketStartMs(tsMs: number): number {
  return Math.floor(tsMs / BUCKET_MS) * BUCKET_MS;
}

/**
 * A bucket is closed once its end plus the grace (`rollup.close_grace_intervals` x the poll
 * interval) has passed. A packet written into a closed bucket is "late": the rollup job re-runs
 * that bucket only (ADR 0007).
 */
export function isClosedBucket(bucketMs: number, nowMs: number, graceMs: number): boolean {
  return bucketMs + BUCKET_MS + graceMs <= nowMs;
}

export type ParameterDataType = 'number' | 'text' | 'boolean' | 'json';

/** The JSON type of a value (ADR 0011: `data_type` is set from the first value seen, never guessed from names). */
export function dataTypeOf(value: unknown): ParameterDataType | undefined {
  switch (typeof value) {
    case 'number':
      return 'number';
    case 'string':
      return 'text';
    case 'boolean':
      return 'boolean';
    case 'object':
      return value === null ? undefined : 'json';
    default:
      return undefined;
  }
}

/** Is a type group due? `lastPolledMs` is when its assets were last asked for. */
export function isDue(
  lastPolledMs: number | undefined,
  intervalMs: number,
  nowMs: number,
  slackMs = DUE_SLACK_MS,
): boolean {
  return lastPolledMs === undefined || nowMs - lastPolledMs + slackMs >= intervalMs;
}

/**
 * Interval of one asset type in ms: its own `poll_interval_seconds`, else the default (ADR 0006),
 * then multiplied by the budget slow-down (1, 2 or 5).
 */
export function typeIntervalMs(
  typeSeconds: number | null | undefined,
  defaultSeconds: number,
  slowdown: number,
): number {
  return (typeSeconds ?? defaultSeconds) * 1000 * slowdown;
}

/** Key of the parameter dictionary and of the in-memory caches: type and key, never the key alone (ADR 0011). */
export function parameterKey(sourceTypeName: string | null, key: string): string {
  return `${sourceTypeName === null ? 'N' : 'S'}:${sourceTypeName ?? ''}\u0000${key}`;
}

/** Rounds like `numeric(9,6)`, so a position is compared the way it is stored. */
export function roundCoordinate(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}
