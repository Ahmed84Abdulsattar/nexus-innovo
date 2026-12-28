import { generateKeyPairSync } from 'node:crypto';
import {
  AUTODESK_SHAPED_TOKEN_ANSWER,
  type AutodeskHttpAnswer,
} from '@nexus/connectors-core/testing';
import {
  createModelHost,
  type ModelHost,
  type ModelHostConfig,
  type ViewerToken,
} from '../../src/modules/bim/autodesk/model-host.js';

/**
 * A fake Autodesk for the model access tests (P2-38): a made-up service account and a `fetch` that answers the
 * token address as a test says. Everything here is synthetic and plainly not real, so a leak into a log or an
 * answer is easy to see. The real address, scopes and signing stay in the connector; nothing here repeats them.
 */

/** The made-up client secret. No log line, error or answer may ever hold it. */
export const SYNTHETIC_CLIENT_SECRET = 'SYNTHETIC-NOT-A-REAL-CLIENT-SECRET';
/** The token the fake gives: the P2-40 fixture's. Only the body of a 200 may hold it. */
export const SYNTHETIC_TOKEN = AUTODESK_SHAPED_TOKEN_ANSWER.access_token;

let pem: string | undefined;
/** A throwaway RSA key, made once per test file. */
export function syntheticPrivateKey(): string {
  pem ??= generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  return pem;
}

/** The five Autodesk variables, as the environment would hold them. */
export function syntheticAutodeskEnv(): Record<string, string> {
  return {
    AUTODESK_CLIENT_ID: 'synthetic-client-id',
    AUTODESK_CLIENT_SECRET: SYNTHETIC_CLIENT_SECRET,
    AUTODESK_SERVICE_ACCOUNT_ID: 'synthetic-service-account',
    AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'synthetic-key-id',
    AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: syntheticPrivateKey(),
  };
}

export interface TokenCall {
  url: string;
  method: string;
  /** The form fields of the request. */
  form: Record<string, string>;
}

export interface FakeAutodesk {
  fetch: typeof fetch;
  /** Every request that reached "Autodesk". */
  calls: TokenCall[];
  /** What the next requests get. Default: the token fixture, at once. */
  answer: (call: TokenCall, index: number) => AutodeskHttpAnswer | 'network_error' | 'never';
  /** Milliseconds before each answer. */
  delayMs: number;
}

const OK: AutodeskHttpAnswer = {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
  body: AUTODESK_SHAPED_TOKEN_ANSWER,
};

export function fakeAutodesk(): FakeAutodesk {
  const fake: FakeAutodesk = {
    calls: [],
    answer: () => OK,
    delayMs: 0,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const call: TokenCall = {
        url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        method: init?.method ?? 'GET',
        form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))),
      };
      const index = fake.calls.push(call) - 1;
      const answer = fake.answer(call, index);
      const signal = init?.signal ?? undefined;
      const wait = (ms: number): Promise<void> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          // A hanging answer must not keep the test process alive.
          timer.unref();
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        });
      if (answer === 'never') await wait(600_000);
      if (fake.delayMs > 0) await wait(fake.delayMs);
      if (answer === 'network_error' || answer === 'never') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: answer.headers,
      });
    }) as typeof fetch,
  };
  return fake;
}

/** A model host on the fake, built exactly as the API builds its own (`createModelHost`). */
export function fakeModelHost(
  fake: FakeAutodesk,
  config: Partial<ModelHostConfig> = {},
  now?: () => number,
): ModelHost {
  return createModelHost(
    { env: syntheticAutodeskEnv(), viewerTokenChoice: undefined, ...config },
    { fetch: fake.fetch, ...(now ? { now } : {}) },
  );
}

/** A model host that always gives the same made-up token with an hour left. For suites that are not about it. */
export const stubModelHost: ModelHost = {
  configured: true,
  viewerToken: (): Promise<ViewerToken> =>
    Promise.resolve({
      token: SYNTHETIC_TOKEN,
      expiresAtMs: Date.now() + 3_600_000,
      remainingMs: 3_600_000,
    }),
};
