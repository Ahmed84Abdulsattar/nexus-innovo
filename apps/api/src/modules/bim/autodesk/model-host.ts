import { Logger } from '@nestjs/common';
import {
  AUTODESK_ENV,
  AutodeskConfigError,
  AutodeskRequestError,
  AutodeskScopeError,
  AutodeskSignInClient,
  VIEWER_TOKEN_MIN_VALID_MS,
  isViewerTokenChoice,
  readAutodeskServiceAccount,
  type ViewerTokenChoice,
} from '@nexus/connectors-autodesk-forma/sign-in';
import { AUTODESK_TOKEN_TIMEOUT_MS_MAX } from '@nexus/shared';

/**
 * THE MODEL HOST: where the API gets the short viewer token of a model version (P2-38; ADR 0025 decisions 6 and 7).
 *
 * This folder is the second written, bounded exception to "only the worker calls outside" (ADR 0018 decision 9,
 * ADR 0025 decision 6). Its bounds:
 * - It holds NO Autodesk address, scope or signing code. Those are in `packages/connectors/autodesk-forma`
 *   (hard rule 2); only its sign-in entry is imported, and only here (a lint rule keeps it so).
 * - It keeps the timeout, the 15-minute rule and the "unavailable" answer. The tokens themselves are kept in
 *   memory by the sign-in client: one per scope set (so one per model version for a one-file token, one for all
 *   models for `viewables:read`), handed to every viewer until it nears its end. Many viewers that ask at once
 *   share ONE exchange. So the number of users does not change the number of calls to Autodesk (hard rule 4).
 * - A token is never logged, never put in an error and never in an address. An error of the sign-in client has a
 *   fixed text and a fixed code; only that code leaves this file.
 * - Read scopes only: the sign-in client refuses every other scope before a request is made.
 */

export const MODEL_HOST = Symbol('MODEL_HOST');

/** The environment variable that picks the viewer token (ADR 0025 decision 7, Q430). */
export const VIEWER_TOKEN_CHOICE_ENV = 'AUTODESK_VIEWER_TOKEN_CHOICE';

/**
 * The choice when the variable is not set: the service account's token with `viewables:read` alone, the one ADR
 * 0025 decision 7 accepts for the demo and while visibility is open. It is replaced by a one-file choice when
 * P2-41a and P2-41b have proven one against real Autodesk (Q430).
 */
export const DEFAULT_VIEWER_TOKEN_CHOICE: ViewerTokenChoice = 'service_account_viewables';

/**
 * The part of Autodesk's exchange limit (10 a minute for the whole application) ALL the API's replicas together may
 * use. The worker has the other half (`bim.source_budget_share`, default 0.5); it needs about one exchange an hour
 * (Q430). Each replica keeps its own count, so a replica uses this divided by `API_MAX_REPLICAS`
 * (`apiExchangeBudgetShare`, Q780).
 */
export const API_EXCHANGE_BUDGET_SHARE = 0.5;

/** The environment variable that says how many API replicas may run at most (Q780). Not a secret. */
export const MAX_REPLICAS_ENV = 'API_MAX_REPLICAS';

/**
 * One replica's share of Autodesk's exchange limit: the API's share divided by the largest number of API replicas,
 * so N replicas that each use their whole share together never use more than the API's share (Q780). Not a whole
 * number, below 1 or not finite: as 1 (config/env.ts already refuses such a value at start).
 *
 * The request budget never makes a limit lower than 1 a minute (`floor(10 x share)`, at least 1). So the sum holds
 * up to `10 x API_EXCHANGE_BUDGET_SHARE` replicas (5): above that each replica still has 1 a minute, and a one-file
 * choice then needs a count the replicas share (Q430, Q780). The default choice needs about one an hour a replica.
 */
export function apiExchangeBudgetShare(maxReplicas: number | undefined): number {
  const replicas =
    maxReplicas !== undefined && Number.isInteger(maxReplicas) && maxReplicas >= 1
      ? maxReplicas
      : 1;
  return API_EXCHANGE_BUDGET_SHARE / replicas;
}

export interface ViewerToken {
  /** A credential. Never log it. */
  token: string;
  /** Epoch milliseconds. */
  expiresAtMs: number;
  /** What is left of its life now, by the same clock that dated it. At least 15 minutes. */
  remainingMs: number;
}

/**
 * Why no token could be given. Fixed words only, safe to log: `not_configured`, `timeout`, `budget`, `scope`,
 * `error`, or a fixed code of the sign-in client (`rate_limited`, `unreachable`, `server`, `auth`,
 * `token_too_short`, ...). Never Autodesk's text.
 */
export class ModelHostUnavailableError extends Error {
  override readonly name = 'ModelHostUnavailableError';
  constructor(readonly reason: string) {
    super(`the model host gave no viewer token (${reason})`);
  }
}

export interface ModelHost {
  /** False when no service account is configured: every call then fails with `not_configured`. */
  readonly configured: boolean;
  /**
   * The viewer token for one model version. Throws `ModelHostUnavailableError` and nothing else.
   *
   * @param sourceVersionId the file version's id as Autodesk lists it (`bim.model_version.source_version_id`).
   *   Only a one-file choice uses it.
   * @param timeoutMs how long this caller waits (`bim.autodesk_token_timeout_ms`).
   */
  viewerToken(sourceVersionId: string, timeoutMs: number): Promise<ViewerToken>;
}

export interface ModelHostConfig {
  /** The process environment's Autodesk variables, by name. Values are secrets. */
  env: Readonly<Record<string, string | undefined>>;
  /** The value of `AUTODESK_VIEWER_TOKEN_CHOICE` (config/env.ts checks it at start), or undefined. */
  viewerTokenChoice: string | undefined;
  /**
   * `APP_ENV`. Outside `local` a host with no service account is logged at error level, so a Key Vault wiring that
   * was forgotten shows in the logs (Q711). Left out (some tests): as outside `local`.
   */
  appEnv?: 'local' | 'dev' | 'prod';
  /**
   * `API_MAX_REPLICAS`: the largest number of API replicas that may run at once (Q780). This replica's share of the
   * exchange limit is the API's share divided by it. Left out: 1.
   */
  maxReplicas?: number;
}

export interface ModelHostOptions {
  /** For tests: the transport. Default: the global `fetch`, used by the sign-in client only. */
  fetch?: typeof fetch;
  /** For tests: the clock, epoch milliseconds. */
  now?: () => number;
}

/** No service account: the API still starts, and model access answers "unavailable". */
export class UnconfiguredModelHost implements ModelHost {
  readonly configured = false;
  viewerToken(): Promise<ViewerToken> {
    return Promise.reject(new ModelHostUnavailableError('not_configured'));
  }
}

export class AutodeskModelHost implements ModelHost {
  readonly configured = true;

  constructor(
    private readonly client: AutodeskSignInClient,
    private readonly choice: ViewerTokenChoice,
    private readonly now: () => number = Date.now,
  ) {}

  async viewerToken(sourceVersionId: string, timeoutMs: number): Promise<ViewerToken> {
    // This caller's own wait. The exchange itself is shared and has its own timeout in the sign-in client: when
    // this caller gives up, the exchange still ends and its token is there for the next caller.
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
    try {
      const token = await this.client.getViewerToken(this.choice, sourceVersionId, { signal });
      const remainingMs = token.expiresAtMs - this.now();
      // The sign-in client already keeps to this; checked again here because it is this folder's rule (ADR 0025
      // decision 6): a browser never gets a token with less than 15 minutes left.
      if (remainingMs < VIEWER_TOKEN_MIN_VALID_MS) {
        throw new ModelHostUnavailableError('token_too_short');
      }
      return { token: token.accessToken, expiresAtMs: token.expiresAtMs, remainingMs };
    } catch (error) {
      throw unavailable(error, signal);
    }
  }
}

/** Any failure as a fixed reason. The error itself is dropped: nothing of a request or an answer travels on. */
function unavailable(error: unknown, signal: AbortSignal): ModelHostUnavailableError {
  if (error instanceof ModelHostUnavailableError) return error;
  if (signal.aborted) return new ModelHostUnavailableError('timeout');
  if (error instanceof AutodeskRequestError) return new ModelHostUnavailableError(error.code);
  if (error instanceof AutodeskScopeError) return new ModelHostUnavailableError('scope');
  // The exchange limit of this process is used up (recognised by name: the class is the core package's).
  if (error instanceof Error && error.name === 'RequestBudgetExceededError') {
    return new ModelHostUnavailableError('budget');
  }
  return new ModelHostUnavailableError('error');
}

/**
 * The model host of this process, from its environment. It never throws: with no service account, with one that
 * cannot be used, or with a viewer token choice that is not on the list, the API starts and model access answers
 * "unavailable". What is wrong is logged once, by variable name; never a value.
 */
export function createModelHost(
  config: ModelHostConfig,
  options: ModelHostOptions = {},
): ModelHost {
  const logger = new Logger('ModelHost');
  const raw = config.viewerTokenChoice?.trim();
  const choice = raw === undefined || raw === '' ? DEFAULT_VIEWER_TOKEN_CHOICE : raw;
  if (!isViewerTokenChoice(choice)) {
    logger.error(
      `${VIEWER_TOKEN_CHOICE_ENV} is not one of the viewer token choices: model access answers 503`,
    );
    return new UnconfiguredModelHost();
  }
  try {
    const client = new AutodeskSignInClient({
      serviceAccount: readAutodeskServiceAccount(config.env),
      // The longest the setting allows: a caller waits its own, shorter or equal, time.
      timeoutMs: AUTODESK_TOKEN_TIMEOUT_MS_MAX,
      // This replica's part of the API's share (Q780): N replicas together keep to the API's share.
      budgetShare: apiExchangeBudgetShare(config.maxReplicas),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    return new AutodeskModelHost(client, choice, options.now);
  } catch (error) {
    // AutodeskConfigError lists variable names and fixed reasons, never a value. Anything else is not repeated.
    const problems =
      error instanceof AutodeskConfigError ? error.problems.join(', ') : 'unexpected error';
    // Error level when some variable is set (a half-made account), and outside local development whatever is set
    // (Q711): there, model access is meant to work. On a developer's machine with nothing set it is a plain line.
    // By name: the secrets of config.env are not enumerable (Q795), so Object.values would not see them.
    const set = Object.values(AUTODESK_ENV).some((name) => {
      const value = config.env[name];
      return value !== undefined && value !== '';
    });
    const line = `Autodesk is not configured (${problems}): model access answers 503`;
    if (set || config.appEnv !== 'local') logger.error(line);
    else logger.log(line);
    return new UnconfiguredModelHost();
  }
}
