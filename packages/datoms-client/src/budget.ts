import type { RateLimitHeaders } from './http.js';

/**
 * Budget tracker (docs/07 section 4 item 2, ADR 0005).
 *
 * Sliding windows of credits spent and requests made. Caps follow the DATOMS bulk limits with
 * F = fleet size rounded up to 500 (minimum 500), each multiplied by `maxShare`. The quota is
 * organisation-wide, so the server's headers are the truth and are folded in after every call.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * How far back `restore()` reads the usage log after a restart. The maintenance job must keep at least
 * this many days of `integration.api_call` (its `retention.api_call_days` minimum), or the 30-day
 * budget window would restart from a partial history.
 */
export const BUDGET_RESTORE_DAYS = 30;

export interface WindowSpec {
  name: string;
  ms: number;
  /** Credit cap before `maxShare`, as a multiple of F. */
  perF: number;
}

export const CREDIT_WINDOWS: readonly WindowSpec[] = [
  { name: '1m', ms: MIN, perF: 4 },
  { name: '5m', ms: 5 * MIN, perF: 8 },
  { name: '1h', ms: HOUR, perF: 100 },
  { name: '24h', ms: DAY, perF: 2_500 },
  { name: '30d', ms: 30 * DAY, perF: 60_000 },
];

/** Request limit for bulk: 240 per 60 s per credential and organisation. */
export const REQUESTS_PER_MINUTE = 240;
/** Request limit for GET /assets: 60 per 60 s per IP (docs/07 section 2.1). A separate window. */
export const ASSET_LIST_REQUESTS_PER_MINUTE = 60;

/** Which request window a call counts against. Credits are shared by all groups. */
export type CallGroup = 'bulk' | 'assets';

/** Wait or skip when a call would go past this share of any cap. */
export const CALL_THRESHOLD = 0.9;
/** Slow every interval down once any window passes this share. */
export const SLOW_2X_AT = 0.8;
/** ... and by 5 once any window passes this share. */
export const SLOW_5X_AT = 0.9;
/** Warn at this share of the monthly allowance. */
export const ALLOWANCE_WARN_AT = 0.8;

/** One line of `integration.api_call`. The worker supplies the DB-backed store. */
export interface ApiCallRecord {
  /** Epoch ms. */
  at: number;
  endpoint: string;
  mode: 'fleet' | 'id' | 'assets';
  page?: number;
  status: number;
  durationMs: number;
  credits: number;
  requests: number;
  unit?: string;
  limit?: number;
  remaining?: number;
  reset?: number;
  /** Set on a 429: how long DATOMS asked us to wait (ms). Persisted so a restart still honours it. */
  retryAfterMs?: number;
  correlationId: string;
}

/** Calls of one minute and one request group, summed in SQL (M5): what a restart restores. */
export interface UsageBucket {
  /** Epoch ms at the start of the minute. */
  minuteMs: number;
  group: 'bulk' | 'assets';
  requests: number;
  credits: number;
}

/** Persistence seam. The DB implementation is built with the worker (S1-01 / S3-03). */
export interface BudgetStore {
  append(record: ApiCallRecord): Promise<void>;
  /** Calls with `at >= sinceMs`, used on restart so a restart does not forget usage. */
  loadSince(sinceMs: number): Promise<ApiCallRecord[]>;
  /**
   * Usage per minute and group since `sinceMs`, aggregated by the store (SQL `GROUP BY`), so a restart
   * never reads 30 days of raw rows. Preferred over `loadSince` when present.
   */
  loadBuckets?(sinceMs: number): Promise<UsageBucket[]>;
  /** The latest still-running 429 pause (epoch ms), if any, so a restart does not forget a long Retry-After. */
  loadBlockUntil?(): Promise<number | undefined>;
}

export class InMemoryBudgetStore implements BudgetStore {
  readonly records: ApiCallRecord[] = [];
  append(record: ApiCallRecord): Promise<void> {
    this.records.push(record);
    return Promise.resolve();
  }
  loadSince(sinceMs: number): Promise<ApiCallRecord[]> {
    return Promise.resolve(this.records.filter((r) => r.at >= sinceMs));
  }
  loadBuckets(sinceMs: number): Promise<UsageBucket[]> {
    const map = new Map<string, UsageBucket>();
    for (const r of this.records) {
      if (r.at < sinceMs) continue;
      const group = r.mode === 'assets' ? 'assets' : 'bulk';
      const minuteMs = Math.floor(r.at / MIN) * MIN;
      const key = `${minuteMs}|${group}`;
      const b = map.get(key) ?? { minuteMs, group, requests: 0, credits: 0 };
      b.requests += r.requests;
      b.credits += r.credits;
      map.set(key, b);
    }
    return Promise.resolve([...map.values()].sort((a, b) => a.minuteMs - b.minuteMs));
  }
  loadBlockUntil(): Promise<number | undefined> {
    let until: number | undefined;
    for (const r of this.records) {
      if (r.retryAfterMs !== undefined) until = Math.max(until ?? 0, r.at + r.retryAfterMs);
    }
    return Promise.resolve(until);
  }
}

export interface BudgetOptions {
  /** Number of assets in the fleet; F is this rounded up to 500, minimum 500. */
  fleetSize: number;
  /** `budget.max_share`: prod 1.0, dev small. Multiplies every cap. */
  maxShare: number;
  /**
   * Hard upper bound from the worker environment (ADR 0005, DATOMS_MAX_SHARE_CEILING). The share in
   * use is always `min(maxShare, maxShareCeiling)`, whatever `setMaxShare` is given. Default 1.
   */
  maxShareCeiling?: number;
  /** Contract allowance per month (credits), from config. Optional. */
  monthlyAllowance?: number;
  now?: () => number;
}

export interface WindowUsage {
  name: string;
  cap: number;
  used: number;
  fraction: number;
}

export type BudgetDecision =
  | { allowed: true; waitMs: 0 }
  | { allowed: false; waitMs: number; reason: string }
  /** The call can never fit inside the cap: skip it, do not wait. */
  | { allowed: false; waitMs: typeof Infinity; reason: string };

interface ServerView {
  unit: string;
  remaining: number;
  /** Epoch ms when the server window resets. */
  resetAt: number;
}

export function fleetUnit(fleetSize: number): number {
  return Math.max(500, Math.ceil(fleetSize / 500) * 500);
}

/** Calls newer than this are kept one by one (exact 1 m and 5 m windows); older usage lives in minute slots. */
const EXACT_MS = 5 * MIN;
const RING_MINUTES = 30 * 24 * 60;

interface Call {
  at: number;
  credits: number;
  requests: number;
  group: CallGroup;
}

/**
 * Usage ledger. The 1 m and 5 m windows are exact (the last five minutes of calls, one by one: that
 * is where the request limit and the fast credit caps bite). The 1 h, 24 h and 30 d windows read a
 * ring of one slot per minute (43,200 slots), so memory and the cost of `check()` do not grow with
 * the number of calls, and a restart restores from per-minute SQL aggregates (M5).
 */
export class BudgetTracker {
  private recent: Call[] = [];
  private recentSorted = true;
  private readonly ringCredits = new Float64Array(RING_MINUTES);
  private readonly ringStamp = new Int32Array(RING_MINUTES).fill(-1);
  private readonly now: () => number;
  private f: number;
  private server: ServerView | undefined;
  private blockedUntil = 0;

  /** `budget.max_share` can change while the worker runs (ADR 0005): the caps follow it. */
  setMaxShare(maxShare: number): void {
    if (!Number.isFinite(maxShare) || maxShare <= 0 || maxShare > 1) {
      throw new RangeError('budget: maxShare must be in (0, 1]');
    }
    this.opts.maxShare = maxShare;
  }

  /** The share in use: the requested share, never above the ceiling. */
  get maxShare(): number {
    return Math.min(this.opts.maxShare, this.opts.maxShareCeiling ?? 1);
  }

  /** The fleet size changes as the catalogue grows: F (the credit unit) follows it. */
  setFleetSize(fleetSize: number): void {
    if (!Number.isFinite(fleetSize) || fleetSize < 0) {
      throw new RangeError('budget: fleetSize must be a finite number >= 0');
    }
    this.f = fleetUnit(fleetSize);
  }

  constructor(private readonly opts: BudgetOptions) {
    // Fail closed: bad numbers would silently disable the caps.
    if (!Number.isFinite(opts.fleetSize) || opts.fleetSize < 0) {
      throw new RangeError('budget: fleetSize must be a finite number >= 0');
    }
    if (!Number.isFinite(opts.maxShare) || opts.maxShare <= 0 || opts.maxShare > 1) {
      throw new RangeError('budget: maxShare must be in (0, 1]');
    }
    if (
      opts.maxShareCeiling !== undefined &&
      (!Number.isFinite(opts.maxShareCeiling) ||
        opts.maxShareCeiling <= 0 ||
        opts.maxShareCeiling > 1)
    ) {
      throw new RangeError('budget: maxShareCeiling must be in (0, 1]');
    }
    if (
      opts.monthlyAllowance !== undefined &&
      (!Number.isFinite(opts.monthlyAllowance) || opts.monthlyAllowance <= 0)
    ) {
      throw new RangeError('budget: monthlyAllowance must be undefined or a finite number > 0');
    }
    this.opts = { ...opts }; // setMaxShare must not change the caller's object
    this.now = opts.now ?? Date.now;
    this.f = fleetUnit(opts.fleetSize);
  }

  /** Load earlier usage after a restart: per-minute aggregates when the store has them (M5), plus a running 429 pause. */
  async restore(store: BudgetStore): Promise<void> {
    const since = this.now() - BUDGET_RESTORE_DAYS * DAY;
    if (store.loadBuckets) {
      const now = this.now();
      for (const b of await store.loadBuckets(since)) {
        // A minute bucket counts at its END (never in the future): conservative for the 1 m and 5 m windows.
        this.record(Math.min(now, b.minuteMs + MIN - 1), b.credits, b.requests, b.group);
      }
    } else {
      for (const r of await store.loadSince(since)) {
        this.record(r.at, r.credits, r.requests, r.mode === 'assets' ? 'assets' : 'bulk');
      }
    }
    const until = await store.loadBlockUntil?.();
    if (until !== undefined) this.blockUntil(until);
  }

  /**
   * DATOMS answered 429 with a Retry-After: no call is allowed before `untilMs` (epoch ms), also not
   * after a restart (the store persists it). Never shortens an existing pause.
   */
  blockUntil(untilMs: number): void {
    if (Number.isFinite(untilMs)) this.blockedUntil = Math.max(this.blockedUntil, untilMs);
  }

  /** Epoch ms until which calls are paused by a 429 (0 when none). */
  get blockedUntilMs(): number {
    return this.blockedUntil;
  }

  record(at: number, credits: number, requests = 1, group: CallGroup = 'bulk'): void {
    const nowMs = this.now();
    if (nowMs - at < EXACT_MS) {
      this.recent.push({ at, credits, requests, group });
      this.recentSorted = false;
    }
    const minute = Math.floor(at / MIN);
    const nowMinute = Math.floor(nowMs / MIN);
    if (nowMinute - minute >= RING_MINUTES || minute > nowMinute + 1) return; // older than 30 d (or absurd)
    const slot = minute % RING_MINUTES;
    if (this.ringStamp[slot] !== minute) {
      this.ringStamp[slot] = minute;
      this.ringCredits[slot] = 0;
    }
    this.ringCredits[slot] = (this.ringCredits[slot] ?? 0) + credits;
    this.prune();
  }

  /**
   * Fold the server's rate-limit headers in. The Unit is read FIRST: Limit/Remaining only mean
   * credits when Unit is `asset-read-credits`. `GET /assets` and the per-asset latest call send no Unit at
   * all (seen 2026-10-12); those headers are ignored here, the local estimate stays in charge.
   */
  applyHeaders(h: RateLimitHeaders): void {
    const unit = h.unit;
    if (unit === undefined) return;
    const remaining = Number(h.remaining);
    const resetS = Number(h.reset);
    if (!Number.isFinite(remaining)) return;
    this.server = {
      unit,
      remaining,
      resetAt: this.now() + (Number.isFinite(resetS) ? resetS * 1000 : 60_000),
    };
  }

  /** Drops exact calls older than five minutes. Does not assume any order (restore and record can interleave). */
  private prune(): void {
    const cutoff = this.now() - EXACT_MS;
    if (this.recent.length > 0 && this.recent.some((c) => c.at <= cutoff)) {
      this.recent = this.recent.filter((c) => c.at > cutoff);
    }
  }

  private sortedRecent(): Call[] {
    if (!this.recentSorted) {
      this.recent.sort((a, b) => a.at - b.at);
      this.recentSorted = true;
    }
    return this.recent;
  }

  private cap(spec: WindowSpec): number {
    return spec.perF * this.f * this.maxShare;
  }

  /** Credits in the ring for the last `minutes` minutes (including the current one). */
  private ringSum(minutes: number): number {
    const nowMinute = Math.floor(this.now() / MIN);
    let total = 0;
    // One minute more than the window: the partial minute at its start counts (an over-count, never an under-count, N2).
    for (let m = nowMinute - minutes; m <= nowMinute; m++) {
      const slot = ((m % RING_MINUTES) + RING_MINUTES) % RING_MINUTES;
      if (this.ringStamp[slot] === m) total += this.ringCredits[slot] ?? 0;
    }
    return total;
  }

  private usedIn(ms: number, kind: 'credits' | 'requests', group?: CallGroup): number {
    if (kind === 'credits' && ms > EXACT_MS) return this.ringSum(Math.round(ms / MIN));
    const from = this.now() - ms;
    let total = 0;
    for (const c of this.recent) {
      if (c.at > from && (group === undefined || c.group === group)) total += c[kind];
    }
    return total;
  }

  usage(): WindowUsage[] {
    const out: WindowUsage[] = CREDIT_WINDOWS.map((w) => {
      const cap = this.cap(w);
      const used = this.usedIn(w.ms, 'credits');
      return { name: w.name, cap, used, fraction: used / cap };
    });
    if (this.opts.monthlyAllowance !== undefined) {
      const cap = this.opts.monthlyAllowance * this.maxShare;
      const used = this.usedIn(30 * DAY, 'credits');
      out.push({ name: 'monthly-allowance', cap, used, fraction: used / cap });
    }
    const reqCap = REQUESTS_PER_MINUTE * this.maxShare;
    const reqUsed = this.usedIn(MIN, 'requests', 'bulk');
    out.push({ name: 'requests-1m', cap: reqCap, used: reqUsed, fraction: reqUsed / reqCap });
    const listCap = ASSET_LIST_REQUESTS_PER_MINUTE * this.maxShare;
    const listUsed = this.usedIn(MIN, 'requests', 'assets');
    out.push({
      name: 'assets-requests-1m',
      cap: listCap,
      used: listUsed,
      fraction: listUsed / listCap,
    });
    return out;
  }

  /** 1, 2 or 5: multiply every poll interval by this (docs/07 section 4 item 3). */
  slowdownFactor(): 1 | 2 | 5 {
    const worst = Math.max(...this.usage().map((u) => u.fraction));
    if (worst > SLOW_5X_AT) return 5;
    if (worst > SLOW_2X_AT) return 2;
    return 1;
  }

  /** True once usage of the monthly allowance passes 80% (log a warning). */
  allowanceWarning(): boolean {
    const u = this.usage().find((w) => w.name === 'monthly-allowance');
    return u !== undefined && u.fraction >= ALLOWANCE_WARN_AT;
  }

  /**
   * Before a call: may `estimatedCredits` be spent now? Waits or skips if a 429 pause is running, if
   * it would pass 90% of any cap, or if it exceeds what the server says is left.
   */
  check(estimatedCredits: number, group: CallGroup = 'bulk'): BudgetDecision {
    const now = this.now();
    if (now < this.blockedUntil) {
      return {
        allowed: false,
        waitMs: Math.ceil(this.blockedUntil - now),
        reason: 'DATOMS asked us to wait (Retry-After) and the pause is still running',
      };
    }
    let waitMs = 0;
    let reason = '';

    const windows: {
      name: string;
      ms: number;
      cap: number;
      kind: 'credits' | 'requests';
      group?: CallGroup;
    }[] = CREDIT_WINDOWS.map((w) => ({
      name: w.name,
      ms: w.ms,
      cap: this.cap(w),
      kind: 'credits',
    }));
    if (this.opts.monthlyAllowance !== undefined) {
      windows.push({
        name: 'monthly-allowance',
        ms: 30 * DAY,
        cap: this.opts.monthlyAllowance * this.maxShare,
        kind: 'credits',
      });
    }
    windows.push(
      group === 'assets'
        ? {
            name: 'assets-requests-1m',
            ms: MIN,
            cap: ASSET_LIST_REQUESTS_PER_MINUTE * this.maxShare,
            kind: 'requests',
            group,
          }
        : {
            name: 'requests-1m',
            ms: MIN,
            cap: REQUESTS_PER_MINUTE * this.maxShare,
            kind: 'requests',
            group,
          },
    );

    for (const w of windows) {
      const est = w.kind === 'credits' ? estimatedCredits : 1;
      // A call that spends no credits (the catalogue) only counts against the request window.
      if (w.kind === 'credits' && est <= 0) continue;
      const limit = CALL_THRESHOLD * w.cap;
      if (est > limit) {
        return {
          allowed: false,
          waitMs: Infinity,
          reason: `${w.name}: call of ${est} exceeds ${CALL_THRESHOLD * 100}% of cap ${w.cap}`,
        };
      }
      let used = this.usedIn(w.ms, w.kind, w.group);
      if (used + est <= limit) continue;
      // Find when enough of the oldest usage leaves the window.
      let t = now;
      if (w.kind === 'credits' && w.ms > EXACT_MS) {
        const minutes = Math.round(w.ms / MIN);
        const nowMinute = Math.floor(now / MIN);
        for (let m = nowMinute - minutes; m <= nowMinute; m++) {
          const slot = ((m % RING_MINUTES) + RING_MINUTES) % RING_MINUTES;
          if (this.ringStamp[slot] !== m) continue;
          used -= this.ringCredits[slot] ?? 0;
          t = (m + minutes) * MIN;
          if (used + est <= limit) break;
        }
      } else {
        const from = now - w.ms;
        for (const c of this.sortedRecent()) {
          if (c.at <= from || (w.group !== undefined && c.group !== w.group)) continue;
          used -= c[w.kind];
          t = c.at + w.ms;
          if (used + est <= limit) break;
        }
      }
      if (t - now > waitMs) {
        waitMs = t - now;
        reason = `${w.name}: ${w.kind} window would pass ${CALL_THRESHOLD * 100}% of cap`;
      }
    }

    // The server's own count wins when it says less is left than we need.
    const s = this.server;
    if (s && s.unit === 'asset-read-credits' && now < s.resetAt && estimatedCredits > s.remaining) {
      const w = s.resetAt - now;
      if (w > waitMs) {
        waitMs = w;
        reason = `server reports ${s.remaining} credits left until reset`;
      }
    }

    return waitMs > 0
      ? { allowed: false, waitMs: Math.ceil(waitMs), reason }
      : { allowed: true, waitMs: 0 };
  }
}
