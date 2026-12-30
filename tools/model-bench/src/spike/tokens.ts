import { AutodeskFormaConnector } from '../../../../packages/connectors/autodesk-forma/src/connector.js';
import {
  AUTODESK_ENV,
  createAutodeskSignInClient,
  type AutodeskSignInClient,
} from '../../../../packages/connectors/autodesk-forma/src/sign-in.js';
import { ApsClient, SPIKE_READ_SCOPE, takeBenchSecrets, type BenchSecrets } from '../lib/aps.js';

/**
 * THE SPIKE'S TOKENS (P2-41a-PREP). Read scopes only, from two places:
 *
 * - TWO-LEGGED, the main route: Innovo's models are in buckets of the APS application, so the application's own
 *   token (its pair, `APP_ENV` of `aps.ts`, or the bench's `APS_*`) reads them. Through the bench's
 *   `ApsClient`, with every scope checked against `SPIKE_READ_SCOPE` (no write scope can be asked for here).
 * - THE SERVICE ACCOUNT, the Forma route: the connector's own sign-in client (`createAutodeskSignInClient`), which
 *   reads the five `AUTODESK_*` variables and refuses every scope that is not a read scope.
 *
 * Either is handed to the Nexus connector (`AutodeskFormaConnector`) as its sign-in, so the spike reads a model through
 * the connector's own code on any URN. The connector asks only for `data:read`.
 */

/** What the spike takes out of the environment: the application's pair, and the service account for Forma. */
export interface SpikeSecrets extends BenchSecrets {
  /**
   * The connector's own five variables (`AUTODESK_ENV` of its sign-in), copied by those names only, when a service
   * account one is set; else null. For its sign-in client only: never printed, written or handed to a child process.
   */
  serviceAccountEnv: Record<string, string> | null;
}

const SERVICE_ACCOUNT_NAMES = [
  AUTODESK_ENV.serviceAccountId,
  AUTODESK_ENV.keyId,
  AUTODESK_ENV.privateKey,
] as const;

/**
 * READS THE ENVIRONMENT ONCE: the service account by the connector's own names, then the pair through
 * `takeBenchSecrets`, which deletes every `APS_*` and `AUTODESK_*` variable whatever was found.
 */
export function takeSpikeSecrets(
  env: Record<string, string | undefined> = process.env,
): SpikeSecrets {
  let serviceAccountEnv: Record<string, string> | null = null;
  if (SERVICE_ACCOUNT_NAMES.some((name) => (env[name] ?? '').trim() !== '')) {
    serviceAccountEnv = {};
    for (const name of Object.values(AUTODESK_ENV)) {
      const value = env[name];
      if (value !== undefined && value.trim() !== '') serviceAccountEnv[name] = value;
    }
  }
  return { ...takeBenchSecrets(env), serviceAccountEnv };
}

export interface SpikeToken {
  accessToken: string;
  expiresAtMs: number;
}

export interface TokenSource {
  readonly grant: 'two_legged' | 'service_account';
  getToken(options?: {
    scopes?: readonly string[];
    rejectedToken?: string;
    signal?: AbortSignal;
  }): Promise<SpikeToken>;
}

/** The application's two-legged token, through the bench's client, for read scopes only. Kept per scope set. */
export function twoLeggedSource(client: ApsClient, now: () => number = Date.now): TokenSource {
  const kept = new Map<string, SpikeToken>();
  return {
    grant: 'two_legged',
    async getToken(options = {}) {
      const scopes = [...new Set(options.scopes ?? ['data:read'])].sort();
      if (scopes.length === 0 || scopes.some((scope) => !SPIKE_READ_SCOPE.test(scope))) {
        throw new Error('The spike asks for read scopes only.');
      }
      const key = scopes.join(' ');
      const have = kept.get(key);
      if (have && have.accessToken !== options.rejectedToken && have.expiresAtMs - now() > 60_000) {
        return have;
      }
      const answer = await client.token(scopes);
      const token = {
        accessToken: answer.access_token,
        expiresAtMs: now() + answer.expires_in * 1000,
      };
      kept.set(key, token);
      return token;
    },
  };
}

/** The service account's token, through the connector's own sign-in client (read scopes only, by its own check). */
export function serviceAccountSource(signIn: AutodeskSignInClient): TokenSource {
  return {
    grant: 'service_account',
    getToken: (options = {}) =>
      signIn.getToken({
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(options.rejectedToken !== undefined ? { rejectedToken: options.rejectedToken } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        grant: 'service_account',
      }),
  };
}

/**
 * The Nexus connector over a token source. The connector's own HTTP asks the sign-in only for `getToken`
 * (`http.ts`), so a source stands in for the sign-in client; the cast says so. A budget share of 0.5, as the worker.
 */
export function connectorOver(source: TokenSource, fetchFn: typeof fetch): AutodeskFormaConnector {
  return new AutodeskFormaConnector({
    signIn: source as unknown as AutodeskSignInClient,
    fetch: fetchFn,
    budgetShare: 0.5,
    maxBudgetWaitMs: 30_000,
  });
}

export interface SpikeAccess {
  /** The application's two-legged reads (buckets, and Forma where the hub admin added the application). */
  twoLegged: TokenSource | null;
  /** The service account (Forma), when its five variables are set. */
  serviceAccount: TokenSource | null;
  /** The client behind the two-legged source, for the bucket list and the read-only GETs. */
  aps: ApsClient | null;
  /** Why a source is missing: names only, never a value. */
  problems: string[];
}

/** The spike's access from what `takeSpikeSecrets` took out of the environment. Makes no request. */
export function spikeAccess(secrets: SpikeSecrets, fetchFn: typeof fetch): SpikeAccess {
  const problems: string[] = [];
  const aps = secrets.aps
    ? new ApsClient(secrets.aps, { fetch: (url, init) => fetchFn(url, init), readOnly: true })
    : null;
  if (!aps && secrets.apsProblem) problems.push(secrets.apsProblem);
  let serviceAccount: TokenSource | null = null;
  // Only when a service account variable is set at all: the bucket route needs the application's pair only.
  if (secrets.serviceAccountEnv) {
    try {
      serviceAccount = serviceAccountSource(
        createAutodeskSignInClient(secrets.serviceAccountEnv, {
          fetch: fetchFn,
          budgetShare: 0.5,
        }),
      );
    } catch (error) {
      // AutodeskConfigError names the missing variables, never a value.
      problems.push(
        `The service account is not usable: ${error instanceof Error ? error.message : 'not configured'}.`,
      );
    }
  }
  return { twoLegged: aps ? twoLeggedSource(aps) : null, serviceAccount, aps, problems };
}
