import type { SourceConnector, SourceEvent, SourceEventPage } from '@nexus/connectors-core';
import { sanitizeErrorText } from '@nexus/connectors-core';
import type { EventsSettings, EventsSyncDetails, EventsSyncWarning } from '@nexus/shared';
import { isAbort, isAuthFailure, isBudgetSkip, isSharedAuthFailure } from '../poll/live-poller.js';
import type { EventPrivacyLists } from './events-rules.js';
import { emptyPageResult, type EventPartition, type PageWriteResult } from './events-store.js';
import {
  DAY_MS,
  HOUR_MS,
  MAX_SPAN_MS,
  MIN_SLOW_SPAN_MS,
  MIN_SPAN_MS,
  initialEventsState,
  plausibleEventsState,
  plausibleSweep,
  type EventsRunRecord,
  type EventsState,
} from './events-state.js';
import { nextForwardWindow, startSweep, sweepChunk, sweepDue } from './events-windows.js';

/** The events pages per walk the source allows (DATOMS: 100 pages of 1,000). */
const SOURCE_MAX_PAGES = 100;
/** The resolve pass runs at most this often (hourly, ADR 0015 section 4). */
const RESOLVE_EVERY_MS = HOUR_MS;
/** After a cut, the window is not made longer again for this long. */
const RESIZE_COOLDOWN_MS = HOUR_MS;
/** `details.windows` holds at most this many windows (the schema's limit). */
const MAX_DETAIL_WINDOWS = 20;

/** What the runner needs of the store (`EventsStore`); the 24 h simulation passes a memory one. */
export interface EventsStorePort {
  loadPartitions(): Promise<EventPartition[]>;
  writePage(
    events: readonly SourceEvent[],
    privacy: EventPrivacyLists,
    partitions: readonly EventPartition[],
    signal?: AbortSignal,
  ): Promise<PageWriteResult>;
  /** Links stored unlinked events that occurred at or after `since` (a bound parameter, for partition pruning). */
  resolveUnlinked(since: Date, signal?: AbortSignal): Promise<number>;
}

/** What the runner needs of the job's bookkeeping (`EventsStateStore`). */
export interface EventsStatePort {
  load(): Promise<EventsState | null | 'invalid'>;
  save(state: EventsState, signal: AbortSignal | undefined): Promise<void>;
  recordRun(run: EventsRunRecord): Promise<void>;
}

export interface EventsLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface EventsRunnerDeps {
  /** Only the interface (CLAUDE.md rule 2). One handle for every events call of the worker (D21-03b review). */
  connector: Pick<SourceConnector, 'sourceSystem' | 'readEvents'>;
  store: EventsStorePort;
  state: EventsStatePort;
  settings: () => Promise<EventsSettings>;
  privacy: () => Promise<EventPrivacyLists>;
  /** Milliseconds since the epoch: the database clock in production (`clock_timestamp()`). */
  now: () => Promise<number>;
  mode: 'live' | 'fixtures';
  /** `eventsCallsAllowed(appEnv, mode, DATOMS_EVENTS_NONPROD)`: false = recorded as `events_disabled`, no call. */
  callsAllowed: boolean;
  /** The events group's slow-down only (`slowdownFactor('events')`): 1, 2 or 5. */
  slowdown: () => Promise<1 | 2 | 5>;
  /** Unknown asset or site ids were stored: ask for an early catalogue sync (at most once per 5 min). */
  requestEarlyCatalogue: (unknownEntities: number) => void;
  /** A Nexus operational warning (log event and metric), sent once per change of the set of warning codes. */
  onWarning: (warning: EventsSyncWarning) => void;
  log: EventsLogger;
}

export type EventsTickStatus = 'ok' | 'partial' | 'skipped' | 'failed';

export interface EventsTickResult {
  /** `none`: nothing was recorded (disabled with no change, or a 403 retry not due yet). */
  status: EventsTickStatus | 'none';
  details: EventsSyncDetails | undefined;
}

/** Errors are recognised by name and a few fields: the worker never imports the client (CLAUDE.md rule 2). */
const nameOf = (e: unknown): string | undefined => (e instanceof Error ? e.name : undefined);
/** The DATOMS client's errors (by name). Only these can stand for HTTP requests made. */
const DATOMS_ERRORS: ReadonlySet<string> = new Set([
  'DatomsApiError',
  'DatomsNetworkError',
  'DatomsWindowTooSlowError',
  'DatomsEventsWalkIncompleteError',
  'BudgetSkippedError',
]);
/** HTTP errors that, with no `attempts` on them, still mean one request was sent. */
const DATOMS_HTTP_ERRORS: ReadonlySet<string> = new Set([
  'DatomsApiError',
  'DatomsNetworkError',
  'DatomsWindowTooSlowError',
]);
/**
 * HTTP requests an error stands for (security review L5): its `attempts` when a DATOMS client error carries them, 1
 * for a DATOMS HTTP error without them, and 0 for anything else (a database error while storing a page, a bug), so a
 * store failure never counts as a DATOMS call.
 */
const attemptsOf = (e: unknown): number => {
  const name = nameOf(e);
  if (name === undefined || !DATOMS_ERRORS.has(name)) return 0;
  const n = (e as { attempts?: unknown }).attempts;
  if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10) return n;
  return DATOMS_HTTP_ERRORS.has(name) ? 1 : 0;
};
const reasonOf = (e: unknown): string => {
  const r = (e as { reason?: unknown } | null)?.reason;
  return typeof r === 'string' && /^[a-z_]{1,40}$/.test(r) ? r : 'unknown';
};

/** How one walk of one window ended. */
type WalkEnd =
  | { kind: 'complete' }
  /** A page had `totalCapped`: split the window. */
  | { kind: 'capped' }
  /** The walk did not fit the calls left in this tick (our own page cap). */
  | { kind: 'tick_budget' }
  /** A 504, or Nexus's own 30 s timeout: halve the window. */
  | { kind: 'too_slow' }
  /** `DatomsEventsWalkIncompleteError` of another reason: read the window again later. */
  | { kind: 'incomplete'; reason: string }
  /** The budget tracker refused, or a Retry-After pause: stop the tick. */
  | { kind: 'budget' }
  /** 403 from the events endpoint (no `events_read`): only this job stops. */
  | { kind: 'forbidden' }
  /** Anything else: the run fails (a 401 also trips the shared auth pause in the job). */
  | { kind: 'error'; error: unknown };

interface WalkResult {
  end: WalkEnd;
  attempts: number;
  pages: number;
  /** The smallest `readTo` of the walk (security re-check N1). */
  readTo: number;
  /** The oldest event time seen (a sweep paced over ticks moves its `upTo` back to it). */
  oldest: number | undefined;
}

interface Totals extends PageWriteResult {
  invalid: number;
  paramsDropped: number;
}

/**
 * One events tick (ADR 0015 section 2; D21-03f): settings -> state -> forward windows (catch-up, then the poll) ->
 * the sweep (when due and caught up) -> the hourly resolve pass -> cursor -> `sync_run`. It reads through the
 * `SourceConnector` interface only and owns no timer: the scheduler runs it (leader only, never overlapping) with the
 * leader-term `signal`.
 *
 * **The read mark.** `readThrough` moves only after a COMPLETE walk of a forward window, to the smallest `readTo` of
 * that walk (never to the requested `to`). Any incomplete walk (every `DatomsEventsWalkIncompleteError` reason, a
 * capped page, a 504 or timeout, a budget refusal, an abort, any error) leaves it where it was; pages already written
 * stay (inserts are idempotent) and the window is read again.
 *
 * **Calls.** At most `events.max_calls_per_tick`, counted as real HTTP attempts (every page's and every error's
 * `attempts`), never "one per page". After a 403, one call per `events.forbidden_retry_minutes`.
 */
export class EventsRunner {
  /** The last set of warning codes and the last status logged: a line is written only when they change. */
  private lastLogKey: string | undefined;
  /**
   * Calls over the last tick's limit: a page that needed its one retry (the client's 2 tries) can take a tick one call
   * past `events.max_calls_per_tick`. The next tick makes that many fewer, so the rate over two ticks stays within it.
   */
  private debt = 0;

  constructor(private readonly deps: EventsRunnerDeps) {}

  /** Milliseconds until the next tick: the poll interval times the events slow-down, or the 403 retry wait. */
  async nextIntervalMs(): Promise<number> {
    const settings = await this.deps.settings();
    const base = settings.pollIntervalSeconds * 1000;
    if (!settings.enabled || !this.deps.callsAllowed) return base;
    const state = await this.deps.state.load();
    if (state && state !== 'invalid' && state.forbiddenSince !== null) {
      const now = await this.deps.now();
      const last = state.lastForbiddenTryAt ? Date.parse(state.lastForbiddenTryAt) : now;
      return Math.max(1_000, last + settings.forbiddenRetryMinutes * 60_000 - now);
    }
    return base * (await this.deps.slowdown());
  }

  /** Runs one tick and records it. Throws on abort (nothing more is written) and after recording a failed run. */
  async run(signal: AbortSignal): Promise<EventsTickResult> {
    const { deps } = this;
    const startedAt = await deps.now();
    const settings = await deps.settings();
    const warnings: EventsSyncWarning[] = [];

    const loaded = await deps.state.load();
    let st: EventsState;
    if (loaded === 'invalid' || (loaded !== null && !plausibleEventsState(loaded, startedAt))) {
      warnings.push({ code: 'cursor_invalid' });
      st = initialEventsState(startedAt);
    } else {
      st = loaded ?? initialEventsState(startedAt);
      if (!plausibleSweep(st, startedAt)) {
        // Only the sweep in progress is dropped; the read mark stays (security review L3).
        warnings.push({ code: 'cursor_invalid' });
        st.sweep.active = null;
      }
    }

    const details: EventsSyncDetails = {
      job: 'events_sync',
      mode: deps.mode,
      state: 'on',
      windows: [],
      calls: 0,
      received: 0,
      inserted: 0,
      alreadyStored: 0,
      linked: 0,
      unresolved: 0,
      invalid: 0,
      paramsDropped: 0,
      positionRedacted: 0,
      historySkipped: 0,
      timeChanged: 0,
      readThrough: st.readThrough,
      warnings: [],
    };

    // Off: one `skipped` run when the state changes, then nothing (ADR 0015 section 8).
    if (!settings.enabled || !deps.callsAllowed) {
      if (st.lastState === 'disabled' && warnings.length === 0) return { status: 'none', details };
      st.lastState = 'disabled';
      details.state = 'disabled';
      warnings.push({ code: 'events_disabled' });
      deps.log.log(
        JSON.stringify({
          event: 'nexus.datoms.events_disabled',
          setting: settings.enabled,
          nonProdOptIn: deps.callsAllowed,
        }),
      );
      await deps.state.save(st, signal);
      return this.finish(st, details, warnings, startedAt, 'skipped', null, 0);
    }

    let maxCalls = settings.maxCallsPerTick - this.debt;
    if (st.forbiddenSince !== null) {
      const last = st.lastForbiddenTryAt ? Date.parse(st.lastForbiddenTryAt) : 0;
      if (startedAt - last < settings.forbiddenRetryMinutes * 60_000) {
        return { status: 'none', details };
      }
      maxCalls = 1;
      st.lastForbiddenTryAt = new Date(startedAt).toISOString();
    }
    if (maxCalls <= 0) {
      // The last tick went over by a retry: this tick pays it back (no call, nothing recorded).
      this.debt = 0;
      return { status: 'none', details };
    }

    const totals: Totals = { ...emptyPageResult(), invalid: 0, paramsDropped: 0 };
    let calls = 0;
    let shrunk = 0;
    let capped = 0;
    let incomplete = false;
    let stopReason: 'budget' | 'forbidden' | undefined;
    let failure: unknown;
    let caughtUp = false;
    let backfillLimited = false;
    /** The span was cut in this tick (capped, too slow, or too long for the tick's calls): no growth until the next. */
    let cut = false;

    const now = startedAt;

    const addWindow = (
      kind: 'poll' | 'sweep' | 'catchup',
      from: number,
      to: number,
      w: WalkResult,
    ): void => {
      if (details.windows.length >= MAX_DETAIL_WINDOWS) return;
      details.windows.push({
        kind,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        pages: w.pages,
        complete: w.end.kind === 'complete',
      });
    };
    /** Common handling of a walk that did not complete. Returns false when the tick must stop. */
    const onEnd = (w: WalkResult, length: number): 'replan' | 'stop' => {
      switch (w.end.kind) {
        case 'complete':
          return 'replan';
        case 'capped': {
          capped++;
          const half = Math.floor(length / 2);
          if (half < MIN_SPAN_MS) {
            failure = new Error('events window still capped at the shortest window');
            return 'stop';
          }
          st.spanMs = Math.min(st.spanMs, half);
          cut = true;
          st.spanCutAt = new Date(now).toISOString();
          return 'replan';
        }
        case 'too_slow': {
          shrunk++;
          const half = Math.floor(length / 2);
          if (half < MIN_SLOW_SPAN_MS) {
            failure = new Error('events window too slow at the shortest window (1 h)');
            return 'stop';
          }
          st.spanMs = Math.min(st.spanMs, half);
          cut = true;
          st.spanCutAt = new Date(now).toISOString();
          return 'replan';
        }
        case 'tick_budget':
          return 'stop';
        case 'incomplete':
          incomplete = true;
          this.logOnce(`incomplete:${w.end.reason}`, {
            event: 'nexus.datoms.events_window_incomplete',
            reason: w.end.reason,
          });
          return 'stop';
        case 'budget':
          stopReason = 'budget';
          return 'stop';
        case 'forbidden':
          stopReason = 'forbidden';
          return 'stop';
        case 'error':
          failure = w.end.error;
          return 'stop';
      }
    };

    try {
      // Read once per run, inside the try so a database error still records a failed run: the partitions (the
      // store's guard) and the two privacy lists (fail closed when bad).
      const ctx = { partitions: await deps.store.loadPartitions(), privacy: await deps.privacy() };

      // 1. Forward windows: catch-up (oldest first), then the poll. Only a complete walk moves readThrough.
      let firstOfTick = true;
      for (;;) {
        const rt = st.readThrough === null ? null : Date.parse(st.readThrough);
        const w = nextForwardWindow(now, rt, st.spanMs, settings, firstOfTick);
        if (!w) {
          caughtUp = true;
          break;
        }
        if (w.backfillLimited) backfillLimited = true;
        const left = maxCalls - calls;
        if (left <= 0) break;
        firstOfTick = false;
        const walk = await this.walk(w.from, w.to, left, signal, totals, ctx);
        calls += walk.attempts;
        addWindow(w.kind, w.from, w.to, walk);
        if (walk.end.kind === 'complete') {
          // The smallest readTo of the walk, never the requested `to` (a `to` after DATOMS's now is read as now).
          st.readThrough = new Date(Math.max(rt ?? 0, walk.readTo)).toISOString();
          // A whole span read in one page: the next may be longer again. Never in a tick that had to cut it, and at
          // most once an hour after a cut (a busy stream would otherwise grow and cut every other tick).
          const cutLately =
            st.spanCutAt !== null && now - Date.parse(st.spanCutAt) < RESIZE_COOLDOWN_MS;
          if (walk.pages <= 1 && !cut && !cutLately && w.to - w.from >= st.spanMs) {
            st.spanMs = Math.min(MAX_SPAN_MS, st.spanMs * 2);
          }
          await deps.state.save(st, signal);
          // The poll ends the forward part even when DATOMS read it only up to its own now: the next tick's lookback
          // covers the rest (another call now would read the same few seconds again).
          if (w.kind === 'poll') {
            caughtUp = true;
            break;
          }
          continue;
        }
        if (walk.end.kind === 'tick_budget' && left >= maxCalls) {
          // The window did not fit a whole tick's calls: read a shorter one next time (the lookback shrinks with it,
          // events-windows.ts, so the next window really is shorter). Not a normal tick: `window_shrunk`, partial.
          st.spanMs = Math.max(MIN_SPAN_MS, Math.min(st.spanMs, Math.floor((w.to - w.from) / 2)));
          cut = true;
          st.spanCutAt = new Date(now).toISOString();
          shrunk++;
        }
        const next = onEnd(walk, w.to - w.from);
        await deps.state.save(st, signal);
        if (next === 'stop') break;
      }

      // 2. The sweep, once caught up, with the calls left (ADR 0015 section 2): paced over ticks.
      if (
        caughtUp &&
        failure === undefined &&
        stopReason === undefined &&
        !incomplete &&
        st.readThrough !== null &&
        sweepDue(st, now, settings)
      ) {
        st.sweep.active ??= startSweep(Date.parse(st.readThrough), settings);
        while (calls < maxCalls) {
          const chunk = sweepChunk(st.sweep.active, st.spanMs);
          if (!chunk) break;
          const left = maxCalls - calls;
          const walk = await this.walk(chunk.from, chunk.to, left, signal, totals, ctx);
          calls += walk.attempts;
          addWindow('sweep', chunk.from, chunk.to, walk);
          if (walk.end.kind === 'complete') {
            st.sweep.active.upTo = new Date(chunk.from).toISOString();
          } else if (walk.end.kind === 'tick_budget') {
            // DATOMS sorts newest first: every event after the oldest one read is in the pages read.
            if (walk.oldest !== undefined && walk.oldest < chunk.to) {
              st.sweep.active.upTo = new Date(walk.oldest).toISOString();
            } else if (left >= maxCalls) {
              // No progress with a whole tick's calls (more than the calls of events at one instant): halve.
              st.spanMs = Math.max(MIN_SPAN_MS, Math.floor((chunk.to - chunk.from) / 2));
              cut = true;
              st.spanCutAt = new Date(now).toISOString();
              shrunk++;
            }
            await deps.state.save(st, signal);
            break;
          } else {
            const next = onEnd(walk, chunk.to - chunk.from);
            await deps.state.save(st, signal);
            if (next === 'stop') break;
            continue;
          }
          if (Date.parse(st.sweep.active.upTo) <= Date.parse(st.sweep.active.from)) {
            st.sweep = { lastFinishedAt: new Date(now).toISOString(), active: null };
            await deps.state.save(st, signal);
            break;
          }
          await deps.state.save(st, signal);
        }
      }

      // 3. The hourly resolve pass (database only): links stored events whose asset or site is now known.
      if (
        failure === undefined &&
        (st.lastResolveAt === null || now - Date.parse(st.lastResolveAt) >= RESOLVE_EVERY_MS)
      ) {
        // Marked before the pass: a failing pass is retried in an hour, not every tick (security review L6).
        st.lastResolveAt = new Date(now).toISOString();
        totals.linked += await deps.store.resolveUnlinked(
          new Date(now - settings.backfillDays * DAY_MS),
          signal,
        );
      }
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
      failure = error;
    }

    this.debt = Math.max(0, calls - maxCalls);
    details.calls = calls;
    details.received = totals.received;
    details.inserted = totals.inserted;
    details.alreadyStored = totals.alreadyStored;
    details.linked = totals.linked;
    details.unresolved = totals.unresolved;
    details.invalid = totals.invalid;
    details.paramsDropped = totals.paramsDropped;
    details.positionRedacted = totals.positionRedacted;
    details.historySkipped = totals.historySkipped;
    details.timeChanged = totals.timeChanged;

    if (totals.unknownEntities > 0) deps.requestEarlyCatalogue(totals.unknownEntities);

    // The 403 state (ADR 0015 section 8): only this job is off; it tries one call again later.
    if (stopReason === 'forbidden') {
      if (st.forbiddenSince === null) {
        st.forbiddenSince = new Date(now).toISOString();
        st.lastForbiddenTryAt = st.forbiddenSince;
      }
      details.state = 'forbidden';
      warnings.push({ code: 'events_forbidden' });
      if (st.lastState !== 'forbidden') {
        deps.log.warn(
          JSON.stringify({
            event: 'nexus.datoms.events_forbidden',
            retryMinutes: settings.forbiddenRetryMinutes,
          }),
        );
      }
      st.lastState = 'forbidden';
    } else if (calls > 0 && failure === undefined && stopReason === undefined) {
      if (st.forbiddenSince !== null) {
        deps.log.log(JSON.stringify({ event: 'nexus.datoms.events_forbidden_cleared' }));
      }
      st.forbiddenSince = null;
      st.lastForbiddenTryAt = null;
      st.lastState = 'on';
    } else if (st.lastState !== 'forbidden') {
      st.lastState = 'on';
    }

    details.readThrough = st.readThrough;
    if (backfillLimited) warnings.push({ code: 'backfill_limited' });
    if (totals.unresolved > 0) {
      warnings.push({ code: 'unresolved_entities', count: totals.unresolved });
    }
    if (totals.historySkipped > 0) {
      warnings.push({ code: 'history_skipped', count: totals.historySkipped });
    }
    if (shrunk > 0) warnings.push({ code: 'window_shrunk', count: shrunk });
    if (capped > 0) warnings.push({ code: 'total_capped', count: capped });
    if (totals.invalid > 0) warnings.push({ code: 'invalid_events', count: totals.invalid });
    if (totals.timeChanged > 0) {
      warnings.push({ code: 'event_time_changed', count: totals.timeChanged });
    }

    try {
      await deps.state.save(st, signal);
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
      failure ??= error;
    }

    // A window left for the next tick because the tick's calls ran out is normal pacing (catch-up, sweep): not partial.
    let status: EventsTickStatus;
    if (failure !== undefined) status = 'failed';
    else if (stopReason === 'forbidden') status = 'skipped';
    else if (stopReason === 'budget' && details.windows.every((w) => w.pages === 0)) {
      status = 'skipped';
    } else if (warnings.length > 0 || incomplete || stopReason === 'budget') status = 'partial';
    else status = 'ok';

    const result = await this.finish(
      st,
      details,
      warnings,
      startedAt,
      status,
      failure,
      calls,
      totals,
    );
    if (failure !== undefined) throw failure;
    return result;
  }

  /**
   * Reads one window with at most `callsLeft` HTTP attempts, writing each page before the next is fetched. The walk's
   * `maxPages` is the calls left, and before asking for another page the runner checks that a call is left, so a
   * page that needed a retry cannot push the tick past `events.max_calls_per_tick`.
   */
  private async walk(
    from: number,
    to: number,
    callsLeft: number,
    signal: AbortSignal,
    totals: Totals,
    ctx: { partitions: readonly EventPartition[]; privacy: EventPrivacyLists },
  ): Promise<WalkResult> {
    const { connector, store } = this.deps;
    const result: WalkResult = {
      end: { kind: 'complete' },
      attempts: 0,
      pages: 0,
      readTo: to,
      oldest: undefined,
    };
    if (!connector.readEvents) {
      result.end = { kind: 'error', error: new Error('the source connector has no events') };
      return result;
    }
    const maxPages = Math.min(SOURCE_MAX_PAGES, Math.max(1, callsLeft));
    const iterator = connector
      .readEvents({ from: new Date(from), to: new Date(to) }, { signal, maxPages })
      [Symbol.asyncIterator]();
    // The page just read was the last of the walk: the iterator ends with no request (security review L2).
    let lastPage = false;
    try {
      for (;;) {
        if (!lastPage && result.attempts >= callsLeft && result.pages < maxPages) {
          // No call left, and the next step could be a request: stop here (the window is not complete).
          result.end = { kind: 'tick_budget' };
          break;
        }
        const step = await iterator.next();
        if (step.done) break;
        const page: SourceEventPage = step.value;
        lastPage = page.last;
        result.attempts += page.attempts;
        result.pages++;
        result.readTo = Math.min(result.readTo, page.readTo.getTime());
        totals.invalid += page.invalid;
        totals.paramsDropped += page.paramsDropped;
        for (const e of page.events) {
          const t = e.occurredAt.getTime();
          if (result.oldest === undefined || t < result.oldest) result.oldest = t;
        }
        // Redaction happens inside the store, before anything is written (D21-03e).
        const written = await store.writePage(page.events, ctx.privacy, ctx.partitions, signal);
        addPage(totals, written);
        if (page.totalCapped) {
          result.end = { kind: 'capped' };
          break;
        }
      }
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
      result.attempts += attemptsOf(error);
      result.end = classify(error, maxPages);
    } finally {
      await iterator.return?.().catch(() => undefined);
    }
    return result;
  }

  /** Writes the run, logs once per change of status and warning codes, and sends the warnings once per change. */
  private async finish(
    st: EventsState,
    details: EventsSyncDetails,
    warnings: EventsSyncWarning[],
    startedAt: number,
    status: EventsTickStatus,
    failure: unknown,
    calls: number,
    totals?: Totals,
  ): Promise<EventsTickResult> {
    const { deps } = this;
    details.warnings = warnings;
    details.calls = calls;
    const finishedAt = await deps.now().catch(() => Date.now());
    const lag =
      st.readThrough === null
        ? null
        : Math.max(0, Math.round((finishedAt - Date.parse(st.readThrough)) / 1000));
    const key = `${status}|${warnings.map((w) => w.code).join(',')}`;
    if (key !== this.lastLogKey) {
      this.lastLogKey = key;
      for (const w of warnings) deps.onWarning(w);
      // Counts only: never event text, ids or values.
      deps.log.log(
        JSON.stringify({
          event: 'nexus.datoms.events_sync',
          status,
          state: details.state,
          calls,
          windows: details.windows.length,
          inserted: details.inserted,
          linked: details.linked,
          unresolved: details.unresolved,
          warnings: warnings.map((w) => w.code),
        }),
      );
    }
    try {
      await deps.state.recordRun({
        startedAt: new Date(startedAt),
        finishedAt: new Date(finishedAt),
        status,
        itemsRead: totals?.received ?? 0,
        itemsWritten: (totals?.inserted ?? 0) + (totals?.linked ?? 0),
        apiCalls: calls,
        lagSeconds: lag,
        details,
        error: failure === undefined || failure === null ? null : sanitizeErrorText(failure),
      });
    } catch (error) {
      deps.log.error(`could not write the events_sync sync_run: ${sanitizeErrorText(error)}`);
    }
    return { status, details };
  }

  /** One log line per distinct key, until the key changes (log volume: one line per state change). */
  private readonly onceKeys = new Set<string>();
  private logOnce(key: string, line: Record<string, unknown>): void {
    if (this.onceKeys.has(key)) return;
    this.onceKeys.clear();
    this.onceKeys.add(key);
    this.deps.log.warn(JSON.stringify(line));
  }
}

function addPage(totals: Totals, page: PageWriteResult): void {
  totals.received += page.received;
  totals.inserted += page.inserted;
  totals.alreadyStored += page.alreadyStored;
  totals.linked += page.linked;
  totals.unresolved += page.unresolved;
  totals.unknownEntities += page.unknownEntities;
  totals.positionRedacted += page.positionRedacted;
  totals.historySkipped += page.historySkipped;
  totals.timeChanged += page.timeChanged;
}

/** Sorts an error of an events walk into what the runner does next. */
function classify(error: unknown, maxPages: number): WalkEnd {
  const name = nameOf(error);
  if (name === 'DatomsEventsWalkIncompleteError') {
    const reason = reasonOf(error);
    // Our own page cap (the calls left in this tick) is a tick-budget stop; the source's 100-page cap means the
    // window holds more than 100 pages: split it like a capped total.
    if (reason === 'page_cap')
      return maxPages < SOURCE_MAX_PAGES ? { kind: 'tick_budget' } : { kind: 'capped' };
    return { kind: 'incomplete', reason };
  }
  if (name === 'DatomsWindowTooSlowError') return { kind: 'too_slow' };
  if (isBudgetSkip(error)) return { kind: 'budget' };
  if (isAuthFailure(error) && !isSharedAuthFailure(error)) return { kind: 'forbidden' };
  if (name === 'DatomsApiError' && (error as { kind?: unknown }).kind === 'rate_limited') {
    return { kind: 'budget' };
  }
  return { kind: 'error', error };
}
