import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS,
  RUN_DETAILS_MAX_CHARS,
  SYNC_NOT_SHOWN_MAX,
  integrationHealthSchema,
  integrationRunPageSchema,
  type SyncNotShownItem,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ADMIN_INTEGRATIONS_REPOSITORY,
  PostgresAdminIntegrationsRepository,
} from '../src/modules/admin-integrations/admin-integrations.repository.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * P2-50b: integration health per source system, and the model source's `notShown[]` list in it (P2-50, Q610).
 * The runs are written as the worker writes them (`source_system = 'autodesk_forma'`, details of
 * `bimSourceSyncDetailsSchema`). Every name is made up.
 */
const SOURCE = 'autodesk_forma';

const written = { seen: 0, inserted: 0, updated: 0, retired: 0, revived: 0 };
const bimDetails = (notShown: SyncNotShownItem[], extra: Record<string, unknown> = {}) => ({
  job: 'bim_source_sync',
  projects: { ...written, listed: true, complete: true },
  walks: { ...written, due: 0, done: 0, complete: 0, left: 0 },
  versions: { ...written, files: 1, read: 1, left: 0 },
  steps: [{ name: 'model-sync', status: 'ok', read: 1, written: 1 }],
  calls: 3,
  warnings: [],
  notShown,
  notShownCount: notShown.length,
  notShownTruncated: false,
  ...extra,
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'GET /v1/admin/integrations/health?sourceSystem= (P2-50b, PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let projectId: string;

    const line = (name: string): SyncNotShownItem => ({
      kind: 'floor_plan',
      projectId,
      name,
      reason: 'no_view_for_level',
    });
    const addRun = async (ago: string, details: unknown): Promise<void> => {
      await admin.query(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
         VALUES ($1, 'bim_source_sync', now() - $2::interval, now() - $2::interval + interval '1 second', 'ok', $3::jsonb)`,
        [SOURCE, ago, JSON.stringify(details)],
      );
    };
    const health = async (query = `?sourceSystem=${SOURCE}`) => {
      const res = await t.get(`/v1/admin/integrations/health${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return integrationHealthSchema.parse(res.json());
    };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query('DELETE FROM integration.sync_run');
      projectId = (
        await admin.query<{ id: string }>(
          `INSERT INTO core.project (name, code) VALUES ('P2-50b health project', 'JOB-P2-50B') RETURNING id`,
        )
      ).rows[0]!.id;
      t = await createDbApp(testDb.adminUrl, {
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
      t.app.get<PostgresAdminIntegrationsRepository>(ADMIN_INTEGRATIONS_REPOSITORY).ttlMs = 0;
    }, 120_000);

    afterAll(async () => {
      await t?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    it('lists the jobs of the source asked, with its own counts, and none of DATOMS', async () => {
      const empty = await health();
      expect(empty.sourceSystem).toBe(SOURCE);
      expect(empty.jobs.map((j) => j.job)).toEqual(['bim_source_sync']);
      expect(empty.jobs[0]!.lastRun).toBeNull();
      expect(empty.jobs[0]!.notShownRun).toBeNull();
      // The model source records no integration.api_call rows: its budget is not known (Q676), never zeros.
      expect(empty.budget).toBeNull();
      expect(empty.linkTodos.every((l) => l.open === 0)).toBe(true);
      // The default stays DATOMS, and its jobs are the phase 1 list.
      const datoms = await health('');
      expect(datoms.sourceSystem).toBe('datoms');
      // DATOMS records its calls: zeros are real counts there.
      expect(datoms.budget!.windows.every((w) => w.calls === 0)).toBe(true);
      expect(datoms.jobs.every((j) => j.notShownRun === null)).toBe(true);
      expect(datoms.jobs.map((j) => j.job)).toEqual([
        'catalogue_sync',
        'asset_state',
        'live_poll',
        'rollup',
        'maintenance',
        'events_sync',
      ]);
    });

    it('answers 422 for a code core.source_system does not have, and for a bad one', async () => {
      for (const query of [
        '?sourceSystem=no_such_source',
        `?sourceSystem=${'x'.repeat(61)}`,
        '?other=1',
      ]) {
        expect((await t.get(`/v1/admin/integrations/health${query}`)).statusCode, query).toBe(422);
      }
    });

    it('returns the newest run of the source with its full notShown list', async () => {
      await addRun('2 hours', bimDetails([line('Old floor')]));
      await addRun('1 minute', bimDetails([line('B1'), line('B2')]));
      const job = (await health()).jobs[0]!;
      expect(job.lastRun).toMatchObject({ job: 'bim_source_sync', detailsState: 'ok' });
      expect(job.lastRun!.details).toMatchObject({
        notShown: [line('B1'), line('B2')],
        notShownCount: 2,
        notShownTruncated: false,
      });
      expect(job.runs24h).toBe(2);
      // The newest run has its own list, so there is no older one to name.
      expect(job.notShownRun).toBeNull();
      // The run list reads the same job's rows of its own source.
      const page = integrationRunPageSchema.parse(
        (await t.get('/v1/admin/integrations/runs?job=bim_source_sync')).json(),
      );
      expect(page.items.map((r) => r.details?.notShownCount)).toEqual([2, 1]);
    });

    it('a full list of 200 lines with long names passes in health, and is cut in the run list', async () => {
      const lines = Array.from({ length: SYNC_NOT_SHOWN_MAX }, (_, i) =>
        line(`Floor ${String(i).padStart(3, '0')} ${'n'.repeat(290)}`),
      );
      const details = bimDetails(lines);
      expect(JSON.stringify(details).length).toBeGreaterThan(RUN_DETAILS_MAX_CHARS);
      expect(JSON.stringify(details).length).toBeLessThan(HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS);
      await addRun('30 seconds', details);

      const job = (await health()).jobs[0]!;
      expect(job.lastRun!.detailsState).toBe('ok');
      expect(job.lastRun!.details!.notShown).toEqual(lines);
      expect(job.lastRun!.details!.notShownTruncated).toBe(false);

      const page = integrationRunPageSchema.parse(
        (await t.get('/v1/admin/integrations/runs?job=bim_source_sync&limit=1')).json(),
      );
      const cut = page.items[0]!;
      expect(cut.detailsState).toBe('ok');
      expect(JSON.stringify(cut.details).length).toBeLessThanOrEqual(RUN_DETAILS_MAX_CHARS);
      // The first lines, in the worker's order; the count stays the real one.
      const kept = cut.details!.notShown!;
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(SYNC_NOT_SHOWN_MAX);
      expect(kept).toEqual(lines.slice(0, kept.length));
      expect(cut.details!.notShownCount).toBe(SYNC_NOT_SHOWN_MAX);
      expect(cut.details!.notShownTruncated).toBe(true);
    });

    it('a list over the health limit is cut there too, from its end, and says so', async () => {
      // Every quote takes two characters in JSON: 200 lines of 300 of them pass 100,000.
      const lines = Array.from({ length: SYNC_NOT_SHOWN_MAX }, (_, i) =>
        line(`${String(i).padStart(3, '0')}${'"'.repeat(297)}`),
      );
      const details = bimDetails(lines, { notShownCount: 250, notShownTruncated: true });
      expect(JSON.stringify(details).length).toBeGreaterThan(HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS);
      await addRun('10 seconds', details);

      const run = (await health()).jobs[0]!.lastRun!;
      expect(run.detailsState).toBe('ok');
      expect(JSON.stringify(run.details).length).toBeLessThanOrEqual(
        HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS,
      );
      const kept = run.details!.notShown!;
      expect(kept.length).toBeGreaterThan(100);
      expect(kept.length).toBeLessThan(SYNC_NOT_SHOWN_MAX);
      expect(kept).toEqual(lines.slice(0, kept.length));
      expect(run.details!.notShownCount).toBe(250);
      expect(run.details!.notShownTruncated).toBe(true);
    });

    it('keeps the older list, and names its run, when the newest run made none (Q675)', async () => {
      await addRun('3 seconds', bimDetails([line('Kept B1'), line('Kept B2')]));
      const listRunId = (
        await admin.query<{ id: string }>(
          `SELECT id::text AS id FROM integration.sync_run ORDER BY started_at DESC, id DESC LIMIT 1`,
        )
      ).rows[0]!.id;
      // A run cut by its time limit: the model sync step did not run, so no list and no counts of one.
      const {
        notShown: _n,
        notShownCount: _c,
        notShownTruncated: _t,
        ...cutShort
      } = bimDetails([], { steps: [] });
      void [_n, _c, _t];
      await addRun('1 second', cutShort);

      const job = (await health()).jobs[0]!;
      expect(job.lastRun!.detailsState).toBe('ok');
      expect(job.lastRun!.details).not.toHaveProperty('notShown');
      expect(job.lastRun!.id).not.toBe(listRunId);
      expect(job.notShownRun).toEqual({
        id: listRunId,
        startedAt: expect.any(String),
        notShown: [line('Kept B1'), line('Kept B2')],
        notShownCount: 2,
        notShownTruncated: false,
      });
      expect(Date.parse(job.notShownRun!.startedAt)).toBeLessThan(
        Date.parse(job.lastRun!.startedAt),
      );

      // A list older than 92 days is not read: with only that one, there is none.
      await admin.query(
        `UPDATE integration.sync_run SET started_at = started_at - interval '93 days', finished_at = finished_at - interval '93 days'
          WHERE job = 'bim_source_sync' AND details ? 'notShown'`,
      );
      expect((await health()).jobs[0]!.notShownRun).toBeNull();
    });
  },
);
