import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  integrationHealthSchema,
  integrationRunPageSchema,
  type BudgetWindow,
  type IntegrationHealth,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  PostgresAdminIntegrationsRepository,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * QA of D21-03g and D21-06g together: the budget split when asset-list, events, sites, bulk and an endpoint Nexus
 * has no count for are all in `integration.api_call` (each task's own test seeds at most three of them), at the edges
 * of each window; and the events card for a stale run and for details the API does not return.
 */
type Split = [endpoint: string, rowsPerAge: number];
/** A different number of rows per endpoint, so a count that lands in the wrong column cannot cancel out. */
const ENDPOINTS: Split[] = [
  ['assets.list', 1],
  ['events.list', 2],
  ['sites.list', 3],
  ['telemetry.bulk', 4],
  ['something.new', 5],
];
/** Half a minute inside or outside each window's edge (the read happens seconds after the insert). */
const AGES = [
  '1 minute',
  '59 minutes 30 seconds',
  '60 minutes 30 seconds',
  '23 hours 59 minutes 30 seconds',
  '24 hours 30 seconds',
  '29 days 23 hours 59 minutes 30 seconds',
  '30 days 30 seconds',
];

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA D21-03g + D21-06g: budget split and the events card',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;

    const health = async (): Promise<IntegrationHealth> => {
      const res = await api.get('/v1/admin/integrations/health');
      expect(res.statusCode, res.body).toBe(200);
      return integrationHealthSchema.parse(res.json());
    };
    const windows = async (): Promise<Record<string, BudgetWindow>> =>
      Object.fromEntries((await health()).budget!.windows.map((w) => [w.window, w]));
    const insertCalls = (o: {
      ages: string[];
      endpoints: Split[];
      status?: number;
      source?: string;
    }) =>
      admin.query(
        `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits)
         SELECT now() - a.age::interval, $1, e.endpoint, $2, CASE WHEN e.endpoint = 'telemetry.bulk' THEN 22 ELSE 0 END
         FROM unnest($3::text[]) AS a(age)
         CROSS JOIN unnest($4::text[], $5::int[]) AS e(endpoint, n)
         CROSS JOIN LATERAL generate_series(1, e.n)`,
        [
          o.source ?? 'datoms',
          o.status ?? 200,
          o.ages,
          o.endpoints.map((e) => e[0]),
          o.endpoints.map((e) => e[1]),
        ],
      );

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      api = await createDbApp(testDb.adminUrl);
      api.app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY).ttlMs = 0;
      await admin.query(
        `SELECT core.create_range_partitions('integration.api_call', 'day', current_date - 32, 33)`,
      );
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('budget windows', () => {
      beforeEach(async () => {
        await admin.query('DELETE FROM integration.api_call');
      });

      it('no calls: every count is 0 and nothing is invented for the newest call', async () => {
        const b = (await health()).budget!;
        expect(b.windows).toHaveLength(3);
        for (const w of b.windows) {
          expect(w).toEqual({
            window: w.window,
            calls: 0,
            listCalls: 0,
            bulkCalls: 0,
            eventCalls: 0,
            siteCalls: 0,
            credits: 0,
            errors: 0,
            rateLimited: 0,
          });
        }
        expect(b.lastCallAt).toBeNull();
        expect(b.latestRateLimit).toBeNull();
      });

      it('every endpoint in every window: the parts add up to the calls, at the window edges too', async () => {
        await insertCalls({ ages: AGES, endpoints: ENDPOINTS });
        // Another source's calls never count against DATOMS.
        await insertCalls({ ages: AGES, endpoints: ENDPOINTS, source: 'sample' });
        const w = await windows();
        // 2, 4 and 6 of the 7 ages are inside; an endpoint without its own count goes to `bulkCalls` (docs/10).
        for (const [name, ages] of [
          ['1h', 2],
          ['24h', 4],
          ['30d', 6],
        ] as const) {
          expect(w[name], name).toMatchObject({
            calls: ages * 15,
            listCalls: ages * 1,
            eventCalls: ages * 2,
            siteCalls: ages * 3,
            bulkCalls: ages * (4 + 5),
            credits: ages * 4 * 22,
          });
          const x = w[name]!;
          expect(x.listCalls + x.eventCalls + x.siteCalls! + x.bulkCalls).toBe(x.calls);
        }
      });

      it.each(ENDPOINTS.map((e) => e[0]))(
        'only %s calls: the other parts are 0 and bulkCalls is never negative',
        async (endpoint) => {
          await insertCalls({ ages: ['1 minute'], endpoints: [[endpoint, 3]] });
          const x = (await windows())['1h']!;
          const parts: Record<string, number | undefined> = {
            'assets.list': x.listCalls,
            'events.list': x.eventCalls,
            'sites.list': x.siteCalls,
          };
          for (const [name, n] of Object.entries(parts)) {
            expect(n, name).toBe(name === endpoint ? 3 : 0);
          }
          expect(x.bulkCalls).toBe(endpoint in parts ? 0 : 3);
          expect(x.calls).toBe(3);
        },
      );

      it('failed and rate-limited events and sites calls stay in their own column and in the errors', async () => {
        await insertCalls({ ages: ['1 minute'], endpoints: [['events.list', 2]], status: 403 });
        await insertCalls({ ages: ['1 minute'], endpoints: [['sites.list', 3]], status: 429 });
        await insertCalls({ ages: ['1 minute'], endpoints: [['telemetry.bulk', 1]] });
        expect((await windows())['1h']).toMatchObject({
          calls: 6,
          eventCalls: 2,
          siteCalls: 3,
          bulkCalls: 1,
          listCalls: 0,
          errors: 5,
          rateLimited: 3,
        });
      });
    });

    describe('the events card', () => {
      const details = (over: Record<string, unknown> = {}) => ({
        job: 'events_sync',
        mode: 'live',
        state: 'on',
        windows: [],
        calls: 1,
        received: 0,
        inserted: 0,
        alreadyStored: 0,
        linked: 0,
        unresolved: 0,
        invalid: 0,
        paramsDropped: 0,
        positionRedacted: 0,
        historySkipped: 0,
        timeChanged: 0,
        readThrough: null,
        warnings: [],
        ...over,
      });
      const run = (ago: string, status: string, d: unknown) =>
        admin.query(
          `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
           VALUES ('datoms', 'events_sync', now() - $1::interval, now() - $1::interval + interval '1 second', $2,
                   $3::jsonb)`,
          [ago, status, d === null ? null : JSON.stringify(d)],
        );
      const eventsJob = async () => {
        const j = (await health()).jobs.find((x) => x.job === 'events_sync');
        if (!j) throw new Error('no events_sync job');
        return j;
      };

      beforeEach(async () => {
        await admin.query(`DELETE FROM integration.sync_run WHERE job = 'events_sync'`);
      });

      it('a stale forbidden run stays the last run with its own time; the 24 h numbers do not repeat it', async () => {
        await run(
          '3 days',
          'skipped',
          details({ state: 'forbidden', warnings: [{ code: 'events_forbidden' }] }),
        );
        const j = await eventsJob();
        expect(j.lastRun).toMatchObject({
          status: 'skipped',
          details: { state: 'forbidden', warnings: [{ code: 'events_forbidden' }] },
        });
        const age = Date.now() - new Date(j.lastRun!.startedAt).getTime();
        expect(age).toBeGreaterThan(3 * 86_400_000 - 60_000);
        expect([j.runs24h, j.skipped24h, j.warnings24h.length]).toEqual([0, 0, 0]);
        expect([j.lastSuccessAt, j.lastCompletedAt]).toEqual([null, null]);
      });

      it('once events are read again the last run is `on`; the old code is only in the 24 h list', async () => {
        await run(
          '2 hours',
          'skipped',
          details({ state: 'disabled', calls: 0, warnings: [{ code: 'events_disabled' }] }),
        );
        await run('1 minute', 'ok', details({ readThrough: '2026-11-27T08:45:00.000Z' }));
        const j = await eventsJob();
        expect(j.lastRun?.details).toMatchObject({ state: 'on', warnings: [] });
        expect(j.warnings24h.map((w) => [w.code, w.runs])).toEqual([['events_disabled', 1]]);
      });

      it.each([
        ['no details stored', null, 'none'],
        ["another job's details", { ...details(), job: 'maintenance' }, 'unreadable'],
        ['an unknown warning code', details({ warnings: [{ code: 'brand_new' }] }), 'unreadable'],
        [
          'too large',
          details({ warnings: Array.from({ length: 1000 }, () => ({ code: 'events_disabled' })) }),
          'too_large',
        ],
      ])('%s: details null with the reason, never part of them', async (_name, stored, state) => {
        await run('1 minute', 'ok', stored);
        const j = await eventsJob();
        expect(j.lastRun).toMatchObject({ detailsState: state, details: null, status: 'ok' });
        const page = integrationRunPageSchema.parse(
          (await api.get('/v1/admin/integrations/runs?job=events_sync')).json(),
        );
        expect(page.items).toEqual([j.lastRun]);
      });
    });
  },
);
