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
  MAX_SOURCE_PAGE,
  MIN_SPAN_MS,
  initialEventsState,
  plausibleEventsState,
  plausibleForwardWalk,
  plausibleSweep,
  type EventsRunRecord,
  type EventsState,
  type LoadedEventsState,
} from './events-state.js';
import { nextForwardWindow, startSweep, sweepChunk, sweepDue } from './events-windows.js';

/** The events pages per walk the source allows (DATOMS: 100 pages of 1,000). */
const SOURCE_MAX_PAGES = MAX_SOURCE_PAGE;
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
  load(): Promise<LoadedEventsState>;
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
/** HTTP errors that, with no `attempts` on them, still mean one request was sent. */
const DATOMS_HTTP_ERRORS: ReadonlySet<string> = new Set([
  'DatomsApiError',
  'DatomsNetworkError',
  'DatomsWindowTooSlowError',
]);
/**
 * HTTP requests an error stands for (security review L5, re-check N5): its `attempts` whenever that is a whole number
 * from 0 to 10, whatever the error (the client puts it on every error of an events page, also a too-large or
 * unreadable page); without it, 1 for a DATOMS HTTP error and 0 for anything else (a database error while storing a
 * page, a bug), so a store failure never counts as a DATOMS call.
 */
const attemptsOf = (e: unknown): number => {
  const n = (e as { attempts?: unknown } | null)?.attempts;
  if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10) return n;
  const name = nameOf(e);
  return name !== undefined && DATOMS_HTTP_ERRORS.has(name) ? 1 : 0;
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
  /**
   * The store rolled a page back: its transaction ran past the time limit (`EventsStoreError` `too_slow`, D21-04h
   * Low-1). Nothing of the page is stored; the window is read again next tick.
   */
  | { kind: 'store_too_slow' }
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
  /**
   * With one call per tick, a due sweep and the forward part take turns (security re-check N2). Safe: a skipped
   * forward tick loses nothing, the next poll window just starts at the same mark.
   */
  private sweepTurn = false;
  /**
   * The forward part reached the poll window (or had nothing to read) on its last turn. With one call per tick the
   * sweep takes a turn only then, never while the forward part is behind (security re-check 3 L3).
   */
  private forwardCaughtUp = false;

  constructor(private readonly deps: EventsRunnerDeps) {}

  /** Milliseconds until the next tick: the poll interval times the events slow-down, or the 403 retry wait. */
  async nextIntervalMs(): Promise<number> {
    const settings = await this.deps.settings();
    const base = settings.pollIntervalSeconds * 1000;
    if (!settings.enabled || !this.deps.callsAllowed) return base;
    const loadedState = await this.deps.state.load();
    const state =
      loadedState !== null && loadedState !== 'invalid' && 'walksDropped' in loadedState
        ? loadedState.walksDropped
        : loadedState;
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

    const raw = await deps.state.load();
    const cursorInvalid = (): void => {
      if (!warnings.some((w) => w.code === 'cursor_invalid'))
        warnings.push({ code: 'cursor_invalid' });
    };
    let loaded: EventsState | null | 'invalid';
    if (raw !== null && raw !== 'invalid' && 'walksDropped' in raw) {
      // A page cursor that failed the schema was dropped alone; the rest of the cursor stands (re-check 4).
      cursorInvalid();
      loaded = raw.walksDropped;
    } else {
      loaded = raw;
    }
    let st: EventsState;
    if (loaded === 'invalid' || (loaded !== null && !plausibleEventsState(loaded, startedAt))) {
      cursorInvalid();
      st = initialEventsState(startedAt);
    } else {
      st = loaded ?? initialEventsState(startedAt);
      if (!plausibleSweep(st, startedAt)) {
        // Only the sweep in progress is dropped; the read mark stays (security review L3).
        cursorInvalid();
        st.sweep.active = null;
      }
      if (!plausibleForwardWalk(st, startedAt)) {
        // Only the window being read page by page is dropped: it is planned again from the read mark (re-check 3).
        cursorInvalid();
        st.forwardWalk = null;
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
    /**
     * Sweep stretches skipped because DATOMS capped them at the shortest window (more than 100,000 events in a minute
     * or at one instant: unreadable through the list; re-check 3 L1).
     */
    let instantsSkipped = 0;
    let capped = 0;
    /** Pages (or a resolve pass) rolled back because the write transaction ran too long (D21-04h Low-1). */
    let storeTooSlow = 0;
    let incomplete = false;
    let stopReason: 'budget' | 'forbidden' | undefined;
    let failure: unknown;
    let backfillLimited = false;
    /** The span was cut in this tick (capped, too slow, or too long for the tick's calls): no growth until the next. */
    let cut = false;
    /**
     * A tick with all its calls: not reduced by a retry's debt, not a 403 retry. Only such a tick may conclude that a
     * window is too long for a tick (security re-check N3).
     */
    const fullTick = maxCalls === settings.maxCallsPerTick && st.forbiddenSince === null;
    /** A sweep was due at the start of the tick (for the call kept for it and `sweep_starved`). */
    const sweepWasDue = st.readThrough !== null && sweepDue(st, startedAt, settings);
    // Security re-check N2: a due sweep always gets a call. With 2 or more calls it keeps one; with 1 call, the sweep
    // and the forward part take turns.
    let forwardMax = maxCalls;
    let sweepOnly = false;
    if (sweepWasDue && st.forbiddenSince === null) {
      if (maxCalls >= 2) forwardMax = maxCalls - 1;
      else if (this.sweepTurn && this.forwardCaughtUp) {
        sweepOnly = true;
        this.sweepTurn = false;
      } else {
        this.sweepTurn = true;
      }
    }
    let sweepProgressed = false;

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
        case 'store_too_slow':
          storeTooSlow++;
          this.logOnce(
            'store_too_slow',
            { event: 'nexus.datoms.events_store_too_slow', at: 'page' },
            'error',
          );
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
      let forwardCaughtUp = false;
      /**
       * The resumed walk ended the forward part for this tick (out of calls, a refusal, a rolled-back page): no new
       * window is planned after it (QA G2: it would start at the mark with no lookback).
       */
      let forwardStopped = false;
      // 1a. A window at the shortest span that did not fit a tick, read on from its next page (re-check 3 M1). The
      // same fixed window every tick; readThrough moves only when it completes, to the smallest readTo of all its pages.
      if (!sweepOnly && st.forwardWalk !== null) {
        const fw = st.forwardWalk;
        const from = Date.parse(fw.from);
        const to = Date.parse(fw.to);
        const left = forwardMax - calls;
        if (left > 0) {
          firstOfTick = false;
          const walk = await this.walk(from, to, left, signal, totals, ctx, fw.nextPage);
          calls += walk.attempts;
          addWindow(fw.kind, from, to, walk);
          const readTo = Math.min(Date.parse(fw.readTo), walk.readTo);
          if (walk.end.kind === 'complete') {
            const rt = st.readThrough === null ? null : Date.parse(st.readThrough);
            st.readThrough = new Date(Math.max(rt ?? 0, readTo)).toISOString();
            st.forwardWalk = null;
            await deps.state.save(st, signal);
          } else {
            // A page rolled back for a slow transaction (store_too_slow) was not stored: go on from THAT page; the
            // pages before it were committed (re-check 4 nit).
            const tooSlow = walk.end.kind === 'store_too_slow';
            const resumable =
              walk.end.kind === 'tick_budget' ||
              walk.end.kind === 'budget' ||
              walk.end.kind === 'forbidden' ||
              tooSlow;
            const nextPage = fw.nextPage + walk.pages - (tooSlow ? 1 : 0);
            if (resumable && nextPage <= MAX_SOURCE_PAGE) {
              // The pages read are stored: go on from the next one.
              st.forwardWalk = {
                ...fw,
                nextPage,
                readTo: new Date(Math.max(from, readTo)).toISOString(),
              };
              if (onEnd(walk, to - from) === 'stop') forwardStopped = true;
            } else {
              // Anything else (an incomplete walk, a 504, a capped page): the window is planned again from page 1.
              st.forwardWalk = null;
              const next = onEnd(
                resumable && !tooSlow ? { ...walk, end: { kind: 'capped' } } : walk,
                Math.min(to - from, st.spanMs),
              );
              if (next === 'stop') forwardStopped = true;
            }
            await deps.state.save(st, signal);
          }
        }
      }
      while (
        !sweepOnly &&
        !forwardStopped &&
        st.forwardWalk === null &&
        failure === undefined &&
        stopReason === undefined &&
        !incomplete
      ) {
        const rt = st.readThrough === null ? null : Date.parse(st.readThrough);
        const w = nextForwardWindow(now, rt, st.spanMs, settings, firstOfTick);
        if (!w) {
          forwardCaughtUp = true;
          break;
        }
        if (w.backfillLimited) backfillLimited = true;
        const left = forwardMax - calls;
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
          // A quiet poll counts too (security re-check N1): once caught up, the poll window is shorter than the span
          // (its lookback is at most half of it), so the span would otherwise never grow back after a cut.
          if (
            walk.pages <= 1 &&
            !cut &&
            !cutLately &&
            (w.kind === 'poll' || w.to - w.from >= st.spanMs)
          ) {
            st.spanMs = Math.min(MAX_SPAN_MS, st.spanMs * 2);
          }
          await deps.state.save(st, signal);
          // The poll ends the forward part even when DATOMS read it only up to its own now: the next tick's lookback
          // covers the rest (another call now would read the same few seconds again).
          if (w.kind === 'poll') {
            forwardCaughtUp = true;
            break;
          }
          continue;
        }
        if (walk.end.kind === 'tick_budget') {
          if (st.spanMs <= MIN_SPAN_MS && walk.pages > 0 && 1 + walk.pages <= MAX_SOURCE_PAGE) {
            // At the shortest window no shorter one helps (more than a tick's pages in a minute): read this one on
            // from its next page in the next ticks instead (re-check 3 M1). Never a failed run for that.
            // A window moved up to the backfill floor starts after the read mark: the mark moves to the floor first
            // (nothing before it is read any more), so the saved walk is around the mark and survives the next
            // tick's check (re-check 4 Low-1).
            if (w.backfillLimited && (rt === null || w.from > rt)) {
              st.readThrough = new Date(w.from).toISOString();
            }
            st.forwardWalk = {
              kind: w.kind,
              from: new Date(w.from).toISOString(),
              to: new Date(w.to).toISOString(),
              nextPage: 1 + walk.pages,
              readTo: new Date(Math.max(w.from, walk.readTo)).toISOString(),
            };
          } else if (st.spanMs > MIN_SPAN_MS && left >= forwardMax && fullTick) {
            // The window did not fit a whole tick's calls: read a shorter one next time (the lookback shrinks with
            // it, events-windows.ts, so the next window really is shorter). Not a normal tick: `window_shrunk`.
            this.cutForCalls(st, w.to - w.from, now);
            cut = true;
            shrunk++;
          }
        }
        const next = onEnd(walk, w.to - w.from);
        await deps.state.save(st, signal);
        if (next === 'stop') break;
      }
      if (!sweepOnly) this.forwardCaughtUp = forwardCaughtUp;

      // 2. The sweep, with the call kept for it (ADR 0015 section 2; re-check N2): paced over ticks. It re-reads what
      // the forward part has already read, so it does not wait for the catch-up. `active` is created only when a call
      // is available, so a starved sweep never pins its `to`.
      if (
        failure === undefined &&
        stopReason === undefined &&
        !incomplete &&
        // A rolled-back page stops the tick: the page is read again next tick, nothing else now (QA G2).
        storeTooSlow === 0 &&
        st.readThrough !== null &&
        calls < maxCalls &&
        sweepDue(st, now, settings)
      ) {
        st.sweep.active ??= startSweep(
          Date.parse(st.readThrough),
          settings,
          st.sweep.lastTo === null ? null : Date.parse(st.sweep.lastTo),
        );
        let sweepDone = false;
        while (calls < maxCalls) {
          const active: NonNullable<EventsState['sweep']['active']> = st.sweep.active;
          // A chunk being read page by page goes first (re-check 3 L1); otherwise the next chunk, newest first.
          const paged = active.walk;
          const chunk = paged
            ? { from: Date.parse(paged.from), to: Date.parse(paged.to) }
            : sweepChunk(active, st.spanMs);
          if (!chunk) break;
          const startPage = paged ? paged.nextPage : 1;
          const left = maxCalls - calls;
          const walk = await this.walk(chunk.from, chunk.to, left, signal, totals, ctx, startPage);
          calls += walk.attempts;
          addWindow('sweep', chunk.from, chunk.to, walk);
          if (walk.end.kind === 'complete') {
            active.walk = null;
            active.upTo = new Date(chunk.from).toISOString();
            sweepProgressed = true;
            // The chunk that starts at the sweep's own `from` was read whole: the sweep is done (QA F4).
            sweepDone = chunk.from <= Date.parse(active.from);
            // A whole chunk in one page: the span may grow again (re-check N1), as for the forward windows.
            const cutLately =
              st.spanCutAt !== null && now - Date.parse(st.spanCutAt) < RESIZE_COOLDOWN_MS;
            if (
              startPage === 1 &&
              walk.pages <= 1 &&
              !cut &&
              !cutLately &&
              chunk.to - chunk.from >= st.spanMs
            ) {
              st.spanMs = Math.min(MAX_SPAN_MS, st.spanMs * 2);
            }
          } else if (
            walk.end.kind === 'tick_budget' &&
            walk.pages > 0 &&
            startPage + walk.pages <= MAX_SOURCE_PAGE
          ) {
            // DATOMS sorts newest first: every event after the oldest one read is in the pages read. What is left is
            // `[from, oldest]`, both ends inclusive, so the instant `oldest` is read again (QA F4). An event a little
            // before the chunk (the event-time tolerance) never moves `upTo` before it (re-check 3 L2).
            const newUpTo =
              walk.oldest === undefined ? chunk.to : Math.max(walk.oldest, chunk.from);
            if (startPage === 1 && newUpTo < chunk.to) {
              active.upTo = new Date(newUpTo).toISOString();
            } else {
              // No progress by time (every event read is at the chunk's newest instant), or a chunk already being
              // paged: read it on from the next page next tick (re-check 3 L1), never skipped, never halved.
              active.walk = {
                from: new Date(chunk.from).toISOString(),
                to: new Date(chunk.to).toISOString(),
                nextPage: startPage + walk.pages,
              };
            }
            sweepProgressed = true;
            await deps.state.save(st, signal);
            break;
          } else if (
            (walk.end.kind === 'capped' || walk.end.kind === 'tick_budget') &&
            Math.floor((chunk.to - chunk.from) / 2) < MIN_SPAN_MS
          ) {
            // Capped at the shortest window or at one instant (more than 100,000 events there): no read through the
            // list can complete it. Skipped, loudly (`sweep_instant_skipped`, an error log), so the sweep never loops
            // on it (re-check 3 L1, L4); the forward part fails on the same case instead.
            if (walk.end.kind === 'capped') capped++;
            instantsSkipped++;
            this.logOnce(
              `sweep_instant:${chunk.to}`,
              {
                event: 'nexus.datoms.events_sweep_instant_skipped',
                from: new Date(chunk.from).toISOString(),
                to: new Date(chunk.to).toISOString(),
              },
              'error',
            );
            active.walk = null;
            if (chunk.from <= Date.parse(active.from)) sweepDone = true;
            else active.upTo = new Date(chunk.from - 1).toISOString();
            sweepProgressed = true;
            if (!sweepDone) {
              await deps.state.save(st, signal);
              continue;
            }
          } else {
            // A capped chunk is halved (the paged walk, if any, is planned again; a walk past DATOMS's last page is
            // capped too); the rest stops the tick.
            const overPages = walk.end.kind === 'tick_budget' && walk.pages > 0;
            if (walk.end.kind === 'capped' || overPages) active.walk = null;
            const next = onEnd(
              overPages ? { ...walk, end: { kind: 'capped' } } : walk,
              chunk.to - chunk.from,
            );
            await deps.state.save(st, signal);
            if (next === 'stop') break;
            continue;
          }
          if (sweepDone) {
            st.sweep = {
              lastFinishedAt: new Date(now).toISOString(),
              active: null,
              lastTo: active.to,
              progressAt: new Date(now).toISOString(),
            };
            await deps.state.save(st, signal);
            break;
          }
          await deps.state.save(st, signal);
        }
      }
      if (sweepProgressed) st.sweep.progressAt = new Date(now).toISOString();

      // 3. The hourly resolve pass (database only): links stored events whose asset or site is now known.
      if (
        failure === undefined &&
        (st.lastResolveAt === null || now - Date.parse(st.lastResolveAt) >= RESOLVE_EVERY_MS)
      ) {
        // Marked before the pass: a failing pass is retried in an hour, not every tick (security review L6).
        st.lastResolveAt = new Date(now).toISOString();
        try {
          totals.linked += await deps.store.resolveUnlinked(
            new Date(now - settings.backfillDays * DAY_MS),
            signal,
          );
        } catch (error) {
          if (!isStoreTooSlow(error)) throw error;
          // Rolled back, nothing linked: the next hourly pass links them (D21-04h Low-1).
          storeTooSlow++;
          this.logOnce(
            'store_too_slow:resolve',
            { event: 'nexus.datoms.events_store_too_slow', at: 'resolve' },
            'error',
          );
        }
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
    // Re-check N2: a due sweep that has made no progress for a whole sweep interval.
    if (sweepWasDue && !sweepProgressed && sweepStarved(st, now, settings)) {
      warnings.push({ code: 'sweep_starved' });
    }
    if (totals.unresolved > 0) {
      warnings.push({ code: 'unresolved_entities', count: totals.unresolved });
    }
    if (totals.historySkipped > 0) {
      warnings.push({ code: 'history_skipped', count: totals.historySkipped });
    }
    if (shrunk > 0) warnings.push({ code: 'window_shrunk', count: shrunk });
    if (storeTooSlow > 0) warnings.push({ code: 'store_too_slow', count: storeTooSlow });
    if (instantsSkipped > 0) {
      warnings.push({ code: 'sweep_instant_skipped', count: instantsSkipped });
    }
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
    startPage = 1,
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
    // Never past the last page DATOMS serves (a resumed walk starts later; re-check 3 M1).
    const maxPages = Math.min(SOURCE_MAX_PAGES - startPage + 1, Math.max(1, callsLeft));
    const iterator = connector
      .readEvents(
        { from: new Date(from), to: new Date(to) },
        startPage > 1 ? { signal, maxPages, startPage } : { signal, maxPages },
      )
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
      result.end = isStoreTooSlow(error)
        ? { kind: 'store_too_slow' }
        : classify(error, startPage - 1 + maxPages);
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

  /**
   * Halves the span after a window that did not fit a tick's calls (to at most half that window, at least the
   * shortest window). At the shortest window the caller reads the window on page by page instead (re-check 3 M1).
   */
  private cutForCalls(st: EventsState, length: number, now: number): void {
    st.spanCutAt = new Date(now).toISOString();
    st.spanMs = Math.max(MIN_SPAN_MS, Math.min(st.spanMs, Math.floor(length / 2)));
  }

  /** One log line per distinct key, until the key changes (log volume: one line per state change). */
  private readonly onceKeys = new Set<string>();
  private logOnce(
    key: string,
    line: Record<string, unknown>,
    level: 'warn' | 'error' = 'warn',
  ): void {
    if (this.onceKeys.has(key)) return;
    this.onceKeys.clear();
    this.onceKeys.add(key);
    this.deps.log[level](JSON.stringify(line));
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

/** The store rolled a write back because its transaction ran too long (recognised by name and reason). */
function isStoreTooSlow(error: unknown): boolean {
  return nameOf(error) === 'EventsStoreError' && reasonOf(error) === 'too_slow';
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

/**
 * A due sweep is starved when it has made no progress for a whole `events.sweep_interval_minutes` since it became due
 * (or since its last progress, if later).
 */
function sweepStarved(
  st: EventsState,
  now: number,
  settings: Pick<EventsSettings, 'sweepIntervalMinutes'>,
): boolean {
  const interval = settings.sweepIntervalMinutes * 60_000;
  if (interval <= 0) return false;
  const dueAt =
    st.sweep.lastFinishedAt === null ? 0 : Date.parse(st.sweep.lastFinishedAt) + interval;
  const progress = st.sweep.progressAt === null ? 0 : Date.parse(st.sweep.progressAt);
  return now - Math.max(dueAt, progress) >= interval;
}
