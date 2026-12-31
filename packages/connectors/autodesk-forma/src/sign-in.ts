/**
 * THE AUTODESK SIGN-IN CLIENT (ADR 0025 decisions 2, 6 and 7; ADR 0018 decision 3; Q345).
 *
 * One server-to-server APS application and one Secure Service Account (SSA). The client signs a short assertion
 * with the service account's private key and exchanges it for an access token. No person signs in.
 *
 * - Guide: https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/overview/
 * - The assertion: https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/jwt-assertions
 * - The token address: https://aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/
 * - Token life (one hour) and reuse: https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/best-practices
 *
 * The rules it keeps:
 * - **Read scopes only.** `data:read`, the one-file form `data:read:<urn>`, and `viewables:read`. Any other scope
 *   is refused before a request is made, so no token of Nexus can write or start a conversion.
 * - **Tokens stay in memory**, in this object. They are refreshed before they expire.
 * - **The client secret and the private key never leave this object.** They are in private fields, they are in no
 *   error, no log line and no JSON form of the object, and an answer of Autodesk is never copied into an error.
 *
 * Used by the connector in this package (the worker), and exported as `@nexus/connectors-autodesk-forma/sign-in`
 * for `apps/api/src/modules/bim/autodesk/` (P2-38), which keeps only its cache, its timeout and its 503.
 */

import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';
import { RequestBudget } from '@nexus/connectors-core';
import {
  AUTODESK_LIMITS,
  AUTODESK_TOKEN_URL,
  GRANT_CLIENT_CREDENTIALS,
  GRANT_JWT_BEARER,
  SCOPE_DATA_READ,
  SCOPE_VIEWABLES_READ,
  oneFileScope,
} from './endpoints.js';
import { AutodeskConfigError, AutodeskRequestError, AutodeskScopeError } from './errors.js';
import { readCapped } from './body.js';
import { ossObjectIdOfVersion } from './oss/keys.js';
import { TRANSLATE_JOB_SCOPES } from './oss/translate-job.js';

/** The environment variables of the service account, by name. Values come from `.env` or Key Vault (hard rule 10). */
export const AUTODESK_ENV = {
  clientId: 'AUTODESK_CLIENT_ID',
  clientSecret: 'AUTODESK_CLIENT_SECRET',
  serviceAccountId: 'AUTODESK_SERVICE_ACCOUNT_ID',
  keyId: 'AUTODESK_SERVICE_ACCOUNT_KEY_ID',
  privateKey: 'AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY',
} as const;

export interface AutodeskServiceAccountConfig {
  /** The APS application's Client ID (`iss` of the assertion). */
  clientId: string;
  /** The APS application's secret. */
  clientSecret: string;
  /** The service account's id (`sub` of the assertion). */
  serviceAccountId: string;
  /** The id of the service account's key (`kid` of the assertion). */
  keyId: string;
  /** The service account's private key, PEM. Literal `\n` sequences are accepted (the SSA guide's tip). */
  privateKey: string;
}

/**
 * Reads the service account from the environment. Throws `AutodeskConfigError` naming every variable that is
 * missing: THE START-UP OF A PROCESS THAT USES AUTODESK FAILS HERE when no service account is configured.
 */
export function readAutodeskServiceAccount(
  env: Readonly<Record<string, string | undefined>>,
): AutodeskServiceAccountConfig {
  const missing: string[] = [];
  const read = (name: string): string => {
    const value = env[name]?.trim();
    if (value === undefined || value === '') missing.push(name);
    return value ?? '';
  };
  const config: AutodeskServiceAccountConfig = {
    clientId: read(AUTODESK_ENV.clientId),
    clientSecret: read(AUTODESK_ENV.clientSecret),
    serviceAccountId: read(AUTODESK_ENV.serviceAccountId),
    keyId: read(AUTODESK_ENV.keyId),
    privateKey: read(AUTODESK_ENV.privateKey),
  };
  if (missing.length > 0)
    throw new AutodeskConfigError(missing.map((name) => `${name} is not set`));
  return config;
}

/**
 * Which token a browser gets, in the order of ADR 0025 decision 7. WHICH ONE IS USED IS A SETTING, fixed after
 * P2-41a and P2-41b (Q430). Choices 4 (one service account per project) and 5 (a pass-through of model bytes) are
 * not token choices of one client and are not built.
 */
export const VIEWER_TOKEN_CHOICES = [
  /** 1: the service account's token with the one-file scope alone. */
  'service_account_one_file',
  /** 2: a two-legged token with the one-file scope, for the browser only. */
  'two_legged_one_file',
  /** 3: the service account's token with `viewables:read` alone. */
  'service_account_viewables',
] as const;
export type ViewerTokenChoice = (typeof VIEWER_TOKEN_CHOICES)[number];

export const isViewerTokenChoice = (value: unknown): value is ViewerTokenChoice =>
  typeof value === 'string' && (VIEWER_TOKEN_CHOICES as readonly string[]).includes(value);

/** The scope string of a browser token for one file version, and the grant that carries it. */
export function viewerTokenRequest(
  choice: ViewerTokenChoice,
  /** The file version's id as Autodesk lists it (not base64). */
  versionUrn: string,
): { grant: 'service_account' | 'two_legged'; scopes: string[] } {
  // A Forge bucket version (P2-OSS) is the object and its sha1. Its token is ALWAYS the application's two-legged
  // token for that one object, whatever the choice (review M3, Q847): the bucket is the application's, and the
  // service account's tokens (choices 1 and 3) are not verified on it. The one-file scope names the object itself,
  // the raw object URN (the scopes page: "a raw URN and not a Base64 encoded URN"). A Forma version keeps the choice.
  const ossObject = ossObjectIdOfVersion(versionUrn);
  if (ossObject !== undefined) return { grant: 'two_legged', scopes: [oneFileScope(ossObject)] };
  switch (choice) {
    case 'service_account_one_file':
      return { grant: 'service_account', scopes: [oneFileScope(versionUrn)] };
    case 'two_legged_one_file':
      return { grant: 'two_legged', scopes: [oneFileScope(versionUrn)] };
    case 'service_account_viewables':
      return { grant: 'service_account', scopes: [SCOPE_VIEWABLES_READ] };
  }
}

/**
 * The only scopes this package asks for. The one-file form takes a version id: letters, digits and the marks an
 * Autodesk id has, never a space (a space would start a second scope).
 */
/**
 * The ONE scope set beyond reading a client may be built with (P2-OSS, ADR 0027, review L4): the order of a
 * conversion's, exactly, from the one file that may name it (`oss/translate-job.ts`). Only a set; this file sends
 * no order (the import brings no request with it: `AutodeskOssTranslator` needs a transport this file never makes).
 */
const JOB_SCOPES: readonly string[] = [...TRANSLATE_JOB_SCOPES].sort();

const READ_SCOPE = /^(data:read|viewables:read|data:read:urn:[A-Za-z0-9._:\-/?=%+]{1,512})$/;

export interface AutodeskToken {
  accessToken: string;
  /** Epoch milliseconds. */
  expiresAtMs: number;
}

export interface GetTokenOptions {
  /** Default `['data:read']`. Read scopes only. */
  scopes?: readonly string[];
  /** Default `service_account`. `two_legged` is only for choice 2 of a browser token. */
  grant?: 'service_account' | 'two_legged';
  /**
   * The token returned has at least this long left (default: the client's refresh margin). The API passes
   * 15 minutes (ADR 0025 decision 6).
   */
  minValidMs?: number;
  /**
   * After a 401: the access token Autodesk refused. A new one is asked for ONLY if the token in memory is still
   * that one. If another caller has already replaced it, or is replacing it now, that newer token is used. So many
   * requests refused at once make one exchange, not one each (the exchange is limited to 10 a minute).
   */
  rejectedToken?: string;
  signal?: AbortSignal;
}

export interface AutodeskSignInClientOptions {
  serviceAccount: AutodeskServiceAccountConfig;
  /** For tests: the transport. Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** For tests: the clock, epoch milliseconds. */
  now?: () => number;
  /** A cached token with less than this left is replaced. Default 5 minutes. */
  refreshMarginMs?: number;
  /** The life of the assertion, at most 5 minutes (Autodesk refuses longer). Default 3 minutes. */
  assertionLifeMs?: number;
  /** A token request is given up after this long. Default 10 s. */
  timeoutMs?: number;
  /** How many tokens are kept (one per scope set; the API keeps one per model version). Default 500. */
  maxCachedTokens?: number;
  /**
   * The part of the exchange limit (10 a minute for the whole application) this PROCESS may use: more than 0, at
   * most 1. Default 0.5: the worker and the API are two processes with one application, so each takes half (Q430).
   */
  budgetShare?: number;
  /**
   * P2-OSS (ADR 0027): the ONE set of scopes beyond the read scopes that this client may ask for, with the two-legged
   * grant only: the scopes of the order of a conversion (`TRANSLATE_JOB_SCOPES` of `oss/translate-job.ts`). Only the
   * worker's client is built with it, and only when Forge buckets are configured; the API's never is. Absent: read
   * scopes only, as before.
   */
  jobScopes?: readonly string[];
}

const DEFAULT_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_ASSERTION_LIFE_MS = 3 * 60_000;
const MAX_ASSERTION_LIFE_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
/** A browser never gets a token with less than this left (ADR 0025 decision 6). */
export const VIEWER_TOKEN_MIN_VALID_MS = 15 * 60_000;
/** A token answer is a few hundred bytes. */
const MAX_TOKEN_ANSWER_BYTES = 64 * 1024;

/** A token in memory, with the life it had when Autodesk gave it. */
interface CachedToken extends AutodeskToken {
  lifeMs: number;
}

/** The caller's own signal against a promise shared with other callers: an abort ends only this caller's wait. */
function withSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void =>
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const base64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

export class AutodeskSignInClient {
  // Private fields: not enumerable, not in JSON, not shown by `util.inspect`.
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #serviceAccountId: string;
  readonly #keyId: string;
  readonly #key: KeyObject;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #refreshMarginMs: number;
  readonly #assertionLifeMs: number;
  readonly #timeoutMs: number;
  readonly #maxCachedTokens: number;
  readonly #tokens = new Map<string, CachedToken>();
  readonly #pending = new Map<string, Promise<CachedToken>>();
  /** The token address has its own limit (10 exchanges a minute). */
  readonly #budget: RequestBudget<'token'>;
  /** P2-OSS: the one write-like scope set, sorted, as `cacheKey` sorts; absent on every client but the worker's. */
  readonly #jobScopes: readonly string[] | undefined;

  constructor(options: AutodeskSignInClientOptions) {
    const account = options.serviceAccount;
    const problems: string[] = [];
    for (const [field, name] of Object.entries(AUTODESK_ENV)) {
      const value = account[field as keyof AutodeskServiceAccountConfig];
      if (typeof value !== 'string' || value.trim() === '') problems.push(`${name} is not set`);
    }
    if (problems.length > 0) throw new AutodeskConfigError(problems);
    let key: KeyObject;
    try {
      // A key kept in one line carries literal "\n" (the SSA guide's tip): turn them into line breaks.
      key = createPrivateKey(account.privateKey.replace(/\\n/g, '\n'));
    } catch {
      // Node's own error is dropped: it must not travel with anything of the key.
      throw new AutodeskConfigError([
        `${AUTODESK_ENV.privateKey} is not a private key in PEM form`,
      ]);
    }
    if (key.asymmetricKeyType !== 'rsa') {
      throw new AutodeskConfigError([`${AUTODESK_ENV.privateKey} is not an RSA key`]);
    }
    this.#clientId = account.clientId.trim();
    this.#clientSecret = account.clientSecret.trim();
    this.#serviceAccountId = account.serviceAccountId.trim();
    this.#keyId = account.keyId.trim();
    this.#key = key;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#refreshMarginMs = Math.max(0, options.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS);
    this.#assertionLifeMs = Math.min(
      MAX_ASSERTION_LIFE_MS,
      Math.max(10_000, options.assertionLifeMs ?? DEFAULT_ASSERTION_LIFE_MS),
    );
    this.#timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.#maxCachedTokens = Math.max(1, options.maxCachedTokens ?? 500);
    if (options.jobScopes !== undefined) {
      const scopes = [...new Set(options.jobScopes)].sort();
      // Review L4: EXACTLY the order's two scopes, nothing else: never another write scope, never a one-file form.
      if (
        scopes.length !== JOB_SCOPES.length ||
        scopes.some((scope, i) => scope !== JOB_SCOPES[i])
      ) {
        throw new AutodeskScopeError();
      }
      this.#jobScopes = scopes;
    } else {
      this.#jobScopes = undefined;
    }
    this.#budget = new RequestBudget({
      classes: { token: AUTODESK_LIMITS.token },
      share: options.budgetShare ?? 0.5,
      now: this.#now,
    });
  }

  /**
   * A token with the scopes asked for, from memory when one with enough life left is there, otherwise from
   * Autodesk. Concurrent calls for the same scopes share ONE exchange; that exchange has its own timeout and is
   * not tied to any caller's signal, so one caller that gives up does not fail the others. Throws
   * `AutodeskScopeError` for a scope that is not a read scope, `AutodeskRequestError` (class `token`) when Autodesk
   * refuses or cannot be reached, or gives a token shorter than the caller needs (`token_too_short`), and
   * `RequestBudgetExceededError` when this process's share of the exchange limit is used up.
   */
  async getToken(options: GetTokenOptions = {}): Promise<AutodeskToken> {
    const { signal } = options;
    signal?.throwIfAborted();
    const scopes = [...new Set(options.scopes ?? [SCOPE_DATA_READ])].sort();
    const grant = options.grant ?? 'service_account';
    // The one set beyond reading (P2-OSS): exactly the job scopes this client was built with, two-legged only.
    const jobSet =
      this.#jobScopes !== undefined &&
      grant === 'two_legged' &&
      scopes.length === this.#jobScopes.length &&
      scopes.every((scope, i) => scope === this.#jobScopes![i]);
    if (scopes.length === 0 || (!jobSet && scopes.some((scope) => !READ_SCOPE.test(scope)))) {
      throw new AutodeskScopeError();
    }
    const cacheKey = `${grant} ${scopes.join(' ')}`;
    const need = Math.max(this.#refreshMarginMs, options.minValidMs ?? 0);
    const hand = (token: CachedToken): AutodeskToken => {
      // Autodesk's tokens live no longer than the caller needs: a new exchange would give the same. A fixed error,
      // not an exchange on every call.
      if (token.expiresAtMs - this.#now() <= need) {
        throw new AutodeskRequestError('token', 'token_too_short');
      }
      return { accessToken: token.accessToken, expiresAtMs: token.expiresAtMs };
    };

    const cached = this.#tokens.get(cacheKey);
    if (cached && cached.accessToken === options.rejectedToken) {
      // Autodesk refused this one: it is not handed out again.
      this.#tokens.delete(cacheKey);
    } else if (cached) {
      if (cached.expiresAtMs - this.#now() > need) return hand(cached);
      // Still alive, and it never had the life this caller needs.
      if (cached.lifeMs <= need && cached.expiresAtMs > this.#now()) return hand(cached);
    }
    let running = this.#pending.get(cacheKey);
    if (!running) {
      const request = this.#exchange(grant, scopes)
        .then((token) => {
          this.#remember(cacheKey, token);
          return token;
        })
        .finally(() => {
          if (this.#pending.get(cacheKey) === request) this.#pending.delete(cacheKey);
        });
      // Every caller may have left (aborted) before it ends: its failure is then nobody's to handle.
      request.catch(() => undefined);
      this.#pending.set(cacheKey, request);
      running = request;
    }
    return hand(await withSignal(running, signal));
  }

  /**
   * The token a browser gets for one file version, by the configured choice (ADR 0025 decision 7). It has at least
   * 15 minutes left unless the caller asks for another minimum (ADR 0025 decision 6).
   */
  getViewerToken(
    choice: ViewerTokenChoice,
    versionUrn: string,
    options: Pick<GetTokenOptions, 'minValidMs' | 'rejectedToken' | 'signal'> = {},
  ): Promise<AutodeskToken> {
    return this.getToken({
      minValidMs: VIEWER_TOKEN_MIN_VALID_MS,
      ...viewerTokenRequest(choice, versionUrn),
      ...options,
    });
  }

  /** Forgets every cached token (for example after a 401 on a token that used to work). */
  forgetTokens(): void {
    this.#tokens.clear();
  }

  /** Nothing of the account, the key or a token: only that this is the client. */
  toJSON(): { client: string } {
    return { client: 'AutodeskSignInClient' };
  }

  [inspect.custom](): string {
    return 'AutodeskSignInClient {}';
  }

  #remember(cacheKey: string, token: CachedToken): void {
    const now = this.#now();
    for (const [key, cached] of this.#tokens) {
      if (cached.expiresAtMs <= now) this.#tokens.delete(key);
    }
    // Oldest first out: a Map keeps insertion order.
    this.#tokens.delete(cacheKey);
    while (this.#tokens.size >= this.#maxCachedTokens) {
      const oldest = this.#tokens.keys().next().value;
      if (oldest === undefined) break;
      this.#tokens.delete(oldest);
    }
    this.#tokens.set(cacheKey, token);
  }

  /**
   * The signed assertion (a JWT, RS256). Header `alg`, `kid`; claims `iss` (the Client ID), `sub` (the service
   * account), `aud` (the token address, exactly), `exp` (at most 5 minutes ahead) and `scope` AS AN ARRAY.
   * https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/jwt-assertions
   */
  #assertion(scopes: readonly string[]): string {
    const nowSeconds = Math.floor(this.#now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: this.#keyId };
    const claims = {
      iss: this.#clientId,
      sub: this.#serviceAccountId,
      aud: AUTODESK_TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + Math.floor(this.#assertionLifeMs / 1000),
      scope: [...scopes],
    };
    const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    const signature = createSign('RSA-SHA256').update(signingInput).sign(this.#key);
    return `${signingInput}.${base64url(signature)}`;
  }

  /** One exchange. It takes no caller's signal: it is shared, and it has its own timeout. */
  async #exchange(
    grant: 'service_account' | 'two_legged',
    scopes: readonly string[],
  ): Promise<CachedToken> {
    await this.#budget.acquire('token');
    const startedAt = this.#now();
    // Form fields. `scope` in the form is the space-separated list (OAuth); for the assertion exchange the scopes
    // are also inside the assertion. VERIFY IN P2-41a (Q496): the exact form of the assertion exchange.
    const form = new URLSearchParams(
      grant === 'service_account'
        ? {
            grant_type: GRANT_JWT_BEARER,
            assertion: this.#assertion(scopes),
            scope: scopes.join(' '),
          }
        : { grant_type: GRANT_CLIENT_CREDENTIALS, scope: scopes.join(' ') },
    );
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(), this.#timeoutMs);
    handle.unref?.();
    try {
      let response: Response;
      try {
        response = await this.#fetch(AUTODESK_TOKEN_URL, {
          // The only request of this package that is not a GET. It creates a token and changes nothing at Autodesk.
          method: 'POST',
          headers: {
            // `Basic base64(client_id:client_secret)`, as the token page asks.
            authorization: `Basic ${Buffer.from(`${this.#clientId}:${this.#clientSecret}`).toString('base64')}`,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form.toString(),
          redirect: 'error',
          signal: timer.signal,
        });
      } catch {
        // The transport's error is dropped: it can hold the request.
        throw new AutodeskRequestError('token', timer.signal.aborted ? 'timeout' : 'unreachable');
      }
      if (!response.ok) {
        const status = response.status;
        if (status === 429) {
          this.#budget.noteRateLimited('token', response.headers.get('retry-after'));
        }
        // The body is never read into an error: it can repeat what was sent.
        await response.body?.cancel().catch(() => undefined);
        throw new AutodeskRequestError(
          'token',
          status === 429
            ? 'rate_limited'
            : status === 401 || status === 400
              ? 'auth'
              : status === 403
                ? 'forbidden'
                : status >= 500
                  ? 'server'
                  : 'bad_request',
          status,
        );
      }
      let body: unknown;
      try {
        body = JSON.parse((await readCapped(response, MAX_TOKEN_ANSWER_BYTES)).toString('utf8'));
      } catch {
        throw new AutodeskRequestError(
          'token',
          timer.signal.aborted ? 'timeout' : 'invalid_answer',
          response.status,
        );
      }
      const { access_token: accessToken, expires_in: expiresIn } = (body ?? {}) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
      if (
        typeof accessToken !== 'string' ||
        accessToken === '' ||
        typeof expiresIn !== 'number' ||
        !Number.isFinite(expiresIn) ||
        expiresIn <= 0
      ) {
        throw new AutodeskRequestError('token', 'invalid_answer', response.status);
      }
      const lifeMs = Math.floor(expiresIn * 1000);
      // Counted from before the request was sent: the safe side.
      return { accessToken, expiresAtMs: startedAt + lifeMs, lifeMs };
    } finally {
      clearTimeout(handle);
    }
  }
}

/** The sign-in client of a process, from its environment. Throws `AutodeskConfigError` when nothing is configured. */
export function createAutodeskSignInClient(
  env: Readonly<Record<string, string | undefined>>,
  options: Omit<AutodeskSignInClientOptions, 'serviceAccount'> = {},
): AutodeskSignInClient {
  return new AutodeskSignInClient({ ...options, serviceAccount: readAutodeskServiceAccount(env) });
}

// What the API needs beside the client, so it holds no Autodesk address or scope of its own.
export { AutodeskConfigError, AutodeskRequestError, AutodeskScopeError } from './errors.js';
export { SCOPE_DATA_READ, SCOPE_VIEWABLES_READ, oneFileScope } from './endpoints.js';
