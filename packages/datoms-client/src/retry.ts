import { DatomsNetworkError, type DatomsResponse } from './http.js';

export interface RetryOptions {
  /** Maximum tries in total, including the first. Default 5. */
  maxTries?: number;
  sleep?: Sleep;
  /** Aborts the retries and any wait between them. */
  signal?: AbortSignal;
  /** Returns [0, 1). Injected so tests are deterministic. */
  random?: () => number;
  /** Called before each wait (for logging). */
  onWait?: (info: { attempt: number; waitMs: number; why: string }) => void;
  /**
   * Statuses returned at once although they are normally retried. Customer Events pass 504: DATOMS says the window
   * took too long, the same request would time out again, and every try spends the small events quota (ADR 0015).
   */
  noRetryStatuses?: readonly number[];
  /**
   * Whether a network error is tried again (default: always, within `maxTries`). Customer Events pass "not when it
   * timed out": a window that takes 30 s would take 30 s again (security review M1).
   */
  retryNetworkError?: (error: DatomsNetworkError) => boolean;
}

export const BACKOFF_BASE_MS = [1_000, 2_000, 4_000, 8_000];
/** Used when a 429 comes without a usable Retry-After. */
export const DEFAULT_RETRY_AFTER_MS = 5_000;
/** The shortest wait after a 429 (security review L6): `Retry-After: 0` never causes a burst of retries. */
export const MIN_RETRY_AFTER_MS = 1_000;

/** Longest Retry-After we wait for. Above this we give up and the caller skips the tick. */
export const MAX_RETRY_AFTER_MS = 120_000;
/** setTimeout overflows above 2^31-1 ms and then fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A wait that ends early, by rejecting with the signal's reason, when `signal` aborts (L1). */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const defaultSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Number.isNaN(ms) ? 0 : Math.min(Math.max(ms, 0), MAX_TIMER_MS),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Retry-After in seconds (the form DATOMS sends); an HTTP date is also accepted. */
export function parseRetryAfter(value: string | undefined, nowMs = Date.now()): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return secs >= 0 ? Math.ceil(secs * 1000) : undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - nowMs);
}

/** 1 s, 2 s, 4 s, 8 s with jitter (50% to 100% of the base). */
export function backoffMs(attempt: number, random: () => number): number {
  const base = BACKOFF_BASE_MS[Math.min(attempt - 1, BACKOFF_BASE_MS.length - 1)] ?? 8_000;
  return Math.round(base * (0.5 + random() * 0.5));
}

/**
 * docs/07 section 4 item 4.
 * - 429: wait `Retry-After`, then retry.
 * - 500, 502, 503, 504 and network errors or timeouts: back off with jitter, at most `maxTries`. A 503 that sends
 *   `Retry-After` ("temporarily unavailable, or latest readings can't be read; retry after Retry-After", 21 Oct
 *   2026) waits the longer of the backoff and the Retry-After.
 * - A 429 or 503 whose Retry-After is above `MAX_RETRY_AFTER_MS` is returned at once (no wait).
 * - 400, 401, 403 and every other status (including 422 and 404): returned at once, never retried.
 * After the last try the last response is returned (or the last network error is thrown).
 */
export async function withRetry<T>(
  fn: () => Promise<DatomsResponse<T>>,
  opts: RetryOptions = {},
): Promise<DatomsResponse<T>> {
  const maxTries = opts.maxTries ?? 5;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    let res: DatomsResponse<T>;
    try {
      res = await fn();
    } catch (err) {
      if (!(err instanceof DatomsNetworkError) || attempt >= maxTries) throw err;
      if (opts.retryNetworkError && !opts.retryNetworkError(err)) throw err;
      const waitMs = backoffMs(attempt, random);
      opts.onWait?.({ attempt, waitMs, why: 'network error' });
      await sleep(waitMs, opts.signal);
      continue;
    }
    const retryable =
      (res.status === 429 || [500, 502, 503, 504].includes(res.status)) &&
      !(opts.noRetryStatuses ?? []).includes(res.status);
    if (!retryable || attempt >= maxTries) return res;
    const asked = parseRetryAfter(res.rateLimit.retryAfter);
    const waitMs =
      res.status === 429
        ? Math.max(MIN_RETRY_AFTER_MS, asked ?? DEFAULT_RETRY_AFTER_MS)
        : res.status === 503 && asked !== undefined
          ? Math.max(backoffMs(attempt, random), asked)
          : backoffMs(attempt, random);
    // A Retry-After above the cap: do not wait, hand the answer back (a 429 skips the tick, a 503 fails it; the
    // caller's budget keeps the pause).
    if ((res.status === 429 || res.status === 503) && waitMs > MAX_RETRY_AFTER_MS) return res;
    opts.onWait?.({ attempt, waitMs, why: `HTTP ${res.status}` });
    await sleep(waitMs, opts.signal);
  }
}
