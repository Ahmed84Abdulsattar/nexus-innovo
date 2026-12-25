/**
 * The one way this package reads from Autodesk. Every request is a GET.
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

import type { RequestBudget } from '@nexus/connectors-core';
import {
  AUTODESK_API_ORIGIN,
  AUTODESK_REGIONS,
  PER_ENDPOINT_CLASSES,
  REGION_HEADER_OF,
  SCOPE_DATA_READ,
  type AutodeskEndpointClass,
} from './endpoints.js';
import { AutodeskRequestError, SourceFileTooLargeError, type AutodeskErrorCode } from './errors.js';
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

export interface AutodeskAnswer<T> {
  body: T;
  /** HTTP requests this took, retries included. */
  attempts: number;
  headers: Headers;
}

const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
/** How often one request is sent again after a 429, when the budget may wait for the pause. */
const MAX_RATE_LIMIT_RETRIES = 2;
/** No JSON answer of Autodesk that this package reads is larger (a folder page of 200 rows is far below). */
const MAX_JSON_BYTES = 16 * 1024 * 1024;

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

/** The region header of a call, or none: an unknown region value is never sent. */
export function regionHeaders(
  endpointClass: AutodeskEndpointClass,
  region: string | undefined,
): Record<string, string> {
  const name = REGION_HEADER_OF[endpointClass];
  const value = region?.trim().toUpperCase();
  if (name === undefined || value === undefined) return {};
  return (AUTODESK_REGIONS as readonly string[]).includes(value) ? { [name]: value } : {};
}

export class AutodeskHttp {
  private readonly signIn: AutodeskSignInClient;
  readonly budget: RequestBudget<AutodeskEndpointClass>;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxBudgetWaitMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(options: AutodeskHttpOptions) {
    this.signIn = options.signIn;
    this.budget = options.budget;
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 30_000);
    this.maxBudgetWaitMs = Math.max(0, options.maxBudgetWaitMs ?? 0);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  /** GET an address of the APS API as JSON, with the service account's token. */
  async getJson<T = unknown>(url: string, call: AutodeskCall): Promise<AutodeskAnswer<T>> {
    // The token goes to Autodesk's API host and nowhere else.
    if (!url.startsWith(`${AUTODESK_API_ORIGIN}/`)) {
      throw new AutodeskRequestError(call.endpointClass, 'invalid_answer');
    }
    const { response, attempts } = await this.send(url, call, true);
    return { body: await this.readJson<T>(response, call), attempts, headers: response.headers };
  }

  /**
   * GET a short-lived signed address that an answer of Autodesk gave (stored bytes, or a derivative file). The
   * service account's token is NOT sent: the address is on a storage host and carries its own signature. Only
   * `https` is followed. `cookies` are the signed cookies of a derivative address.
   */
  async getSigned(
    url: string,
    call: AutodeskCall,
    cookies?: readonly string[],
  ): Promise<{ response: Response; attempts: number }> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AutodeskRequestError(call.endpointClass, 'invalid_answer');
    }
    if (parsed.protocol !== 'https:') {
      throw new AutodeskRequestError(call.endpointClass, 'invalid_answer');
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
  ): Promise<{ response: Response; attempts: number }> {
    const { endpointClass, signal } = call;
    let attempts = 0;
    let tokenRetried = false;
    let forceNewToken = false;
    let rateLimited = 0;
    for (let failures = 0; ;) {
      signal?.throwIfAborted();
      // Never ask for a token, and never send, when the budget says no.
      await this.budget.acquire(endpointClass, {
        ...(signal ? { signal } : {}),
        maxWaitMs: this.maxBudgetWaitMs,
      });
      const headers: Record<string, string> = { accept: 'application/json' };
      if (withToken) {
        const token = await this.signIn.getToken({
          scopes: [SCOPE_DATA_READ],
          forceNew: forceNewToken,
          ...(signal ? { signal } : {}),
        });
        forceNewToken = false;
        headers.authorization = `Bearer ${token.accessToken}`;
        Object.assign(headers, regionHeaders(endpointClass, call.region));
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
      try {
        response = await this.fetchFn(url, {
          method: 'GET',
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
      if (response?.ok) return { response, attempts };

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
          throw new AutodeskRequestError(endpointClass, 'rate_limited', status);
        }
        if (status === 401 && withToken && !tokenRetried) {
          tokenRetried = true;
          forceNewToken = true;
          continue;
        }
        failure = codeOfStatus(status ?? 0);
      }
      const retryable = failure === 'server' || failure === 'timeout' || failure === 'unreachable';
      failures += 1;
      if (!retryable || failures >= this.maxAttempts) {
        throw new AutodeskRequestError(endpointClass, failure ?? 'unreachable', status);
      }
      const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
      await this.sleep(Math.round(backoff * (0.5 + this.random() * 0.5)), signal);
    }
  }
}

/** Reads a body to its end, or throws `SourceFileTooLargeError` once more than `maxBytes` have come. */
export async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  if (!response.body) return Buffer.alloc(0);
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      await response.body.cancel().catch(() => undefined);
      throw new SourceFileTooLargeError();
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
