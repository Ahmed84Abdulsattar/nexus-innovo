import { inspect } from 'node:util';
import { assertLive, type DatomsConfig } from './config.js';

export const REQUEST_TIMEOUT_MS = 30_000;
/** A DATOMS response bigger than this is refused (content-length first, then counted while streaming). */
export const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;

/**
 * The response is bigger than we accept. A distinct class on purpose: it is NOT a DatomsNetworkError,
 * so `withRetry` never repeats the request (the same answer would be just as big).
 */
export class DatomsResponseTooLargeError extends Error {
  override name = 'DatomsResponseTooLargeError';
}

/** Reads a body as text, refusing more than `max` bytes. Throws DatomsResponseTooLargeError. */
export async function readCappedText(
  res: Response,
  max: number = MAX_RESPONSE_BYTES,
): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new DatomsResponseTooLargeError('response too large (content-length)');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) {
      await reader.cancel().catch(() => undefined);
      throw new DatomsResponseTooLargeError('response too large (streamed)');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Rate-limit response headers, exactly as the server sent them (strings; absent when not sent). */
export interface RateLimitHeaders {
  unit?: string;
  limit?: string;
  remaining?: string;
  reset?: string;
  retryAfter?: string;
}

export interface DatomsErrorBody {
  code?: string;
  message?: string;
}

export interface DatomsResponse<T = unknown> {
  status: number;
  ok: boolean;
  /** Parsed JSON body of a 2xx response. */
  body?: T;
  /** Parsed `error` of the DATOMS error envelope on a non-2xx response. */
  error?: DatomsErrorBody;
  rateLimit: RateLimitHeaders;
  durationMs: number;
}

/** Network failure or timeout. The message never contains the token. */
export class DatomsNetworkError extends Error {
  override name = 'DatomsNetworkError';
}

export function readRateLimit(headers: Headers): RateLimitHeaders {
  const out: RateLimitHeaders = {};
  // Unit first: it tells what Limit/Remaining count (credits or requests).
  const pairs: [keyof RateLimitHeaders, string][] = [
    ['unit', 'x-ratelimit-unit'],
    ['limit', 'x-ratelimit-limit'],
    ['remaining', 'x-ratelimit-remaining'],
    ['reset', 'x-ratelimit-reset'],
    ['retryAfter', 'retry-after'],
  ];
  for (const [key, name] of pairs) {
    const v = headers.get(name);
    if (v !== null) out[key] = v;
  }
  return out;
}

export function redact(text: string, token: string): string {
  return token ? text.split(token).join('[redacted]') : text;
}

/** Matches the per-asset latest endpoint. CLI-only (ADR 0010). Escaped so a text search for the path finds only the CLI. */
const PER_ASSET_LATEST = /\/data\/latest(\?|$)/;
/**
 * Matches the Customer Events paths other than the organisation-wide list: one asset's or one site's events, and one
 * event by id. CLI-only (ADR 0015 section 1, gap analysis P21): per-asset or per-site calls would grow with the fleet,
 * and the events quota (300 calls per hour) cannot afford them. Escaped like PER_ASSET_LATEST.
 */
const CLI_ONLY_EVENTS = /^\/(?:asset|site)s\/[^/?]+\/events(?:[/?]|$)|^\/events\/[^?]/;

export interface HttpOptions {
  /** Only the CLI sets this. The product can never reach the per-asset latest endpoint. */
  allowPerAssetLatest?: boolean;
  /** Only the CLI sets this. The product can never reach the per-asset, per-site or single-event events paths. */
  allowCliOnlyEvents?: boolean;
  /** Test hook; default MAX_RESPONSE_BYTES. */
  maxResponseBytes?: number;
}

/** Name and `cause.code` only: fetch error messages can carry URLs or header text. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error';
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? `${err.name} (${code})` : err.name;
}

function isRedirectError(err: unknown): boolean {
  const cause = (err as { cause?: { message?: unknown } } | undefined)?.cause;
  return typeof cause?.message === 'string' && /redirect/i.test(cause.message);
}

export class DatomsHttp {
  // True private fields: not visible to JSON, util.inspect, spread or heap-style dumps of the object.
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #orgId: string;
  readonly #config: DatomsConfig;

  constructor(
    config: DatomsConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs: number = REQUEST_TIMEOUT_MS,
    private readonly options: HttpOptions = {},
  ) {
    this.#config = config;
    this.#token = config.token;
    this.#baseUrl = config.baseUrl;
    this.#orgId = config.orgId;
  }

  toJSON(): object {
    return { baseUrl: this.#baseUrl, orgId: this.#orgId };
  }

  [inspect.custom](): string {
    return `DatomsHttp ${JSON.stringify(this.toJSON())}`;
  }

  /** `path` starts with "/" and is relative to `{baseUrl}/orgs/{orgId}`. */
  async request<T>(
    method: 'GET' | 'POST',
    path: string,
    json?: unknown,
    signal?: AbortSignal,
  ): Promise<DatomsResponse<T>> {
    signal?.throwIfAborted();
    assertLive(this.#config);
    if (!this.options.allowPerAssetLatest && PER_ASSET_LATEST.test(path)) {
      throw new Error('Per-asset latest is CLI-only (ADR 0010).');
    }
    if (!this.options.allowCliOnlyEvents && CLI_ONLY_EVENTS.test(path)) {
      throw new Error('Per-asset, per-site and single-event events paths are CLI-only (ADR 0015).');
    }
    const url = `${this.#baseUrl}/orgs/${encodeURIComponent(this.#orgId)}${path}`;
    const started = Date.now();
    let res: Response;
    let text: string;
    try {
      const init: RequestInit = {
        method,
        headers: {
          Authorization: `Bearer ${this.#token}`,
          Accept: 'application/json',
          'Accept-Encoding': 'gzip',
          ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        redirect: 'error', // the bearer token must never follow a redirect
        // The caller's signal (leader term lost, shutdown) ends the request too (L1).
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(this.timeoutMs), signal])
          : AbortSignal.timeout(this.timeoutMs),
      };
      if (json !== undefined) init.body = JSON.stringify(json);
      res = await this.fetchImpl(url, init);
      // The body phase is inside the try: a timeout or stream error here is a network error too.
      text = await readCappedText(res, this.options.maxResponseBytes);
    } catch (err) {
      // Aborted by the caller: not a network error, never retried.
      if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError');
      if (err instanceof DatomsResponseTooLargeError) throw err;
      if (isRedirectError(err)) {
        // Unexpected redirect: not retryable, surfaces as an unexpected DatomsApiError.
        return {
          status: 302,
          ok: false,
          error: { code: 'UNEXPECTED_REDIRECT' },
          rateLimit: {},
          durationMs: Date.now() - started,
        };
      }
      throw new DatomsNetworkError(
        redact(`${method} ${path} failed: ${describeError(err)}`, this.#token),
      );
    }
    const durationMs = Date.now() - started;
    const rateLimit = readRateLimit(res.headers);
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (res.ok) {
      return { status: res.status, ok: true, body: parsed as T, rateLimit, durationMs };
    }
    const env = parsed as { error?: DatomsErrorBody } | undefined;
    // Only a short upper-case code is kept; the upstream message is never copied (L2).
    const rawCode = env?.error?.code;
    const error: DatomsErrorBody =
      typeof rawCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawCode) ? { code: rawCode } : {};
    return { status: res.status, ok: false, error, rateLimit, durationMs };
  }
}
