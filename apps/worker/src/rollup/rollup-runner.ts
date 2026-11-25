import { sanitizeErrorText } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import type { RollupDetails, RollupWarning } from '@nexus/shared';
import { RETENTION_LIMITS, RETENTION_MAX_DAYS } from '../maintenance/run-maintenance.js';
import { DEFAULT_CLOSE_GRACE_INTERVALS, DEFAULT_POLL_SECONDS } from '../poll/poll-settings.js';
import { MAX_PENDING, type RollupLevel, type RollupState } from './rollup-state.js';
import { RollupStore } from './rollup-store.js';
import {
  FIVE_MIN_MS,
  HOUR_MS,
  ceilDayMs,
  ceilTo,
  dayStartMs,
  floorTo,
  nextDayStartMs,
} from './rollup-time.js';

/** A tick stops starting new batches after this long (the whole tick stays under 30 s, docs/07 section 4). */
export const DEFAULT_TICK_BUDGET_MS = 10_000;
/** Assets per database call (docs/07 section 4). */
export const ROLLUP_BATCH_SIZE = 1_000;
/** Late poll runs read per tick. */
const LATE_RUNS_PER_TICK = 500;
/** More closed 5-minute buckets than this still waiting after a tick is reported as a backlog. */
const BACKLOG_WARN_BUCKETS = 12;
const DAY = 86_400_000;

export interface RollupSettings {
  intervalSeconds: number;
  closeGraceIntervals: number;
  /** `retention.rollup_5m_days`, clamped like the maintenance job does. */
  rollup5mDays: number;
}

/** Reads the settings fresh at every tick. Invalid values fall back to the seeded defaults. */
export async function loadRollupSettings(db: Database): Promise<RollupSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [
      'poll.interval_seconds',
      'rollup.close_grace_intervals',
      'retention.rollup_5m_days',
    ])
    .execute();
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const int = (x: unknown, min: number, max: number, fallback: number): number =>
    typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max ? x : fallback;
  const days = v['retention.rollup_5m_days'];
  const { min, fallback } = RETENTION_LIMITS['retention.rollup_5m_days'];
  return {
    intervalSeconds: int(v['poll.interval_seconds'], 60, 3600, DEFAULT_POLL_SECONDS),
    closeGraceIntervals: int(
      v['rollup.close_grace_intervals'],
      0,
      60,
      DEFAULT_CLOSE_GRACE_INTERVALS,
    ),
    rollup5mDays:
      typeof days === 'number' && Number.isFinite(days)
        ? Math.min(RETENTION_MAX_DAYS, Math.max(min, Math.ceil(days)))
        : Math.max(min, fallback),
  };
}

export interface RollupDeps {
  db: Database;
  store?: RollupStore;
  /** The wall clock (epoch ms): decides which buckets are closed and the retention cutoff. */
  now?: () => number;
  /** A monotonic clock (ms) for the time budget and the tick duration; defaults to `performance.now`. */
  elapsed?: () => number;
  /** Time after which no new batch starts. */
  budgetMs?: number;
  batchSize?: number;
  /**
   * When the live poll that is running right now started (epoch ms), or undefined. A bucket is closed only
   * for polls that started after it: a poll still in flight could write into it after the refresh.
   */
  pollStartedAt?: () => number | undefined;
  /** Called for each warning once, at the end of the tick. */
  onWarning?: (w: RollupWarning) => void;
}

export interface RollupTickResult {
  details: RollupDetails;
  itemsWritten: number;
  /** Seconds between now and the end of the last refreshed bucket; null before the first run. */
  lagSeconds: number | null;
  /** True when nothing was done and nothing is wrong: the job writes no sync_run row. */
  idle: boolean;
}

interface Unit {
  level: RollupLevel;
  kind: 'normal' | 'late';
  from: number;
  after: string | null;
}

const width = (level: RollupLevel, from: number): number =>
  level === '5m' ? FIVE_MIN_MS : level === '1h' ? HOUR_MS : nextDayStartMs(from) - from;

const ms = (iso: string): number => new Date(iso).getTime();
const iso = (t: number): string => new Date(t).toISOString();

/**
 * One tick of the rollup job (S4-01, ADR 0007, docs/07 section 5). SQL only: it picks closed windows and
 * asset batches and calls `refresh_rollup_5m` / `refresh_rollup_combine`.
 *
 *   - 5-minute: each CLOSED bucket once (bucket end + `rollup.close_grace_intervals` x the poll interval), and
 *     again only for closed buckets a poll recorded as having received a late packet.
 *   - 1 hour: once the hour's last 5-minute bucket is done (and again after a late bucket).
 *   - 1 day (Asia/Dubai): once the day's last hour is done (and again after a late hour).
 *   - Retention (I6): a period whose source rows may have been dropped is skipped, never recomputed.
 *   - Catch-up is bounded: a tick starts no new asset batch after its time budget, and saves its place
 *     (watermarks and the batch cursor) in `integration.cursor` after every batch, so a restart or a lost
 *     leader lock loses at most one batch. Every step is idempotent.
 */
export async function runRollupTick(
  deps: RollupDeps,
  signal: AbortSignal,
): Promise<RollupTickResult> {
  const now = deps.now ?? Date.now;
  const mono = deps.elapsed ?? (() => performance.now());
  const monoStart = mono();
  const store = deps.store ?? new RollupStore(deps.db);
  const budgetMs = deps.budgetMs ?? DEFAULT_TICK_BUDGET_MS;
  const batchSize = deps.batchSize ?? ROLLUP_BATCH_SIZE;
  const startedMs = now();
  const warnings: RollupWarning[] = [];
  const details: RollupDetails = {
    job: 'rollup',
    buckets: 0,
    bucketRows: 0,
    lateBuckets: 0,
    lateRows: 0,
    hours: 0,
    hourRows: 0,
    days: 0,
    dayRows: 0,
    doneThrough: { fiveMin: null, hour: null, day: null },
    pendingLate: 0,
    budgetReached: false,
    durationMs: 0,
    warnings,
  };
  const skipped: Record<RollupLevel, number> = { '5m': 0, '1h': 0, '1d': 0 };
  let lateOverflow = 0;
  let dirty = false;

  const finish = (state: RollupState | null): RollupTickResult => {
    if (state) {
      details.doneThrough = { fiveMin: state.fiveMin, hour: state.hour, day: state.day };
      details.pendingLate = state.late.length + state.lateHours.length + state.lateDays.length;
    }
    for (const level of ['5m', '1h', '1d'] as const) {
      if (skipped[level] > 0) {
        warnings.push({ code: 'retention_skipped', level, count: skipped[level] });
      }
    }
    if (lateOverflow > 0) warnings.push({ code: 'late_overflow', count: lateOverflow });
    details.durationMs = Math.max(0, Math.round(mono() - monoStart));
    if (details.durationMs > 30_000) {
      warnings.push({ code: 'slow_tick', durationMs: details.durationMs });
    }
    for (const w of warnings) deps.onWarning?.(w);
    const written = details.bucketRows + details.lateRows + details.hourRows + details.dayRows;
    const worked =
      details.buckets + details.lateBuckets + details.hours + details.days > 0 || written > 0;
    return {
      details,
      itemsWritten: written,
      lagSeconds: state ? Math.max(0, Math.round((now() - ms(state.fiveMin)) / 1000)) : null,
      idle: !worked && warnings.length === 0 && !details.budgetReached,
    };
  };

  const settings = await loadRollupSettings(deps.db);
  const graceMs = settings.closeGraceIntervals * settings.intervalSeconds * 1000;
  // Never later than a poll that is still running: it could write into a bucket after its refresh.
  const horizon = Math.min(startedMs, deps.pollStartedAt?.() ?? startedMs);
  const closedEnd5 = floorTo(horizon - graceMs, FIVE_MIN_MS);

  // Retention floors (I6): from the partitions that exist now, never from a guess.
  const [part5m, part1h] = await Promise.all([
    store.partitionFloor('telemetry.rollup_5m'),
    store.partitionFloor('telemetry.rollup_1h'),
  ]);
  if (part5m === null || part1h === null) {
    warnings.push({
      code: 'step_failed',
      level: '5m',
      message: 'no rollup partition exists (the maintenance job creates them)',
    });
    return finish(null);
  }
  const cutoff5 = ceilTo(startedMs - settings.rollup5mDays * DAY, FIVE_MIN_MS);
  const floor5 = Math.max(ceilTo(part5m, FIVE_MIN_MS), cutoff5);
  // A day's hours must all be there: the first whole hour / Dubai day inside the surviving partitions.
  const floorHour = ceilTo(Math.max(part5m, part1h), HOUR_MS);
  const floorDay = ceilDayMs(part1h);

  let state = await store.loadState();
  if (state === null) {
    const first = await store.firstPacketTime(floor5);
    if (first === null) return finish(null); // nothing to roll up yet
    const start = floorTo(first, FIVE_MIN_MS);
    state = {
      v: 1,
      fiveMin: iso(start),
      hour: iso(floorTo(start, HOUR_MS)),
      day: iso(dayStartMs(start)),
      lastPollRunId: await store.newestPollRunId(),
      late: [],
      lateHours: [],
      lateDays: [],
      cursor: null,
    };
    dirty = true;
  }
  const st: RollupState = state;
  const save = async (): Promise<void> => {
    await store.saveState(st, signal);
    dirty = false;
  };

  const canStart = (): boolean => mono() - monoStart < budgetMs;

  /** Queues `value` (a period start) unless it is already queued. Returns false when the queue is full. */
  const enqueue = (list: string[], value: string): boolean => {
    if (list.includes(value)) return true;
    if (list.length >= MAX_PENDING) {
      lateOverflow++;
      return false;
    }
    list.push(value);
    list.sort();
    return true;
  };

  /** Reads the closed buckets the poll recorded as late (only periods already done once matter). */
  const readLate = async (): Promise<void> => {
    const runs = await store.lateRunsAfter(st.lastPollRunId, LATE_RUNS_PER_TICK);
    if (runs.length === 0) return;
    for (const run of runs) {
      for (const b of run.buckets) {
        const t = ms(b);
        if (!Number.isFinite(t) || t % FIVE_MIN_MS !== 0) continue;
        if (t >= ms(st.fiveMin)) continue; // not refreshed yet: the normal path will include the packet
        if (t < floor5) {
          skipped['5m']++;
          continue;
        }
        enqueue(st.late, iso(t));
      }
      st.lastPollRunId = run.id;
    }
    dirty = true;
  };

  /** What to do next, or null. Moves watermarks over gaps and over retention-expired periods. */
  const nextUnit = async (): Promise<Unit | null> => {
    if (st.cursor) {
      const c = st.cursor;
      const from = ms(c.from);
      const watermark =
        c.level === '5m' ? ms(st.fiveMin) : c.level === '1h' ? ms(st.hour) : ms(st.day);
      if (c.kind === 'late' || from === watermark) {
        return { level: c.level, kind: c.kind, from, after: c.after };
      }
      st.cursor = null; // stale: the watermark moved on
      dirty = true;
    }
    // --- 5 minutes
    while (st.late.length > 0) {
      const t = ms(st.late[0]!);
      if (t < floor5 || t >= ms(st.fiveMin)) {
        if (t < floor5) skipped['5m']++;
        st.late.shift();
        dirty = true;
        continue;
      }
      return { level: '5m', kind: 'late', from: t, after: null };
    }
    if (ms(st.fiveMin) < floor5) {
      skipped['5m'] += Math.floor((floor5 - ms(st.fiveMin)) / FIVE_MIN_MS);
      st.fiveMin = iso(floor5);
      dirty = true;
    }
    if (ms(st.fiveMin) < closedEnd5) {
      const first = await store.firstSourceTime('5m', ms(st.fiveMin), closedEnd5);
      if (first === null) {
        st.fiveMin = iso(closedEnd5);
        dirty = true;
      } else {
        const b = floorTo(first, FIVE_MIN_MS);
        st.fiveMin = iso(b);
        dirty = true;
        return { level: '5m', kind: 'normal', from: b, after: null };
      }
    }
    // --- 1 hour (an hour is complete when the 5-minute watermark has passed its end)
    while (st.lateHours.length > 0) {
      const t = ms(st.lateHours[0]!);
      if (t < floorHour || t >= ms(st.hour)) {
        if (t < floorHour) skipped['1h']++;
        st.lateHours.shift();
        dirty = true;
        continue;
      }
      return { level: '1h', kind: 'late', from: t, after: null };
    }
    const hourLimit = floorTo(ms(st.fiveMin), HOUR_MS);
    if (ms(st.hour) < Math.min(floorHour, hourLimit)) {
      const to = Math.min(floorHour, hourLimit);
      skipped['1h'] += Math.floor((to - ms(st.hour)) / HOUR_MS);
      st.hour = iso(to);
      dirty = true;
    }
    if (ms(st.hour) < hourLimit) {
      const first = await store.firstSourceTime('1h', ms(st.hour), hourLimit);
      if (first === null) {
        st.hour = iso(hourLimit);
        dirty = true;
      } else {
        const h = floorTo(first, HOUR_MS);
        st.hour = iso(h);
        dirty = true;
        return { level: '1h', kind: 'normal', from: h, after: null };
      }
    }
    // --- 1 Dubai day (complete when the hour watermark has passed its end)
    while (st.lateDays.length > 0) {
      const t = ms(st.lateDays[0]!);
      if (t < floorDay || t >= ms(st.day)) {
        if (t < floorDay) skipped['1d']++;
        st.lateDays.shift();
        dirty = true;
        continue;
      }
      return { level: '1d', kind: 'late', from: t, after: null };
    }
    const dayLimit = dayStartMs(ms(st.hour));
    if (ms(st.day) < Math.min(floorDay, dayLimit)) {
      const to = Math.min(floorDay, dayLimit);
      let n = 0;
      for (let d = ms(st.day); d < to; d = nextDayStartMs(d)) n++;
      skipped['1d'] += n;
      st.day = iso(to);
      dirty = true;
    }
    if (ms(st.day) < dayLimit) {
      const first = await store.firstSourceTime('1d', ms(st.day), dayLimit);
      if (first === null) {
        st.day = iso(dayLimit);
        dirty = true;
      } else {
        const d = dayStartMs(first);
        st.day = iso(d);
        dirty = true;
        return { level: '1d', kind: 'normal', from: d, after: null };
      }
    }
    return null;
  };

  /** A unit finished: advance its watermark or take it off the late list, and queue what depends on it. */
  const complete = (u: Unit): void => {
    const to = u.from + width(u.level, u.from);
    if (u.level === '5m') {
      if (u.kind === 'normal') st.fiveMin = iso(to);
      else {
        st.late = st.late.filter((x) => x !== iso(u.from));
        const h = floorTo(u.from, HOUR_MS);
        if (h < ms(st.hour)) enqueue(st.lateHours, iso(h));
      }
    } else if (u.level === '1h') {
      if (u.kind === 'normal') st.hour = iso(to);
      else {
        st.lateHours = st.lateHours.filter((x) => x !== iso(u.from));
        const d = dayStartMs(u.from);
        if (d < ms(st.day)) enqueue(st.lateDays, iso(d));
      }
    } else if (u.kind === 'normal') st.day = iso(to);
    else st.lateDays = st.lateDays.filter((x) => x !== iso(u.from));
  };

  const count = (u: Unit, rows: number): void => {
    if (u.level === '5m') {
      if (u.kind === 'late') details.lateRows += rows;
      else details.bucketRows += rows;
    } else if (u.level === '1h') details.hourRows += rows;
    else details.dayRows += rows;
  };
  const countDone = (u: Unit): void => {
    if (u.level === '5m') {
      if (u.kind === 'late') details.lateBuckets++;
      else details.buckets++;
    } else if (u.level === '1h') details.hours++;
    else details.days++;
  };

  /** Runs one unit in asset batches. Returns false when the time budget stopped it (it is saved and resumes). */
  const runUnit = async (u: Unit): Promise<boolean> => {
    const to = u.from + width(u.level, u.from);
    let after = u.after;
    for (;;) {
      signal.throwIfAborted();
      const ids = await store.assetBatch(u.level, u.from, to, after, batchSize);
      if (ids.length === 0) break;
      count(u, await store.refresh(u.level, u.from, to, ids, signal));
      after = ids[ids.length - 1]!;
      if (ids.length < batchSize) break;
      st.cursor = { level: u.level, kind: u.kind, from: iso(u.from), after };
      await save();
      if (!canStart()) return false;
    }
    st.cursor = null;
    complete(u);
    countDone(u);
    await save();
    return true;
  };

  try {
    await readLate();
    for (let units = 0; units < 1_000; units++) {
      if (units > 0 && !canStart()) {
        details.budgetReached = true;
        break;
      }
      const unit = await nextUnit();
      if (!unit) break;
      if (!(await runUnit(unit))) {
        details.budgetReached = true;
        break;
      }
    }
  } catch (error) {
    if (signal.aborted) throw error; // the leader lock was lost: no further write
    const level: RollupLevel = st.cursor?.level ?? '5m';
    warnings.push({ code: 'step_failed', level, message: safeRollupError(error) });
  }
  if (dirty && !signal.aborted) {
    try {
      await save();
    } catch (error) {
      if (signal.aborted) throw error;
      warnings.push({ code: 'step_failed', level: '5m', message: safeRollupError(error) });
    }
  }
  const waiting = Math.max(0, Math.floor((closedEnd5 - ms(st.fiveMin)) / FIVE_MIN_MS));
  if (waiting > BACKLOG_WARN_BUCKETS) warnings.push({ code: 'backlog', buckets: waiting });
  return finish(st);
}

/** Error name and SQLSTATE only, never the database message (it can name tables and values). */
export function safeRollupError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : '';
  const name = error instanceof Error ? error.name : 'Error';
  return (code ? `${name} ${code}` : sanitizeErrorText(error)).slice(0, 200);
}
