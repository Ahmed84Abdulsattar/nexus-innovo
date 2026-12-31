/**
 * The one way this package reads from Autodesk. Every request is a GET, with ONE exception: `postJson`, which only
 * the order of a conversion of a Forge bucket file uses (`oss/translate-job.ts`, P2-OSS, ADR 0027). A POST is sent
 * once: it is never retried after a 5xx, a timeout or a network error, so one call is at most one order.
 *
 * Before a request: the signal is checked, then the request budget of the endpoint class is asked (docs/07b
 * section 4). The request carries the service account's token (`data:read`) and the hub's region header.
 * - 429: the budget is told, with `Retry-After`. The request is tried again only if the budget may wait that long
 *   (`maxBudgetWaitMs`); otherwise `RequestBudgetExceededError` goes to the caller, who tries on a later run.
 * - 5xx and network errors: retried with backoff and jitter, a few times.
 * - 401: the token is asked for again, once.
 * - 400, 403, 404: never retried.
 * An error never holds Autodesk's text, an address or a token (see `errors.ts`).
 */

import { parseRetryAfter, type RequestBudget } from '@nexus/connectors-core';
import {
  AUTODESK_API_ORIGIN,
  AUTODESK_REGIONS,
  isAllowedSignedUrl,
  PER_ENDPOINT_CLASSES,
  REGION_HEADER_OF,
  SCOPE_DATA_READ,
  type AutodeskEndpointClass,
} from './endpoints.js';
import { AutodeskRequestError, SourceFileTooLargeError, type AutodeskErrorCode } from './errors.js';
import { readCapped } from './body.js';
import type { AutodeskSignInClient } from './sign-in.js';

export interface AutodeskHttpOptions {
  signIn: AutodeskSignInClient;
  budget: RequestBudget<AutodeskEndpointClass>;
  fetch?: typeof fetch;
  /** One request is given up after this long. Default 30 s. */
  timeoutMs?: number;
  /** How long a request may wait for room in the budget (also after a 429). Default 0: never wait. */
  maxBudgetWaitMs?: number;
  /** Tries of one request when the answer is 5xx or the network fails. Default 3. */
  maxAttempts?: number;
  /** For tests: the wait between tries. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** For tests: the jitter, 0 to 1. */
  random?: () => number;
  /**
   * Which token the reads carry. Default `service_account` (Forma: the service account sees the hubs it is invited
   * to). `two_legged` for the Forge buckets (P2-OSS): their pages say "App only", a token of the application that owns
   * the bucket.
   */
  grant?: 'service_account' | 'two_legged';
}

/** The body, the scopes and the headers of the one kind of POST (`postJson`). */
export interface AutodeskPostRequest {
  url: string;
  /** JSON text. */
  body: string;
  /** The token's scopes. The sign-in client refuses any write scope it was not built to allow. */
  scopes: readonly string[];
  /** Extra headers (lower case names). */
  headers?: Readonly<Record<string, string>>;
}

export interface AutodeskCall {
  endpointClass: AutodeskEndpointClass;
  /** The hub's region, as the hub list reported it. */
  region?: string;
  signal?: AbortSignal;
  /**
   * The body is a file handed on as a stream: the request's timeout ends when the answer starts, so a large file
   * is not cut after 30 s. The caller's signal still ends it.
   */
  streaming?: boolean;
}

/** An answer whose body is still to be read. */
export interface AutodeskRawAnswer {
  response: Response;
  attempts: number;
  /** Ends the request's timeout. Call it when the body has been read (a streamed body has none running). */
  release: () => void;
  /** Whether the request's timeout ended it while its body was being read. */
  timedOut: () => boolean;
}

export interface AutodeskAnswer<T> {
  body: T;
  /** HTTP requests this took, retries included. */
  attempts: number;
  headers: Headers;
  /** The HTTP status (a 2xx). Set by `postJson`, where 200 and 201 mean different things. */
  status?: number;
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
/** How often one request is sent again after a 429, when the budget may wait for the pause. */
const MAX_RATE_LIMIT_RETRIES = 2;
/** The longest `Retry-After` of a 5xx that a retry waits for. */
const MAX_SERVER_RETRY_AFTER_MS = 30_000;
/** No JSON answer of Autodesk that this package reads is larger (a folder page of 200 rows is far below). */
export const MAX_JSON_BYTES = 16 * 1024 * 1024;

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });

function codeOfStatus(status: number): AutodeskErrorCode {
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'bad_request';
}

/** Whether a hub's region is one Autodesk lists (any letter case). */
export const isKnownRegion = (region: string): boolean =>
  (AUTODESK_REGIONS as readonly string[]).includes(region.trim().toUpperCase());

/**
 * The region header of a call. No region (the hub reported none): no header, Autodesk's default applies. A region
 * that is NOT on Autodesk's list is never sent and never dropped in silence: the call fails with the fixed code
 * `region_unknown` before any request, because a call routed to the wrong region reads the wrong data centre.
 */
export function regionHeaders(
  endpointClass: AutodeskEndpointClass,
  region: string | undefined,
): Record<string, string> {
  const name = REGION_HEADER_OF[endpointClass];
  if (name === undefined || region === undefined) return {};
  if (!isKnownRegion(region)) throw new AutodeskRequestError(endpointClass, 'region_unknown');
  return { [name]: region.trim().toUpperCase() };
}

export class AutodeskHttp {
  private readonly signIn: AutodeskSignInClient;
  readonly budget: RequestBudget<AutodeskEndpointClass>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private maxBudgetWaitMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly grant: 'service_account' | 'two_legged';

  constructor(options: AutodeskHttpOptions) {
    this.signIn = options.signIn;
    this.budget = options.budget;
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 30_000);
    this.maxBudgetWaitMs = Math.max(0, options.maxBudgetWaitMs ?? 0);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.grant = options.grant ?? 'service_account';
  }

  /** Changes how long a request may wait for room in the budget from now on (0: never). */
  setMaxBudgetWaitMs(ms: number): void {
    this.maxBudgetWaitMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  }

  /** GET an address of the APS API as JSON, with the service account's token. */
  async getJson<T = unknown>(url: string, call: AutodeskCall): Promise<AutodeskAnswer<T>> {
    // The token goes to Autodesk's API host and nowhere else.
    if (!url.startsWith(`${AUTODESK_API_ORIGIN}/`)) {
      throw new AutodeskRequestError(call.endpointClass, 'invalid_answer');
    }
    const { response, attempts, release, timedOut } = await this.send(url, call, true);
    try {
      return { body: await this.readJson<T>(response, call), attempts, headers: response.headers };
    } catch (error) {
      // A cut answer keeps the count of the requests it took (P2-48c reports them).
      if (error instanceof SourceFileTooLargeError) throw new SourceFileTooLargeError(attempts);
      // The body stopped because the request's time was up: that is a timeout, not a bad answer.
      if (error instanceof AutodeskRequestError && timedOut()) {
        throw new AutodeskRequestError(call.endpointClass, 'timeout', response.status);
      }
      throw error;
    } finally {
      release();
    }
  }

  /**
   * THE ONE POST OF THIS TRANSPORT (P2-OSS, ADR 0027): used only by `oss/translate-job.ts`, to order the conversion
   * of a Forge bucket file (`test/no-write.test.ts` holds that no other file calls it). The budget, the token, the
   * timeout, the 401 retry and the 429 rule are those of a read. It is NEVER sent again after a 5xx, a timeout or a
   * network error: whether Autodesk took the order is then not known, and the caller tries again after its own
   * back-off, not at once.
   */
  async postJson<T = unknown>(
    request: AutodeskPostRequest,
    call: AutodeskCall,
  ): Promise<AutodeskAnswer<T>> {
    if (!request.url.startsWith(`${AUTODESK_API_ORIGIN}/`)) {
      throw new AutodeskRequestError(call.endpointClass, 'invalid_answer');
    }
    const { response, attempts, release, timedOut } = await this.send(
      request.url,
      call,
      true,
      undefined,
      request,
    );
    try {
      // A 201 of a job may have no body ("Response for 201 has no body"): an empty body is no body.
      const bytes = await readCapped(response, MAX_JSON_BYTES);
      let body: unknown;
      if (bytes.length > 0) {
        try {
          body = JSON.parse(bytes.toString('utf8'));
        } catch {
          throw new AutodeskRequestError(
            call.endpointClass,
            'invalid_answer',
            response.status,
            attempts,
          );
        }
      }
      return { body: body as T, attempts, headers: response.headers, status: response.status };
    } catch (error) {
      call.signal?.throwIfAborted();
      if (error instanceof AutodeskRequestError && timedOut()) {
        throw new AutodeskRequestError(call.endpointClass, 'timeout', response.status, attempts);
      }
      if (error instanceof AutodeskRequestError) throw error;
      throw new AutodeskRequestError(
        call.endpointClass,
        'invalid_answer',
        response.status,
        attempts,
      );
    } finally {
      release();
    }
  }

  /**
   * GET a short-lived signed address that an answer of Autodesk gave (stored bytes, or a derivative file). The
   * service account's token is NOT sent: the address is on a storage host and carries its own signature. Only
   * `https` on a host of Autodesk's storage is read, and no redirect is followed. `cookies` are the signed cookies
   * of a derivative address.
   */
  async getSigned(
    url: string,
    call: AutodeskCall,
    cookies?: readonly string[],
  ): Promise<AutodeskRawAnswer> {
    // Only Autodesk's storage hosts, by name, over https (`SIGNED_HOST_SUFFIXES`): never an address an answer
    // could point at the inside of our own network.
    if (!isAllowedSignedUrl(url)) {
      throw new AutodeskRequestError(call.endpointClass, 'host_not_allowed');
    }
    return this.send(url, call, false, cookies);
  }

  /** Reads a JSON body of at most `MAX_JSON_BYTES`. */
  async readJson<T>(response: Response, call: AutodeskCall, maxBytes = MAX_JSON_BYTES): Promise<T> {
    try {
      const bytes = await readCapped(response, maxBytes);
      return JSON.parse(bytes.toString('utf8')) as T;
    } catch (error) {
      call.signal?.throwIfAborted();
      if (error instanceof SourceFileTooLargeError) throw error;
      throw new AutodeskRequestError(call.endpointClass, 'invalid_answer', response.status);
    }
  }

  private async send(
    url: string,
    call: AutodeskCall,
    withToken: boolean,
    cookies?: readonly string[],
    post?: AutodeskPostRequest,
  ): Promise<AutodeskRawAnswer> {
    const { endpointClass, signal } = call;
    // A POST is one order: never sent again when whether it arrived is not known (a 5xx, a timeout, the network).
    const maxAttempts = post ? 1 : this.maxAttempts;
    let attempts = 0;
    let tokenRetried = false;
    let sentToken: string | undefined;
    let rateLimited = 0;
    let rejectedToken: string | undefined;
    // An unknown region fails here, before the budget is asked and before anything is sent.
    const region = withToken ? regionHeaders(endpointClass, call.region) : {};
    for (let failures = 0; ;) {
      signal?.throwIfAborted();
      // Never ask for a token, and never send, when the budget says no.
      await this.budget.acquire(endpointClass, {
        ...(signal ? { signal } : {}),
        maxWaitMs: this.maxBudgetWaitMs,
      });
      // A POST's own headers first (review nit): what the transport sets below always wins over them, so an extra
      // header can never replace the token, the region or the type.
      const headers: Record<string, string> = {
        ...(post?.headers ?? {}),
        accept: 'application/json',
      };
      if (withToken) {
        const token = await this.signIn.getToken({
          scopes: post ? post.scopes : [SCOPE_DATA_READ],
          grant: this.grant,
          // After a 401: a new token only if nobody has replaced the refused one yet.
          ...(rejectedToken !== undefined ? { rejectedToken } : {}),
          ...(signal ? { signal } : {}),
        });
        sentToken = token.accessToken;
        headers.authorization = `Bearer ${token.accessToken}`;
        Object.assign(headers, region);
        if (post) headers['content-type'] = 'application/json';
      } else {
        headers.accept = '*/*';
        if (cookies && cookies.length > 0) headers.cookie = cookies.join('; ');
      }
      // The timeout covers the answer and its body. For a streamed file it covers only the wait for the answer.
      const timer = new AbortController();
      const handle = setTimeout(() => timer.abort(), this.timeoutMs);
      handle.unref?.();
      const timeout = timer.signal;
      attempts += 1;
      let response: Response | undefined;
      let failure: AutodeskErrorCode | undefined;
      let retryAfterMs: number | undefined;
      try {
        // The one POST is `postJson`'s, with its body; every other request is a GET with none.
        const verb = post
          ? {
              method: 'POST',
              body: post.body,
            }
          : {
              method: 'GET',
            };
        response = await this.fetchFn(url, {
          ...verb,
          headers,
          // A redirect could carry the token, or the signed cookies, to another host.
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch {
        clearTimeout(handle);
        signal?.throwIfAborted();
        failure = timeout.aborted ? 'timeout' : 'unreachable';
      }
      if (call.streaming || !response?.ok) clearTimeout(handle);
      if (response?.ok) {
        return {
          response,
          attempts,
          release: () => clearTimeout(handle),
          timedOut: () => timeout.aborted,
        };
      }

      const status = response?.status;
      if (response) {
        // An error body is never read: it can hold names, addresses or what was sent.
        await response.body?.cancel().catch(() => undefined);
        if (status === 429) {
          this.budget.noteRateLimited(endpointClass, response.headers.get('retry-after'), {
            scope: PER_ENDPOINT_CLASSES.has(endpointClass) ? 'class' : 'all',
          });
          rateLimited += 1;
          // The next `acquire` waits for the pause if it may, or throws RequestBudgetExceededError.
          if (rateLimited <= MAX_RATE_LIMIT_RETRIES) continue;
          throw new AutodeskRequestError(endpointClass, 'rate_limited', status, attempts);
        }
        if (status === 401 && withToken && !tokenRetried) {
          tokenRetried = true;
          rejectedToken = sentToken;
          continue;
        }
        failure = codeOfStatus(status ?? 0);
        retryAfterMs =
          failure === 'server' ? parseRetryAfter(response.headers.get('retry-after')) : undefined;
      }
      const retryable = failure === 'server' || failure === 'timeout' || failure === 'unreachable';
      failures += 1;
      if (!retryable || failures >= maxAttempts) {
        throw new AutodeskRequestError(endpointClass, failure ?? 'unreachable', status, attempts);
      }
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
      const jittered = Math.round(backoff * (0.5 + this.random() * 0.5));
      // A 5xx (a 503 above all) may say when to come back: never sooner than that. If it asks for longer than a
      // retry may wait, the request is given up now and tried on a later run.
      if (retryAfterMs !== undefined && retryAfterMs > MAX_SERVER_RETRY_AFTER_MS) {
        throw new AutodeskRequestError(endpointClass, failure ?? 'server', status, attempts);
      }
      await this.sleep(Math.max(jittered, retryAfterMs ?? 0), signal);
    }
  }
}
