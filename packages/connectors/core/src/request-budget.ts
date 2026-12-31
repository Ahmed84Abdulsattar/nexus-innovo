/**
 * A request budget for one source, with one set of limits per endpoint class (ADR 0020 decision 14,
 * docs/07b-other-sources.md section 4). Generic: it knows no vendor. A connector names its classes and their
 * limits, asks before every request and reports every 429.
 *
 * Per class:
 * - a **per-minute rate** (a sliding 60 s window);
 * - a **daily limit** (a sliding 24 h window, kept as one counter per minute, counted on the safe side);
 * - a **pause** after a 429, for as long as `Retry-After` says.
 *
 * Nexus uses only a `share` of every limit (for example `bim.source_budget_share`): the source's quota is for the
 * whole organisation, so Nexus is never assumed to be its only consumer.
 *
 * Not for DATOMS: its credit budget stays in `packages/datoms-client` (docs/07 section 4).
 */

import { randomUUID } from 'node:crypto';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** A pause no `Retry-After` value can exceed: a wrong or hostile header must not stop a source for good. */
export const MAX_RETRY_AFTER_MS = DAY_MS;
/** The pause after a 429 that carries no usable `Retry-After`. */
export const DEFAULT_RETRY_AFTER_MS = MINUTE_MS;
/**
 * The shortest pause after any 429. A `Retry-After` of 0, or a date already past, would otherwise be no pause at
 * all, and a connector that retries at once after a 429 hammers a source that has just said "too many".
 */
export const MIN_PAUSE_MS = 1_000;
/** How far in the future a restored minute may lie: the clock of the process that wrote the snapshot may run ahead. */
const RESTORE_CLOCK_SKEW_MS = MINUTE_MS;

/** The source's own limits of one endpoint class. An absent limit is not enforced. */
export interface RequestBudgetClassLimits {
  /** Requests the source allows in any 60 seconds. */
  perMinute?: number;
  /** Requests the source allows in any 24 hours. */
  perDay?: number;
}

export interface RequestBudgetOptions<C extends string = string> {
  /** The endpoint classes and the SOURCE'S limits of each. A source with no classes uses one class. */
  classes: Readonly<Record<C, RequestBudgetClassLimits>>;
  /**
   * The part of every limit Nexus may use: more than 0, at most 1. Default 1. An effective limit is
   * `floor(limit x share)` and never less than 1.
   */
  share?: number;
  /** The clock, in epoch milliseconds. For tests. */
  now?: () => number;
  /** The pause after a 429 without a usable `Retry-After`. Default 60 s. */
  defaultRetryAfterMs?: number;
}

export type RequestBudgetRefusal = 'per_minute' | 'per_day' | 'retry_after';

export type RequestBudgetDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: RequestBudgetRefusal;
      /** The earliest time (epoch ms) a request of this class may be allowed again. */
      retryAtMs: number;
      /** `retryAtMs` minus now, at least 1. */
      waitMs: number;
    };

/** What one class has used, for logs and `sync_run.details`. Counts only. */
export interface RequestBudgetUsage {
  lastMinute: number;
  lastDay: number;
  /** The effective limits (after the share); absent when the class has none. */
  perMinute?: number;
  perDay?: number;
  /** Epoch ms until which the class is paused by a 429; absent when it is not. */
  pausedUntilMs?: number;
}

/** The budget's memory in a JSON-safe form, so a job can keep it over a restart (see `snapshot`). */
export interface RequestBudgetSnapshot {
  /**
   * The budget object that wrote the snapshot (a random id, new in every process). `restore` skips a snapshot
   * that carries its own id. Absent in snapshots written before the id existed: those are merged.
   */
  budgetId?: string;
  takenAtMs: number;
  classes: Record<
    string,
    { minuteCounts: [minuteStartMs: number, count: number][]; pausedUntilMs?: number }
  >;
}

export interface AcquireOptions {
  signal?: AbortSignal;
  /**
   * The longest the whole `acquire` call may wait, counted from the moment it was called (not per attempt).
   * Default 0: never wait. When room would appear only after this time, the call throws
   * `RequestBudgetExceededError` at once: it does not wait first and then give up.
   */
  maxWaitMs?: number;
}

export interface RateLimitedOptions {
  /**
   * What the 429 pauses. Default `all`: EVERY class of the source, because a 429 may be for the whole key and
   * that is the safe reading (Q383). `class` pauses only the class named: use it only when the vendor's documents
   * say its limits are counted per endpoint.
   */
  scope?: 'all' | 'class';
}

/**
 * The budget refused a request and the caller would not (or could not) wait. Recognised by `name`: the worker skips
 * the step and tries again on a later tick. It is not a failure of the source.
 */
export class RequestBudgetExceededError extends Error {
  override readonly name = 'RequestBudgetExceededError';
  /**
   * True when the call WAS waiting for room and its signal aborted during that wait (a call timeout, the end of the
   * run). It is still the budget that stopped the request, not the source: the caller treats it as a refusal. The
   * signal's reason is the `cause`.
   */
  readonly waitAborted: boolean;
  constructor(
    readonly endpointClass: string,
    readonly reason: RequestBudgetRefusal,
    readonly retryAtMs: number,
    options: { waitAborted?: boolean; cause?: unknown } = {},
  ) {
    super(
      `request budget: class ${endpointClass} refused (${reason})`,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.waitAborted = options.waitAborted === true;
  }
}

/**
 * Two windows, two forms. The minute window keeps exact times, so room appears at the exact millisecond the
 * oldest request turns 60 s old. The day window keeps one count per minute (at most 1,440 numbers per class
 * whatever the volume); a whole bucket leaves the window only when its END is 24 h old, so the day count is
 * never too low: a request counts up to one minute longer than exact, never shorter.
 */
/** What snapshots gave for one minute. */
interface RestoredMinute {
  /** The highest count any snapshot gave. */
  count: number;
  /** How many entries of `recent` were really pushed for it (never more than the per-minute limit then). */
  pushed: number;
}

interface ClassState {
  limits: RequestBudgetClassLimits;
  /** Start times of the requests of the last 60 s, oldest first. At most `perMinute` long when that limit is set. */
  recent: number[];
  /** Requests per minute bucket (key: the minute's start, epoch ms) over the last 24 h, oldest first. */
  minutes: Map<number, number>;
  /**
   * The part of `minutes` that came from snapshots: per minute, the highest count any snapshot gave. It makes
   * `restore` a merge that can be repeated.
   */
  restored: Map<number, RestoredMinute>;
  pausedUntilMs: number;
}

/**
 * Reads a `Retry-After` header: a whole number of seconds, or an HTTP date. Returns the wait in milliseconds
 * (0 or more, at most `MAX_RETRY_AFTER_MS`), or undefined when the value is missing or unusable.
 */
export function parseRetryAfter(
  value: string | number | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? clampWait(value * 1000) : undefined;
  }
  const text = value.trim();
  if (text === '' || text.length > 64) return undefined;
  if (/^\d+$/.test(text)) return clampWait(Number(text) * 1000);
  // An HTTP date always names a month; this keeps Date.parse away from numbers such as "1.5" or "-3".
  if (!/[a-z]{3}/i.test(text)) return undefined;
  const at = Date.parse(text);
  if (Number.isNaN(at)) return undefined;
  return clampWait(Math.max(0, at - nowMs));
}

function clampWait(ms: number): number {
  return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(ms));
}

export class RequestBudget<C extends string = string> {
  private readonly states = new Map<string, ClassState>();
  private readonly now: () => number;
  private readonly defaultRetryAfterMs: number;
  private currentShare = 1;
  /** Names this budget object in its snapshots, so it never takes its own snapshot back. */
  private readonly budgetId = randomUUID();

  constructor(options: RequestBudgetOptions<C>) {
    this.now = options.now ?? Date.now;
    this.defaultRetryAfterMs = clampWait(
      Math.max(1_000, options.defaultRetryAfterMs ?? DEFAULT_RETRY_AFTER_MS),
    );
    const entries = Object.entries(options.classes) as [string, RequestBudgetClassLimits][];
    if (entries.length === 0) throw new RangeError('request budget: at least one endpoint class');
    for (const [name, limits] of entries) {
      for (const limit of [limits.perMinute, limits.perDay]) {
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
          throw new RangeError(
            `request budget: a limit of class ${name} is not a whole number >= 1`,
          );
        }
      }
      this.states.set(name, {
        limits: { ...limits },
        recent: [],
        minutes: new Map(),
        restored: new Map(),
        pausedUntilMs: 0,
      });
    }
    this.setShare(options.share ?? 1);
  }

  /** The endpoint classes, as given. */
  get classNames(): C[] {
    return [...this.states.keys()] as C[];
  }

  get share(): number {
    return this.currentShare;
  }

  /** Changes the share (a setting read at the start of a run). Used requests stay counted. */
  setShare(share: number): void {
    if (!Number.isFinite(share) || share <= 0 || share > 1) {
      throw new RangeError('request budget: the share must be more than 0 and at most 1');
    }
    this.currentShare = share;
  }

  /** Would a request of this class be allowed now? Counts nothing. */
  check(endpointClass: C): RequestBudgetDecision {
    return this.decide(this.state(endpointClass), this.now());
  }

  /** Counts one request of this class when it is allowed. Call it right before the request is sent. */
  tryAcquire(endpointClass: C): RequestBudgetDecision {
    const state = this.state(endpointClass);
    const now = this.now();
    const decision = this.decide(state, now);
    if (decision.allowed) this.record(state, now);
    return decision;
  }

  /**
   * Counts one request. When the class has room now, it returns at once. When it has none, it waits until room
   * appears, but only if that moment is at most `maxWaitMs` after this call started; otherwise it throws
   * `RequestBudgetExceededError` without waiting (with the default `maxWaitMs` of 0: on every refusal). If another
   * caller took the room while this one waited, the check is made again against the same total. A signal that is
   * already aborted rejects with the signal's reason. A signal that aborts DURING THE WAIT rejects with
   * `RequestBudgetExceededError` (`waitAborted`, the signal's reason as its cause): the request was stopped by the
   * budget, and the caller must be able to tell that from a source that did not answer. A refused or aborted call
   * counts nothing.
   */
  async acquire(endpointClass: C, options: AcquireOptions = {}): Promise<void> {
    const state = this.state(endpointClass);
    const startedAt = this.now();
    const maxWaitMs = Math.max(0, options.maxWaitMs ?? 0);
    for (;;) {
      options.signal?.throwIfAborted();
      const now = this.now();
      const decision = this.decide(state, now);
      if (decision.allowed) {
        this.record(state, now);
        return;
      }
      if (decision.retryAtMs - startedAt > maxWaitMs) {
        throw new RequestBudgetExceededError(endpointClass, decision.reason, decision.retryAtMs);
      }
      try {
        await sleep(decision.waitMs, options.signal);
      } catch (cause) {
        throw new RequestBudgetExceededError(endpointClass, decision.reason, decision.retryAtMs, {
          waitAborted: true,
          cause,
        });
      }
    }
  }

  /**
   * Call on every 429. Pauses EVERY class of the source (or, with `scope: 'class'`, only the one named) for as
   * long as `Retry-After` says: seconds or an HTTP date, as the header value. A missing or unusable value pauses
   * for the default. The pause is never shorter than `MIN_PAUSE_MS` (a value of 0 or a past date still pauses for
   * 1 s) and is never shortened by a later, smaller value. Returns the time (epoch ms) the pause of the named
   * class ends.
   */
  noteRateLimited(
    endpointClass: C,
    retryAfter?: string | number | null,
    options: RateLimitedOptions = {},
  ): number {
    const own = this.state(endpointClass);
    const now = this.now();
    const wait = parseRetryAfter(retryAfter, now) ?? this.defaultRetryAfterMs;
    const until = now + Math.max(MIN_PAUSE_MS, wait);
    for (const state of options.scope === 'class' ? [own] : this.states.values()) {
      state.pausedUntilMs = Math.max(state.pausedUntilMs, until);
    }
    return own.pausedUntilMs;
  }

  usage(endpointClass: C): RequestBudgetUsage {
    const state = this.state(endpointClass);
    const now = this.now();
    this.prune(state, now);
    const perMinute = this.effective(state.limits.perMinute);
    const perDay = this.effective(state.limits.perDay);
    return {
      lastMinute: state.recent.length,
      lastDay: sum(state.minutes),
      ...(perMinute !== undefined ? { perMinute } : {}),
      ...(perDay !== undefined ? { perDay } : {}),
      ...(state.pausedUntilMs > now ? { pausedUntilMs: state.pausedUntilMs } : {}),
    };
  }

  /**
   * The counts of the last 24 hours and the running pauses, JSON-safe. A job that must not forget its daily use
   * over a restart stores this (for example in `integration.cursor`) and gives it back to `restore`. It holds
   * every class, and may be stored whole in more than one row: `restore` merges, it does not add twice.
   */
  snapshot(): RequestBudgetSnapshot {
    const now = this.now();
    const classes: RequestBudgetSnapshot['classes'] = {};
    for (const [name, state] of this.states) {
      this.prune(state, now);
      classes[name] = {
        minuteCounts: [...state.minutes.entries()],
        ...(state.pausedUntilMs > now ? { pausedUntilMs: state.pausedUntilMs } : {}),
      };
    }
    return { budgetId: this.budgetId, takenAtMs: now, classes };
  }

  /**
   * Takes back a snapshot of ANOTHER budget object (the one of the process before the restart). It is a MERGE that
   * can be repeated: for every minute the budget remembers the highest count any snapshot gave for it, and only
   * what a snapshot adds above that is counted. So the same snapshot twice counts once, a stale snapshot then a
   * fresher one gives the fresher counts, and the order does not matter: the restored part of a minute is always
   * the highest count over all snapshots seen. Requests counted live by this budget stay on top of the restored
   * part. A pause only gets longer: the latest end wins.
   *
   * A budget's OWN snapshot is skipped (recognised by `budgetId`), and `restore` returns false for it: it already
   * holds this budget's live requests, so merging it would count them a second time. A job may therefore store
   * and read back in the same process as often as it likes. A snapshot with no `budgetId` (the old format) is
   * merged.
   *
   * A snapshot may hold one class or all of them, and a full snapshot may be stored in every class's row: each
   * one is merged, none locks another out.
   *
   * Unknown classes and unusable entries are ignored (the snapshot is stored data, not trusted input). The minute
   * window is rebuilt on the safe side: every request of a restored minute counts until that minute is 60 s old.
   * `usage().lastMinute` of a class with no per-minute limit starts again at 0. A minute up to one minute in the
   * future is accepted (the clock that wrote it may run ahead).
   *
   * Returns true when the snapshot held at least one usable entry of a known class: a valid minute count that is
   * still inside the 24 hours, or a pause that ends in the future (whether or not it changed anything). An empty
   * snapshot, unknown classes and junk return false and change nothing.
   */
  restore(snapshot: RequestBudgetSnapshot): boolean {
    const now = this.now();
    if (typeof snapshot !== 'object' || snapshot === null) return false;
    if (snapshot.budgetId === this.budgetId) return false;
    const classes: unknown = snapshot.classes;
    if (typeof classes !== 'object' || classes === null) return false;
    let accepted = false;
    for (const [name, saved] of Object.entries(classes as Record<string, unknown>)) {
      const state = this.states.get(name);
      if (!state || typeof saved !== 'object' || saved === null) continue;
      const { minuteCounts, pausedUntilMs } = saved as {
        minuteCounts?: unknown;
        pausedUntilMs?: unknown;
      };
      this.prune(state, now);
      if (Array.isArray(minuteCounts)) {
        let changed = false;
        for (const entry of minuteCounts as unknown[]) {
          if (!Array.isArray(entry)) continue;
          const [minute, count] = entry as unknown[];
          if (!isCount(minute) || !isCount(count) || count === 0) continue;
          if (minute > now + RESTORE_CLOCK_SKEW_MS || minute % MINUTE_MS !== 0) continue;
          // Already out of the 24 hours: nothing to take back.
          if (minute + MINUTE_MS + DAY_MS <= now) continue;
          accepted = true;
          const known = state.restored.get(minute) ?? { count: 0, pushed: 0 };
          state.restored.set(minute, known);
          if (count > known.count) {
            changed = true;
            state.minutes.set(minute, (state.minutes.get(minute) ?? 0) + count - known.count);
            known.count = count;
          }
          // The exact times are not kept: place them at the end of their minute (the safe side).
          const at = Math.min(now, minute + MINUTE_MS - 1);
          // Only a class with a per-minute limit needs them, and never more of them than that limit. The delta
          // is counted from what was REALLY pushed, so a limit that grew since (a changed share) is topped up.
          const cap = this.effective(state.limits.perMinute);
          if (cap !== undefined && at > now - MINUTE_MS) {
            const more = Math.min(known.count, cap) - known.pushed;
            for (let i = 0; i < more; i++) state.recent.push(at);
            if (more > 0) {
              known.pushed += more;
              changed = true;
            }
          }
        }
        if (changed) {
          state.recent.sort((a, b) => a - b);
          // Keep the map oldest first: `decide` relies on it.
          const ordered = [...state.minutes.entries()].sort((a, b) => a[0] - b[0]);
          state.minutes.clear();
          for (const [minute, count] of ordered) state.minutes.set(minute, count);
        }
      }
      if (isCount(pausedUntilMs) && pausedUntilMs > now) {
        accepted = true;
        state.pausedUntilMs = Math.max(
          state.pausedUntilMs,
          Math.min(pausedUntilMs, now + MAX_RETRY_AFTER_MS),
        );
      }
    }
    return accepted;
  }

  private state(endpointClass: string): ClassState {
    const state = this.states.get(endpointClass);
    if (!state) throw new RangeError(`request budget: unknown endpoint class ${endpointClass}`);
    return state;
  }

  private effective(limit: number | undefined): number | undefined {
    if (limit === undefined) return undefined;
    // Floating point: a product can land just below the whole number (100 * 0.29 = 28.999…, floored to 28).
    // The error is at most one request and always on the safe, lower side, so it is left as it is.
    return Math.max(1, Math.floor(limit * this.currentShare));
  }

  private decide(state: ClassState, now: number): RequestBudgetDecision {
    // Cost: `prune` and `sum` each walk the day's minute entries (at most about 1,440 per class) on every
    // request, and `sum` runs a second time on a daily refusal. That is fine at the volumes here (800 requests
    // a minute). If it ever shows up in a profile, keep a running total beside the map instead.
    this.prune(state, now);
    if (state.pausedUntilMs > now) return refuse('retry_after', state.pausedUntilMs, now);

    const perDay = this.effective(state.limits.perDay);
    if (perDay !== undefined && sum(state.minutes) >= perDay) {
      // Room appears when enough of the oldest minutes have left the 24 h window (the map is oldest first).
      let over = sum(state.minutes) - perDay + 1;
      let retryAt = now + MINUTE_MS;
      for (const [minute, count] of state.minutes) {
        over -= count;
        retryAt = minute + MINUTE_MS + DAY_MS;
        if (over <= 0) break;
      }
      return refuse('per_day', retryAt, now);
    }

    const perMinute = this.effective(state.limits.perMinute);
    if (perMinute !== undefined && state.recent.length >= perMinute) {
      const freeing = state.recent[state.recent.length - perMinute] ?? now;
      return refuse('per_minute', freeing + MINUTE_MS, now);
    }
    return { allowed: true };
  }

  private record(state: ClassState, now: number): void {
    state.recent.push(now);
    const minute = now - (now % MINUTE_MS);
    state.minutes.set(minute, (state.minutes.get(minute) ?? 0) + 1);
  }

  private prune(state: ClassState, now: number): void {
    const minuteFloor = now - MINUTE_MS;
    let drop = 0;
    while (drop < state.recent.length && (state.recent[drop] ?? 0) <= minuteFloor) drop++;
    if (drop > 0) state.recent.splice(0, drop);
    // A minute bucket counts until its END is 24 h old: up to one minute longer than exact, never shorter.
    for (const minute of state.minutes.keys()) {
      if (minute + MINUTE_MS + DAY_MS <= now) state.minutes.delete(minute);
    }
    for (const minute of state.restored.keys()) {
      if (minute + MINUTE_MS + DAY_MS <= now) state.restored.delete(minute);
    }
  }
}

function refuse(
  reason: RequestBudgetRefusal,
  retryAtMs: number,
  now: number,
): RequestBudgetDecision {
  return { allowed: false, reason, retryAtMs, waitMs: Math.max(1, retryAtMs - now) };
}

function sum(minutes: Map<number, number>): number {
  let total = 0;
  for (const count of minutes.values()) total += count;
  return total;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** setTimeout fires at once above this many milliseconds. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.min(MAX_TIMER_MS, ms),
    );
    // A wait for room must not keep the process alive at shutdown: the job's own signal ends it.
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
