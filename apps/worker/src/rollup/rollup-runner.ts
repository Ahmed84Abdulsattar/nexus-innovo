import { sanitizeErrorText } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import type { RollupDetails, RollupWarning } from '@nexus/shared';
import { RETENTION_LIMITS, RETENTION_MAX_DAYS } from '../maintenance/run-maintenance.js';
import { DEFAULT_CLOSE_GRACE_INTERVALS, DEFAULT_POLL_SECONDS } from '../poll/poll-settings.js';
import {
  MAX_ATTEMPTS,
  MAX_ATTEMPT_KEYS,
  MAX_PARKED,
  MAX_PENDING,
  REPAIR_EVERY_MS,
  REPAIR_MAX_AGE_MS,
  REPAIR_MAX_BUCKETS,
  REPAIR_MISSING_MS,
  REPAIR_SLICE_MS,
  RETRY_EVERY_MS,
  TRANSIENT_LIMIT_MS,
  type RollupLevel,
  type RollupState,
} from './rollup-state.js';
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
/** No saved time can be older than this (a value before it is a damaged cursor, not history). */
const EARLIEST_MS = Date.parse('2020-01-01T00:00:00Z');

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
 *   - Repair (Q57): about once an hour, when nothing else is waiting, the job looks for closed buckets with packets
 *     their rollup rows miss (a poll records at most 100 late buckets) and queues them as late ones.
 *   - Order: a due normal 5-minute bucket goes first, also before a late or repaired bucket, an hour or a day that was
 *     stopped half way (it goes on right after), so new chart data never waits for a backlog.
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
    repairBuckets: 0,
    hours: 0,
    hourRows: 0,
    days: 0,
    dayRows: 0,
    doneThrough: { fiveMin: null, hour: null, day: null },
    pendingLate: 0,
    parked: 0,
    retrying: 0,
    budgetReached: false,
    durationMs: 0,
    warnings,
  };
  const skipped: Record<RollupLevel, number> = { '5m': 0, '1h': 0, '1d': 0 };
  let lateOverflow = 0;
  let retryOverflow = 0;
  let dirty = false;

  const finish = (state: RollupState | null): RollupTickResult => {
    if (state) {
      details.doneThrough = { fiveMin: state.fiveMin, hour: state.hour, day: state.day };
      details.pendingLate = state.late.length + state.lateHours.length + state.lateDays.length;
      details.retrying = state.retry.length;
    }
    for (const level of ['5m', '1h', '1d'] as const) {
      if (skipped[level] > 0) {
        warnings.push({ code: 'retention_skipped', level, count: skipped[level] });
      }
    }
    if (lateOverflow > 0) warnings.push({ code: 'late_overflow', count: lateOverflow });
    if (retryOverflow > 0) warnings.push({ code: 'retry_overflow', count: retryOverflow });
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

  const loaded = await store.loadState();
  let state: RollupState | null = loaded === 'invalid' ? null : loaded;
  const newestRun = await store.newestPollRunId();
  if (loaded === 'invalid') warnings.push({ code: 'cursor_invalid' });
  if (state === null) {
    const first = await store.firstPacketTime(floor5);
    // No packet yet: nothing to roll up. A damaged cursor is still replaced, so the warning is not repeated.
    if (first === null && loaded !== 'invalid') return finish(null);
    const start = first === null ? closedEnd5 : floorTo(first, FIVE_MIN_MS);
    state = {
      v: 1,
      fiveMin: iso(start),
      hour: iso(floorTo(start, HOUR_MS)),
      day: iso(dayStartMs(start)),
      lastPollRunId: newestRun,
      late: [],
      lateHours: [],
      lateDays: [],
      repair: null,
      attempts: {},
      transientSince: {},
      retry: [],
      parked: [],
      cursor: null,
      paused: null,
    };
    dirty = true;
  }
  const st: RollupState = state;
  // Retry entries: never in the future (a damaged lastTry would stop the retry for good), and never at or
  // past the watermark of their level (a parked period is always behind it).
  {
    const before = st.retry.length;
    st.retry = st.retry.filter(
      (r) =>
        ms(r.from) <
        (r.level === '5m' ? ms(st.fiveMin) : r.level === '1h' ? ms(st.hour) : ms(st.day)),
    );
    let changed = st.retry.length !== before;
    for (const r of st.retry) {
      if (!(ms(r.lastTry) <= startedMs)) {
        r.lastTry = iso(startedMs);
        changed = true;
      }
    }
    if (changed) dirty = true;
  }
  // A saved place is never trusted beyond what is possible now (a damaged or tampered cursor): the
  // watermarks cannot be in the future, in the order, or before 2020, and the poll run id cannot be ahead.
  {
    const f = ms(st.fiveMin);
    const nf =
      !Number.isFinite(f) || f < EARLIEST_MS ? floor5 : Math.min(f, Math.max(closedEnd5, floor5));
    const h = ms(st.hour);
    const nh =
      !Number.isFinite(h) || h < EARLIEST_MS
        ? Math.min(floorHour, floorTo(nf, HOUR_MS))
        : Math.min(h, floorTo(nf, HOUR_MS));
    const d = ms(st.day);
    const nd =
      !Number.isFinite(d) || d < EARLIEST_MS
        ? Math.min(floorDay, dayStartMs(nh))
        : Math.min(d, dayStartMs(nh));
    if (nf !== f || nh !== h || nd !== d || st.lastPollRunId > newestRun) {
      st.fiveMin = iso(nf);
      st.hour = iso(nh);
      st.day = iso(nd);
      st.lastPollRunId = Math.min(st.lastPollRunId, newestRun);
      dirty = true;
    }
  }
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

  const removeLate = (level: RollupLevel, from: string): void => {
    if (level === '5m') st.late = st.late.filter((x) => x !== from);
    else if (level === '1h') st.lateHours = st.lateHours.filter((x) => x !== from);
    else st.lateDays = st.lateDays.filter((x) => x !== from);
  };

  const retryIndex = (level: RollupLevel, from: string): number =>
    st.retry.findIndex((r) => r.level === level && r.from === from);

  /**
   * A unit failed. Only PERMANENT errors (SQLSTATE class 22, 23 or 42: the same call can never work) count
   * toward parking, five ticks in a row; a transient error (connection, deadlock, lock or statement timeout,
   * shutdown, or no code at all) never does, unless one unit keeps failing for more than 24 h. A parked
   * unit is not lost: its period goes to the `retry` list and is tried again about once an hour until it
   * works or falls below its retention floor. A normal unit is passed by its watermark so the queue moves
   * (without the side effects of completing it); a late unit leaves the late queue. Counts are reset after
   * every good batch, so a long unit with an occasional failure is never parked.
   */
  const recordFailure = (u: Unit, error: unknown): void => {
    dirty = true;
    const from = iso(u.from);
    const known = retryIndex(u.level, from);
    if (known >= 0) {
      st.retry[known]!.lastTry = iso(startedMs); // already parked: try again in an hour
      // The retry entry covers the period (its success runs complete()): a late copy must not block the queue.
      if (u.kind === 'late') removeLate(u.level, from);
      st.cursor = null;
      return;
    }
    const key = `${u.kind}:${u.level}:${from}`;
    let park = false;
    if (isPermanentError(error)) {
      const n = (st.attempts[key] ?? 0) + 1;
      if (n >= MAX_ATTEMPTS) park = true;
      else st.attempts[key] = n;
    } else {
      const since = st.transientSince[key] ?? iso(startedMs);
      st.transientSince[key] = since;
      if (startedMs - ms(since) > TRANSIENT_LIMIT_MS) park = true;
    }
    for (const map of [st.attempts, st.transientSince] as Record<string, unknown>[]) {
      const keys = Object.keys(map);
      if (keys.length > MAX_ATTEMPT_KEYS) delete map[keys[0]!];
    }
    if (!park) return;
    delete st.attempts[key];
    delete st.transientSince[key];
    if (u.kind === 'late') removeLate(u.level, from);
    else if (u.level === '5m') st.fiveMin = iso(u.from + width(u.level, u.from));
    else if (u.level === '1h') st.hour = iso(u.from + width(u.level, u.from));
    else st.day = iso(u.from + width(u.level, u.from));
    st.cursor = null;
    st.retry.push({ level: u.level, kind: u.kind, from, lastTry: iso(startedMs) });
    if (st.retry.length > MAX_PARKED) {
      st.retry.shift(); // the oldest parked period is no longer retried: counted and warned
      retryOverflow++;
    }
    st.parked.push({ level: u.level, kind: u.kind, from });
    if (st.parked.length > MAX_PARKED) st.parked.shift();
    details.parked++;
    warnings.push({ code: 'unit_parked', level: u.level, kind: u.kind, from });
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

  /**
   * The hourly repair (Q57): queues the closed buckets whose rollup rows miss a packet as late ones, so they, their
   * hours and their days go the normal way (retention floors, batches, retries). Called when nothing else is waiting:
   * the late queue is empty. Two searches: buckets with no row in the last hours, then the late packets in slices of
   * their arrival time. `since` moves on after each complete slice, so a slice is never searched twice for nothing; a
   * slice that fills the run or fails is searched again an hour later, and a run the time budget stops goes on in the
   * next tick.
   */
  const repair = async (): Promise<void> => {
    const last = st.repair ? ms(st.repair.lastRun) : -Infinity;
    const due = !(startedMs >= last && startedMs - last < REPAIR_EVERY_MS);
    if (!due && !st.repair?.more) return;
    const job = {
      lastRun: due ? iso(startedMs) : st.repair!.lastRun,
      since: st.repair?.since ?? null,
      more: false,
    };
    st.repair = job;
    dirty = true;
    const done = ms(st.fiveMin);
    const found: string[] = [];
    const limit = (): number => REPAIR_MAX_BUCKETS - found.length;
    // Parked buckets are tried again by their own list.
    const parked = st.retry.filter((r) => r.level === '5m').map((r) => r.from);
    const range = () => ({ floor: floor5, done, skip: [...parked, ...found], limit: limit() });
    /** Runs one search. A failure is reported, never in the way of the normal work: null. */
    const search = async <T>(run: () => Promise<T>): Promise<T | null> => {
      try {
        return await run();
      } catch (error) {
        if (signal.aborted) throw error;
        warnings.push({ code: 'step_failed', level: '5m', message: safeRollupError(error) });
        return null;
      }
    };
    if (due) {
      const missing = () => store.missingBuckets({ since: done - REPAIR_MISSING_MS, ...range() });
      found.push(...((await search(missing)) ?? []).map(iso));
    }
    let from = Math.max(job.since === null ? 0 : ms(job.since), startedMs - REPAIR_MAX_AGE_MS);
    for (let slices = 0; limit() > 0; slices++) {
      if (slices > 0 && !canStart()) {
        job.more = true;
        details.budgetReached = true;
        break;
      }
      const slice = await search(async () => {
        const since = await store.firstLateArrival({ since: from, floor: floor5, done });
        if (since === null) return { until: Infinity, buckets: [] };
        const until = since + REPAIR_SLICE_MS;
        return { until, buckets: await store.lateBuckets({ since, until, ...range() }) };
      });
      if (slice === null) break;
      const full = slice.buckets.length >= limit();
      found.push(...slice.buckets.map(iso));
      if (full) break; // there may be more in this slice
      // Never past the watermark: what arrives while the search runs is looked at next time.
      job.since = iso(Math.min(slice.until, done));
      if (slice.until === Infinity) break;
      from = slice.until;
    }
    for (const b of found) enqueue(st.late, b);
    details.repairBuckets = (details.repairBuckets ?? 0) + found.length;
  };

  /** The next closed 5-minute bucket with packets, or null. Moves the watermark over gaps and expired periods. */
  const nextNormal = async (): Promise<Unit | null> => {
    if (ms(st.fiveMin) < floor5) {
      skipped['5m'] += Math.floor((floor5 - ms(st.fiveMin)) / FIVE_MIN_MS);
      st.fiveMin = iso(floor5);
      dirty = true;
    }
    if (ms(st.fiveMin) >= closedEnd5) return null;
    const first = await store.firstPacketIn(ms(st.fiveMin), closedEnd5);
    st.fiveMin = iso(first === null ? closedEnd5 : floorTo(first, FIVE_MIN_MS));
    dirty = true;
    return first === null
      ? null
      : { level: '5m', kind: 'normal', from: ms(st.fiveMin), after: null };
  };

  /** What to do next, or null. Moves watermarks over gaps and over retention-expired periods. */
  const nextUnit = async (): Promise<Unit | null> => {
    // A stopped normal bucket goes on below; otherwise a due one goes before everything else. The place of any other
    // stopped unit is set aside meanwhile: only these buckets run before it, so its own rules still hold.
    if (!(st.cursor?.level === '5m' && st.cursor.kind === 'normal')) {
      const normal = await nextNormal();
      if (normal) {
        if (st.cursor) {
          st.paused = st.cursor;
          st.cursor = null;
        }
        return normal;
      }
      if (st.paused) {
        st.cursor ??= st.paused;
        st.paused = null;
        dirty = true;
      }
    }
    if (st.cursor) {
      const c = st.cursor;
      const from = ms(c.from);
      const watermark =
        c.level === '5m' ? ms(st.fiveMin) : c.level === '1h' ? ms(st.hour) : ms(st.day);
      const floor = c.level === '5m' ? floor5 : c.level === '1h' ? floorHour : floorDay;
      if (from < floor) {
        // A partition under the stopped unit may be gone by now: never resume below the floor.
        skipped[c.level]++;
        if (c.kind === 'late') removeLate(c.level, c.from);
        st.cursor = null;
        dirty = true;
      } else if (c.kind === 'late' ? from < watermark : from === watermark) {
        return { level: c.level, kind: c.kind, from, after: c.after };
      } else {
        if (c.kind === 'late') removeLate(c.level, c.from); // at or after the watermark: the normal path covers it
        st.cursor = null; // stale: the watermark moved on
        dirty = true;
      }
      return nextUnit(); // the place was dropped: choose again
    }
    // --- 5 minutes again: late packets, also the ones the repair found
    while (st.late.length > 0) {
      const t = ms(st.late[0]!);
      if (t < floor5 || t >= ms(st.fiveMin) || retryIndex('5m', st.late[0]!) >= 0) {
        if (t < floor5) skipped['5m']++;
        st.late.shift();
        dirty = true;
        continue;
      }
      return { level: '5m', kind: 'late', from: t, after: null };
    }
    // --- 1 hour (an hour is complete when the 5-minute watermark has passed its end)
    while (st.lateHours.length > 0) {
      const t = ms(st.lateHours[0]!);
      if (t < floorHour || t >= ms(st.hour) || retryIndex('1h', st.lateHours[0]!) >= 0) {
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
    // Every hour up to the 5-minute watermark is combined; one with no 5-minute rows finishes in a few
    // cheap batches (the rollup tables have no index on `bucket`, so there is no gap-skipping scan here).
    if (ms(st.hour) < hourLimit) {
      return { level: '1h', kind: 'normal', from: ms(st.hour), after: null };
    }
    // --- 1 Dubai day (complete when the hour watermark has passed its end)
    while (st.lateDays.length > 0) {
      const t = ms(st.lateDays[0]!);
      if (t < floorDay || t >= ms(st.day) || retryIndex('1d', st.lateDays[0]!) >= 0) {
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
      skipped['1d'] += Math.max(0, Math.round((to - ms(st.day)) / DAY));
      st.day = iso(to);
      dirty = true;
    }
    if (ms(st.day) < dayLimit) {
      return { level: '1d', kind: 'normal', from: ms(st.day), after: null };
    }
    // --- parked units: about once an hour, until they work or fall below their floor
    for (let i = 0; i < st.retry.length; i++) {
      const r = st.retry[i]!;
      const t = ms(r.from);
      const floor = r.level === '5m' ? floor5 : r.level === '1h' ? floorHour : floorDay;
      if (t < floor) {
        skipped[r.level]++;
        st.retry.splice(i--, 1);
        dirty = true;
        continue;
      }
      if (startedMs - ms(r.lastTry) >= RETRY_EVERY_MS) {
        // Tried as a late unit: done means "refreshed again", with the same follow-up to hour and day.
        return { level: r.level, kind: 'late', from: t, after: null };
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
      // A good batch: the unit is alive, so earlier failures no longer count against it.
      delete st.attempts[`${u.kind}:${u.level}:${iso(u.from)}`];
      delete st.transientSince[`${u.kind}:${u.level}:${iso(u.from)}`];
      dirty = true;
      after = ids[ids.length - 1]!;
      if (ids.length < batchSize) break;
      st.cursor = { level: u.level, kind: u.kind, from: iso(u.from), after };
      await save();
      if (!canStart()) return false;
    }
    st.cursor = null;
    delete st.attempts[`${u.kind}:${u.level}:${iso(u.from)}`];
    delete st.transientSince[`${u.kind}:${u.level}:${iso(u.from)}`];
    const wasParked = retryIndex(u.level, iso(u.from));
    if (wasParked >= 0) st.retry.splice(wasParked, 1);
    complete(u);
    countDone(u);
    await save();
    return true;
  };

  let current: Unit | null = null;
  try {
    await readLate();
    for (let units = 0; units < 1_000; units++) {
      if (units > 0 && !canStart()) {
        details.budgetReached = true;
        break;
      }
      current = await nextUnit();
      if (!current) {
        await repair();
        current = await nextUnit();
      }
      if (!current) break;
      if (!(await runUnit(current))) {
        details.budgetReached = true;
        break;
      }
      current = null;
    }
  } catch (error) {
    if (signal.aborted) throw error; // the leader lock was lost: no further write
    const level: RollupLevel = current?.level ?? '5m';
    warnings.push({ code: 'step_failed', level, message: safeRollupError(error) });
    if (current) recordFailure(current, error);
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

/** SQLSTATE class 22 (data), 23 (integrity) or 42 (syntax or access): repeating the call cannot help. */
export function isPermanentError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code: unknown }).code
      : undefined;
  return typeof code === 'string' && /^(22|23|42)/.test(code);
}
