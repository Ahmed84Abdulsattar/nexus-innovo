import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import { AUTODESK_SHAPED_RATE_LIMITED } from '@nexus/connectors-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_EXCHANGE_BUDGET_SHARE,
  apiExchangeBudgetShare,
  createModelHost,
  DEFAULT_VIEWER_TOKEN_CHOICE,
  ModelHostUnavailableError,
  type ModelHost,
} from '../src/modules/bim/autodesk/model-host.js';
import {
  fakeAutodesk,
  fakeModelHost,
  SYNTHETIC_CLIENT_SECRET,
  SYNTHETIC_TOKEN,
  syntheticAutodeskEnv,
  syntheticPrivateKey,
} from './helpers/fake-model-host.js';
import { MAX_REPLICAS_WITHOUT_SHARED_COUNT } from '../src/modules/bim/autodesk/viewer-token-choices.js';

/**
 * P2-38: the model host, against a fake Autodesk. What Nexus asks for, how often, and what leaves this folder when
 * Autodesk fails. The fake proves what is asked, not what Autodesk allows: that is proved on real Autodesk
 * (P2-41a, P2-41b).
 */

const VERSION = 'urn:adsk.wipprod:fs.file:vf.synthetic-model?version=3';
const MINUTE = 60_000;

/** Everything a log line or an error report could show of a value. */
function everyTextOf(value: unknown): string {
  const parts = [inspect(value, { depth: 12, showHidden: true, getters: true })];
  try {
    parts.push(JSON.stringify(value) ?? '');
  } catch {
    // not JSON: nothing to show
  }
  if (value instanceof Error) parts.push(String(value), value.message, value.stack ?? '');
  return parts.join('\n');
}

function expectNoSecret(text: string): void {
  expect(text).not.toContain(SYNTHETIC_CLIENT_SECRET);
  expect(text).not.toContain(SYNTHETIC_TOKEN);
  expect(text).not.toContain('PRIVATE KEY');
  for (const line of syntheticPrivateKey()
    .split('\n')
    .filter((l) => l.length > 40)) {
    expect(text).not.toContain(line);
  }
}

async function reasonOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    expect(error).toBeInstanceOf(ModelHostUnavailableError);
    expectNoSecret(everyTextOf(error));
    return (error as ModelHostUnavailableError).reason;
  }
  throw new Error('The call gave a token.');
}

afterEach(() => vi.restoreAllMocks());

describe('the model host: the viewer token of a model version (P2-38)', () => {
  it('asks Autodesk for a read-only viewer token and gives it with its life', async () => {
    const autodesk = fakeAutodesk();
    const now = 1_800_000_000_000;
    const host = fakeModelHost(autodesk, {}, () => now);
    expect(host.configured).toBe(true);
    const token = await host.viewerToken(VERSION, 5000);
    // The fixture's token lives 3599 s.
    expect(token).toEqual({
      token: SYNTHETIC_TOKEN,
      expiresAtMs: now + 3_599_000,
      remainingMs: 3_599_000,
    });
    expect(autodesk.calls).toHaveLength(1);
    const call = autodesk.calls[0]!;
    expect(call.method).toBe('POST');
    // The default choice: the viewer scope alone. Never a scope that can write or start a conversion.
    expect(DEFAULT_VIEWER_TOKEN_CHOICE).toBe('service_account_viewables');
    expect(call.form['scope']).toBe('viewables:read');
    expect(call.form['scope']).not.toMatch(/write|create|delete|code:|bucket/);
    // Nothing of the caller is in the address.
    expect(call.url).not.toContain('?');
  });

  it('a one-file choice asks for the one file version, and for nothing else', async () => {
    const autodesk = fakeAutodesk();
    const host = fakeModelHost(autodesk, { viewerTokenChoice: 'service_account_one_file' });
    await host.viewerToken(VERSION, 5000);
    expect(autodesk.calls[0]!.form['scope']).toBe(`data:read:${VERSION}`);
  });

  it('100 viewers at once make one call to Autodesk, and later viewers none', async () => {
    const autodesk = fakeAutodesk();
    autodesk.delayMs = 30;
    const host = fakeModelHost(autodesk);
    const tokens = await Promise.all(
      Array.from({ length: 100 }, () => host.viewerToken(VERSION, 5000)),
    );
    expect(new Set(tokens.map((t) => t.token))).toEqual(new Set([SYNTHETIC_TOKEN]));
    expect(autodesk.calls).toHaveLength(1);
    // Other versions too: the viewer scope is one token for every model.
    for (let i = 0; i < 20; i++) await host.viewerToken(`${VERSION}${i}`, 5000);
    expect(autodesk.calls).toHaveLength(1);
  });

  it('never gives a token with less than 15 minutes left: it asks for a new one', async () => {
    const autodesk = fakeAutodesk();
    let now = 1_800_000_000_000;
    const host = fakeModelHost(autodesk, {}, () => now);
    const first = await host.viewerToken(VERSION, 5000);
    // 44 minutes on: 15 minutes and 59 seconds are left. Still handed out.
    now += 44 * MINUTE;
    const second = await host.viewerToken(VERSION, 5000);
    expect(second.expiresAtMs).toBe(first.expiresAtMs);
    expect(second.remainingMs).toBe(15 * MINUTE + 59_000);
    expect(autodesk.calls).toHaveLength(1);
    // One more minute: 14 minutes and 59 seconds. A new token.
    now += MINUTE;
    const third = await host.viewerToken(VERSION, 5000);
    expect(autodesk.calls).toHaveLength(2);
    expect(third.remainingMs).toBe(3_599_000);
    expect(third.remainingMs).toBeGreaterThanOrEqual(15 * MINUTE);
  });

  it('a token Autodesk gives with less than 15 minutes of life is not handed out', async () => {
    const autodesk = fakeAutodesk();
    autodesk.answer = () => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: { access_token: SYNTHETIC_TOKEN, token_type: 'Bearer', expires_in: 600 },
    });
    const host = fakeModelHost(autodesk);
    expect(await reasonOf(host.viewerToken(VERSION, 5000))).toBe('token_too_short');
  });

  it('gives up after the timeout, and the token that comes later serves the next viewer', async () => {
    const autodesk = fakeAutodesk();
    autodesk.delayMs = 250;
    const host = fakeModelHost(autodesk);
    const started = Date.now();
    expect(await reasonOf(host.viewerToken(VERSION, 50))).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(240);
    // The exchange was not thrown away: it ends, and its token is there.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await host.viewerToken(VERSION, 50)).token).toBe(SYNTHETIC_TOKEN);
    expect(autodesk.calls).toHaveLength(1);
  });

  it.each([
    ['a 500', () => ({ status: 500, headers: {}, body: { secret: SYNTHETIC_TOKEN } }), 'server'],
    ['a 429', () => AUTODESK_SHAPED_RATE_LIMITED, 'rate_limited'],
    ['a 401', () => ({ status: 401, headers: {}, body: {} }), 'auth'],
    ['a 403', () => ({ status: 403, headers: {}, body: {} }), 'forbidden'],
    ['no network', () => 'network_error' as const, 'unreachable'],
    [
      'an answer that is not a token',
      () => ({ status: 200, headers: {}, body: {} }),
      'invalid_answer',
    ],
  ])(
    '%s from Autodesk is a fixed reason, with nothing of the answer',
    async (_name, answer, reason) => {
      const autodesk = fakeAutodesk();
      autodesk.answer = answer;
      const host = fakeModelHost(autodesk);
      expect(await reasonOf(host.viewerToken(VERSION, 5000))).toBe(reason);
    },
  );

  it('one-file tokens are held to the API half of the exchange limit: the sixth new version waits its turn', async () => {
    const autodesk = fakeAutodesk();
    const host = fakeModelHost(autodesk, { viewerTokenChoice: 'service_account_one_file' });
    const reasons: string[] = [];
    for (let i = 0; i < 8; i++) {
      try {
        await host.viewerToken(`${VERSION}${i}`, 5000);
      } catch (error) {
        reasons.push((error as ModelHostUnavailableError).reason);
      }
    }
    // Autodesk allows 10 exchanges a minute for the application; the API takes half.
    expect(autodesk.calls).toHaveLength(5);
    expect(reasons).toEqual(['budget', 'budget', 'budget']);
    // A version that already has its token is still served.
    expect((await host.viewerToken(`${VERSION}0`, 5000)).token).toBe(SYNTHETIC_TOKEN);
  });

  it('the API share is divided by API_MAX_REPLICAS, so N replicas together keep to it (Q780)', () => {
    expect(API_EXCHANGE_BUDGET_SHARE).toBe(0.5);
    // Autodesk's 10 exchanges a minute for the application: the start-up refusal of config/env.ts (Q780) allows a
    // one-file choice on at most this many replicas, each with at least 1 a minute.
    expect(MAX_REPLICAS_WITHOUT_SHARED_COUNT).toBe(Math.floor(10 * API_EXCHANGE_BUDGET_SHARE));
    expect(apiExchangeBudgetShare(undefined)).toBe(0.5);
    expect(apiExchangeBudgetShare(1)).toBe(0.5);
    expect(apiExchangeBudgetShare(2)).toBe(0.25);
    expect(apiExchangeBudgetShare(5)).toBe(0.1);
    expect(apiExchangeBudgetShare(10)).toBeCloseTo(0.05, 12);
    for (const replicas of [1, 2, 3, 4, 5, 7, 10, 100]) {
      // The replicas' shares together are the API's share, never more.
      expect(apiExchangeBudgetShare(replicas) * replicas).toBeLessThanOrEqual(
        API_EXCHANGE_BUDGET_SHARE + 1e-12,
      );
    }
    // Not a usable count (config/env.ts refuses these at start): as one replica, never a share above the API's.
    for (const bad of [0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(apiExchangeBudgetShare(bad)).toBe(0.5);
    }
  });

  it.each([
    // 10 a minute for the application, the API's half divided by the replicas: floor(10 x 0.5 / N).
    [2, 2],
    [5, 1],
  ])(
    'with API_MAX_REPLICAS=%i one replica makes at most %i new one-file exchanges a minute (Q780)',
    async (maxReplicas, perReplica) => {
      const autodesk = fakeAutodesk();
      const host = fakeModelHost(autodesk, {
        viewerTokenChoice: 'service_account_one_file',
        maxReplicas,
      });
      const reasons: string[] = [];
      for (let i = 0; i < 6; i++) {
        try {
          await host.viewerToken(`${VERSION}${i}`, 5000);
        } catch (error) {
          reasons.push((error as ModelHostUnavailableError).reason);
        }
      }
      expect(autodesk.calls).toHaveLength(perReplica);
      expect(reasons).toEqual(Array.from({ length: 6 - perReplica }, () => 'budget'));
      // N replicas together: never more than the API's half of the application's 10 a minute.
      expect(perReplica * maxReplicas).toBeLessThanOrEqual(5);
    },
  );

  it('a version id that cannot be a one-file scope is refused before anything is asked', async () => {
    const autodesk = fakeAutodesk();
    const host = fakeModelHost(autodesk, { viewerTokenChoice: 'service_account_one_file' });
    expect(await reasonOf(host.viewerToken('urn:x data:write', 5000))).toBe('scope');
    expect(autodesk.calls).toHaveLength(0);
  });
});

describe('the model host when Autodesk is not configured (P2-38)', () => {
  const lines: string[] = [];
  const quiet = (): void => {
    lines.length = 0;
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
        lines.push(String(message));
      });
    }
  };
  const unconfigured = async (host: ModelHost): Promise<void> => {
    expect(host.configured).toBe(false);
    expect(await reasonOf(host.viewerToken(VERSION, 5000))).toBe('not_configured');
  };

  it('with no variable set it is made without an error, and every call is "not configured"', async () => {
    quiet();
    const autodesk = fakeAutodesk();
    await unconfigured(
      createModelHost({ env: {}, viewerTokenChoice: undefined }, { fetch: autodesk.fetch }),
    );
    expect(autodesk.calls).toHaveLength(0);
    expect(lines.join('\n')).toContain('AUTODESK_CLIENT_ID is not set');
  });

  it('with one variable missing, or a key that is no key, it is the same, and no value is logged', async () => {
    quiet();
    const missing: Record<string, string | undefined> = syntheticAutodeskEnv();
    delete missing['AUTODESK_CLIENT_SECRET'];
    await unconfigured(createModelHost({ env: missing, viewerTokenChoice: undefined }));
    await unconfigured(
      createModelHost({
        env: { ...syntheticAutodeskEnv(), AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: 'not a key' },
        viewerTokenChoice: undefined,
      }),
    );
    const logged = lines.join('\n');
    expect(logged).toContain('AUTODESK_CLIENT_SECRET is not set');
    expect(logged).toContain('AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY');
    expect(logged).not.toContain('not a key');
    expectNoSecret(logged);
  });

  it('nothing set: a plain line in local development, an error line anywhere else (Q711)', () => {
    const levels: string[] = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation(() => {
        levels.push(level);
      });
    }
    createModelHost({ env: {}, viewerTokenChoice: undefined, appEnv: 'local' });
    expect(levels).toEqual(['log']);
    for (const appEnv of ['dev', 'prod'] as const) {
      levels.length = 0;
      createModelHost({ env: {}, viewerTokenChoice: undefined, appEnv });
      expect(levels, appEnv).toEqual(['error']);
    }
  });

  it('a viewer token choice that is not on the list is not guessed', async () => {
    quiet();
    await unconfigured(fakeModelHost(fakeAutodesk(), { viewerTokenChoice: 'data:write' }));
    expect(lines.join('\n')).toContain('AUTODESK_VIEWER_TOKEN_CHOICE');
    expect(lines.join('\n')).not.toContain('data:write');
  });

  it('a blank choice is the default choice', async () => {
    const autodesk = fakeAutodesk();
    const host = fakeModelHost(autodesk, { viewerTokenChoice: '  ' });
    await host.viewerToken(VERSION, 5000);
    expect(autodesk.calls[0]!.form['scope']).toBe('viewables:read');
  });
});
