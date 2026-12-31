import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { type JWK, SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import {
  INVALID_TOKEN_DETAIL,
  OVERAGE_LOG_INTERVAL_MS,
} from '../src/common/auth/entra-jwt.guard.js';
import { createKeyResolver } from '../src/common/auth/key-resolver.js';
import { ConfigModule } from '../src/config/config.module.js';
import { ConfigError, DEV_ENTRA_DEFAULTS, loadConfig } from '../src/config/env.js';
import {
  API_CLIENT_ID,
  createTestApp,
  makeKeys,
  signToken,
  TENANT_ID,
  type TestApp,
  TEST_ENV,
  USER_OID,
  validClaims,
  WEB_CLIENT_ID,
} from './helpers/auth.js';

/**
 * Microsoft sign-in, server side (S0-08, docs/08 sections 1, 2 and 7), checked the way the deployed
 * API works: the keys come over HTTP from a JWKS endpoint, through the real `createKeyResolver`.
 * The endpoint is a server on this machine with keys made here. No tenant, no internet.
 */

const ROUTE = '/v1/test-auth/any';
const now = (): number => Math.floor(Date.now() / 1000);

/** A stand-in for the tenant's `/discovery/v2.0/keys`: the test decides which keys it publishes. */
class FakeJwks {
  published: JWK[] = [];
  hits = 0;
  private server!: Server;
  url!: URL;

  async start(): Promise<void> {
    this.server = createServer((_req, res) => {
      this.hits += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ keys: this.published }));
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = new URL(`http://127.0.0.1:${(this.server.address() as AddressInfo).port}/keys`);
  }

  stop(): Promise<void> {
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}

describe('keys from the JWKS endpoint: cache and key rollover', () => {
  const jwks = new FakeJwks();
  let t: TestApp;

  beforeAll(async () => {
    await jwks.start();
    // No cooldown, so the test can watch each refetch. The cooldown has its own test below.
    t = await createTestApp({
      withTestRoutes: true,
      resolver: createKeyResolver(jwks.url, { cooldownMs: 0 }),
    });
    jwks.published = [t.keys.publicJwk];
  });
  afterAll(async () => {
    await t.app.close();
    await jwks.stop();
  });

  it('fetches the keys once and serves the next requests from the cache', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await t.get(ROUTE, await t.token())).statusCode).toBe(200);
    }
    expect(jwks.hits).toBe(1);
  });

  it('accepts a token signed with a key published after the cache was filled (unknown kid: refetch)', async () => {
    const rolled = await makeKeys('rolled-key-2');
    const token = await signToken({ keys: rolled });
    jwks.published = [t.keys.publicJwk, rolled.publicJwk];
    const before = jwks.hits;
    expect((await t.get(ROUTE, token)).statusCode).toBe(200);
    expect(jwks.hits).toBe(before + 1);
    // Both keys are known now: no further request.
    expect((await t.get(ROUTE, token)).statusCode).toBe(200);
    expect((await t.get(ROUTE, await t.token())).statusCode).toBe(200);
    expect(jwks.hits).toBe(before + 1);
  });

  it('answers 401, not 503, for a kid the endpoint never publishes', async () => {
    const stranger = await makeKeys('never-published');
    const before = jwks.hits;
    expect((await t.get(ROUTE, await signToken({ keys: stranger }))).statusCode).toBe(401);
    expect(jwks.hits).toBe(before + 1);
  });

  it('stops accepting a key once a refetch no longer lists it', async () => {
    const next = await makeKeys('rolled-key-3');
    jwks.published = [next.publicJwk];
    // The new key is unknown, so this refetches and replaces the cached set.
    expect((await t.get(ROUTE, await signToken({ keys: next }))).statusCode).toBe(200);
    expect((await t.get(ROUTE, await t.token())).statusCode).toBe(401);
    jwks.published = [t.keys.publicJwk, next.publicJwk];
    expect((await t.get(ROUTE, await t.token())).statusCode).toBe(200);
  });

  it('does not accept a key with the right kid and another key (signature is checked)', async () => {
    const forged = await makeKeys(t.keys.kid);
    expect((await t.get(ROUTE, await signToken({ keys: forged }))).statusCode).toBe(401);
  });
});

describe('the refetch cooldown (default 30 s)', () => {
  const jwks = new FakeJwks();
  let t: TestApp;

  beforeAll(async () => {
    await jwks.start();
    t = await createTestApp({ withTestRoutes: true, resolver: createKeyResolver(jwks.url) });
    jwks.published = [t.keys.publicJwk];
  });
  afterAll(async () => {
    await t.app.close();
    await jwks.stop();
  });

  it('a flood of made-up kids causes no request to the endpoint', async () => {
    expect((await t.get(ROUTE, await t.token())).statusCode).toBe(200);
    expect(jwks.hits).toBe(1);
    for (let i = 0; i < 5; i += 1) {
      const stranger = await makeKeys(`made-up-${i}`);
      expect((await t.get(ROUTE, await signToken({ keys: stranger }))).statusCode).toBe(401);
    }
    expect(jwks.hits).toBe(1);
    // Real users are not affected meanwhile.
    expect((await t.get(ROUTE, await t.token())).statusCode).toBe(200);
  });
});

describe('token claims, checked with keys from the JWKS endpoint', () => {
  const jwks = new FakeJwks();
  let t: TestApp;

  beforeAll(async () => {
    await jwks.start();
    t = await createTestApp({ withTestRoutes: true, resolver: createKeyResolver(jwks.url) });
    jwks.published = [t.keys.publicJwk];
  });
  afterAll(async () => {
    await t.app.close();
    await jwks.stop();
  });

  const status = async (token: string): Promise<number> => (await t.get(ROUTE, token)).statusCode;
  const OTHER_TENANT = '00000000-0000-4000-8000-00000000abcd';

  it('accepts a v2 token for the API: aud as identifier URI or as the API client id', async () => {
    expect(await status(await t.token())).toBe(200);
    expect(await status(await t.token({ audience: API_CLIENT_ID }))).toBe(200);
  });

  it.each([
    ['another API', 'api://someone-else'],
    ['Microsoft Graph', '00000003-0000-0000-c000-000000000000'],
    // An ID token of the web app carries the web client id: it is not a token for the API.
    ['the web app itself (an ID token)', WEB_CLIENT_ID],
  ])('401 for the wrong audience: %s', async (_name, audience) => {
    expect(await status(await t.token({ audience }))).toBe(401);
  });

  it.each([
    ['an unrelated issuer', 'https://evil.example/v2.0'],
    ['another tenant', `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0`],
    ['the v1 issuer of our own tenant', `https://sts.windows.net/${TENANT_ID}/`],
    ['our tenant without /v2.0', `https://login.microsoftonline.com/${TENANT_ID}`],
    ['the multi-tenant "common" issuer', 'https://login.microsoftonline.com/common/v2.0'],
  ])('401 for the wrong issuer: %s', async (_name, issuer) => {
    expect(await status(await t.token({ issuer }))).toBe(401);
  });

  it('401 for the wrong tenant: tid of another tenant under our issuer and signature', async () => {
    expect(await status(await t.token({ claims: { tid: OTHER_TENANT } }))).toBe(401);
    expect(await status(await t.token({ claims: { tid: undefined } }))).toBe(401);
  });

  it('401 for an expired token, with 30 s allowed for clock difference', async () => {
    expect(await status(await t.token({ expiresIn: now() - 3600 }))).toBe(401);
    expect(await status(await t.token({ expiresIn: now() - 90 }))).toBe(401);
    expect(await status(await t.token({ expiresIn: now() - 5 }))).toBe(200);
  });

  it('401 for a token that is not valid yet, with 30 s allowed for clock difference', async () => {
    expect(await status(await t.token({ notBefore: now() + 3600 }))).toBe(401);
    expect(await status(await t.token({ notBefore: now() + 90 }))).toBe(401);
    expect(await status(await t.token({ notBefore: now() + 5 }))).toBe(200);
  });

  it('401 for a correctly signed token without exp', async () => {
    const token = await new SignJWT({ ...validClaims() })
      .setProtectedHeader({ alg: 'RS256', kid: t.keys.kid })
      .setIssuer(t.config.auth.issuer)
      .setAudience('api://nexus-api')
      .setIssuedAt()
      .sign(t.keys.privateKey);
    expect(await status(token)).toBe(401);
  });

  it('401 for alg "none" (no signature)', async () => {
    const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    const claims = {
      iss: t.config.auth.issuer,
      aud: 'api://nexus-api',
      tid: TENANT_ID,
      oid: USER_OID,
      azp: WEB_CLIENT_ID,
      scp: 'access_as_user',
      exp: now() + 3600,
    };
    for (const alg of ['none', 'None', 'NONE']) {
      const header = b64({ alg, typ: 'JWT', kid: t.keys.kid });
      expect(await status(`${header}.${b64(claims)}.`)).toBe(401);
    }
  });

  it('401 for HS256 signed with the published public key as the secret (algorithm confusion)', async () => {
    const asJson = new TextEncoder().encode(JSON.stringify(t.keys.publicJwk));
    const asModulus = Buffer.from(String(t.keys.publicJwk.n), 'base64url');
    for (const secret of [asJson, asModulus]) {
      for (const alg of ['HS256', 'HS384', 'HS512']) {
        const token = await signToken({ keys: t.keys, alg, signWith: secret });
        expect(await status(token)).toBe(401);
      }
    }
  });

  it('403 for a valid token of this tenant that is not a user token of the Nexus web app', async () => {
    // An app-only token (client credentials): roles, no scp.
    const appOnly = await t.token({
      claims: { scp: undefined, roles: ['Reporting.Read'], idtyp: 'app' },
    });
    expect(await status(appOnly)).toBe(403);
    // Another app of the tenant that obtained the scope.
    const otherApp = await t.token({
      claims: { azp: '00000000-0000-4000-8000-00000000beef' },
    });
    expect(await status(otherApp)).toBe(403);
    // A v1-shaped token names the client in `appid`, not `azp`.
    const v1Shape = await t.token({ claims: { azp: undefined, appid: WEB_CLIENT_ID, ver: '1.0' } });
    expect(await status(v1Shape)).toBe(403);
  });

  it('every 401 for a token that was sent has the same body: the cause is never told', async () => {
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const forged = await signToken({ keys: await makeKeys(t.keys.kid) });
    const cases: Record<string, string> = {
      audience: await t.token({ audience: 'api://someone-else' }),
      issuer: await t.token({ issuer: 'https://evil.example/v2.0' }),
      expired: await t.token({ expiresIn: now() - 3600 }),
      signature: forged,
      'unknown kid': await t.token({ kid: 'made-up' }),
      'not a JWT': 'not-a-jwt',
      'tid of another tenant': await t.token({ claims: { tid: OTHER_TENANT } }),
      'no tid': await t.token({ claims: { tid: undefined } }),
      'no oid': await t.token({ claims: { oid: undefined } }),
      'oid not a GUID': await t.token({ claims: { oid: 'someone' } }),
      'groups as text': await t.token({ claims: { groups: 'not-an-array' } }),
      'groups with a number': await t.token({ claims: { groups: [1] } }),
    };
    for (const [name, token] of Object.entries(cases)) {
      debug.mockClear();
      const res = await t.get(ROUTE, token);
      expect(res.statusCode, name).toBe(401);
      expect(res.headers['www-authenticate'], name).toBe('Bearer');
      const { correlationId, ...body } = res.json<Record<string, unknown>>();
      expect(correlationId, name).toEqual(expect.any(String));
      expect(body, name).toEqual({
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail: INVALID_TOKEN_DETAIL,
      });
      // The cause is in the debug log, without the token.
      const lines = debug.mock.calls.map((c) => String(c[0]));
      expect(
        lines.some((l) => l.startsWith('Token rejected: ')),
        name,
      ).toBe(true);
      expect(lines.join('\n'), name).not.toContain(token);
    }
    debug.mockRestore();
    // Only "no token at all" says so: there is nothing to hide.
    const none = await t.get(ROUTE);
    expect(none.statusCode).toBe(401);
    expect(none.json<{ detail: string }>().detail).toBe('Missing bearer token.');
  });
});

describe('group overage (ADR 0008): refused, logged, never resolved through Microsoft Graph', () => {
  const jwks = new FakeJwks();
  let t: TestApp;

  beforeAll(async () => {
    await jwks.start();
    t = await createTestApp({ withTestRoutes: true, resolver: createKeyResolver(jwks.url) });
    jwks.published = [t.keys.publicJwk];
  });
  afterAll(async () => {
    await t.app.close();
    await jwks.stop();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const OID = 'aaaaaaaa-0000-4000-8000-0000000000f1';
  let caseNumber = 0;
  const GRAPH = 'https://graph.microsoft.com/v1.0/users/x/getMemberObjects';

  it.each([
    [
      '_claim_names with a Graph endpoint',
      { _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: GRAPH } } },
    ],
    [
      '_claim_names next to a groups claim',
      { _claim_names: { groups: 'src1' }, groups: ['bbbbbbbb-0000-4000-8000-00000000000a'] },
    ],
    ['hasgroups: true', { hasgroups: true }],
    ['hasgroups: "true"', { hasgroups: 'true' }],
    ['hasgroups: 1', { hasgroups: 1 }],
    ['hasgroups: "1"', { hasgroups: '1' }],
    ['hasgroups: "yes"', { hasgroups: 'yes' }],
    ['hasgroups: null', { hasgroups: null }],
    ['hasgroups: "false" (text, not the boolean)', { hasgroups: 'false' }],
  ])('403 for %s', async (_name, claims) => {
    caseNumber += 1;
    const OID = `aaaaaaaa-0000-4000-8000-0000000001${String(caseNumber).padStart(2, '0')}`;
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      fetched.push(input instanceof Request ? input.url : String(input));
      return realFetch(input, init);
    });
    const upsert = vi.spyOn(t.directory, 'upsertUser');
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const token = await t.token({ claims: { oid: OID, ...claims } });
    const res = await t.get(ROUTE, token);

    expect(res.statusCode).toBe(403);
    expect(String(res.headers['content-type'])).toContain('application/problem+json');
    // No call anywhere but the JWKS endpoint, and no user row for a refused token.
    expect(fetched.filter((u) => u !== jwks.url.href)).toEqual([]);
    expect(upsert).not.toHaveBeenCalled();
    // Logged for an admin with the user's object id, never with the token.
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('Group overage') && l.includes(OID))).toBe(true);
    expect(lines.join('\n')).not.toContain(token);
    expect(lines.join('\n')).not.toContain(token.split('.')[2]);
  });

  it('a token with its groups listed is accepted, also when hasgroups is absent or false', async () => {
    const group = 'bbbbbbbb-0000-4000-8000-0000000000f2';
    t.directory.assignGroupRole(group, 'viewer');
    for (const extra of [{}, { hasgroups: false }]) {
      const token = await t.token({ claims: { oid: OID, groups: [group], ...extra } });
      expect((await t.get('/v1/test-auth/asset', token)).statusCode).toBe(200);
    }
  });

  it('writes the warning once per user in 5 minutes, however often the token is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const overageLines = (): number =>
        warn.mock.calls.filter((c) => String(c[0]).includes('Group overage')).length;
      const first = 'aaaaaaaa-0000-4000-8000-0000000002a1';
      const second = 'aaaaaaaa-0000-4000-8000-0000000002a2';
      const send = async (oid: string): Promise<number> =>
        (await t.get(ROUTE, await t.token({ claims: { oid, hasgroups: true } }))).statusCode;

      for (let i = 0; i < 5; i += 1) expect(await send(first)).toBe(403);
      expect(overageLines()).toBe(1);
      // The same user in other letter case is the same user.
      expect(await send(first.toUpperCase())).toBe(403);
      expect(overageLines()).toBe(1);
      // Another user has their own line.
      expect(await send(second)).toBe(403);
      expect(overageLines()).toBe(2);
      // After the interval the first user is logged again.
      vi.setSystemTime(Date.now() + OVERAGE_LOG_INTERVAL_MS + 1000);
      expect(await send(first)).toBe(403);
      expect(overageLines()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a token with no groups at all signs in as a viewer (ADR 0024): reads, but no admin route', async () => {
    const token = await t.token({ claims: { oid: 'aaaaaaaa-0000-4000-8000-0000000000f3' } });
    expect((await t.get(ROUTE, token)).statusCode).toBe(200);
    expect((await t.get('/v1/test-auth/asset', token)).statusCode).toBe(200);
    expect((await t.get('/v1/test-auth/admin', token)).statusCode).toBe(403);
  });

  it('without the default role, a token with no groups has no role: 200 on /me routes, 403 on permissions', async () => {
    t.directory.setDefaultRole(null);
    try {
      const token = await t.token({ claims: { oid: 'aaaaaaaa-0000-4000-8000-0000000000f4' } });
      expect((await t.get(ROUTE, token)).statusCode).toBe(200);
      expect((await t.get('/v1/test-auth/asset', token)).statusCode).toBe(403);
    } finally {
      t.directory.useOpenVisibility();
    }
  });
});

describe('order of the checks after the signature: oid, per-user limit, then overage', () => {
  const jwks = new FakeJwks();
  let t: TestApp;

  beforeAll(async () => {
    await jwks.start();
    t = await createTestApp({
      withTestRoutes: true,
      resolver: createKeyResolver(jwks.url),
      env: { RATE_LIMIT_USER_PER_MINUTE: '3' },
    });
    jwks.published = [t.keys.publicJwk];
  });
  afterAll(async () => {
    await t.app.close();
    await jwks.stop();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a user who repeats an overage token is stopped by the limit (429) and logged once', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const oid = 'aaaaaaaa-0000-4000-8000-0000000003b1';
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const token = await t.token({ claims: { oid, hasgroups: true } });
      statuses.push((await t.get(ROUTE, token)).statusCode);
    }
    expect(statuses).toEqual([403, 403, 403, 429, 429, 429]);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('Group overage'))).toHaveLength(1);
  });

  it('a token without a valid oid is 401 before the limit and before the overage check', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 6; i += 1) {
      const token = await t.token({ claims: { oid: 'not-a-guid', hasgroups: true } });
      expect((await t.get(ROUTE, token)).statusCode).toBe(401);
    }
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('Group overage'))).toHaveLength(0);
  });
});

describe('local sign-in (AUTH_MODE=dev) cannot start when APP_ENV is dev or prod', () => {
  /** A complete, valid environment of a deployed API. Only AUTH_MODE is added by the tests. */
  const deployed = (appEnv: 'dev' | 'prod'): Record<string, string> => ({
    ...TEST_ENV,
    APP_ENV: appEnv,
    TRUST_PROXY: '1',
    CORS_ALLOWED_ORIGINS: 'https://nexus.example',
    DATABASE_URL: 'postgres://nexus_api@127.0.0.1:5432/nexus_unit_tests?sslmode=require',
  });
  const without = (env: Record<string, string>, name: string): Record<string, string> => {
    const copy = { ...env };
    delete copy[name];
    return copy;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['dev', 'prod'] as const)(
    'APP_ENV=%s: the same environment starts with Entra and is refused with AUTH_MODE=dev',
    (appEnv) => {
      expect(loadConfig(deployed(appEnv)).auth.mode).toBe('entra');
      expect(loadConfig(without(deployed(appEnv), 'AUTH_MODE')).auth.mode).toBe('entra');
      let message = '';
      try {
        loadConfig({ ...deployed(appEnv), AUTH_MODE: 'dev' });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        message = (error as Error).message;
      }
      // AUTH_MODE is the one and only problem of this environment.
      expect(message.split('\n').slice(1)).toEqual([
        '  AUTH_MODE: AUTH_MODE=dev is allowed only when APP_ENV=local (docs/04)',
      ]);
    },
  );

  it.each(['dev', 'prod'] as const)(
    'APP_ENV=%s: other spellings are a startup error too, never a silent fallback',
    (appEnv) => {
      for (const mode of ['DEV', 'Dev', ' dev', 'dev ', 'development', 'local', 'none', 'off']) {
        expect(() => loadConfig({ ...deployed(appEnv), AUTH_MODE: mode })).toThrow(/AUTH_MODE/);
      }
    },
  );

  it.each(['dev', 'prod'] as const)(
    'APP_ENV=%s: the application itself does not start (ConfigModule reads the environment)',
    async (appEnv) => {
      for (const [name, value] of Object.entries({ ...deployed(appEnv), AUTH_MODE: 'dev' })) {
        vi.stubEnv(name, value);
      }
      await expect(Test.createTestingModule({ imports: [ConfigModule] }).compile()).rejects.toThrow(
        /AUTH_MODE=dev is allowed only when APP_ENV=local/,
      );
      // main.ts reads the config before anything else, so the dev module is never loaded.
      expect(() => loadConfig(process.env)).toThrow(ConfigError);
    },
  );

  it.each(['dev', 'prod'] as const)(
    'APP_ENV=%s: a deployed configuration gets the Entra-only application, with no dev module',
    async (appEnv) => {
      const importer = vi.fn();
      const module = await createAppModule(loadConfig(deployed(appEnv)), importer);
      expect(importer).not.toHaveBeenCalled();
      expect(module).not.toHaveProperty('imports');
    },
  );

  it.each(['dev', 'prod'] as const)(
    'APP_ENV=%s: the placeholder ids of local sign-in are refused',
    (appEnv) => {
      for (const name of [
        'ENTRA_TENANT_ID',
        'ENTRA_API_CLIENT_ID',
        'ENTRA_WEB_CLIENT_ID',
      ] as const) {
        expect(() =>
          loadConfig({ ...deployed(appEnv), [name]: DEV_ENTRA_DEFAULTS[name].toUpperCase() }),
        ).toThrow(new RegExp(`${name}: is a placeholder id`));
        expect(() =>
          loadConfig({ ...deployed(appEnv), [name]: '00000000-0000-0000-0000-000000000000' }),
        ).toThrow(new RegExp(`${name}: is a placeholder id`));
      }
    },
  );

  it.each(['dev', 'prod'] as const)(
    'APP_ENV=%s: the tenant id, the API client id and the web client id must be three different ids',
    (appEnv) => {
      const env = deployed(appEnv);
      const pairs = [
        ['ENTRA_API_CLIENT_ID', 'ENTRA_TENANT_ID'],
        ['ENTRA_WEB_CLIENT_ID', 'ENTRA_TENANT_ID'],
        ['ENTRA_WEB_CLIENT_ID', 'ENTRA_API_CLIENT_ID'],
      ] as const;
      for (const [copy, from] of pairs) {
        // Also when only the letter case differs.
        for (const value of [env[from] as string, (env[from] as string).toUpperCase()]) {
          expect(() => loadConfig({ ...env, [copy]: value })).toThrow(
            new RegExp(`${copy}: must differ from ${from}`),
          );
        }
      }
      expect(loadConfig(env).auth.webClientId).toBe(WEB_CLIENT_ID);
    },
  );

  it('APP_ENV=local does not apply the two rules (tests and local Entra trials use any ids)', () => {
    const same = TEST_ENV.ENTRA_API_CLIENT_ID;
    expect(loadConfig({ ...TEST_ENV, ENTRA_WEB_CLIENT_ID: same }).auth.webClientId).toBe(same);
  });

  it('APP_ENV=local still accepts them (that is what local sign-in uses)', () => {
    const config = loadConfig({
      APP_ENV: 'local',
      AUTH_MODE: 'dev',
      DATABASE_URL: 'postgres://nexus_api@127.0.0.1:5432/nexus_unit_tests',
    });
    expect(config.auth.tenantId).toBe(DEV_ENTRA_DEFAULTS.ENTRA_TENANT_ID);
  });
});
