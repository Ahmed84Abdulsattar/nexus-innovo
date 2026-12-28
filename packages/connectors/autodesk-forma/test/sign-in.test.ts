import { createVerify } from 'node:crypto';
import { inspect } from 'node:util';
import { RequestBudgetExceededError } from '@nexus/connectors-core';
import { describe, expect, it, vi } from 'vitest';
import { AUTODESK_TOKEN_URL } from '../src/endpoints.js';
import { AutodeskConfigError, AutodeskRequestError, AutodeskScopeError } from '../src/errors.js';
import { createAutodeskFormaConnector } from '../src/factory.js';
import {
  AUTODESK_ENV,
  AutodeskSignInClient,
  VIEWER_TOKEN_CHOICES,
  createAutodeskSignInClient,
  isViewerTokenChoice,
  readAutodeskServiceAccount,
  viewerTokenRequest,
} from '../src/sign-in.js';
import {
  SYNTHETIC_SECRET,
  fakeAutodesk,
  makeSignIn,
  syntheticAccount,
  syntheticKeyPair,
} from './fake-autodesk.js';

/** P2-29: the Autodesk sign-in client. A Secure Service Account, a signed assertion, a token kept in memory. */

const decode = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;

const VERSION_URN = 'urn:adsk.wipprod:fs.file:vf.syn-arch-model?version=3';

/** Everything a log line, an error report or a JSON answer could show of a value. */
function everyTextOf(value: unknown): string {
  const parts = [inspect(value, { depth: 12, showHidden: true, getters: true })];
  try {
    parts.push(JSON.stringify(value) ?? '');
  } catch {
    // not JSON: nothing to show
  }
  if (value instanceof Error) {
    parts.push(
      String(value),
      value.message,
      value.stack ?? '',
      inspect(value.cause, { depth: 12 }),
    );
  }
  return parts.join('\n');
}

function expectNoSecret(value: unknown): void {
  const shown = everyTextOf(value);
  const { pem } = syntheticKeyPair();
  expect(shown).not.toContain(SYNTHETIC_SECRET);
  expect(shown).not.toContain(
    Buffer.from(`synthetic-client-id:${SYNTHETIC_SECRET}`).toString('base64'),
  );
  expect(shown).not.toContain('PRIVATE KEY');
  // Any line of the key body.
  for (const line of pem.split('\n').filter((l) => l.length > 40))
    expect(shown).not.toContain(line);
  expect(shown).not.toMatch(/synthetic-token-\d/);
}

describe('the assertion and the token exchange', () => {
  it('sends a signed RS256 assertion with the documented claims, and asks for data:read only', async () => {
    const fake = fakeAutodesk();
    const now = 1_800_000_000_000;
    const client = makeSignIn(fake, { now: () => now });
    const token = await client.getToken();
    expect(token).toEqual({ accessToken: 'synthetic-token-1', expiresAtMs: now + 3_599_000 });

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.method).toBe('POST');
    expect(call.url).toBe(AUTODESK_TOKEN_URL);
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(call.headers.authorization).toBe(
      `Basic ${Buffer.from(`synthetic-client-id:${SYNTHETIC_SECRET}`).toString('base64')}`,
    );
    const form = new URLSearchParams(call.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(form.get('scope')).toBe('data:read');
    // The secret is in the Basic header only, never in the body as well (Autodesk answers 400 to both).
    expect(call.body).not.toContain(SYNTHETIC_SECRET);

    const [header, claims, signature] = form.get('assertion')!.split('.') as [
      string,
      string,
      string,
    ];
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'synthetic-key-id' });
    expect(decode(claims)).toEqual({
      iss: 'synthetic-client-id',
      sub: 'SYNTHETICSERVICEACCOUNT',
      aud: AUTODESK_TOKEN_URL,
      iat: now / 1000,
      exp: now / 1000 + 180,
      // An array of strings: a single string is refused by Autodesk.
      scope: ['data:read'],
    });
    expect(
      createVerify('RSA-SHA256')
        .update(`${header}.${claims}`)
        .verify(syntheticKeyPair().publicKey, Buffer.from(signature, 'base64url')),
    ).toBe(true);
  });

  it('never makes an assertion that lives longer than 5 minutes', async () => {
    const fake = fakeAutodesk();
    const now = 1_800_000_000_000;
    await makeSignIn(fake, { now: () => now, assertionLifeMs: 60 * 60_000 }).getToken();
    const assertion = new URLSearchParams(fake.calls[0]!.body).get('assertion')!;
    const claims = decode(assertion.split('.')[1]!);
    expect((claims.exp as number) - now / 1000).toBe(300);
  });

  it('accepts a private key kept in one line with literal \\n', async () => {
    const fake = fakeAutodesk();
    const account = {
      ...syntheticAccount(),
      privateKey: syntheticKeyPair().pem.replace(/\n/g, '\\n'),
    };
    const client = new AutodeskSignInClient({ serviceAccount: account, fetch: fake.fetch });
    await expect(client.getToken()).resolves.toMatchObject({ accessToken: 'synthetic-token-1' });
  });
});

describe('tokens stay in memory and are refreshed before they expire', () => {
  it('reuses the token, then asks for a new one once less than the margin is left', async () => {
    const fake = fakeAutodesk();
    let now = 1_800_000_000_000;
    const client = makeSignIn(fake, { now: () => now, refreshMarginMs: 5 * 60_000 });
    const first = await client.getToken();
    now += 50 * 60_000;
    expect(await client.getToken()).toEqual(first);
    expect(fake.tokenCalls()).toHaveLength(1);
    // 55 minutes in: less than 5 minutes left of 3,599 s. Refreshed BEFORE it expires.
    now += 5 * 60_000;
    const second = await client.getToken();
    expect(second.accessToken).toBe('synthetic-token-2');
    expect(second.expiresAtMs).toBeGreaterThan(now + 55 * 60_000);
    expect(fake.tokenCalls()).toHaveLength(2);
  });

  it('never hands out a token with less life than the caller asked for (the 15 minutes of the API)', async () => {
    const fake = fakeAutodesk();
    let now = 1_800_000_000_000;
    const client = makeSignIn(fake, { now: () => now });
    await client.getToken();
    now += 46 * 60_000;
    const token = await client.getToken({ minValidMs: 15 * 60_000 });
    expect(token.accessToken).toBe('synthetic-token-2');
    expect(token.expiresAtMs - now).toBeGreaterThan(15 * 60_000);
  });

  it('makes one request for many callers at once, and a new one when forced', async () => {
    const fake = fakeAutodesk();
    const client = makeSignIn(fake);
    const tokens = await Promise.all(Array.from({ length: 20 }, () => client.getToken()));
    expect(new Set(tokens.map((t) => t.accessToken))).toEqual(new Set(['synthetic-token-1']));
    expect(fake.tokenCalls()).toHaveLength(1);
    // A token Autodesk refused is replaced.
    expect((await client.getToken({ rejectedToken: 'synthetic-token-1' })).accessToken).toBe(
      'synthetic-token-2',
    );
    client.forgetTokens();
    expect((await client.getToken()).accessToken).toBe('synthetic-token-3');
  });

  it('keeps one token per scope set', async () => {
    const fake = fakeAutodesk();
    const client = makeSignIn(fake);
    const worker = await client.getToken();
    const viewer = await client.getViewerToken('service_account_viewables', VERSION_URN);
    expect(viewer.accessToken).not.toBe(worker.accessToken);
    expect((await client.getToken()).accessToken).toBe(worker.accessToken);
    expect(fake.tokenCalls()).toHaveLength(2);
  });

  it('starts no request when the signal is already aborted', async () => {
    const fake = fakeAutodesk();
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(makeSignIn(fake).getToken({ signal: controller.signal })).rejects.toThrow('stop');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('read scopes only', () => {
  it.each([
    ['data:write'],
    ['data:create'],
    ['data:search'],
    ['bucket:create'],
    ['bucket:delete'],
    ['code:all'],
    ['account:write'],
    ['data:read data:write'],
    ['data:read:urn:adsk.x data:write'],
    ['viewables:read:x'],
    [''],
  ])('refuses %j before any request', async (scope) => {
    const fake = fakeAutodesk();
    await expect(makeSignIn(fake).getToken({ scopes: [scope] })).rejects.toThrow(
      AutodeskScopeError,
    );
    await expect(makeSignIn(fake).getToken({ scopes: ['data:read', scope] })).rejects.toThrow(
      AutodeskScopeError,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an empty scope list', async () => {
    await expect(makeSignIn(fakeAutodesk()).getToken({ scopes: [] })).rejects.toThrow(
      AutodeskScopeError,
    );
  });
});

describe('the browser token follows ADR 0025 decision 7, as a setting', () => {
  it('names the choices in the order of the decision', () => {
    expect(VIEWER_TOKEN_CHOICES).toEqual([
      'service_account_one_file',
      'two_legged_one_file',
      'service_account_viewables',
    ]);
    expect(isViewerTokenChoice('service_account_one_file')).toBe(true);
    expect(isViewerTokenChoice('data:write')).toBe(false);
    expect(isViewerTokenChoice(undefined)).toBe(false);
  });

  it('gives the scope string of each choice', () => {
    expect(viewerTokenRequest('service_account_one_file', VERSION_URN)).toEqual({
      grant: 'service_account',
      scopes: [`data:read:${VERSION_URN}`],
    });
    expect(viewerTokenRequest('two_legged_one_file', VERSION_URN)).toEqual({
      grant: 'two_legged',
      scopes: [`data:read:${VERSION_URN}`],
    });
    expect(viewerTokenRequest('service_account_viewables', VERSION_URN)).toEqual({
      grant: 'service_account',
      scopes: ['viewables:read'],
    });
  });

  it('choice 1: the one-file scope alone, on the service account', async () => {
    const fake = fakeAutodesk();
    await makeSignIn(fake).getViewerToken('service_account_one_file', VERSION_URN);
    const form = new URLSearchParams(fake.calls[0]!.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(form.get('scope')).toBe(`data:read:${VERSION_URN}`);
    expect(decode(form.get('assertion')!.split('.')[1]!).scope).toEqual([
      `data:read:${VERSION_URN}`,
    ]);
  });

  it('choice 2: a two-legged token with the one-file scope, with no assertion', async () => {
    const fake = fakeAutodesk();
    await makeSignIn(fake).getViewerToken('two_legged_one_file', VERSION_URN);
    const form = new URLSearchParams(fake.calls[0]!.body);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('scope')).toBe(`data:read:${VERSION_URN}`);
    expect(form.has('assertion')).toBe(false);
  });

  it('choice 3: viewables:read alone', async () => {
    const fake = fakeAutodesk();
    await makeSignIn(fake).getViewerToken('service_account_viewables', VERSION_URN);
    expect(new URLSearchParams(fake.calls[0]!.body).get('scope')).toBe('viewables:read');
  });

  it('refuses a version id that would smuggle a second scope', async () => {
    const fake = fakeAutodesk();
    await expect(
      makeSignIn(fake).getViewerToken('service_account_one_file', 'urn:adsk.x data:write'),
    ).rejects.toThrow(AutodeskScopeError);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('start-up fails clearly when no service account is configured', () => {
  it('names every missing variable, and no value', () => {
    for (const make of [
      () => readAutodeskServiceAccount({}),
      () => createAutodeskSignInClient({}),
      () => createAutodeskFormaConnector({}),
    ]) {
      let thrown: unknown;
      try {
        make();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AutodeskConfigError);
      expect((thrown as AutodeskConfigError).problems).toEqual(
        Object.values(AUTODESK_ENV).map((name) => `${name} is not set`),
      );
      expect((thrown as Error).message).toContain('the service account is not configured');
    }
  });

  it('names only what is missing when part of it is set, and treats a blank as missing', () => {
    const env = {
      AUTODESK_CLIENT_ID: 'synthetic-client-id',
      AUTODESK_CLIENT_SECRET: SYNTHETIC_SECRET,
      AUTODESK_SERVICE_ACCOUNT_ID: '   ',
    };
    let thrown: unknown;
    try {
      createAutodeskFormaConnector(env);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as AutodeskConfigError).problems).toEqual([
      'AUTODESK_SERVICE_ACCOUNT_ID is not set',
      'AUTODESK_SERVICE_ACCOUNT_KEY_ID is not set',
      'AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY is not set',
    ]);
    expectNoSecret(thrown);
  });

  it('refuses a private key that is not one, without repeating it', () => {
    const account = { ...syntheticAccount(), privateKey: `not a key ${SYNTHETIC_SECRET}` };
    let thrown: unknown;
    try {
      new AutodeskSignInClient({ serviceAccount: account });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutodeskConfigError);
    expect((thrown as Error).message).toContain(
      'AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY is not a private key',
    );
    expectNoSecret(thrown);
  });

  it('builds the connector from a full environment, with no request', () => {
    const fake = fakeAutodesk();
    const account = syntheticAccount();
    const connector = createAutodeskFormaConnector(
      {
        AUTODESK_CLIENT_ID: account.clientId,
        AUTODESK_CLIENT_SECRET: account.clientSecret,
        AUTODESK_SERVICE_ACCOUNT_ID: account.serviceAccountId,
        AUTODESK_SERVICE_ACCOUNT_KEY_ID: account.keyId,
        AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: account.privateKey,
      },
      { fetch: fake.fetch },
    );
    expect(connector.sourceSystem).toBe('autodesk_forma');
    expect(fake.calls).toHaveLength(0);
    expectNoSecret(connector);
  });
});

describe('the secret, the private key and the tokens never appear in logs or errors', () => {
  it('shows nothing of them when the client is logged, inspected or turned into JSON', async () => {
    const client = makeSignIn(fakeAutodesk());
    await client.getToken();
    expectNoSecret(client);
    expectNoSecret({ wrapped: [client] });
    expect(JSON.stringify(client)).toBe('{"client":"AutodeskSignInClient"}');
    expect(Object.keys(client)).toEqual([]);
  });

  it('does not copy an answer of Autodesk into the error, even when the answer repeats what was sent', async () => {
    for (const status of [400, 401, 403, 500]) {
      const fake = fakeAutodesk();
      fake.respondOnce(
        () => true,
        () =>
          new Response(
            JSON.stringify({
              developerMessage: `bad client ${SYNTHETIC_SECRET} ${syntheticKeyPair().pem}`,
              authorization: fake.calls[0]?.headers.authorization,
            }),
            { status },
          ),
      );
      const error = await makeSignIn(fake)
        .getToken()
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AutodeskRequestError);
      expect((error as AutodeskRequestError).endpointClass).toBe('token');
      expect((error as AutodeskRequestError).status).toBe(status);
      expect((error as Error).message).toMatch(
        /^autodesk: the token request failed \([a-z_]+, HTTP \d+\)$/,
      );
      expectNoSecret(error);
    }
  });

  it('does not carry a network error (it can hold the request) into its own error', async () => {
    const fake = fakeAutodesk();
    const client = new AutodeskSignInClient({
      serviceAccount: syntheticAccount(),
      fetch: ((_url: unknown, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        return Promise.reject(
          new TypeError(`fetch failed: ${headers.authorization} ${String(init.body)}`, {
            cause: new Error(SYNTHETIC_SECRET),
          }),
        );
      }) as typeof fetch,
    });
    const error = await client.getToken().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AutodeskRequestError);
    expect((error as AutodeskRequestError).code).toBe('unreachable');
    expect((error as Error).cause).toBeUndefined();
    expectNoSecret(error);
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an answer with no usable token, without showing it', async () => {
    for (const body of [
      'not json',
      '{}',
      '{"access_token":"","expires_in":3599}',
      '{"access_token":"synthetic-token-9"}',
    ]) {
      const fake = fakeAutodesk();
      fake.respondOnce(
        () => true,
        () => new Response(body, { status: 200 }),
      );
      const error = await makeSignIn(fake)
        .getToken()
        .catch((e: unknown) => e);
      expect((error as AutodeskRequestError).code).toBe('invalid_answer');
      expectNoSecret(error);
    }
  });

  it('a 429 of the token address pauses the next exchange for Retry-After', async () => {
    const fake = fakeAutodesk();
    const now = 1_800_000_000_000;
    fake.respondOnce(
      () => true,
      () => new Response('{}', { status: 429, headers: { 'retry-after': '30' } }),
    );
    const client = makeSignIn(fake, { now: () => now });
    await expect(client.getToken()).rejects.toMatchObject({ code: 'rate_limited', status: 429 });
    const second = await client.getToken().catch((e: unknown) => e);
    expect(second).toBeInstanceOf(RequestBudgetExceededError);
    expect((second as RequestBudgetExceededError).retryAtMs).toBe(now + 30_000);
    expect(fake.calls).toHaveLength(1);
  });
});

describe('review of P2-29: many callers, one exchange', () => {
  /** The fake, answering after a moment, so that callers really overlap. */
  const slow = (fake: ReturnType<typeof fakeAutodesk>, ms = 15): typeof fetch =>
    ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise((resolve, reject) => {
        setTimeout(() => fake.fetch(input, init).then(resolve, reject), ms);
      })) as typeof fetch;

  it('M2: N requests refused at once (401) make ONE new exchange, not N', async () => {
    const fake = fakeAutodesk();
    const client = makeSignIn(fake, { fetch: slow(fake) });
    const first = await client.getToken();
    expect(fake.tokenCalls()).toHaveLength(1);
    // Twenty callers come back with the same refused token.
    const again = await Promise.all(
      Array.from({ length: 20 }, () => client.getToken({ rejectedToken: first.accessToken })),
    );
    expect(new Set(again.map((t) => t.accessToken))).toEqual(new Set(['synthetic-token-2']));
    expect(fake.tokenCalls()).toHaveLength(2);
    // A straggler that was refused with the OLD token gets the newer one from memory: no exchange.
    const late = await client.getToken({ rejectedToken: first.accessToken });
    expect(late.accessToken).toBe('synthetic-token-2');
    expect(fake.tokenCalls()).toHaveLength(2);
    // Only a refusal of the CURRENT token makes another exchange.
    const next = await client.getToken({ rejectedToken: 'synthetic-token-2' });
    expect(next.accessToken).toBe('synthetic-token-3');
    expect(fake.tokenCalls()).toHaveLength(3);
  });

  it('M3: one caller that gives up does not fail the others, and the exchange still ends', async () => {
    const fake = fakeAutodesk();
    let exchangeSignal: AbortSignal | null | undefined;
    const fetchSlow = slow(fake, 30);
    const client = makeSignIn(fake, {
      fetch: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        exchangeSignal = init?.signal;
        return fetchSlow(input, init);
      }) as typeof fetch,
    });
    const leaving = new AbortController();
    const first = client.getToken({ signal: leaving.signal });
    const others = Array.from({ length: 5 }, () => client.getToken());
    const patient = client.getToken({ signal: new AbortController().signal });
    setTimeout(() => leaving.abort(new Error('the caller left')), 5);
    await expect(first).rejects.toThrow('the caller left');
    const tokens = await Promise.all([...others, patient]);
    expect(new Set(tokens.map((t) => t.accessToken))).toEqual(new Set(['synthetic-token-1']));
    expect(fake.tokenCalls()).toHaveLength(1);
    // The request itself was never tied to the caller that left: only to the client's own timeout.
    expect(exchangeSignal?.aborted).toBe(false);
  });

  it('M3: when the ONLY caller gives up, the token still arrives and is kept for the next one', async () => {
    const fake = fakeAutodesk();
    const client = makeSignIn(fake, { fetch: slow(fake, 20) });
    const leaving = new AbortController();
    const first = client.getToken({ signal: leaving.signal });
    leaving.abort();
    await expect(first).rejects.toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await client.getToken()).accessToken).toBe('synthetic-token-1');
    expect(fake.tokenCalls()).toHaveLength(1);
  });

  it('M3: the exchange has its own timeout, with the code timeout', async () => {
    const fake = fakeAutodesk();
    const client = makeSignIn(fake, {
      timeoutMs: 20,
      fetch: ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as typeof fetch,
    });
    const results = await Promise.allSettled([client.getToken(), client.getToken()]);
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'timeout' } });
    }
  });

  it('leaves no timer running after an exchange', async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeAutodesk();
      await makeSignIn(fake).getToken();
      fake.respondOnce(
        () => true,
        () => new Response('{}', { status: 500 }),
      );
      const failing = makeSignIn(fake);
      await expect(failing.getToken()).rejects.toMatchObject({ code: 'server' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('review of P2-29: the exchange limit, the viewer token and the token answer', () => {
  it('L2: a process takes its share of the 10 exchanges a minute (half by default)', async () => {
    const fake = fakeAutodesk();
    const client = new AutodeskSignInClient({
      serviceAccount: syntheticAccount(),
      fetch: fake.fetch,
    });
    for (let n = 0; n < 5; n++) {
      await client.getToken();
      client.forgetTokens();
    }
    await expect(client.getToken()).rejects.toBeInstanceOf(RequestBudgetExceededError);
    expect(fake.tokenCalls()).toHaveLength(5);
  });

  it('L2: the connector factory gives the sign-in client the same share as the other classes', async () => {
    const fake = fakeAutodesk();
    const env = {
      AUTODESK_CLIENT_ID: 'SYNTHETICCLIENTID',
      AUTODESK_CLIENT_SECRET: 'SYNTHETIC-CLIENT-SECRET-DO-NOT-LOG',
      AUTODESK_SERVICE_ACCOUNT_ID: 'SYNTHETICSERVICEACCOUNT',
      AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'synthetic-key-id',
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: syntheticKeyPair().pem,
    };
    const connector = createAutodeskFormaConnector(env, {
      fetch: fake.fetch,
      budgetShare: 0.2,
      maxBudgetWaitMs: 0,
    });
    const refuseOnce = (): void =>
      fake.respondOnce(
        (c) => c.path === '/project/v1/hubs',
        () => new Response('', { status: 401 }),
      );
    // Two exchanges a minute at a fifth of ten: the first token, and one after a 401.
    refuseOnce();
    expect((await connector.health()).ok).toBe(true);
    expect(fake.tokenCalls()).toHaveLength(2);
    // A third one is refused before it is sent.
    refuseOnce();
    expect(await connector.health()).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(fake.tokenCalls()).toHaveLength(2);
  });

  it('L3: a browser token has at least 15 minutes left by default', async () => {
    let now = 1_800_000_000_000;
    const fake = fakeAutodesk();
    const client = makeSignIn(fake, { now: () => now });
    const first = await client.getViewerToken('service_account_one_file', VERSION_URN);
    now += 50 * 60_000;
    // 9 minutes left: enough for the worker's margin, not for a browser.
    const second = await client.getViewerToken('service_account_one_file', VERSION_URN);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(second.expiresAtMs - now).toBeGreaterThan(15 * 60_000);
    expect(fake.tokenCalls()).toHaveLength(2);
  });

  it('L3: tokens that live no longer than the margin are a fixed error, not an exchange on every call', async () => {
    let now = 1_800_000_000_000;
    const fake = fakeAutodesk({ tokenLifeSeconds: 600 });
    const client = makeSignIn(fake, { now: () => now });
    for (let n = 0; n < 10; n++) {
      await expect(
        client.getViewerToken('service_account_one_file', VERSION_URN),
      ).rejects.toMatchObject({ name: 'AutodeskRequestError', code: 'token_too_short' });
    }
    expect(fake.tokenCalls()).toHaveLength(1);
    // The same token is long enough for a caller that needs less.
    const short = await client.getViewerToken('service_account_one_file', VERSION_URN, {
      minValidMs: 60_000,
    });
    expect(short.accessToken).toBe('synthetic-token-1');
    expect(fake.tokenCalls()).toHaveLength(1);
    // Once it is gone, one more exchange is tried: Autodesk may give longer tokens by then.
    now += 11 * 60_000;
    await expect(
      client.getViewerToken('service_account_one_file', VERSION_URN),
    ).rejects.toMatchObject({ code: 'token_too_short' });
    expect(fake.tokenCalls()).toHaveLength(2);
  });

  it('reads at most a small token answer', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      () => true,
      () =>
        new Response(JSON.stringify({ access_token: 'x'.repeat(200_000), expires_in: 3599 }), {
          status: 200,
        }),
    );
    const error = await makeSignIn(fake)
      .getToken()
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'AutodeskRequestError', code: 'invalid_answer' });
    expect(inspect(error)).not.toContain('xxxx');
  });

  it('L1: the exchange follows no redirect', async () => {
    const fake = fakeAutodesk();
    fake.respondOnce(
      () => true,
      () => new Response('', { status: 307, headers: { location: 'https://elsewhere.invalid/t' } }),
    );
    await expect(makeSignIn(fake).getToken()).rejects.toMatchObject({ code: 'unreachable' });
    expect(fake.calls.map((c) => c.redirect)).toEqual(['error']);
    expect(fake.calls.some((c) => c.host === 'elsewhere.invalid')).toBe(false);
  });
});
