import type { RateLimitHeaders } from './http.js';

/**
 * Budget tracker (docs/07 section 4 item 2, ADR 0005).
 *
 * Sliding windows of credits spent and requests made, per the DATOMS reference of 21 Oct 2026
 * (`docs/source/datoms-api-v4.md`). Credit caps follow the bulk limits with F = fleet size rounded up to 500
 * (minimum 500); request caps follow each endpoint's own limit. Every cap is multiplied by `maxShare`. The
 * bulk credit quota is organisation-wide and the request limits are per API key and organisation (never per IP),
 * so other consumers share them: the server's headers are the truth and are folded in after every call.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * How far back `restore()` reads the usage log after a restart. DATOMS has no 30-day limit (21 Oct 2026: "There is
 * no weekly or monthly rate limit"); the 30 days are for the optional monthly allowance of the contract
 * (`DATOMS_MONTHLY_CREDIT_ALLOWANCE`, Q5), which is not a DATOMS limit. The maintenance job must keep at least this
 * many days of `integration.api_call` (its `retention.api_call_days` minimum), or that window would restart from a
 * partial history.
 */
export const BUDGET_RESTORE_DAYS = 30;

export interface WindowSpec {
  name: string;
  ms: number;
  /** Credit cap before `maxShare`, as a multiple of F. */
  perF: number;
}

/**
 * The bulk credit caps (21 Oct 2026): 4F per minute, 8F per 5 minutes, 100F per hour and 2,500F per 24 hours,
 * rolling. The 30-day cap of the 16 Sep 2026 reference no longer exists.
 */
export const CREDIT_WINDOWS: readonly WindowSpec[] = [
  { name: '1m', ms: MIN, perF: 4 },
  { name: '5m', ms: 5 * MIN, perF: 8 },
  { name: '1h', ms: HOUR, perF: 100 },
  { name: '24h', ms: DAY, perF: 2_500 },
];

/** Request limit for bulk: 240 per rolling minute per API key and organisation. */
export const REQUESTS_PER_MINUTE = 240;
/** Request limit for GET /assets: 60 per rolling minute per API key and organisation; no hourly or daily cap. */
export const ASSET_LIST_REQUESTS_PER_MINUTE = 60;
/** Request limit for GET /sites: 60 per rolling minute per API key and organisation (not called yet, D21-06). */
export const SITES_REQUESTS_PER_MINUTE = 60;
/**
 * Customer Events (ADR 0015): one quota per API key and organisation, shared by all four events endpoints: 30 per
 * 5 minutes, 300 per hour, 4,000 per 24 hours. Only `GET /events` is called by the product (`DatomsApi.listEvents`).
 */
export const EVENTS_REQUEST_LIMITS = { '5m': 30, '1h': 300, '24h': 4_000 } as const;
/** DATOMS runs at most this many events requests at once per key; a third gets 429. */
export const DATOMS_EVENTS_MAX_CONCURRENT = 2;
/**
 * Nexus sends at most this many events requests at once (`DatomsApi` queues the rest): one, so the second slot of
 * the key is left for a CLI check with the same key (ADR 0015 section 2 item 4).
 */
export const EVENTS_MAX_CONCURRENT = 1;
/**
 * Per-asset latest (the CLI-only single-asset read, never counted here): per key and per asset, 8 per 5 minutes, 80 per
 * hour, 1,500 per 24 hours. The CLI makes one call per id and run (`scripts/guards.ts`).
 */
export const PER_ASSET_LATEST_LIMITS = { '5m': 8, '1h': 80, '24h': 1_500 } as const;

/**
 * Which request limit a call counts against. Credits are spent by bulk calls only. A 429 (or a 503 with
 * Retry-After) pauses only its own group, never the others.
 */
export type CallGroup = 'bulk' | 'assets' | 'sites' | 'events';
export const CALL_GROUPS: readonly CallGroup[] = ['bulk', 'assets', 'sites', 'events'];

export interface RequestWindowSpec {
  name: string;
  ms: number;
  /** Request cap before `maxShare`. */
  requests: number;
}

/** The request windows of each group (21 Oct 2026 reference). */
export const REQUEST_WINDOWS: Readonly<Record<CallGroup, readonly RequestWindowSpec[]>> = {
  bulk: [{ name: 'requests-1m', ms: MIN, requests: REQUESTS_PER_MINUTE }],
  assets: [{ name: 'assets-requests-1m', ms: MIN, requests: ASSET_LIST_REQUESTS_PER_MINUTE }],
  sites: [{ name: 'sites-requests-1m', ms: MIN, requests: SITES_REQUESTS_PER_MINUTE }],
  events: [
    { name: 'events-requests-5m', ms: 5 * MIN, requests: EVENTS_REQUEST_LIMITS['5m'] },
    { name: 'events-requests-1h', ms: HOUR, requests: EVENTS_REQUEST_LIMITS['1h'] },
    { name: 'events-requests-24h', ms: DAY, requests: EVENTS_REQUEST_LIMITS['24h'] },
  ],
};

/** The request windows of the `events` group (30 / 5 min, 300 / h, 4,000 / 24 h; each times the effective share). */
export const EVENT_WINDOWS: readonly RequestWindowSpec[] = REQUEST_WINDOWS.events;

/** The call modes stored in `integration.api_call.rate_limit.mode`. */
export type CallMode = 'fleet' | 'id' | 'assets' | 'sites' | 'events';

/** The request group of a call mode: both bulk modes share one group. */
export function groupOfMode(mode: CallMode | string | undefined): CallGroup {
  return mode === 'assets' || mode === 'sites' || mode === 'events' ? mode : 'bulk';
}

/**
 * The longest `X-RateLimit-Reset` (seconds) each group can mean: its longest request window (security review L1).
 * A larger value, or one above 1e9 (an epoch timestamp, not seconds), is unknown and read as 60 s.
 */
export const MAX_RESET_SECONDS: Readonly<Record<CallGroup, number>> = {
  bulk: 60,
  assets: 60,
  sites: 60,
  events: 24 * 60 * 60,
};

/** `X-RateLimit-Unit` values (bulk): rows were counted as credits, or nothing was counted (an empty page). */
export const UNIT_CREDITS = 'asset-read-credits';
export const UNIT_REQUESTS = 'requests';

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
  /** Also decides the request group (`groupOfMode`). */
  mode: CallMode;
  page?: number;
  status: number;
  durationMs: number;
  credits: number;
  requests: number;
  unit?: string;
  limit?: number;
  remaining?: number;
  reset?: number;
  /**
   * Set on a 429, and on a 503 that carried Retry-After: how long DATOMS asked us to wait (ms). Persisted so a
   * restart still honours it, for this call's group only.
   */
  retryAfterMs?: number;
  correlationId: string;
}

/** Calls of one minute and one request group, summed in SQL (M5): what a restart restores. */
export interface UsageBucket {
  /** Epoch ms at the start of the minute. */
  minuteMs: number;
  group: CallGroup;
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
  /**
   * The latest still-running pause (epoch ms) of each group, from the 429s (and the 503s with Retry-After), so a
   * restart does not forget a long Retry-After. A group with no running pause is absent.
   */
  loadBlocks?(): Promise<Partial<Record<CallGroup, number>>>;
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
      const group = groupOfMode(r.mode);
      const minuteMs = Math.floor(r.at / MIN) * MIN;
      const key = `${minuteMs}|${group}`;
      const b = map.get(key) ?? { minuteMs, group, requests: 0, credits: 0 };
      b.requests += r.requests;
      b.credits += r.credits;
      map.set(key, b);
    }
    return Promise.resolve([...map.values()].sort((a, b) => a.minuteMs - b.minuteMs));
  }
  loadBlocks(): Promise<Partial<Record<CallGroup, number>>> {
    const out: Partial<Record<CallGroup, number>> = {};
    for (const r of this.records) {
      if (r.retryAfterMs === undefined) continue;
      const g = groupOfMode(r.mode);
      out[g] = Math.max(out[g] ?? 0, r.at + r.retryAfterMs);
    }
    return Promise.resolve(out);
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

/** What the server said is left, from its headers. */
interface ServerView {
  remaining: number;
  /** Epoch ms when the server window resets. */
  resetAt: number;
}

export function fleetUnit(fleetSize: number): number {
  return Math.max(500, Math.ceil(fleetSize / 500) * 500);
}

/** Calls newer than this are kept one by one (exact 1 m and 5 m windows); older usage lives in minute slots. */
const EXACT_MS = 5 * MIN;
/** 30 days of minute slots: the longest window is the optional monthly allowance (not a DATOMS limit). */
const RING_MINUTES = 30 * 24 * 60;

interface Call {
  at: number;
  credits: number;
  requests: number;
  group: CallGroup;
}

interface Window {
  name: string;
  ms: number;
  cap: number;
  kind: 'credits' | 'requests';
  /** Set for request windows: only calls of this group count. Credit windows count every call. */
  group?: CallGroup;
}

/**
 * Usage ledger. The 1 m and 5 m windows are exact (the last five minutes of calls, one by one: that
 * is where the request limits and the fast credit caps bite). Longer windows (the 1 h and 24 h credit caps, the
 * monthly allowance and the events request quota) read a ring of one slot per minute (43,200 slots), so memory and
 * the cost of `check()` do not grow with the number of calls, and a restart restores from per-minute SQL aggregates
 * (M5).
 */
export class BudgetTracker {
  private recent: Call[] = [];
  private recentSorted = true;
  private readonly ringCredits = new Float64Array(RING_MINUTES);
  /** Requests per minute slot and group (allocated for a group on its first call). */
  private readonly ringRequests = new Map<CallGroup, Float64Array>();
  private readonly ringStamp = new Int32Array(RING_MINUTES).fill(-1);
  private readonly now: () => number;
  private f: number;
  /** Credits left by the server's count (a bulk response with Unit `asset-read-credits`). */
  private creditView: ServerView | undefined;
  /** Requests left by the server's count, per group (Unit `requests`, or no Unit outside bulk). */
  private readonly requestViews = new Map<CallGroup, ServerView>();
  /** A 429 (or a 503 with Retry-After) pauses its own group only, until this epoch ms. */
  private readonly blockedUntil = new Map<CallGroup, number>();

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

  /** Load earlier usage after a restart: per-minute aggregates when the store has them (M5), plus running pauses. */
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
        this.record(r.at, r.credits, r.requests, groupOfMode(r.mode));
      }
    }
    const blocks = (await store.loadBlocks?.()) ?? {};
    for (const group of CALL_GROUPS) {
      const until = blocks[group];
      if (until !== undefined) this.blockUntil(group, until);
    }
  }

  /**
   * DATOMS answered 429 (or 503) with a Retry-After: no call of this group is allowed before `untilMs` (epoch ms),
   * also not after a restart (the store persists it). The other groups go on: each endpoint has its own limit, so a
   * 429 from the Asset List never stops the bulk poll. Never shortens an existing pause.
   */
  blockUntil(group: CallGroup, untilMs: number): void {
    if (Number.isFinite(untilMs)) {
      this.blockedUntil.set(group, Math.max(this.blockedUntil.get(group) ?? 0, untilMs));
    }
  }

  /** Epoch ms until which calls of this group are paused by a Retry-After (0 when none). */
  blockedUntilMs(group: CallGroup): number {
    return this.blockedUntil.get(group) ?? 0;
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
      for (const ring of this.ringRequests.values()) ring[slot] = 0;
    }
    this.ringCredits[slot] = (this.ringCredits[slot] ?? 0) + credits;
    if (requests !== 0) {
      let ring = this.ringRequests.get(group);
      if (!ring) {
        ring = new Float64Array(RING_MINUTES);
        this.ringRequests.set(group, ring);
      }
      ring[slot] = (ring[slot] ?? 0) + requests;
    }
    this.prune();
  }

  /**
   * Fold the server's rate-limit headers in. `X-RateLimit-Unit` is read FIRST: it says what Limit/Remaining count.
   * - `asset-read-credits` (bulk): credits left; the credit check uses it.
   * - `requests` (bulk, for example an empty page that counted nothing): requests left in the group's window. It
   *   never replaces the credit view.
   * - No Unit: every bulk response sends one, so a bulk response without it is ignored. GET /assets sends no Unit
   *   and its Limit/Remaining count requests (seen on 2026-10-12; 21 Oct 2026 reference), so outside bulk they are
   *   read as the group's requests left.
   * - Any other Unit is unknown and ignored.
   */
  applyHeaders(h: RateLimitHeaders, group: CallGroup = 'bulk'): void {
    if (h.remaining === undefined || h.remaining.trim() === '') return;
    const remaining = Number(h.remaining);
    if (!Number.isFinite(remaining)) return;
    const resetS = h.reset === undefined || h.reset.trim() === '' ? NaN : Number(h.reset);
    // L1: a reset longer than the group's longest window (or an absurd one) cannot block a group for long.
    const resetKnown =
      Number.isFinite(resetS) && resetS >= 0 && resetS <= 1e9 && resetS <= MAX_RESET_SECONDS[group];
    const view: ServerView = {
      remaining,
      resetAt: this.now() + (resetKnown ? resetS * 1000 : MIN),
    };
    if (h.unit === UNIT_CREDITS) {
      if (group === 'bulk') this.creditView = view;
      return;
    }
    if (h.unit === UNIT_REQUESTS || (h.unit === undefined && group !== 'bulk')) {
      this.requestViews.set(group, view);
    }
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

  /** The ring value of one minute slot: the credits of every call, or the requests of one group. */
  private slotValue(slot: number, kind: 'credits' | 'requests', group?: CallGroup): number {
    if (kind === 'credits') return this.ringCredits[slot] ?? 0;
    return group === undefined ? 0 : (this.ringRequests.get(group)?.[slot] ?? 0);
  }

  /** Ring total for the last `minutes` minutes (including the current one). */
  private ringSum(minutes: number, kind: 'credits' | 'requests', group?: CallGroup): number {
    const nowMinute = Math.floor(this.now() / MIN);
    let total = 0;
    // One minute more than the window: the partial minute at its start counts (an over-count, never an under-count, N2).
    for (let m = nowMinute - minutes; m <= nowMinute; m++) {
      const slot = ((m % RING_MINUTES) + RING_MINUTES) % RING_MINUTES;
      if (this.ringStamp[slot] === m) total += this.slotValue(slot, kind, group);
    }
    return total;
  }

  private usedIn(ms: number, kind: 'credits' | 'requests', group?: CallGroup): number {
    if (ms > EXACT_MS) return this.ringSum(Math.round(ms / MIN), kind, group);
    const from = this.now() - ms;
    let total = 0;
    for (const c of this.recent) {
      if (c.at > from && (group === undefined || c.group === group)) total += c[kind];
    }
    return total;
  }

  /** Every window: the credit caps, the monthly allowance (when set) and the request caps of every group. */
  private windows(): Window[] {
    const out: Window[] = CREDIT_WINDOWS.map((w) => ({
      name: w.name,
      ms: w.ms,
      cap: this.cap(w),
      kind: 'credits',
    }));
    if (this.opts.monthlyAllowance !== undefined) {
      out.push({
        name: 'monthly-allowance',
        ms: 30 * DAY,
        cap: this.opts.monthlyAllowance * this.maxShare,
        kind: 'credits',
      });
    }
    for (const group of CALL_GROUPS) {
      for (const w of REQUEST_WINDOWS[group]) {
        out.push({
          name: w.name,
          ms: w.ms,
          cap: w.requests * this.maxShare,
          kind: 'requests',
          group,
        });
      }
    }
    return out;
  }

  usage(): WindowUsage[] {
    return this.windows().map((w) => {
      const used = this.usedIn(w.ms, w.kind, w.group);
      return { name: w.name, cap: w.cap, used, fraction: used / w.cap };
    });
  }

  /**
   * 1, 2 or 5: multiply every poll interval by this (docs/07 section 4 item 3). Without a group, the worst of every
   * window. With a group, only the windows that group's calls count against: its own request windows, plus the credit
   * windows for `bulk` (the only group that spends credits). So the events job slows down on the events quota alone
   * (ADR 0015 section 2 item 6), and a busy events quota never has to slow the bulk poll.
   */
  slowdownFactor(group?: CallGroup): 1 | 2 | 5 {
    const windows = this.windows();
    const fractions = this.usage()
      .filter((_, i) => {
        if (group === undefined) return true;
        const w = windows[i]!;
        return w.kind === 'credits' ? group === 'bulk' : w.group === group;
      })
      .map((u) => u.fraction);
    const worst = fractions.length > 0 ? Math.max(...fractions) : 0;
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
   * Before a call of `group`: may `estimatedCredits` be spent now? Waits or skips if a Retry-After pause of this
   * group is running, if it would pass 90% of any credit cap or of one of the group's request caps, or if it
   * exceeds what the server says is left.
   */
  check(estimatedCredits: number, group: CallGroup = 'bulk'): BudgetDecision {
    const now = this.now();
    const blocked = this.blockedUntilMs(group);
    if (now < blocked) {
      return {
        allowed: false,
        waitMs: Math.ceil(blocked - now),
        reason: `DATOMS asked us to wait (Retry-After) for ${group} calls and the pause is still running`,
      };
    }
    let waitMs = 0;
    let reason = '';

    for (const w of this.windows()) {
      if (w.kind === 'requests' && w.group !== group) continue;
      const est = w.kind === 'credits' ? estimatedCredits : 1;
      // A call that spends no credits (the catalogue) only counts against its request windows.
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
      if (w.ms > EXACT_MS) {
        const minutes = Math.round(w.ms / MIN);
        const nowMinute = Math.floor(now / MIN);
        for (let m = nowMinute - minutes; m <= nowMinute; m++) {
          const slot = ((m % RING_MINUTES) + RING_MINUTES) % RING_MINUTES;
          if (this.ringStamp[slot] !== m) continue;
          used -= this.slotValue(slot, w.kind, w.group);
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
    const credits = this.creditView;
    if (
      credits &&
      now < credits.resetAt &&
      estimatedCredits > 0 &&
      estimatedCredits > credits.remaining
    ) {
      const w = credits.resetAt - now;
      if (w > waitMs) {
        waitMs = w;
        reason = `server reports ${credits.remaining} credits left until reset`;
      }
    }
    const requests = this.requestViews.get(group);
    if (requests && now < requests.resetAt && requests.remaining < 1) {
      const w = requests.resetAt - now;
      if (w > waitMs) {
        waitMs = w;
        reason = `server reports no ${group} requests left until reset`;
      }
    }

    return waitMs > 0
      ? { allowed: false, waitMs: Math.ceil(waitMs), reason }
      : { allowed: true, waitMs: 0 };
  }
}
