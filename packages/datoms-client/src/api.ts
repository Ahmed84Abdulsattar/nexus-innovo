import { randomUUID } from 'node:crypto';
import {
  EVENTS_MAX_CONCURRENT,
  UNIT_CREDITS,
  UNIT_REQUESTS,
  groupOfMode,
  type ApiCallRecord,
  type BudgetStore,
  type BudgetTracker,
  type CallGroup,
} from './budget.js';
import type { DatomsClient } from './client.js';
import { DatomsNetworkError, type DatomsResponse } from './http.js';
import {
  CODE_PAGE_RESPONSE_TOO_LARGE,
  EVENTS_PAGE_LIMIT,
  assertEventsWindow,
  bulkRowCount,
  eventsWindowEchoMatches,
  eventsWithinWindow,
  eventRows,
  mapAssetListPage,
  mapBulkPage,
  mapEventsPage,
  mapSitesPage,
  SITES_PAGE_LIMIT,
  type AssetListPage,
  type EventsWindow,
  type MappedAsset,
  type MappedBulkPage,
  type MappedEventsPage,
  type MappedReading,
  type MappedSite,
  type RawSitesList,
} from './mapping.js';
import {
  DEFAULT_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS,
  MIN_RETRY_AFTER_MS,
  defaultSleep,
  parseRetryAfter,
  withRetry,
  type RetryOptions,
  type Sleep,
} from './retry.js';
import { safeErrorText } from './safe-text.js';

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export const noopLogger: Logger = { info() {}, warn() {}, error() {} };

/** Learned bulk page size. The worker backs this with `integration.cursor` (`live_poll`, `pageLimit`). */
export interface LearnedPageSize {
  limit: number;
  /** Epoch ms of the last 422 (or of the reset to the maximum). */
  learnedAt: number;
}
export interface PageSizeStore {
  get(): Promise<LearnedPageSize | undefined>;
  set(value: LearnedPageSize): Promise<void>;
}
export class InMemoryPageSizeStore implements PageSizeStore {
  constructor(private value?: LearnedPageSize) {}
  get(): Promise<LearnedPageSize | undefined> {
    return Promise.resolve(this.value);
  }
  set(value: LearnedPageSize): Promise<void> {
    this.value = value;
    return Promise.resolve();
  }
}

export type ApiErrorKind = 'validation' | 'auth' | 'rate_limited' | 'server' | 'unexpected';

/**
 * What a refused key (`kind: 'auth'`) stops:
 * - `all`: every DATOMS job (the shared 15-minute pause in the worker). A 401 (the key is missing or invalid), and
 *   a 403 from the Asset List or the bulk endpoint (the org id does not match the key, or the key lacks the core
 *   permissions): nothing would work.
 * - `endpoint`: only the feature behind that endpoint. A 403 from List Sites or Customer Events means the key lacks
 *   the sites read or `events_read` permission (21 Oct 2026 reference); the poll and the catalogue go on.
 */
export type AuthScope = 'all' | 'endpoint';

/** Logical endpoint names (what `integration.api_call.endpoint` stores); no URLs outside mapping.ts. */
export const ENDPOINT_ASSETS = 'assets.list';
export const ENDPOINT_BULK = 'telemetry.bulk';
/** List Sites (`GET /sites`, D21-06): read once per catalogue run by `DatomsApi.listSites`. */
export const ENDPOINT_SITES = 'sites.list';
/** Customer Events, organisation-wide list (`GET /events`, ADR 0015). Stored with `credits = 0`. */
export const ENDPOINT_EVENTS = 'events.list';

/** Endpoints that need their own key permission: a 403 there disables only that feature. */
const FEATURE_ENDPOINTS: ReadonlySet<string> = new Set([ENDPOINT_SITES, ENDPOINT_EVENTS]);

/** The scope of an auth failure (undefined when the status is not 401 or 403). */
export function authScopeOf(status: number, endpoint: string): AuthScope | undefined {
  if (status === 401) return 'all';
  if (status === 403) return FEATURE_ENDPOINTS.has(endpoint) ? 'endpoint' : 'all';
  return undefined;
}

/** A non-recoverable DATOMS answer. 400 is a bug (alert); 401/403 is config (alert and stop). */
export class DatomsApiError extends Error {
  override name = 'DatomsApiError';
  /** Set when `kind` is `auth`: whether the shared pause of every DATOMS job applies (see `AuthScope`). */
  readonly authScope: AuthScope | undefined;
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    readonly kind: ApiErrorKind,
    message: string,
    /** The logical endpoint (`ENDPOINT_*`). */
    readonly endpoint?: string,
  ) {
    super(message);
    this.authScope = kind === 'auth' ? (authScopeOf(status, endpoint ?? '') ?? 'all') : undefined;
  }
}

/**
 * DATOMS answered 504 to an events list call: "the query took too long; use a shorter window". Not retried (every
 * try spends the events quota). The events job halves the window (ADR 0015 section 2 item 5). Recognised by `name`
 * (the worker never imports this package); still a `DatomsApiError` (kind `server`) for generic handlers.
 */
export class DatomsWindowTooSlowError extends DatomsApiError {
  override name = 'DatomsWindowTooSlowError';
  constructor(
    message: string,
    endpoint: string,
    /** True when Nexus's own 30 s request timeout ended the call (status 0) rather than a DATOMS 504. */
    readonly timedOut = false,
  ) {
    super(timedOut ? 0 : 504, timedOut ? 'TIMEOUT' : undefined, 'server', message, endpoint);
  }
}

/** Why an events walk could not be trusted to have read its whole window (security review M2, L4). */
export type EventsWalkIncompleteReason =
  /** The page cap (`maxPages`, at most 100 pages of 1,000) was reached before the last page. */
  | 'page_cap'
  /** `pagination.page` is not the page asked for. */
  | 'page_mismatch'
  /** `pagination.limit` is not the page size asked for (the walk would skip or repeat events). */
  | 'limit_mismatch'
  /** A page past the last page DATOMS reported still had events. */
  | 'pages_beyond_total'
  /**
   * An empty page before the last page DATOMS reported on any page of this walk (the page count shrank, or a page
   * came back empty early): the rest of the window was not read (security re-check N2). Also a page that is not
   * capped whose total needs more pages than its page count (`ceil(total / limit) > totalPages`): the walk
   * would end before every event was read (D21-03b QA F2).
   */
  | 'pages_short'
  /**
   * The `window` DATOMS says it used is not the window asked for (only a `to` at or after now may be clamped to now),
   * a `window` that is present but not whole or not readable (D21-03b QA F1), or an event's occurrence time outside
   * the window asked for (by more than 1 s).
   */
  | 'window_mismatch'
  /**
   * The events are not newest first (occurrence time descending; equal times allowed): within a page, or a page's first
   * event newer than the previous page's last one (D21-03f security re-check 4 Low-3). The sweep moves its read mark
   * back to the oldest event read on the strength of this order, so a walk that breaks it is not trusted.
   */
  | 'order_mismatch';

/**
 * The events walk stopped before it could vouch for the whole window. Pages already yielded stay valid (events never
 * change), but the window is NOT complete: the caller must not move its read-through mark past it, and reads the
 * window again later. Recognised by `name`. Not an HTTP error: the request itself succeeded.
 */
export class DatomsEventsWalkIncompleteError extends Error {
  override name = 'DatomsEventsWalkIncompleteError';
  /** HTTP attempts of the page that ended the walk (0 for the page cap: no request was made). */
  attempts = 0;
  constructor(
    readonly reason: EventsWalkIncompleteReason,
    /** Pages yielded before the walk stopped. */
    readonly pagesRead: number,
  ) {
    super(`DATOMS events walk incomplete: ${reason}`);
  }
}

/** Tries per events page: one retry at most (a 502, 503, 429 or a network error); every try spends the events quota. */
export const EVENTS_MAX_TRIES = 2;
/** The longest events walk: DATOMS pages must start within the first 100,000 events (100 pages of 1,000). */
export const EVENTS_MAX_PAGES = 100;

/** Sets `attempts` on an error thrown out of an events page, so the caller can count the calls that were made. */
function withAttempts<E>(error: E, attempts: number): E {
  if (error && typeof error === 'object' && Object.isExtensible(error)) {
    (error as { attempts?: number }).attempts = attempts;
  }
  return error;
}

/** The budget says wait longer than we are willing to block: skip this tick. */
export class BudgetSkippedError extends Error {
  override name = 'BudgetSkippedError';
  constructor(
    readonly waitMs: number,
    readonly reason: string,
  ) {
    super(`DATOMS call skipped by the budget tracker: ${reason}`);
  }
}

export const MAX_BULK_LIMIT = 500;
/** The longest pause a 503 Retry-After may start (security review L2); a 429 may ask for up to a day. */
export const MAX_503_PAUSE_MS = 15 * 60_000;
/** Header values in logs are cut to this many characters (security review L7). */
export const MAX_LOGGED_HEADER_CHARS = 64;
/**
 * The smallest bulk page size ever remembered (security review M2). A walk may still halve below it for the rest
 * of that walk, but a broken or hostile run of 422s can never leave the next polls starting at 1 row a page.
 */
export const MIN_LEARNED_PAGE_LIMIT = 50;
export const MAX_CATALOGUE_ASSETS = 20_000;
/**
 * The most sites a List Sites walk accepts: ten times the 500-site design target. A larger `pagination.total` makes the
 * walk `capped` (and so not complete) after its first page.
 */
export const MAX_CATALOGUE_SITES = 5_000;
/** Tries per List Sites page: one retry at most (a 429, 5xx or network error). One page covers 1,000 sites. */
export const SITES_MAX_TRIES = 2;

/** Why a List Sites walk could not vouch for the whole list (counts and codes only; never a site). */
export type SitesWalkIncompleteReason =
  /** A page had no usable pagination. */
  | 'missing_pagination'
  /** `pagination.page` is not the page asked for. */
  | 'page_mismatch'
  /** `pagination.limit` is not the page size asked for (the walk would skip or repeat sites). */
  | 'limit_mismatch'
  /** `pagination.total` differs between pages (the list changed during the walk). */
  | 'total_changed'
  /** A page before the last one reported came back empty. */
  | 'pages_short';

/** A whole List Sites walk (`DatomsApi.listSites`). Same shape as `SourceSiteCatalogue` (packages/connectors/core). */
export interface SitesCatalogue {
  /** Unique by `externalId` (the first row of an id wins: the list is newest first). */
  sites: MappedSite[];
  /** `pagination.total` as DATOMS reported it; absent when no page carried one. */
  total: number | undefined;
  /**
   * True only when every page was read, no page was untrusted, no row was invalid, the walk was not capped, and the
   * unique ids equal `total`. The safe-retire rule (docs/07 section 6) needs it.
   */
  complete: boolean;
  /** Rows dropped as invalid (count only). */
  invalidRows: number;
  /** True when `total` was above `MAX_CATALOGUE_SITES`, or the page cap was hit. */
  capped: boolean;
  /** Set when a page was not trusted (the walk stopped there). */
  incompleteReason?: SitesWalkIncompleteReason;
}
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface DatomsApiOptions {
  client: DatomsClient;
  budget: BudgetTracker;
  /** Persists every call to `integration.api_call`. Optional; the worker passes the DB store. */
  callStore?: BudgetStore;
  pageSizes: PageSizeStore;
  log?: Logger;
  retry?: Pick<RetryOptions, 'maxTries' | 'random'>;
  sleep?: Sleep;
  now?: () => number;
  /** Longest budget wait we accept inside a poll; longer means skip the tick. Default 10 s. */
  maxBudgetWaitMs?: number;
}

interface CallInfo {
  endpoint: string;
  mode: ApiCallRecord['mode'];
  page?: number;
}

/**
 * At most `limit` holders at once; the others wait in order. A waiter whose signal aborts leaves the queue. Used to
 * keep Nexus to EVENTS_MAX_CONCURRENT events requests at a time (DATOMS refuses a third with 429).
 */
class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly limit: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          const i = this.waiters.indexOf(wake);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
        };
        this.waiters.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      this.active++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      // The slot passes straight to the next waiter; otherwise it is freed.
      if (next) next();
      else this.active--;
    };
  }
}

/** The rate-limit headers with every value cut to MAX_LOGGED_HEADER_CHARS (L7): a hostile header cannot flood logs. */
function clipHeaders(rl: DatomsResponse['rateLimit']): DatomsResponse['rateLimit'] {
  const out: DatomsResponse['rateLimit'] = {};
  for (const [k, v] of Object.entries(rl) as [keyof typeof rl, string | undefined][]) {
    if (v !== undefined) out[k] = v.slice(0, MAX_LOGGED_HEADER_CHARS);
  }
  return out;
}

function errorKind(status: number): ApiErrorKind {
  if (status === 400) return 'validation';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'unexpected';
}

/**
 * The product-facing DATOMS API: paging walkers, id mode, budget, retries, 422 halving.
 * Telemetry comes only from the bulk endpoint (ADR 0010).
 */
export class DatomsApi {
  private readonly log: Logger;
  private readonly sleep: Sleep;
  private readonly now: () => number;
  private readonly lastSlowdown = new Map<string, number>();
  private readonly eventsSlots = new Semaphore(EVENTS_MAX_CONCURRENT);

  constructor(private readonly o: DatomsApiOptions) {
    this.log = o.log ?? noopLogger;
    this.sleep = o.sleep ?? defaultSleep;
    this.now = o.now ?? Date.now;
  }

  /**
   * 1, 2 or 5: multiply every poll interval by this. Logs a warning when it changes. Without a group: the worst of
   * every window (unchanged behaviour). With a group (`events`): that group's windows only (ADR 0015 section 2 item 6).
   */
  slowdownFactor(group?: CallGroup): 1 | 2 | 5 {
    const f = this.o.budget.slowdownFactor(group);
    const key = group ?? 'all';
    if (f !== (this.lastSlowdown.get(key) ?? 1)) {
      (f > 1 ? this.log.warn : this.log.info).call(
        this.log,
        f > 1 ? 'DATOMS budget high: slowing polls down' : 'DATOMS budget clear: normal intervals',
        group === undefined ? { factor: f } : { factor: f, group },
      );
      this.lastSlowdown.set(key, f);
    }
    if ((group === undefined || group === 'bulk') && this.o.budget.allowanceWarning()) {
      this.log.warn('DATOMS monthly credit allowance past 80%');
    }
    return f;
  }

  // -------------------------------------------------------------------------------------------
  // The one place a request leaves: budget check, retries, accounting, logging.
  // -------------------------------------------------------------------------------------------
  private async call<T>(
    info: CallInfo,
    estimatedCredits: number,
    fn: () => Promise<DatomsResponse<T>>,
    creditsOf: (body: T | undefined) => number,
    signal?: AbortSignal,
    retryOverrides: Pick<RetryOptions, 'noRetryStatuses' | 'maxTries' | 'retryNetworkError'> = {},
    /** Counts the HTTP attempts actually sent (after the budget check), retries included. */
    attempts?: { count: number },
  ): Promise<DatomsResponse<T>> {
    signal?.throwIfAborted();
    // Checked before EVERY attempt, also the retries (M4), and also for the catalogue (0 credits):
    // the request window counts, and so does a Retry-After that is still running.
    const gate = async (): Promise<void> => {
      const d = this.o.budget.check(estimatedCredits, groupOfMode(info.mode));
      if (d.allowed) return;
      const max = this.o.maxBudgetWaitMs ?? 10_000;
      // A non-finite wait means the call can never fit: always skip.
      if (!Number.isFinite(d.waitMs) || d.waitMs > max) {
        throw new BudgetSkippedError(d.waitMs, d.reason);
      }
      this.log.warn('DATOMS budget wait', { waitMs: d.waitMs, reason: d.reason });
      await this.sleep(d.waitMs, signal);
    };
    const correlationId = randomUUID();
    const result = await withRetry(
      async () => {
        await gate();
        let res: DatomsResponse<T>;
        if (attempts) attempts.count++;
        try {
          res = await fn();
        } catch (error) {
          // A timeout or network error may still have been charged: count the estimate and log it
          // as status 0 (M4). An abort by the caller is not a call result.
          if (!signal?.aborted) {
            this.account(
              info,
              { status: 0, ok: false, rateLimit: {}, durationMs: 0 },
              Math.max(0, estimatedCredits),
              correlationId,
            );
          }
          throw error;
        }
        // 422 is refunded, errors are not charged: only successful rows cost credits.
        const credits = res.ok ? creditsOf(res.body) : 0;
        this.account(info, res, credits, correlationId);
        return res;
      },
      {
        ...this.o.retry,
        ...retryOverrides,
        sleep: this.sleep,
        ...(signal ? { signal } : {}),
        onWait: (w) => this.log.warn('DATOMS retry wait', { ...info, ...w, correlationId }),
      },
    );
    if (result.status === 429) {
      const waitMs = parseRetryAfter(result.rateLimit.retryAfter) ?? DEFAULT_RETRY_AFTER_MS;
      if (waitMs > MAX_RETRY_AFTER_MS) {
        // DATOMS asks for a longer pause than we will wait: skip this tick.
        this.log.warn('DATOMS 429 with a long Retry-After: skipping this tick', {
          ...info,
          waitMs,
          correlationId,
        });
        throw new BudgetSkippedError(waitMs, 'DATOMS Retry-After above the cap');
      }
      // Otherwise still limited after the retries: the caller raises rate_limited.
    }
    return result;
  }

  private account(
    info: CallInfo,
    res: DatomsResponse,
    credits: number,
    correlationId: string,
  ): void {
    const rl = res.rateLimit;
    const at = this.now();
    const group: CallGroup = groupOfMode(info.mode);
    this.o.budget.record(at, credits, 1, group);
    this.o.budget.applyHeaders(rl, group);
    // Every 429 starts a pause that lasts the whole Retry-After, even when this tick gives up (M4); so does a 503
    // that names one ("retry after Retry-After", 21 Oct 2026). The pause holds only this endpoint's group: a 429
    // from the Asset List never stops the bulk poll.
    let retryAfterMs: number | undefined;
    const asked = parseRetryAfter(rl.retryAfter);
    if (res.status === 429) {
      // L6: at least 1 s, so `Retry-After: 0` can never cause a burst.
      retryAfterMs = Math.min(
        Math.max(MIN_RETRY_AFTER_MS, asked ?? DEFAULT_RETRY_AFTER_MS),
        DAY_MS,
      );
    } else if (res.status === 503 && asked !== undefined) {
      // L2: a 503 is an outage, not a quota: its pause is capped at 15 minutes.
      retryAfterMs = Math.min(asked, MAX_503_PAUSE_MS);
    }
    if (retryAfterMs !== undefined) {
      this.o.budget.blockUntil(group, at + retryAfterMs);
      if (retryAfterMs > MAX_RETRY_AFTER_MS) {
        // A pause longer than a tick waits: the worker logs it as an operational warning (L2).
        this.log.warn('nexus.sync.warning', {
          code: 'datoms_retry_after',
          group,
          status: res.status,
          pauseMs: retryAfterMs,
          correlationId,
        });
      }
    }
    this.log.info('DATOMS call', {
      ...info,
      status: res.status,
      durationMs: res.durationMs,
      credits,
      rateLimit: clipHeaders(rl),
      correlationId,
    });
    const num = (v: string | undefined): number | undefined =>
      v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined;
    const record: ApiCallRecord = {
      at,
      endpoint: info.endpoint,
      mode: info.mode,
      status: res.status,
      durationMs: res.durationMs,
      credits,
      requests: 1,
      correlationId,
    };
    if (retryAfterMs !== undefined) record.retryAfterMs = retryAfterMs;
    if (info.page !== undefined) record.page = info.page;
    // L7: only the two documented units are stored as sent; anything else is 'other'.
    if (rl.unit !== undefined) {
      record.unit = rl.unit === UNIT_CREDITS || rl.unit === UNIT_REQUESTS ? rl.unit : 'other';
    }
    const limit = num(rl.limit);
    if (limit !== undefined) record.limit = limit;
    const remaining = num(rl.remaining);
    if (remaining !== undefined) record.remaining = remaining;
    const reset = num(rl.reset);
    if (reset !== undefined) record.reset = reset;
    // Fire and forget: a failed audit write must not break a poll.
    void this.o.callStore?.append(record).catch((err: unknown) => {
      this.log.error('could not persist api_call', {
        error: safeErrorText(err),
      });
    });
  }

  private fail(res: DatomsResponse, info: CallInfo): never {
    const kind = errorKind(res.status);
    const code = res.error?.code;
    const msg = `DATOMS ${info.endpoint} failed: HTTP ${res.status}${code ? ` ${code}` : ''}`;
    // 400 is a bug and 401/403 is config: log loudly, and never retried (see withRetry).
    const error = new DatomsApiError(res.status, code, kind, msg, info.endpoint);
    this.log.error(msg, { ...info, status: res.status, code, kind, authScope: error.authScope });
    throw error;
  }

  // -------------------------------------------------------------------------------------------
  // GET /assets (catalogue)
  // -------------------------------------------------------------------------------------------

  /** Walks `GET /assets` page by page; the caller processes and releases each page. */
  async *walkAssets(
    limit = 1000,
    state: { capped?: boolean; incomplete?: boolean; invalidRows?: number } = {},
    signal?: AbortSignal,
  ): AsyncGenerator<AssetListPage> {
    let page = 1;
    // Hard stop for a server that reports absurd pagination: the fleet is at most 20,000 assets.
    const maxPages = Math.ceil(MAX_CATALOGUE_ASSETS / limit) + 2;
    for (;;) {
      signal?.throwIfAborted();
      if (page > maxPages) {
        state.capped = true;
        this.log.error('catalogue walk hit the page cap', { maxPages });
        return;
      }
      const info: CallInfo = { endpoint: ENDPOINT_ASSETS, mode: 'assets', page };
      const res = await this.call(
        info,
        0,
        () => this.o.client.listAssets(page, limit, signal),
        () => 0,
        signal,
      );
      if (!res.ok || !res.body) this.fail(res, info);
      const mapped = mapAssetListPage(res.body, limit);
      state.invalidRows = (state.invalidRows ?? 0) + mapped.invalidRows;
      if (mapped.droppedRows > 0) {
        // More rows than the page size we asked for: not trusted, the walk is capped.
        state.capped = true;
        this.log.error('catalogue page has more rows than the limit', { page, limit });
      }
      if (!mapped.pagination) {
        state.incomplete = true;
        this.log.error('catalogue page has no pagination: walk is not complete', { page });
      }
      yield mapped;
      const totalPages = mapped.pagination?.totalPages ?? page;
      if (page >= totalPages) return;
      page++;
    }
  }

  /**
   * A whole catalogue walk. `complete` is true only when the number of assets seen equals
   * `pagination.total`: the safe-retire rule (docs/07 section 6) needs it.
   */
  async collectAssets(
    limit = 1000,
    signal?: AbortSignal,
  ): Promise<{
    assets: MappedAsset[];
    total: number | undefined;
    complete: boolean;
    /** Rows that failed validation (count only). */
    invalidRows: number;
    /** True when the page, row or total cap was hit. */
    capped: boolean;
  }> {
    const assets: MappedAsset[] = [];
    let total: number | undefined;
    let invalidRows = 0;
    const state: { capped?: boolean; incomplete?: boolean; invalidRows?: number } = {};
    for await (const p of this.walkAssets(limit, state, signal)) {
      assets.push(...p.assets);
      total = p.pagination?.total ?? total;
      if (assets.length > MAX_CATALOGUE_ASSETS) {
        assets.length = MAX_CATALOGUE_ASSETS;
        state.capped = true;
        this.log.error('catalogue walk hit the asset cap', { max: MAX_CATALOGUE_ASSETS });
        break;
      }
    }
    invalidRows = state.invalidRows ?? 0;
    // Complete needs the UNIQUE ids to equal the total (a duplicate must not stand in for a
    // missing asset), no invalid row (its id is unknown), and no cap.
    const unique = new Set(assets.map((a) => a.externalId)).size;
    return {
      assets,
      total,
      invalidRows,
      capped: state.capped === true,
      complete:
        !state.capped &&
        !state.incomplete &&
        invalidRows === 0 &&
        total !== undefined &&
        assets.length === total &&
        unique === total,
    };
  }

  // -------------------------------------------------------------------------------------------
  // GET /sites (List Sites, D21-06)
  // -------------------------------------------------------------------------------------------

  /**
   * One whole List Sites walk (the paging walker of docs/07 section 4 item 1), `limit` 1,000, page by page up
   * to the last page DATOMS reports. The catalogue sync calls it once per run.
   * - Budget group `sites` (60 a minute times the share), no credits; at most `SITES_MAX_TRIES` (2) tries per page; a
   *   429 pauses only this group.
   * - A page whose `pagination` is missing, or whose `page` or `limit` is not the one asked for, or whose `total`
   *   differs from the first page's, or an empty page before the last one, ends the walk: its rows are not used and
   *   the walk is not complete (`incompleteReason`).
   * - A `total` above `MAX_CATALOGUE_SITES` ends the walk after that page (`capped`, not complete).
   * - **Complete** only when no page was untrusted, no row was invalid, nothing was capped, and both the rows read and
   *   the unique ids equal `pagination.total`.
   * - Errors: 403 (no sites read permission) is `DatomsApiError` with `authScope 'endpoint'` and `endpoint
   *   'sites.list'`; 401 is the global auth error; 400 is a bug; none of them is retried. A budget refusal or a
   *   429 whose Retry-After is above 120 s is `BudgetSkippedError` (a 503 Retry-After is capped, not skipped).
   * - `signal` aborts between and during pages. Logs carry counts and codes only, never a site name or position.
   */
  async listSites(options: { signal?: AbortSignal } = {}): Promise<SitesCatalogue> {
    const { signal } = options;
    const limit = SITES_PAGE_LIMIT;
    const maxPages = Math.ceil(MAX_CATALOGUE_SITES / limit);
    const byId = new Map<string, MappedSite>();
    let read = 0;
    let total: number | undefined;
    let invalidRows = 0;
    let capped = false;
    let reason: SitesWalkIncompleteReason | undefined;
    let expectedPages = 0;
    for (let page = 1; ; page++) {
      signal?.throwIfAborted();
      if (page > maxPages) {
        capped = true;
        this.log.error('DATOMS sites walk hit the page cap', { maxPages });
        break;
      }
      const info: CallInfo = { endpoint: ENDPOINT_SITES, mode: 'sites', page };
      const res = await this.call<RawSitesList>(
        info,
        0,
        () => this.o.client.listSitesPage(page, limit, signal),
        () => 0,
        signal,
        { maxTries: SITES_MAX_TRIES },
      );
      if (!res.ok || !res.body) this.fail(res, info);
      const mapped = mapSitesPage(res.body, limit);
      const p = mapped.pagination;
      expectedPages = Math.max(expectedPages, p?.totalPages ?? 0);
      reason = !p
        ? 'missing_pagination'
        : p.page !== page
          ? 'page_mismatch'
          : p.limit !== limit
            ? 'limit_mismatch'
            : total !== undefined && p.total !== total
              ? 'total_changed'
              : mapped.rows === 0 && page < expectedPages
                ? 'pages_short'
                : undefined;
      if (reason || !p) {
        this.log.warn('DATOMS sites page not trusted: the walk is not complete', { page, reason });
        break;
      }
      total = p.total;
      invalidRows += mapped.invalidRows;
      for (const site of mapped.sites) {
        read++;
        if (!byId.has(site.externalId)) byId.set(site.externalId, site);
      }
      if (total > MAX_CATALOGUE_SITES) {
        capped = true;
        this.log.error('DATOMS sites walk: more sites than Nexus accepts', {
          total,
          max: MAX_CATALOGUE_SITES,
        });
        break;
      }
      if (page >= p.totalPages) break;
    }
    if (invalidRows > 0) {
      this.log.warn('DATOMS sites walk had invalid rows', { invalidRows });
    }
    const sites = [...byId.values()];
    const out: SitesCatalogue = {
      sites,
      total,
      invalidRows,
      capped,
      complete:
        !capped &&
        reason === undefined &&
        invalidRows === 0 &&
        total !== undefined &&
        read === total &&
        sites.length === total,
    };
    if (reason) out.incompleteReason = reason;
    return out;
  }

  // -------------------------------------------------------------------------------------------
  // Bulk, fleet mode
  // -------------------------------------------------------------------------------------------

  /** Page size to start with: the learned one, but try the maximum again once a day. */
  private async startLimit(): Promise<number> {
    const learned = await this.o.pageSizes.get();
    if (!learned || learned.limit >= MAX_BULK_LIMIT) return MAX_BULK_LIMIT;
    if (this.now() - learned.learnedAt >= DAY_MS) {
      this.log.info('retrying the maximum bulk page size', { limit: MAX_BULK_LIMIT });
      return MAX_BULK_LIMIT;
    }
    return learned.limit;
  }

  /**
   * Fleet-mode walk (`{page, limit}`): yields one mapped page at a time. The smaller size is stored (at least
   * MIN_LEARNED_PAGE_LIMIT) only after a page at it succeeded, and only when the 422s said PAGE_RESPONSE_TOO_LARGE or
   * gave no code (M2). On a 422 (whatever the body says) it halves the page size and resumes from the right page:
   * `new_limit = max(1, floor(old_limit / 2))`,
   * `resume_page = floor(((old_page - 1) * old_limit) / new_limit) + 1`.
   */
  async *walkFleet(signal?: AbortSignal, expectedCount?: number): AsyncGenerator<MappedBulkPage> {
    let limit = await this.startLimit();
    let page = 1;
    // The first page is estimated from the fleet size the caller expects (capped by the page size), so a small
    // fleet fits a small budget share; the server's pagination total replaces it after the first page.
    let total: number | undefined =
      expectedCount !== undefined && expectedCount > 0 ? Math.floor(expectedCount) : undefined;
    // M2: a halved size is remembered only once a page at that size SUCCEEDED, and only when every 422 of the walk
    // said "page too large" (or gave no code). A walk that ends in fail() remembers nothing.
    let halved = false;
    let learnable = true;
    for (;;) {
      signal?.throwIfAborted();
      // Hard stop for a server that reports absurd pagination (L6), as the catalogue walk does.
      if (page > Math.ceil(MAX_CATALOGUE_ASSETS / limit) + 2) {
        this.log.error('fleet walk hit the page cap', { page, limit });
        return;
      }
      const info: CallInfo = { endpoint: ENDPOINT_BULK, mode: 'fleet', page };
      const est =
        total === undefined ? limit : Math.max(0, Math.min(limit, total - (page - 1) * limit));
      const res = await this.call(
        info,
        Math.max(1, est),
        () => this.o.client.bulkLatestFleet(page, limit, signal),
        bulkRowCount,
        signal,
      );
      // Any 422 from bulk is "page too large": it is the only 422 the reference lists, and the 21 Oct 2026
      // reference no longer documents the error body, so the code is logged but not required.
      if (res.status === 422) {
        if (limit <= 1) this.fail(res, info);
        const newLimit = Math.max(1, Math.floor(limit / 2));
        const resume = Math.floor(((page - 1) * limit) / newLimit) + 1;
        const code = res.error?.code;
        halved = true;
        if (code !== undefined && code !== CODE_PAGE_RESPONSE_TOO_LARGE) learnable = false;
        this.log.warn('DATOMS 422 page too large: halving', {
          code: code ?? null,
          oldLimit: limit,
          newLimit,
          oldPage: page,
          resumePage: resume,
        });
        limit = newLimit;
        page = resume;
        continue;
      }
      if (!res.ok || !res.body) this.fail(res, info);
      const mapped = mapBulkPage(res.body);
      if (!mapped.pagination) {
        // Never a silent single-page walk: the rest of the fleet would look like "no data".
        const msg = 'DATOMS fleet-mode response has no pagination';
        this.log.error(msg, { ...info });
        throw new DatomsApiError(
          res.status,
          'MISSING_PAGINATION',
          'unexpected',
          msg,
          info.endpoint,
        );
      }
      if (halved) {
        // The first page that succeeded after a halving: remember its size (never below the floor), once a walk.
        halved = false;
        if (learnable) {
          await this.o.pageSizes.set({
            limit: Math.max(MIN_LEARNED_PAGE_LIMIT, limit),
            learnedAt: this.now(),
          });
        }
      } else if (limit === MAX_BULK_LIMIT) {
        const learned = await this.o.pageSizes.get();
        if (learned && learned.limit < MAX_BULK_LIMIT) {
          await this.o.pageSizes.set({ limit, learnedAt: this.now() });
        }
      }
      total = mapped.pagination?.total ?? total;
      yield mapped;
      // An empty page ends the walk, whatever the pagination says (L6).
      if (res.body && Array.isArray(res.body.data) && res.body.data.length === 0) return;
      // Pagination echoes the limit actually used; if the server changed it, follow it.
      const totalPages = mapped.pagination?.totalPages ?? page;
      if (page >= totalPages) return;
      page++;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Bulk, id mode
  // -------------------------------------------------------------------------------------------

  /**
   * Id mode: unique ids, at most 500 per call, rows returned in request order. A 422 splits the
   * list in two. Mapped readings of all chunks are returned together.
   */
  async bulkByIds(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<Omit<MappedBulkPage, 'pagination'>> {
    const unique = [...new Set(ids)];
    const out = {
      readings: [] as MappedReading[],
      noData: [] as string[],
      invalid: [] as string[],
      rejectedRows: 0,
    };
    for (let i = 0; i < unique.length; i += MAX_BULK_LIMIT) {
      signal?.throwIfAborted();
      const part = await this.idChunk(unique.slice(i, i + MAX_BULK_LIMIT), signal);
      out.readings.push(...part.readings);
      out.noData.push(...part.noData);
      out.invalid.push(...part.invalid);
      out.rejectedRows += part.rejectedRows;
    }
    return out;
  }

  private async idChunk(
    ids: string[],
    signal?: AbortSignal,
  ): Promise<Omit<MappedBulkPage, 'pagination'>> {
    if (ids.length === 0) return { readings: [], noData: [], invalid: [], rejectedRows: 0 };
    const info: CallInfo = { endpoint: ENDPOINT_BULK, mode: 'id' };
    const res = await this.call(
      info,
      ids.length,
      () => this.o.client.bulkLatestById(ids, signal),
      bulkRowCount,
      signal,
    );
    // Any 422 from bulk splits the list (see walkFleet).
    if (res.status === 422) {
      if (ids.length <= 1) this.fail(res, info);
      const mid = Math.floor(ids.length / 2);
      this.log.warn('DATOMS 422 page too large: splitting id list', {
        code: res.error?.code ?? null,
        ids: ids.length,
      });
      const a = await this.idChunk(ids.slice(0, mid), signal);
      const b = await this.idChunk(ids.slice(mid), signal);
      return {
        readings: [...a.readings, ...b.readings],
        noData: [...a.noData, ...b.noData],
        invalid: [...a.invalid, ...b.invalid],
        rejectedRows: a.rejectedRows + b.rejectedRows,
      };
    }
    if (!res.ok || !res.body) this.fail(res, info);
    const { readings, noData, invalid, rejectedRows } = mapBulkPage(res.body);
    return { readings, noData, invalid, rejectedRows };
  }

  // -------------------------------------------------------------------------------------------
  // GET /events (Customer Events, ADR 0015)
  // -------------------------------------------------------------------------------------------

  /**
   * Walks one events window page by page (the paging walker of docs/07 section 4 item 1), `limit` 1,000, and yields
   * each mapped page with the HTTP `attempts` it took; the caller stores and releases it before the next is fetched.
   * - The window is checked first (`DatomsEventsWindowError`, before any network call) and fixed: pages do not shift.
   * - Budget group `events` (30 / 5 min, 300 / h, 4,000 / 24 h, times the share), no credits; one request at a time
   *   (`EVENTS_MAX_CONCURRENT`); at most `EVENTS_MAX_TRIES` (2) tries per page; a 429 pauses only this group.
   * - **A page with `totalCapped` ends the walk** (it is yielded, then the walk returns): more than 100,000 events
   *   match, so the window is not complete and the caller must split it.
   * - **An incomplete walk throws `DatomsEventsWalkIncompleteError`** (security review M2, L4): the page cap
   *   (`maxPages`, default and maximum 100), a page whose `pagination.page` or `pagination.limit` is not the one asked
   *   for, events on a page past the reported page count, or a `window` echo that is not the requested window (only `to` may be
   *   clamped to now). A walk that returns normally has read the whole window (unless its last page was capped).
   * - 504, and Nexus's own 30 s timeout: `DatomsWindowTooSlowError`, never retried (security review M1). 403 (no
   *   `events_read`): `DatomsApiError` with `authScope 'endpoint'`. 400 and 401: `DatomsApiError`, never retried.
   * - Every error thrown for a page carries `attempts` (the HTTP calls that page made), so the caller counts real calls.
   * - `signal` aborts between and during pages.
   * - `startPage` (1 to 100, default 1) resumes a walk of the same window cut short earlier (D21-03f re-check 3 M1):
   *   `maxPages` then counts the pages of this call. DATOMS sorts by occurrence time descending, then id, and pages by
   *   offset, so an event inserted into the window in between only moves later rows down a place: a resumed walk may
   *   repeat a row, never skip one. The page count is the one DATOMS reports from this call's pages on.
   */
  async *listEvents(
    window: EventsWindow,
    options: { signal?: AbortSignal; maxPages?: number; startPage?: number } = {},
  ): AsyncGenerator<MappedEventsPage & { attempts: number; readTo: Date; last: boolean }> {
    const { signal } = options;
    const fixed: EventsWindow = { from: new Date(window.from), to: new Date(window.to) };
    assertEventsWindow(fixed, this.now());
    const maxPages = options.maxPages ?? EVENTS_MAX_PAGES;
    if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > EVENTS_MAX_PAGES) {
      throw new RangeError(`events maxPages must be an integer from 1 to ${EVENTS_MAX_PAGES}`);
    }
    const startPage = options.startPage ?? 1;
    if (!Number.isInteger(startPage) || startPage < 1 || startPage > EVENTS_MAX_PAGES) {
      throw new RangeError(`events startPage must be an integer from 1 to ${EVENTS_MAX_PAGES}`);
    }
    const limit = EVENTS_PAGE_LIMIT;
    // The largest page count DATOMS reported on any page of this walk (N2): an empty page before it is a short walk.
    let expectedPages = 0;
    // The earliest `to` DATOMS echoed so far (N1); the requested `to` until it echoes one.
    let readTo = new Date(fixed.to);
    // The occurrence time of the last event of the previous page: DATOMS sorts newest first (re-check 4 Low-3).
    let previousOldest: number | undefined;
    for (let page = startPage; ; page++) {
      signal?.throwIfAborted();
      if (page - startPage >= maxPages || page > EVENTS_MAX_PAGES) {
        this.log.warn('DATOMS events walk hit the page cap: the window is not complete', {
          maxPages,
        });
        throw new DatomsEventsWalkIncompleteError('page_cap', page - startPage);
      }
      const info: CallInfo = { endpoint: ENDPOINT_EVENTS, mode: 'events', page };
      const attempts = { count: 0 };
      const release = await this.eventsSlots.acquire(signal);
      let res: DatomsResponse<unknown>;
      try {
        res = await this.call(
          info,
          0,
          () => this.o.client.listEventsPage(fixed, page, this.now(), limit, signal),
          () => 0,
          signal,
          {
            noRetryStatuses: [504],
            maxTries: EVENTS_MAX_TRIES,
            // A window that took 30 s would take 30 s again: never retried (M1).
            retryNetworkError: (e) => !e.timedOut,
          },
          attempts,
        );
      } catch (error) {
        if (error instanceof DatomsNetworkError && error.timedOut) {
          const msg = `DATOMS ${ENDPOINT_EVENTS} failed: request timed out (window too slow)`;
          this.log.warn(msg, { ...info });
          throw withAttempts(
            new DatomsWindowTooSlowError(msg, ENDPOINT_EVENTS, true),
            attempts.count,
          );
        }
        throw withAttempts(error, attempts.count);
      } finally {
        release();
      }
      let mapped: MappedEventsPage;
      const rows = eventRows(res.body).length;
      try {
        mapped = this.checkEventsPage(res, info, fixed, page, limit);
        expectedPages = Math.max(expectedPages, mapped.pagination!.totalPages);
        if (rows === 0 && page < expectedPages) {
          // N2: an empty page before the last page reported: the rest of the window was not read.
          this.log.warn('DATOMS events page not trusted: the window is not complete', {
            page,
            reason: 'pages_short',
          });
          throw new DatomsEventsWalkIncompleteError('pages_short', page - startPage);
        }
        // Newest first, ties allowed: within the page and against the previous page (re-check 4 Low-3).
        for (const e of mapped.events) {
          const t = e.occurredAt.getTime();
          if (previousOldest !== undefined && t > previousOldest) {
            this.log.warn('DATOMS events page not trusted: the window is not complete', {
              page,
              reason: 'order_mismatch',
            });
            throw new DatomsEventsWalkIncompleteError('order_mismatch', page - startPage);
          }
          previousOldest = t;
        }
      } catch (error) {
        throw withAttempts(error, attempts.count);
      }
      if (mapped.window && mapped.window.to.getTime() < readTo.getTime()) {
        readTo = new Date(mapped.window.to);
      }
      // A capped page ends the walk: the window is too big to read whole (the caller splits it). The last page (an
      // empty first page with a page count of 0 is the normal end of an empty window) ends it too, with no request.
      const last = mapped.totalCapped || page >= expectedPages;
      yield { ...mapped, attempts: attempts.count, readTo: new Date(readTo), last };
      if (last) return;
    }
  }

  /** The checks of one events page (504, errors, pagination, page, limit, window echo); returns the mapped page. */
  private checkEventsPage(
    res: DatomsResponse<unknown>,
    info: CallInfo,
    window: EventsWindow,
    page: number,
    limit: number,
  ): MappedEventsPage {
    if (res.status === 504) {
      const msg = `DATOMS ${ENDPOINT_EVENTS} failed: HTTP 504 (window too slow)`;
      this.log.warn(msg, { ...info, status: 504 });
      throw new DatomsWindowTooSlowError(msg, ENDPOINT_EVENTS);
    }
    if (!res.ok || !res.body) this.fail(res, info);
    const mapped = mapEventsPage(
      res.body as Parameters<typeof mapEventsPage>[0],
      this.now(),
      limit,
    );
    if (!mapped.pagination) {
      // Never a silent single-page walk: the rest of the window would look like "no events".
      const msg = 'DATOMS events response has no pagination';
      this.log.error(msg, { ...info });
      throw new DatomsApiError(res.status, 'MISSING_PAGINATION', 'unexpected', msg, info.endpoint);
    }
    const rows = eventRows(res.body).length;
    const reason: EventsWalkIncompleteReason | undefined =
      mapped.pagination.page !== page
        ? 'page_mismatch'
        : mapped.pagination.limit !== limit
          ? 'limit_mismatch'
          : rows > 0 && mapped.pagination.totalPages < page
            ? 'pages_beyond_total'
            : // F2: an uncapped total that needs more pages than DATOMS says there are.
              !mapped.totalCapped &&
                Math.ceil(mapped.pagination.total / limit) > mapped.pagination.totalPages
              ? 'pages_short'
              : mapped.windowUnreadable ||
                  !eventsWindowEchoMatches(mapped.window, window, this.now()) ||
                  !eventsWithinWindow(mapped.events, window)
                ? 'window_mismatch'
                : undefined;
    if (reason) {
      this.log.warn('DATOMS events page not trusted: the window is not complete', { page, reason });
      throw new DatomsEventsWalkIncompleteError(reason, page - 1);
    }
    if (mapped.invalid > 0 || mapped.paramsDropped > 0) {
      // Counts only: never the event text (it is untrusted vendor text and may name a place).
      this.log.warn('DATOMS events page had invalid events or elements', {
        page,
        invalid: mapped.invalid,
        paramsDropped: mapped.paramsDropped,
      });
    }
    return mapped;
  }
}
