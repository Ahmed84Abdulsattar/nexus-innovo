import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  integrationHealthSchema,
  integrationRunPageSchema,
  type EventsSyncDetails,
  type IntegrationHealth,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  PostgresAdminIntegrationsRepository,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';

// D21-03g: the events-sync card (ADR 0015) and the events calls of the budget panel, from seeded
// `integration.sync_run` and `integration.api_call` rows shaped like the ones the worker writes
// (apps/worker/src/events/events-state.ts recordRun: source_system 'datoms', job 'events_sync').

const details = (over: Partial<EventsSyncDetails> = {}): EventsSyncDetails => ({
  job: 'events_sync',
  mode: 'live',
  state: 'on',
  windows: [
    {
      kind: 'poll',
      from: '2026-12-14T07:44:00.000Z',
      to: '2026-12-14T08:00:00.000Z',
      pages: 1,
      complete: true,
    },
  ],
  calls: 1,
  received: 5,
  inserted: 4,
  alreadyStored: 1,
  linked: 2,
  unresolved: 1,
  invalid: 0,
  paramsDropped: 0,
  positionRedacted: 0,
  historySkipped: 0,
  timeChanged: 0,
  readThrough: '2026-12-14T08:00:00.000Z',
  warnings: [{ code: 'unresolved_entities', count: 1 }],
  ...over,
});

const off = (state: 'disabled' | 'forbidden'): EventsSyncDetails =>
  details({
    state,
    windows: [],
    calls: state === 'forbidden' ? 1 : 0,
    received: 0,
    inserted: 0,
    alreadyStored: 0,
    linked: 0,
    unresolved: 0,
    warnings: [{ code: state === 'forbidden' ? 'events_forbidden' : 'events_disabled' }],
  });

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'integration health: the events-sync job and events calls (D21-03g)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    let token = '';

    const get = (url: string) =>
      app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    const health = async (): Promise<IntegrationHealth> => {
      const res = await get('/v1/admin/integrations/health');
      expect(res.statusCode, res.body).toBe(200);
      return integrationHealthSchema.parse(res.json());
    };
    const eventsJob = async () => {
      const j = (await health()).jobs.find((x) => x.job === 'events_sync');
      if (!j) throw new Error('no events_sync card');
      return j;
    };
    const run = (
      ago: string,
      status: string,
      extra: { details?: unknown; error?: unknown; calls?: number; lag?: number | null } = {},
    ) =>
      admin.query(
        `INSERT INTO integration.sync_run
           (source_system, job, started_at, finished_at, status, items_read, items_written, api_calls,
            credits_used, lag_seconds, details, error)
         VALUES ('datoms', 'events_sync', now() - $1::interval, now() - $1::interval + interval '2 seconds',
                 $2, 5, 4, $3, 0, $4, $5::jsonb, $6::jsonb)`,
        [
          ago,
          status,
          extra.calls ?? 0,
          extra.lag ?? null,
          extra.details === undefined ? null : JSON.stringify(extra.details),
          extra.error === undefined ? null : JSON.stringify(extra.error),
        ],
      );
    const call = (ago: string, endpoint: string, mode: string, status = 200, credits = 0) =>
      admin.query(
        `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit)
         VALUES (now() - $1::interval, 'datoms', $2, $3, $4, $5::jsonb)`,
        [ago, endpoint, status, credits, JSON.stringify({ mode })],
      );

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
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
      const res = await app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: 'admin' },
      });
      token = res.json<{ accessToken: string }>().accessToken;
      app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY).ttlMs = 0;
      await admin.query('DELETE FROM integration.sync_run');
      await admin.query(
        `SELECT core.create_range_partitions('integration.api_call', 'day', current_date - 25, 24)`,
      );
    }, 120_000);

    afterAll(async () => {
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('the events_sync card', () => {
      beforeEach(async () => {
        await admin.query(`DELETE FROM integration.sync_run WHERE job = 'events_sync'`);
      });

      it('never ran: no run, null times and zero counts, never a guess', async () => {
        const j = await eventsJob();
        expect(j.lastRun).toBeNull();
        expect(j.lastSuccessAt).toBeNull();
        expect(j.lastCompletedAt).toBeNull();
        expect([j.runs24h, j.failed24h, j.partial24h, j.skipped24h]).toEqual([0, 0, 0, 0]);
        expect(j.warnings24h).toEqual([]);
        expect(j.lag).toBeNull();
        expect(j.rollup).toBeNull();
      });

      it('ok: the typed details as stored (windows, counts, readThrough, warnings)', async () => {
        await run('1 minute', 'ok', { details: details(), calls: 1, lag: 60 });
        const j = await eventsJob();
        expect(j.lastRun).toMatchObject({
          job: 'events_sync',
          status: 'ok',
          apiCalls: 1,
          lagSeconds: 60,
          detailsState: 'ok',
          error: null,
        });
        expect(j.lastRun?.details).toEqual(details());
        expect(j.lastSuccessAt).not.toBeNull();
        expect(j.lastCompletedAt).toBe(j.lastSuccessAt);
        expect(j.runs24h).toBe(1);
        expect(j.warnings24h).toEqual([
          expect.objectContaining({ code: 'unresolved_entities', runs: 1 }),
        ]);
        // Only the poll and rollup cards carry these.
        expect(j.lag).toBeNull();
        expect(j.rollup).toBeNull();
      });

      it('failed: the stored error, and the last success from the older ok run', async () => {
        await run('10 minutes', 'ok', { details: details() });
        await run('1 minute', 'failed', {
          details: details({ windows: [], calls: 0, inserted: 0, warnings: [] }),
          error: { message: 'DATOMS events.list failed: HTTP 502' },
        });
        const j = await eventsJob();
        expect(j.lastRun?.status).toBe('failed');
        expect(j.lastRun?.error).toEqual({ message: 'DATOMS events.list failed: HTTP 502' });
        expect(j.lastRun?.detailsState).toBe('ok');
        expect(j.lastSuccessAt).not.toBeNull();
        expect(Date.now() - new Date(j.lastSuccessAt as string).getTime()).toBeGreaterThan(
          8 * 60_000,
        );
        expect([j.runs24h, j.failed24h]).toEqual([2, 1]);
      });

      it.each(['disabled', 'forbidden'] as const)(
        'events_%s: a skipped run whose details say so, with the time it was recorded',
        async (state) => {
          await run('2 hours', 'ok', { details: details() });
          await run('5 minutes', 'skipped', {
            details: off(state),
            calls: state === 'forbidden' ? 1 : 0,
          });
          const j = await eventsJob();
          expect(j.lastRun?.status).toBe('skipped');
          expect(j.lastRun?.detailsState).toBe('ok');
          expect(j.lastRun?.details).toMatchObject({
            state,
            warnings: [{ code: `events_${state}` }],
          });
          const startedAgo = Date.now() - new Date(j.lastRun?.startedAt as string).getTime();
          expect(startedAgo).toBeGreaterThan(4 * 60_000);
          expect(startedAgo).toBeLessThan(6 * 60_000);
          expect(j.skipped24h).toBe(1);
          expect(j.warnings24h.map((w) => w.code)).toContain(`events_${state}`);
          // The last success stays the older ok run: no state is derived from the skipped one.
          expect(j.lastSuccessAt).not.toBeNull();
        },
      );

      it('shows a forbidden run written by the real worker store (EventsStateStore.recordRun)', async () => {
        const { EventsStateStore } = await import('../../worker/src/events/events-state.js');
        const workerDb = createDatabase({
          url: testDb.adminUrl,
          applicationName: 'test-worker',
          poolMax: 1,
        });
        try {
          await new EventsStateStore(workerDb).recordRun({
            startedAt: new Date(Date.now() - 3000),
            finishedAt: new Date(),
            status: 'skipped',
            itemsRead: 0,
            itemsWritten: 0,
            apiCalls: 1,
            lagSeconds: null,
            details: off('forbidden'),
            error: null,
          });
        } finally {
          await workerDb.destroy();
        }
        const j = await eventsJob();
        expect(j.lastRun).toMatchObject({ status: 'skipped', apiCalls: 1, detailsState: 'ok' });
        expect(j.lastRun?.details).toMatchObject({
          state: 'forbidden',
          warnings: [{ code: 'events_forbidden' }],
        });
      });

      it('does not pass on details that fail the events schema', async () => {
        await run('1 minute', 'ok', { details: { job: 'events_sync', state: 'sideways' } });
        const j = await eventsJob();
        expect(j.lastRun?.detailsState).toBe('unreadable');
        expect(j.lastRun?.details).toBeNull();
      });

      it('keeps details no wider than the typed schema (no project or site ids)', async () => {
        await run('1 minute', 'ok', {
          details: { ...details(), projectId: 'p-1', siteId: 's-1', eventIds: ['e1'] },
        });
        const h = await health();
        const body = JSON.stringify(h);
        for (const key of ['projectId', 'siteId', 'eventIds', 'p-1', 's-1']) {
          expect(body).not.toContain(key);
        }
        const j = h.jobs.find((x) => x.job === 'events_sync');
        expect(j?.lastRun?.details).toEqual(details());
      });

      it('lists events runs newest first with their typed details', async () => {
        await run('3 minutes', 'ok', { details: details() });
        await run('2 minutes', 'skipped', { details: off('forbidden') });
        await run('1 minute', 'skipped', { details: off('disabled') });
        const res = await get('/v1/admin/integrations/runs?job=events_sync');
        expect(res.statusCode, res.body).toBe(200);
        const page = integrationRunPageSchema.parse(res.json());
        expect(page.items.map((r) => [r.status, (r.details as { state?: string }).state])).toEqual([
          ['skipped', 'disabled'],
          ['skipped', 'forbidden'],
          ['ok', 'on'],
        ]);
      });
    });

    describe('the budget windows', () => {
      it('counts events.list calls on their own; bulk and list counts do not include them', async () => {
        await call('10 minutes', 'telemetry.bulk', 'fleet', 200, 22);
        await call('20 minutes', 'assets.list', 'assets');
        await call('5 minutes', 'events.list', 'events');
        await call('6 minutes', 'events.list', 'events', 403);
        await call('3 hours', 'events.list', 'events');
        await call('5 days', 'events.list', 'events', 429);
        const w = Object.fromEntries((await health()).budget!.windows.map((x) => [x.window, x]));
        expect(w['1h']).toMatchObject({
          calls: 4,
          listCalls: 1,
          bulkCalls: 1,
          eventCalls: 2,
          credits: 22,
          errors: 1,
        });
        expect(w['24h']).toMatchObject({ calls: 5, listCalls: 1, bulkCalls: 1, eventCalls: 3 });
        expect(w['30d']).toMatchObject({
          calls: 6,
          listCalls: 1,
          bulkCalls: 1,
          eventCalls: 4,
          rateLimited: 1,
        });
        for (const x of Object.values(w)) {
          expect(x.listCalls + x.bulkCalls + x.eventCalls).toBe(x.calls);
        }
      });
    });
  },
);
