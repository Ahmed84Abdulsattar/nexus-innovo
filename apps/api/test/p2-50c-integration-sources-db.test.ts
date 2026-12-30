import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  INTEGRATION_HEALTH_JOBS,
  integrationHealthSchema,
  integrationSourceListSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * P2-50c: GET /v1/admin/integrations/sources, the source systems for the health screen (Q691). Every code of
 * `core.source_system`, enabled or not (as the health route takes them, Q670), with the jobs its health answer lists
 * and its newest run as stored. The runs are written as the worker writes them. Every name is made up.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'GET /v1/admin/integrations/sources (P2-50c, PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;

    const addRun = async (
      source: string,
      job: string,
      ago: string,
      status: string,
    ): Promise<string> =>
      (
        await admin.query<{ id: string }>(
          `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status)
           VALUES ($1, $2, now() - $3::interval,
                   CASE WHEN $4 = 'running' THEN NULL ELSE now() - $3::interval + interval '1 second' END, $4)
           RETURNING id::text AS id`,
          [source, job, ago, status],
        )
      ).rows[0]!.id;
    const sources = async () => {
      const res = await t.get('/v1/admin/integrations/sources');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return integrationSourceListSchema.parse(res.json()).items;
    };
    const one = async (code: string) => (await sources()).find((s) => s.sourceSystem === code);

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      t = await createDbApp(testDb.adminUrl, {
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
    }, 120_000);

    afterAll(async () => {
      await t?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    beforeEach(async () => {
      await admin.query('DELETE FROM integration.sync_run');
    });

    it('lists every code of core.source_system, enabled or not, by code, with its health jobs', async () => {
      const table = (
        await admin.query<{ code: string; name: string; enabled: boolean }>(
          `SELECT code, name, enabled FROM core.source_system ORDER BY code COLLATE "C"`,
        )
      ).rows;
      const items = await sources();
      expect(items).toEqual(
        table.map((row) => ({
          sourceSystem: row.code,
          sourceName: row.name,
          enabled: row.enabled,
          jobs: INTEGRATION_HEALTH_JOBS[row.code] ?? [],
          lastRun: null,
        })),
      );
      // The model source is listed with its own job; `enabled` is the row's (the Q717 kill switch), checked above.
      expect(items.find((s) => s.sourceSystem === 'autodesk_forma')).toMatchObject({
        jobs: ['bim_source_sync'],
      });
      expect((await one('datoms'))!.jobs).toEqual([
        'catalogue_sync',
        'asset_state',
        'live_poll',
        'rollup',
        'maintenance',
        'events_sync',
      ]);
      // A source with no health job (the registry code of migration 0028): listed, with no job and no run.
      expect(await one('bim')).toMatchObject({ jobs: [], lastRun: null });
    });

    it('a code added to the table is listed at once, with no job: nothing is a fixed list but the jobs', async () => {
      await admin.query(
        `INSERT INTO core.source_system (code, name, enabled) VALUES ('p2_50c_sample', 'Sample source', false)`,
      );
      try {
        expect(await one('p2_50c_sample')).toEqual({
          sourceSystem: 'p2_50c_sample',
          sourceName: 'Sample source',
          enabled: false,
          jobs: [],
          lastRun: null,
        });
        // The health route takes the same code (Q670).
        expect(
          (await t.get('/v1/admin/integrations/health?sourceSystem=p2_50c_sample')).statusCode,
        ).toBe(200);
      } finally {
        await admin.query(`DELETE FROM core.source_system WHERE code = 'p2_50c_sample'`);
      }
    });

    it('health says whether the source is enabled, as the source list does (P2-50c F2)', async () => {
      await admin.query(
        `INSERT INTO core.source_system (code, name, enabled)
         VALUES ('p2_50c_off', 'Switched off', false), ('p2_50c_on', 'Switched on', true)`,
      );
      try {
        const health = async (code: string) => {
          const res = await t.get(`/v1/admin/integrations/health?sourceSystem=${code}`);
          expect(res.statusCode).toBe(200);
          return integrationHealthSchema.parse(res.json());
        };
        expect(await health('p2_50c_off')).toMatchObject({
          sourceSystem: 'p2_50c_off',
          enabled: false,
          jobs: [],
        });
        expect(await health('p2_50c_on')).toMatchObject({
          sourceSystem: 'p2_50c_on',
          enabled: true,
        });
        // Every listed source: the same value in both answers, the row's.
        for (const item of await sources()) {
          expect((await health(item.sourceSystem)).enabled, item.sourceSystem).toBe(item.enabled);
        }
      } finally {
        await admin.query(
          `DELETE FROM core.source_system WHERE code IN ('p2_50c_off', 'p2_50c_on')`,
        );
      }
    });

    it('the newest run of the source own jobs, with its job and status as stored', async () => {
      await addRun('datoms', 'live_poll', '1 hour', 'ok');
      await addRun('datoms', 'catalogue_sync', '30 minutes', 'failed');
      // Nexus's own jobs are listed with DATOMS (`jobs`), but their rows carry `nexus`: a newer Nexus run never
      // hides the failing DATOMS run (review N1).
      await addRun('nexus', 'maintenance', '2 minutes', 'ok');
      await addRun('nexus', 'rollup', '1 minute', 'ok');
      await addRun('autodesk_forma', 'bim_source_sync', '3 hours', 'running');
      const datoms = await one('datoms');
      expect(datoms!.jobs).toContain('maintenance');
      expect(datoms!.lastRun).toEqual({
        job: 'catalogue_sync',
        status: 'failed',
        startedAt: expect.any(String),
      });
      expect(await one('autodesk_forma')).toMatchObject({
        lastRun: { job: 'bim_source_sync', status: 'running' },
      });
      // A newer run of a job the source does not list, or of another source, does not count.
      await addRun('autodesk_forma', 'live_poll', '1 minute', 'ok');
      await addRun('datoms', 'bim_source_sync', '1 minute', 'ok');
      expect((await one('datoms'))!.lastRun).toMatchObject({ job: 'catalogue_sync' });
      expect((await one('autodesk_forma'))!.lastRun).toMatchObject({ job: 'bim_source_sync' });
      expect((await one('bim'))!.lastRun).toBeNull();
    });

    it('a code longer than the 60 characters health takes is not listed (review N2)', async () => {
      const long = 'p2_50c_' + 'x'.repeat(54);
      const max = 'p2_50c_' + 'y'.repeat(53);
      expect([long.length, max.length]).toEqual([61, 60]);
      await admin.query(
        `INSERT INTO core.source_system (code, name, enabled) VALUES ($1, 'Too long', true), ($2, 'At the limit', true)`,
        [long, max],
      );
      try {
        const codes = (await sources()).map((s) => s.sourceSystem);
        expect(codes).toContain(max);
        expect(codes).not.toContain(long);
        expect((await t.get(`/v1/admin/integrations/health?sourceSystem=${max}`)).statusCode).toBe(
          200,
        );
        expect((await t.get(`/v1/admin/integrations/health?sourceSystem=${long}`)).statusCode).toBe(
          422,
        );
      } finally {
        await admin.query(`DELETE FROM core.source_system WHERE code IN ($1, $2)`, [long, max]);
      }
    });

    it('two runs with one start time: the higher id is the newest, as in the health answer', async () => {
      const at = '2026-12-30T08:00:00Z';
      await admin.query(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status)
         VALUES ('datoms', 'live_poll', $1, $1, 'ok'), ('datoms', 'asset_state', $1, $1, 'skipped')`,
        [at],
      );
      expect((await one('datoms'))!.lastRun).toEqual({
        job: 'asset_state',
        status: 'skipped',
        startedAt: new Date(at).toISOString(),
      });
    });

    it('is admin-only, like health (admin.integrations)', async () => {
      for (const user of ['leadership', 'project_manager', 'site_user', 'viewer']) {
        expect((await t.get('/v1/admin/integrations/sources', user)).statusCode, user).toBe(403);
      }
      expect(
        (await t.app.inject({ method: 'GET', url: '/v1/admin/integrations/sources' })).statusCode,
      ).toBe(401);
    });
  },
);
