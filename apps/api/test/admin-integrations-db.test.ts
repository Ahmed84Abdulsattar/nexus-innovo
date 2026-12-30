import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  DEV_USERS,
  integrationHealthSchema,
  integrationRunPageSchema,
  type IntegrationHealth,
  type IntegrationRun,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  PostgresAdminIntegrationsRepository,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';

const pollDetails = (over: Record<string, unknown> = {}) => ({
  job: 'live_poll',
  requestMode: 'fleet',
  requested: 22,
  rows: 22,
  written: 20,
  unchanged: 2,
  rejectedFuture: 0,
  unknownIds: 0,
  retiredSkipped: 0,
  noData: 0,
  invalid: 0,
  historySkipped: 0,
  newParameters: 0,
  newAssetParameters: 0,
  oldestTsWritten: '2026-11-27T08:00:00.000Z',
  lateBuckets: [],
  slowdown: 1,
  durationMs: 840,
  warnings: [],
  ...over,
});

const rollupDetails = (over: Record<string, unknown> = {}) => ({
  job: 'rollup',
  buckets: 3,
  bucketRows: 60,
  lateBuckets: 0,
  lateRows: 0,
  hours: 0,
  hourRows: 0,
  days: 0,
  dayRows: 0,
  doneThrough: {
    fiveMin: '2026-11-27T08:05:00.000Z',
    hour: '2026-11-27T08:00:00.000Z',
    day: null,
  },
  pendingLate: 2,
  parked: 0,
  retrying: 1,
  budgetReached: true,
  durationMs: 9000,
  warnings: [{ code: 'backlog', buckets: 7 }],
  ...over,
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'GET /v1/admin/integrations on PostgreSQL',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let apiDb: Database;
    let app: NestFastifyApplication;
    const tokens: Record<string, string> = {};

    const get = (url: string, user?: string) =>
      app.inject({
        method: 'GET',
        url,
        ...(user ? { headers: { authorization: `Bearer ${tokens[user]}` } } : {}),
      });
    const health = async (): Promise<IntegrationHealth> => {
      const res = await get('/v1/admin/integrations/health', 'admin');
      expect(res.statusCode, res.body).toBe(200);
      return integrationHealthSchema.parse(res.json());
    };
    const runs = async (query: string) => {
      const res = await get(`/v1/admin/integrations/runs${query}`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      return integrationRunPageSchema.parse(res.json());
    };
    const job = (h: IntegrationHealth, name: string) => {
      const j = h.jobs.find((x) => x.job === name);
      if (!j) throw new Error(`no job ${name}`);
      return j;
    };
    const run = (
      jobName: string,
      ago: string,
      status: string,
      extra: {
        lag?: number | null;
        details?: unknown;
        error?: unknown;
        finishedAgo?: string | null;
        calls?: number;
        credits?: number;
      } = {},
    ) =>
      admin.query(
        `INSERT INTO integration.sync_run
           (source_system, job, started_at, finished_at, status, lag_seconds, details, error, api_calls, credits_used)
         VALUES (CASE WHEN $1 IN ('maintenance', 'rollup') THEN 'nexus' ELSE 'datoms' END, $1, now() - $2::interval,
                 CASE WHEN $3::text IS NULL THEN NULL ELSE now() - ($3::text)::interval END,
                 $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
        [
          jobName,
          ago,
          extra.finishedAgo === undefined ? null : extra.finishedAgo,
          status,
          extra.lag ?? null,
          extra.details === undefined ? null : JSON.stringify(extra.details),
          extra.error === undefined ? null : JSON.stringify(extra.error),
          extra.calls ?? 0,
          extra.credits ?? 0,
        ],
      );
    const call = (
      ago: string,
      endpoint: string,
      status: number | null,
      credits: number | null,
      rateLimit: unknown = null,
      errorCode: string | null = null,
    ) =>
      admin.query(
        `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit, error_code)
         VALUES (now() - $1::interval, 'datoms', $2, $3, $4, $5::jsonb, $6)`,
        [
          ago,
          endpoint,
          status,
          credits,
          rateLimit === null ? null : JSON.stringify(rateLimit),
          errorCode,
        ],
      );

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      apiDb = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test',
        sessionRole: 'nexus_api',
        poolMax: 2,
      });
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
      });
      const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
        .overrideProvider(APP_CONFIG)
        .useValue(config)
        .compile();
      app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
      configureApp(app);
      await applySecurity(app, config);
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      for (const u of DEV_USERS) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/dev/token',
          payload: { user: u.key },
        });
        tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
      }
      // Most tests read fresh data; the cache test sets its own lifetime.
      app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY).ttlMs = 0;
      await admin.query('DELETE FROM integration.sync_run');
      await admin.query(
        `SELECT core.create_range_partitions('integration.api_call', 'day', current_date - 25, 24)`,
      );
    }, 120_000);

    afterAll(async () => {
      await app?.close();
      await apiDb?.destroy();
      await admin?.end();
      await testDb?.drop();
    });

    describe('access', () => {
      const urls = ['/v1/admin/integrations/health', '/v1/admin/integrations/runs?job=live_poll'];
      it.each(urls)('%s answers 401 without a token', async (url) => {
        expect((await get(url)).statusCode).toBe(401);
      });
      it.each(urls)('%s answers 403 for every role without admin.integrations', async (url) => {
        for (const u of DEV_USERS.filter((x) => x.key !== 'admin')) {
          const res = await get(url, u.key);
          expect(res.statusCode, `${u.key} ${url}`).toBe(403);
        }
      });
      it('lets the admin role read both', async () => {
        expect((await get(urls[0] as string, 'admin')).statusCode).toBe(200);
        expect((await get(urls[1] as string, 'admin')).statusCode).toBe(200);
      });
    });

    describe('with no data at all', () => {
      it('lists every job with null and zero values, and never invents a number', async () => {
        const h = await health();
        expect(h.jobs.map((j) => j.job)).toEqual([
          'catalogue_sync',
          'asset_state',
          'live_poll',
          'rollup',
          'maintenance',
          'events_sync', // ADR 0015 (D21-03d); "never ran" until the job exists (D21-03f)
        ]);
        for (const j of h.jobs) {
          expect(j.lastRun).toBeNull();
          expect(j.lastSuccessAt).toBeNull();
          expect(j.lastCompletedAt).toBeNull();
          expect(j.lag).toBeNull();
          expect(j.rollup).toBeNull();
          expect(j.warnings24h).toEqual([]);
          expect([j.runs24h, j.failed24h, j.partial24h, j.skipped24h]).toEqual([0, 0, 0, 0]);
        }
        expect(h.budget!.lastCallAt).toBeNull();
        expect(h.budget!.latestRateLimit).toBeNull();
        expect(h.budget!.windows.map((w) => w.window)).toEqual(['1h', '24h', '30d']);
        expect(h.budget!.windows.every((w) => w.calls === 0 && w.credits === 0)).toBe(true);
        expect(h.linkTodos).toEqual([
          { entityType: 'site', open: 0 },
          { entityType: 'asset', open: 0 },
          { entityType: 'asset_type', open: 0 },
          { entityType: 'status_value', open: 0 },
        ]);
        expect(h.budget!.configuredShare).not.toBeUndefined();
      });
    });

    describe('with seeded runs, calls and to-dos', () => {
      beforeAll(async () => {
        // live_poll: newest is a skipped run without lag; the lag comes from the newest run that has one.
        await run('live_poll', '1 minute', 'skipped', {
          finishedAgo: '59 seconds',
          details: pollDetails({
            requestMode: 'none',
            skipped: 'budget',
            rows: 0,
            written: 0,
            oldestTsWritten: null,
          }),
        });
        await run('live_poll', '2 minutes', 'ok', {
          finishedAgo: '119 seconds',
          lag: 12,
          calls: 1,
          credits: 22,
          details: pollDetails(),
        });
        await run('live_poll', '3 minutes', 'partial', {
          finishedAgo: '170 seconds',
          lag: 40,
          details: pollDetails({
            warnings: [
              { code: 'slow_poll', durationMs: 70000 },
              { code: 'invalid_rows', count: 2 },
            ],
          }),
        });
        await run('live_poll', '4 minutes', 'partial', {
          finishedAgo: '230 seconds',
          lag: 41,
          details: pollDetails({ warnings: [{ code: 'slow_poll', durationMs: 65000 }] }),
        });
        await run('live_poll', '5 minutes', 'failed', {
          finishedAgo: '299 seconds',
          error: { message: 'bad\u0001 thing\n' + 'x'.repeat(500), secret: 'token=abc' },
        });
        await run('live_poll', '30 hours', 'failed', { finishedAgo: '30 hours' });
        // rollup
        await run('rollup', '10 minutes', 'ok', {
          finishedAgo: '590 seconds',
          details: rollupDetails({ pendingLate: 9 }),
        });
        await run('rollup', '1 minute', 'failed', {
          finishedAgo: '59 seconds',
          error: { message: 'step failed' },
        });
        // asset_state: details that do not match the typed shape
        await run('asset_state', '5 minutes', 'ok', {
          finishedAgo: '290 seconds',
          details: { job: 'asset_state', seen: 'many' },
        });
        // maintenance: still running, no finish time
        await run('maintenance', '1 hour', 'running');

        await call('10 minutes', 'telemetry.bulk', 200, 22, {
          unit: 'credits',
          limit: 200,
          remaining: 150,
          reset: 60,
          mode: 'fleet',
        });
        await call('30 minutes', 'telemetry.bulk', 429, 0);
        await call('20 minutes', 'assets.list', 200, 0);
        await call('15 minutes', 'telemetry.bulk', 0, 5, null, 'timeout');
        await call('5 hours', 'telemetry.bulk', 200, 30);
        await call('5 days', 'telemetry.bulk', 500, 40);
        await call('20 days', 'assets.list', 200, 0);

        await admin.query(
          `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, status)
           VALUES ('datoms','asset','a1','{}','open'),('datoms','asset','a2','{}','open'),
                  ('datoms','asset','a3','{}','linked'),('datoms','status_value','Online','{}','open'),
                  ('other','site','s1','{}','open')`,
        );
        await admin.query(`UPDATE core.setting SET value = '0.25' WHERE key = 'budget.max_share'`);
      });

      it('summarises the live poll: last run, last success, 24 h counts and lag as stored', async () => {
        const j = job(await health(), 'live_poll');
        expect(j.lastRun?.status).toBe('skipped');
        expect(j.lastRun?.durationMs).toBe(1000);
        expect(j.lastRun?.detailsState).toBe('ok');
        expect(j.lastSuccessAt).not.toBeNull();
        const okAgo = Date.now() - new Date(j.lastSuccessAt as string).getTime();
        expect(okAgo).toBeGreaterThan(110_000);
        expect(okAgo).toBeLessThan(180_000);
        // partial and ok both count for lastCompleted; the newest of them is the ok run 2 minutes ago.
        expect(j.lastCompletedAt).toBe(j.lastSuccessAt);
        expect([j.runs24h, j.failed24h, j.partial24h, j.skipped24h]).toEqual([5, 1, 2, 1]);
        expect(j.lag?.lagSeconds).toBe(12);
        expect(j.lag?.oldestTsWritten).toBe('2026-11-27T08:00:00.000Z');
        expect(j.rollup).toBeNull();
      });

      it('counts warning codes over the last 24 h, most frequent first', async () => {
        const j = job(await health(), 'live_poll');
        expect(j.warnings24h.map((w) => [w.code, w.runs])).toEqual([
          ['slow_poll', 2],
          ['invalid_rows', 1],
        ]);
      });

      it('shows rollup progress from the newest rollup run with details', async () => {
        const j = job(await health(), 'rollup');
        expect(j.lastRun?.status).toBe('failed');
        expect(j.lastRun?.detailsState).toBe('none');
        expect(j.lastRun?.error).toEqual({ message: 'step failed' });
        expect(j.lastSuccessAt).not.toBeNull();
        expect(j.rollup).toMatchObject({
          doneThroughFiveMin: '2026-11-27T08:05:00.000Z',
          doneThroughHour: '2026-11-27T08:00:00.000Z',
          doneThroughDay: null,
          pendingLate: 9,
          retrying: 1,
          budgetReached: true,
          backlogBuckets: 7,
        });
        expect(j.warnings24h).toEqual([expect.objectContaining({ code: 'backlog', runs: 1 })]);
      });

      it('does not pass on details that fail the typed schema', async () => {
        const j = job(await health(), 'asset_state');
        expect(j.lastRun?.detailsState).toBe('unreadable');
        expect(j.lastRun?.details).toBeNull();
      });

      it('keeps a run without a finish time as running with null duration', async () => {
        const j = job(await health(), 'maintenance');
        expect(j.lastRun?.status).toBe('running');
        expect(j.lastRun?.finishedAt).toBeNull();
        expect(j.lastRun?.durationMs).toBeNull();
        expect(j.lastSuccessAt).toBeNull();
      });

      it('leaves a job that never ran empty', async () => {
        const j = job(await health(), 'catalogue_sync');
        expect(j.lastRun).toBeNull();
        expect(j.runs24h).toBe(0);
      });

      it('sums calls and credits per window from api_call', async () => {
        const b = (await health()).budget!;
        const w = Object.fromEntries(b.windows.map((x) => [x.window, x]));
        expect(w['1h']).toMatchObject({
          calls: 4,
          listCalls: 1,
          bulkCalls: 3,
          eventCalls: 0,
          credits: 27,
          errors: 2,
          rateLimited: 1,
        });
        expect(w['24h']).toMatchObject({
          calls: 5,
          listCalls: 1,
          bulkCalls: 4,
          eventCalls: 0,
          credits: 57,
          errors: 2,
          rateLimited: 1,
        });
        expect(w['30d']).toMatchObject({
          calls: 7,
          listCalls: 2,
          bulkCalls: 5,
          eventCalls: 0,
          credits: 97,
          errors: 3,
          rateLimited: 1,
        });
        expect(b.configuredShare).toBe(0.25);
        expect(b.latestRateLimit).toMatchObject({
          endpoint: 'telemetry.bulk',
          unit: 'credits',
          limit: 200,
          remaining: 150,
          reset: 60,
        });
      });

      it('returns null rate-limit fields the call did not carry', async () => {
        await call('1 minute', 'assets.list', 200, 0, { mode: 'assets' });
        const rl = (await health()).budget!.latestRateLimit;
        expect(rl).toMatchObject({
          endpoint: 'assets.list',
          unit: null,
          limit: null,
          remaining: null,
          reset: null,
        });
      });

      it('counts open to-dos by kind for the source only', async () => {
        expect((await health()).linkTodos).toEqual([
          { entityType: 'site', open: 0 },
          { entityType: 'asset', open: 2 },
          { entityType: 'asset_type', open: 0 },
          { entityType: 'status_value', open: 1 },
        ]);
      });

      it('works through the nexus_api role (grants)', async () => {
        const h = (await new PostgresAdminIntegrationsRepository(apiDb).health('datoms'))!;
        expect(integrationHealthSchema.safeParse(h).success).toBe(true);
        expect(job(h, 'live_poll').runs24h).toBe(5);
      });

      describe('run list', () => {
        it('requires a valid job and rejects bad filters with 422', async () => {
          for (const q of [
            '',
            '?job=nope',
            '?job=live_poll&status=bad',
            '?job=live_poll&limit=0',
            '?job=live_poll&limit=101',
            '?job=live_poll&cursor=@@@',
          ]) {
            const res = await get(`/v1/admin/integrations/runs${q}`, 'admin');
            expect(res.statusCode, q).toBe(422);
          }
        });

        it('rejects a reversed or too long range', async () => {
          const a = await get(
            '/v1/admin/integrations/runs?job=live_poll&from=2026-11-27T00:00:00Z&to=2026-11-26T00:00:00Z',
            'admin',
          );
          expect(a.statusCode).toBe(422);
          const b = await get(
            '/v1/admin/integrations/runs?job=live_poll&from=2026-01-01T00:00:00Z&to=2026-11-26T00:00:00Z',
            'admin',
          );
          expect(b.statusCode).toBe(422);
        });

        it('lists one job newest first inside the default 7 days', async () => {
          const page = await runs('?job=live_poll');
          expect(page.items.map((r) => r.status)).toEqual([
            'skipped',
            'ok',
            'partial',
            'partial',
            'failed',
            'failed',
          ]);
          expect(page.items.every((r) => r.job === 'live_poll')).toBe(true);
          expect(page.nextCursor).toBeNull();
        });

        it('filters by status and by time range', async () => {
          expect((await runs('?job=live_poll&status=partial')).items).toHaveLength(2);
          const from = new Date(Date.now() - 6 * 3600_000).toISOString();
          const recent = await runs(`?job=live_poll&from=${encodeURIComponent(from)}`);
          expect(recent.items).toHaveLength(5);
          const to = new Date(Date.now() - 3600_000).toISOString();
          const old = await runs(`?job=live_poll&to=${encodeURIComponent(to)}`);
          expect(old.items).toHaveLength(1);
        });

        it('pages with a stable cursor and no duplicate or missing run', async () => {
          const seen: IntegrationRun[] = [];
          let cursor: string | null = null;
          let pages = 0;
          do {
            const q: string = `?job=live_poll&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
            const page = await runs(q);
            seen.push(...page.items);
            cursor = page.nextCursor;
            pages += 1;
          } while (cursor && pages < 10);
          expect(pages).toBe(3);
          expect(seen.map((r) => r.id)).toEqual(
            (await runs('?job=live_poll')).items.map((r) => r.id),
          );
          expect(new Set(seen.map((r) => r.id)).size).toBe(6);
        });

        it('returns typed details and a sanitised, bounded error', async () => {
          const page = await runs('?job=live_poll&status=failed&limit=1');
          const failed = page.items[0] as IntegrationRun;
          expect(failed.error?.message?.length).toBeLessThanOrEqual(300);
          // eslint-disable-next-line no-control-regex
          expect(failed.error?.message).not.toMatch(/[\u0000-\u001f]/);
          expect(JSON.stringify(failed)).not.toContain('token=abc');
          const ok = (await runs('?job=live_poll&status=ok')).items[0] as IntegrationRun;
          expect(ok.details).toMatchObject({ job: 'live_poll', written: 20 });
          expect(ok.itemsRead).toBe(0);
          expect(ok.apiCalls).toBe(1);
          expect(ok.creditsUsed).toBe(22);
        });

        it('answers an empty page for a job with no runs in range', async () => {
          const page = await runs('?job=catalogue_sync');
          expect(page).toEqual({ items: [], nextCursor: null });
        });
      });

      describe('maintenance rows and the cache (S3-06 review M1, M2)', () => {
        it('shows a run written by the real writeMaintenanceRun (source_system nexus)', async () => {
          const { writeMaintenanceRun } =
            await import('../../worker/src/maintenance/run-maintenance.js');
          const workerDb = createDatabase({
            url: testDb.adminUrl,
            applicationName: 'test-worker',
            poolMax: 1,
          });
          try {
            await writeMaintenanceRun(workerDb, {
              details: {
                job: 'maintenance',
                created: [{ table: 'telemetry.packet', count: 2 }],
                dropped: [],
                clamped: [],
                syncRunsPruned: 0,
                warnings: [],
              },
              startedAt: new Date(Date.now() - 5000),
              finishedAt: new Date(),
            });
          } finally {
            await workerDb.destroy();
          }
          const j = job(await health(), 'maintenance');
          expect(j.lastRun?.status).toBe('ok');
          expect(j.lastRun?.detailsState).toBe('ok');
          expect(j.lastSuccessAt).not.toBeNull();
          expect(j.runs24h).toBe(2);
          const page = await runs('?job=maintenance');
          expect(page.items).toHaveLength(2);
          expect(page.items[0]?.status).toBe('ok');
        });

        it('shares one answer for the cache lifetime and reads fresh data afterwards', async () => {
          const repo = app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY);
          repo.ttlMs = 60_000;
          try {
            const first = await health();
            await run('catalogue_sync', '1 minute', 'ok', { finishedAgo: '59 seconds' });
            const again = await health();
            expect(again.generatedAt).toBe(first.generatedAt);
            expect(job(again, 'catalogue_sync').lastRun).toBeNull();
            repo.ttlMs = 0;
            expect(job(await health(), 'catalogue_sync').lastRun?.status).toBe('ok');
          } finally {
            repo.ttlMs = 0;
          }
        });

        it('shares one read between concurrent callers', async () => {
          const repo = app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY);
          repo.ttlMs = 0;
          const [a, b] = await Promise.all([repo.health('datoms'), repo.health('datoms')]);
          expect(b).toBe(a);
        });

        it('removes secrets and invisible characters from a stored error message', async () => {
          await run('asset_state', '1 minute', 'failed', {
            finishedAgo: '59 seconds',
            error: {
              message:
                'refused Bearer abc.def.ghi at https://api.example.test/x?token=1 ​hidden eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl',
            },
          });
          const page = await runs('?job=asset_state&status=failed');
          const message = page.items[0]?.error?.message ?? '';
          expect(message).not.toContain('Bearer abc');
          expect(message).not.toContain('api.example.test');
          expect(message).not.toContain('eyJ');
          expect(message).not.toContain('​');
          expect(message).toContain('[url]');
        });

        it('limits each route to 30 requests a minute per user (429 with Retry-After)', async () => {
          let limited: Awaited<ReturnType<typeof get>> | undefined;
          for (let i = 0; i < 40 && !limited; i += 1) {
            const res = await get('/v1/admin/integrations/health', 'admin');
            if (res.statusCode === 429) limited = res;
          }
          expect(limited?.statusCode).toBe(429);
          expect(limited?.headers['retry-after']).toBeDefined();
        });
      });
    });
  },
);
