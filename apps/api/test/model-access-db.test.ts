import { readFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { AUTODESK_SHAPED_RATE_LIMITED } from '@nexus/connectors-core/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  MODEL_ACCESS_MAX_PER_USER_PER_MINUTE,
  modelAccessApsSchema,
  modelAccessSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnconfiguredModelHost, type ModelHost } from '../src/modules/bim/autodesk/model-host.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import {
  fakeAutodesk,
  fakeModelHost,
  SYNTHETIC_CLIENT_SECRET,
  SYNTHETIC_TOKEN,
  syntheticPrivateKey,
  type FakeAutodesk,
} from './helpers/fake-model-host.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';
import {
  addBuilding,
  addModel,
  addProject,
  addVersion,
  setSiteLayoutFlag,
} from './helpers/site-layout-fixture.js';

/**
 * P2-38: POST /v1/projects/{projectId}/models/{modelId}/access on PostgreSQL, against a fake Autodesk.
 * Who gets a token and for which model, what every refusal looks like, the per-user limit, and that the token and
 * the Autodesk secrets are in no log line and no kept answer.
 *
 * The limit is 30 calls a minute per user, in memory, for the whole file, and every call of a signed-in user with
 * `project.read` counts (also one that ends as a 404). So each user stays far below 30 until the last group, which
 * is about the limit and uses the count up.
 */
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
/** The fixture's `provider_ref` (helpers/site-layout-fixture.ts). */
const URN = 'dXJuOnRlc3Q';
const REGION = 'EMEA';

type Res = Awaited<ReturnType<DbApp['post']>>;
const problem = (res: { body: string }): Record<string, unknown> => {
  const body = JSON.parse(res.body) as Record<string, unknown>;
  delete body['correlationId'];
  return body;
};

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'POST /v1/projects/{projectId}/models/{modelId}/access (P2-38)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let autodesk: FakeAutodesk;
    /** The model host the app uses. Each test gets a new one, so a hanging exchange of one test ends with it. */
    let current: ModelHost;
    const host: ModelHost = {
      get configured() {
        return current.configured;
      },
      viewerToken: (sourceVersionId, timeoutMs) => current.viewerToken(sourceVersionId, timeoutMs),
    };

    // Project A: granted to the project manager. Project B: granted to nobody with a limited role.
    let A: string;
    let B: string;
    let RETIRED: string;
    let alphaModel: string; // a current version (version 2; version 1 was superseded)
    let alphaV2: string;
    let syncingModel: string; // its only version is still syncing
    let failedModel: string; // its only version failed
    let retiredModel: string; // retired, with a version that was current
    let bModel: string; // a model of project B, with a current version
    let retiredProjectModel: string;

    const url = (project: string, model: string): string =>
      `/v1/projects/${project}/models/${model}/access`;

    /** Every request any test of this file made the API send to the fake Autodesk (P2-40 part 2). */
    const sentToAutodesk: FakeAutodesk['calls'] = [];

    /** Everything the process wrote while a test ran: the Nest logger and the two streams. */
    const written: string[] = [];
    const expectNoSecretWritten = (): void => {
      const text = written.join('\n');
      expect(text).not.toContain(SYNTHETIC_TOKEN);
      expect(text).not.toContain(SYNTHETIC_CLIENT_SECRET);
      expect(text).not.toContain('PRIVATE KEY');
      for (const line of syntheticPrivateKey()
        .split('\n')
        .filter((l) => l.length > 40)) {
        expect(text).not.toContain(line);
      }
    };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await setSiteLayoutFlag(admin, true);

      A = await addProject(admin, 'P2-38 project A');
      B = await addProject(admin, 'P2-38 project B');
      RETIRED = await addProject(admin, 'P2-38 retired project');
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)`,
        [A, PM_GROUP],
      );

      alphaModel = await addModel(admin, A, {
        name: 'Alpha model',
        buildingId: await addBuilding(admin, A, 'Alpha'),
      });
      await addVersion(admin, A, alphaModel, {
        versionNo: 1,
        status: 'superseded',
        readyAt: '2027-01-10T05:00:00.000Z',
      });
      alphaV2 = await addVersion(admin, A, alphaModel, { versionNo: 2 });

      syncingModel = await addModel(admin, A, { name: 'Syncing model', kind: 'site' });
      await addVersion(admin, A, syncingModel, { versionNo: 1, status: 'syncing' });
      failedModel = await addModel(admin, A, {
        name: 'Failed model',
        buildingId: await addBuilding(admin, A, 'Bravo'),
      });
      await addVersion(admin, A, failedModel, { versionNo: 1, status: 'failed' });
      retiredModel = await addModel(admin, A, {
        name: 'Retired model',
        buildingId: await addBuilding(admin, A, 'Delta'),
      });
      await addVersion(admin, A, retiredModel, { versionNo: 1 });
      await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [retiredModel]);

      bModel = await addModel(admin, B, { name: 'B model', kind: 'site' });
      await addVersion(admin, B, bModel, { versionNo: 1 });

      retiredProjectModel = await addModel(admin, RETIRED, { name: 'Old model', kind: 'site' });
      await addVersion(admin, RETIRED, retiredProjectModel, { versionNo: 1 });
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [RETIRED]);

      current = new UnconfiguredModelHost();
      t = await createDbApp(
        testDb.adminUrl,
        { RATE_LIMIT_USER_PER_MINUTE: '100000', RATE_LIMIT_IP_PER_MINUTE: '100000' },
        { modelHost: host },
      );
    }, 180_000);

    beforeEach(() => {
      autodesk = fakeAutodesk();
      current = fakeModelHost(autodesk);
      written.length = 0;
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        vi.spyOn(Logger.prototype, level).mockImplementation((...parts: unknown[]) => {
          written.push(parts.map(String).join(' '));
        });
      }
      for (const stream of [process.stdout, process.stderr]) {
        const write = stream.write.bind(stream);
        vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
          written.push(String(chunk));
          return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof stream.write);
      }
    });

    afterEach(() => {
      // Every test: nothing that was written holds the token or a secret of the service account.
      expectNoSecretWritten();
      sentToAutodesk.push(...autodesk.calls);
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await t?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('the answer', () => {
      it('gives the URN, the region and a viewer token for the current version', async () => {
        const before = Date.now();
        const res = await t.post(url(A, alphaModel));
        expect(res.statusCode, res.body).toBe(200);
        const body = modelAccessApsSchema.parse(res.json());
        // The contract's whole answer takes it too, and it has exactly the seven keys.
        expect(modelAccessSchema.parse(res.json())).toEqual(body);
        expect(Object.keys(res.json<object>()).sort()).toEqual([
          'delivery',
          'expiresAt',
          'expiresInSeconds',
          'region',
          'token',
          'urn',
          'versionId',
        ]);
        expect(body).toMatchObject({
          delivery: 'aps_viewable',
          versionId: alphaV2,
          urn: URN,
          region: REGION,
          token: SYNTHETIC_TOKEN,
        });
        // The fixture's token lives 3599 s: whole seconds, counted by the server at the answer.
        expect(Number.isInteger(body.expiresInSeconds)).toBe(true);
        expect(body.expiresInSeconds).toBeGreaterThan(3590);
        expect(body.expiresInSeconds).toBeLessThanOrEqual(3599);
        expect(body.expiresInSeconds).toBeGreaterThanOrEqual(15 * 60);
        const expiresAt = Date.parse(body.expiresAt);
        expect(expiresAt).toBeGreaterThanOrEqual(before + 3_590_000);
        expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_599_000);
      });

      it('asks Autodesk for the viewer scope only, and many callers make one call', async () => {
        const answers = await Promise.all(
          Array.from({ length: 12 }, () => t.post(url(A, alphaModel), 'leadership')),
        );
        expect(answers.map((r) => r.statusCode)).toEqual(Array(12).fill(200));
        expect(autodesk.calls).toHaveLength(1);
        expect(autodesk.calls[0]!.form['scope']).toBe('viewables:read');
      });

      it('is never kept: no-store, no ETag, no 304, not compressed, and the token only in the body', async () => {
        const res = await t.app.inject({
          method: 'POST',
          url: url(A, alphaModel),
          headers: {
            authorization: `Bearer ${t.tokens['admin']}`,
            // A browser that held an older answer, and one that takes compressed answers.
            'if-none-match': '*',
            'accept-encoding': 'gzip, br, deflate',
          },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['etag']).toBeUndefined();
        expect(res.headers['content-encoding']).toBeUndefined();
        expect(res.headers['content-type']).toMatch(/^application\/json/);
        expect(JSON.stringify(res.headers)).not.toContain(SYNTHETIC_TOKEN);
        expect(res.body.split(SYNTHETIC_TOKEN)).toHaveLength(2);
      });

      // P2-COMPRESS: the route is marked @NoCompression beside @EmptyBodyAccepted and @PerUserLimit. One request that
      // needs all of them at once: none of the markers drops another (route-marker.ts).
      it('is never compressed, on the 200 and on an error, with its other markers still at work', async () => {
        const headers = {
          authorization: `Bearer ${t.tokens['leadership']}`,
          'accept-encoding': 'br, gzip',
          // @EmptyBodyAccepted: a JSON content type with no body would be a 400 without it.
          'content-type': 'application/json',
        };
        const uncompressed = (res: Res, status: number): void => {
          expect(res.statusCode, res.body).toBe(status);
          expect(res.headers['content-encoding']).toBeUndefined();
          expect(res.headers['cache-control']).toBe('no-store');
          // Vary: Accept-Encoding is on every route that may be compressed, and so not on this one.
          expect(String(res.headers['vary'] ?? '').toLowerCase()).not.toContain('accept-encoding');
        };
        const ok = await t.app.inject({ method: 'POST', url: url(A, alphaModel), headers });
        uncompressed(ok, 200);
        expect(modelAccessApsSchema.parse(ok.json()).token).toBe(SYNTHETIC_TOKEN);

        const missing = await t.app.inject({ method: 'POST', url: url(A, NO_SUCH), headers });
        uncompressed(missing, 404);

        const before = current;
        current = new UnconfiguredModelHost();
        try {
          const unavailable = await t.app.inject({
            method: 'POST',
            url: url(A, alphaModel),
            headers,
          });
          uncompressed(unavailable, 503);
          expect(problem(unavailable)['code']).toBe('model_host_unavailable');
        } finally {
          current = before;
        }
      });

      it('is a POST only: a GET or a HEAD of the address is not a route', async () => {
        expect((await t.get(url(A, alphaModel))).statusCode).toBe(404);
        const head = await t.app.inject({
          method: 'HEAD',
          url: url(A, alphaModel),
          headers: { authorization: `Bearer ${t.tokens['admin']}` },
        });
        expect(head.statusCode).toBe(404);
        expect(head.headers['cache-control']).toBe('no-store');
        expect(head.headers['etag']).toBeUndefined();
      });

      it('takes no body: no content type, a JSON content type with no body, and {} are all answered', async () => {
        const authorization = `Bearer ${t.tokens['admin']}`;
        const json = 'application/json';
        const cases: [string, Record<string, string>, string | undefined][] = [
          ['no content type, no body', {}, undefined],
          ['JSON content type, no body', { 'content-type': json }, undefined],
          [
            'JSON content type, Content-Length 0',
            { 'content-type': json, 'content-length': '0' },
            undefined,
          ],
          ['JSON content type, {}', { 'content-type': json }, '{}'],
        ];
        for (const [name, headers, payload] of cases) {
          const res = await t.app.inject({
            method: 'POST',
            url: url(A, alphaModel),
            headers: { authorization, ...headers },
            ...(payload === undefined ? {} : { payload }),
          });
          expect(res.statusCode, `${name}: ${res.body}`).toBe(200);
          expect(res.headers['cache-control'], name).toBe('no-store');
          // The normal statuses too: an unknown model is the same 404. (Once: every call counts to the limit.)
          if (payload !== undefined || 'content-length' in headers || !('content-type' in headers))
            continue;
          const missing = await t.app.inject({
            method: 'POST',
            url: url(A, NO_SUCH),
            headers: { authorization, ...headers },
            ...(payload === undefined ? {} : { payload }),
          });
          expect(missing.statusCode, name).toBe(404);
        }
        // A body that is not JSON is still refused, and only this route is asked without one.
        const broken = await t.app.inject({
          method: 'POST',
          url: url(A, alphaModel),
          headers: { authorization, 'content-type': json },
          payload: '{',
        });
        expect(broken.statusCode).toBe(400);
        const other = await t.app.inject({
          method: 'POST',
          url: '/v1/data-issues',
          headers: { authorization, 'content-type': json },
        });
        expect(other.statusCode).toBe(400);
      });

      it('the built document marks it as never kept: no 304 and no If-None-Match', () => {
        const doc = JSON.parse(
          readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'),
        ) as { paths: Record<string, Record<string, Record<string, unknown>>> };
        const operation = doc.paths['/v1/projects/{projectId}/models/{modelId}/access']?.['post'];
        expect(operation).toBeDefined();
        expect(Object.keys(operation?.['responses'] as object)).not.toContain('304');
        expect(JSON.stringify(operation?.['parameters'] ?? [])).not.toMatch(/if-none-match/i);
      });
    });

    describe('who gets it', () => {
      it('every role, for a project in its scope', async () => {
        for (const user of ['admin', 'leadership', 'project_manager']) {
          const res = await t.post(url(A, alphaModel), user);
          expect(res.statusCode, user).toBe(200);
        }
        // An all-projects role reads project B too.
        expect((await t.post(url(B, bModel))).statusCode).toBe(200);
      });

      it('needs a token', async () => {
        const res = await t.app.inject({ method: 'POST', url: url(A, alphaModel) });
        expect(res.statusCode).toBe(401);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(autodesk.calls).toHaveLength(0);
      });

      it('a project out of scope, an unknown one and a retired one look the same: 404, and nothing is asked', async () => {
        const unknown = await t.post(url(NO_SUCH, alphaModel), 'project_manager');
        expect(unknown.statusCode).toBe(404);
        for (const [name, project, model] of [
          ['out of scope', B, bModel],
          ['retired', RETIRED, retiredProjectModel],
        ] as const) {
          const res = await t.post(url(project, model), 'project_manager');
          expect(res.statusCode, name).toBe(404);
          expect(problem(res), name).toEqual(problem(unknown));
          expect(res.headers['cache-control'], name).toBe('no-store');
          expect(res.headers['etag'], name).toBeUndefined();
        }
        // A caller with a limited role and no grant sees no project at all.
        expect((await t.post(url(A, alphaModel), 'site_user')).statusCode).toBe(404);
        expect((await t.post(url('not-a-uuid', alphaModel))).statusCode).toBe(404);
        expect(autodesk.calls).toHaveLength(0);
      });

      it('a model of another project is a 404, also for a caller who may read both', async () => {
        // The path names project A and a model of project B (and the other way round).
        const wrong = await t.post(url(A, bModel));
        expect(wrong.statusCode).toBe(404);
        expect((await t.post(url(B, alphaModel))).statusCode).toBe(404);
        // And for a caller with project A only, B's model under A's address is the same 404 as an unknown model.
        const scoped = await t.post(url(A, bModel), 'project_manager');
        const unknown = await t.post(url(A, NO_SUCH), 'project_manager');
        expect(scoped.statusCode).toBe(404);
        expect(problem(scoped)).toEqual(problem(unknown));
        expect(problem(wrong)).toEqual(problem(unknown));
        expect(autodesk.calls).toHaveLength(0);
      });

      it('a model with no current version, a retired model and an id that is no id: 404', async () => {
        const unknown = await t.post(url(A, NO_SUCH), 'project_manager');
        expect(unknown.statusCode).toBe(404);
        for (const [name, model] of [
          ['still syncing', syncingModel],
          ['failed', failedModel],
          ['retired model', retiredModel],
          ['not an id', 'not-a-uuid'],
          ['an id with SQL in it', "x' OR '1'='1"],
        ] as const) {
          const res = await t.post(url(A, encodeURIComponent(model)), 'project_manager');
          expect(res.statusCode, name).toBe(404);
          expect(problem(res), name).toEqual(problem(unknown));
          expect(res.headers['cache-control'], name).toBe('no-store');
        }
        expect(autodesk.calls).toHaveLength(0);
      });

      it('answers 404 while the feature flag project.bim is off, and again 200 when it is on', async () => {
        await setSiteLayoutFlag(admin, false);
        try {
          const res = await t.post(url(A, alphaModel));
          expect(res.statusCode).toBe(404);
          expect(problem(res)).toEqual(problem(await t.post(url(A, NO_SUCH))));
          expect(autodesk.calls).toHaveLength(0);
        } finally {
          await setSiteLayoutFlag(admin, true);
        }
        expect((await t.post(url(A, alphaModel))).statusCode).toBe(200);
      });
    });

    describe('when Autodesk gives no token: 503 model_host_unavailable', () => {
      const expectUnavailable = (res: Res, detail: string): void => {
        expect(res.statusCode, res.body).toBe(503);
        expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['etag']).toBeUndefined();
        expect(problem(res)).toEqual({
          type: 'about:blank',
          title: 'Service Unavailable',
          status: 503,
          detail,
          code: 'model_host_unavailable',
        });
        expect(res.body).not.toContain(SYNTHETIC_TOKEN);
      };

      it('Autodesk is not configured (no keys): the API runs, and the route says so', async () => {
        current = new UnconfiguredModelHost();
        expectUnavailable(await t.post(url(A, alphaModel)), 'The model host is not available.');
        // The rest of the API is not touched by it.
        expect((await t.get(`/v1/projects/${A}/models`)).statusCode).toBe(200);
        expect(written.join('\n')).toContain('not_configured');
      });

      it.each([
        ['is down (500)', () => ({ status: 500, headers: {}, body: { text: 'SYNTHETIC-500' } })],
        ['refuses (429)', () => AUTODESK_SHAPED_RATE_LIMITED],
        ['cannot be reached', () => 'network_error' as const],
      ])('Autodesk %s: a fixed text, and nothing of its answer', async (_name, answer) => {
        autodesk.answer = answer;
        const res = await t.post(url(A, alphaModel));
        expectUnavailable(res, 'The model host is not available.');
        expect(res.body).not.toMatch(/SYNTHETIC-(500|429)|developerMessage/);
        expect(written.join('\n')).not.toMatch(/SYNTHETIC-(500|429)|developerMessage/);
      });

      it('Autodesk does not answer within bim.autodesk_token_timeout_ms: the 503 comes at the timeout', async () => {
        await admin.query(
          `UPDATE core.setting SET value = '1000' WHERE key = 'bim.autodesk_token_timeout_ms'`,
        );
        try {
          autodesk.answer = () => 'never';
          const started = Date.now();
          const res = await t.post(url(A, alphaModel));
          const took = Date.now() - started;
          expectUnavailable(res, 'The model host did not answer in time.');
          expect(took).toBeGreaterThanOrEqual(900);
          expect(took).toBeLessThan(4000);
          expect(written.join('\n')).toContain('timeout');
        } finally {
          await admin.query(
            `UPDATE core.setting SET value = '5000' WHERE key = 'bim.autodesk_token_timeout_ms'`,
          );
        }
      });
    });

    describe(`the limit: ${MODEL_ACCESS_MAX_PER_USER_PER_MINUTE} calls a minute per user`, () => {
      const expectLimited = (res: Res): void => {
        expect(res.statusCode, res.body).toBe(429);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
        const retryAfter = Number(res.headers['retry-after']);
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(60);
        expect(problem(res)).toEqual({
          type: 'about:blank',
          title: 'Too Many Requests',
          status: 429,
          detail: 'Too many model access calls. Try again later.',
          code: 'model_access_rate_limited',
        });
        expect(res.body).not.toContain(SYNTHETIC_TOKEN);
      };

      it('past the limit the answer is a 429 with Retry-After, and nothing is asked of Autodesk', async () => {
        // The exact count (30 pass, the 31st does not) is in model-access-unit.test.ts, on a clock of its own.
        // Here: the real route. Earlier tests called as leadership too, so the 429 comes within 31 calls.
        let refused: Res | undefined;
        let callsToAutodesk = 0;
        for (let i = 0; i <= MODEL_ACCESS_MAX_PER_USER_PER_MINUTE && !refused; i++) {
          callsToAutodesk = autodesk.calls.length;
          // Two models of two projects: the limit is the user's, not a model's.
          const res =
            i % 2 === 0
              ? await t.post(url(A, alphaModel), 'leadership')
              : await t.post(url(B, bModel), 'leadership');
          if (res.statusCode === 429) refused = res;
          else expect(res.statusCode, `call ${i + 1}`).toBe(200);
        }
        if (!refused) throw new Error('No call was refused.');
        expectLimited(refused);
        expect(autodesk.calls).toHaveLength(callsToAutodesk);
        // A call that would be a 404 is refused the same way: the limit comes first. Also when the 404 would
        // come from the project (unknown, or no id at all), which is checked after the limit.
        expectLimited(await t.post(url(A, NO_SUCH), 'leadership'));
        expectLimited(await t.post(url(NO_SUCH, alphaModel), 'leadership'));
        expectLimited(await t.post(url('not-a-uuid', alphaModel), 'leadership'));
        // Another user is not held back by it.
        expect((await t.post(url(A, alphaModel), 'project_manager')).statusCode).toBe(200);
      });

      it('exactly: 30 calls of one user pass, the 31st is a 429, and a call that ends as a 404 counts', async () => {
        // A user that no other test of this file calls as, so the count starts here.
        const USER = 'viewer';
        const statuses: number[] = [];
        for (let i = 0; i < MODEL_ACCESS_MAX_PER_USER_PER_MINUTE; i++) {
          // Every second call names a project that is not there: a 404 from the scope check, after the count.
          const res = await t.post(
            i % 2 === 0 ? url(A, alphaModel) : url(NO_SUCH, alphaModel),
            USER,
          );
          statuses.push(res.statusCode);
          if (i % 2 === 1) expect(res.statusCode, `call ${i + 1}`).toBe(404);
        }
        // None of the 30 was held back, though 15 of them were 404s.
        expect(statuses).not.toContain(429);
        expect(statuses.filter((s) => s === 404).length).toBeGreaterThanOrEqual(15);
        const callsToAutodesk = autodesk.calls.length;
        // The 31st, whatever it asks for.
        expectLimited(await t.post(url(A, alphaModel), USER));
        expectLimited(await t.post(url(NO_SUCH, alphaModel), USER));
        expect(autodesk.calls).toHaveLength(callsToAutodesk);
      });

      it('a call with no token is a 401 however often: it is refused before the count', async () => {
        for (let i = 0; i < MODEL_ACCESS_MAX_PER_USER_PER_MINUTE + 5; i++) {
          expect((await t.app.inject({ method: 'POST', url: url(A, alphaModel) })).statusCode).toBe(
            401,
          );
        }
      });
    });

    // Declared last, so it runs last: it looks at what every test above made the API send.
    describe('no call of the route can start a conversion or write at Autodesk (P2-40 part 2)', () => {
      it('whatever was asked of the route, the API sent Autodesk one kind of request: the token exchange for the viewer scope', () => {
        // Many tests asked: 200s, 404s, 429s, 503s, a hanging Autodesk, a failing one.
        expect(sentToAutodesk.length).toBeGreaterThan(5);
        const kinds = new Set(
          sentToAutodesk.map((call) => {
            const address = new URL(call.url);
            return `${call.method} ${address.pathname} scope=${call.form['scope']}`;
          }),
        );
        expect([...kinds]).toEqual(['POST /authentication/v2/token scope=viewables:read']);
        // Nothing of the caller's request goes into it: no model, no version, no project, no user.
        for (const call of sentToAutodesk) {
          expect(new URL(call.url).search).toBe('');
          const sent = JSON.stringify(call.form);
          for (const id of [A, B, alphaModel, bModel, alphaV2]) expect(sent).not.toContain(id);
        }
      });
    });
  },
);
