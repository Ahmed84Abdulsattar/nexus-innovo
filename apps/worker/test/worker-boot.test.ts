import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../src/worker.module.js';

/**
 * The whole worker, started like main.ts does: leader lock, scheduler, fixture connector (no
 * DATOMS_LIVE), catalogue sync on start. Locks are per database, so a worker running on the same
 * server cannot interfere with this fresh test database.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'worker boot (fixtures, PostgreSQL)',
  { timeout: 60_000 },
  () => {
    let testDb: TestDatabase;
    const saved = { ...process.env };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
    });
    afterAll(async () => {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
      await testDb?.drop();
    });

    it('takes the leader lock, runs the catalogue sync on start from fixtures, and releases the lock on shutdown', async () => {
      Object.assign(process.env, {
        APP_ENV: 'local',
        WORKER_DATABASE_URL: testDb.adminUrl,
        DATOMS_LIVE: 'false',
        DATOMS_MAX_SHARE_CEILING: '0.1',
      });
      delete process.env['DATOMS_TOKEN'];

      const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
      await moduleRef.init();

      const admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      try {
        // Wait for the finished run: the sync_run row is written after the assets, so polling on
        // the asset count alone races the end of the job on a slow CI runner.
        const runQuery = `SELECT status, details->>'inserted' AS inserted, details->'sites'->>'state' AS sites,
                                 details->'warnings' AS warnings
                            FROM integration.sync_run WHERE job = 'catalogue_sync'`;
        let run = await admin.query(runQuery);
        for (let i = 0; i < 300 && run.rows.length === 0; i++) {
          await new Promise((r) => setTimeout(r, 100));
          run = await admin.query(runQuery);
        }
        // D21-06e: the site list is read first; its synthetic fixture walk holds one invalid row, so the run is
        // `partial` with `sites_incomplete` only (the asset walk itself is complete).
        expect(run.rows).toEqual([
          {
            status: 'partial',
            inserted: '22',
            sites: 'read',
            warnings: [{ code: 'sites_incomplete', listed: 5, total: 6 }],
          },
        ]);
        const assets = Number(
          (await admin.query('SELECT count(*) AS n FROM core.asset')).rows[0].n,
        );
        expect(assets).toBe(22);

        // S3-03: the first live poll and the asset-state sync follow the catalogue sync, on fixtures,
        // and neither fails. The seeded dev scope is 4 ids (id mode, 4 credits).
        const jobRun = (job: string) =>
          admin.query(`SELECT status, details FROM integration.sync_run WHERE job = $1`, [job]);
        let poll = await jobRun('live_poll');
        let state = await jobRun('asset_state');
        for (let i = 0; i < 300 && (poll.rows.length === 0 || state.rows.length === 0); i++) {
          await new Promise((r) => setTimeout(r, 100));
          poll = await jobRun('live_poll');
          state = await jobRun('asset_state');
        }
        // The recorded packets are weeks old, older than the packet partitions: values are written,
        // the history rows are skipped and counted, so the first poll is `partial`, never `failed`.
        expect(['ok', 'partial']).toContain(poll.rows[0].status);
        expect(poll.rows[0]).toMatchObject({
          details: { requestMode: 'ids', requested: 4, written: 4, mode: 'fixtures' },
        });
        expect(state.rows[0]).toMatchObject({ status: 'ok', details: { seen: 22, unknown: 0 } });
        expect(
          Number(
            (await admin.query('SELECT count(*) AS n FROM telemetry.latest_packet')).rows[0].n,
          ),
        ).toBe(4);
        expect(
          (await admin.query(`SELECT 1 FROM integration.sync_run WHERE status = 'failed'`))
            .rowCount,
        ).toBe(0);

        // The lock is held by a session of this worker.
        const held = await admin.query(
          `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        expect(Number(held.rows[0].n)).toBe(1);

        await moduleRef.close(); // shutdown hooks: stop schedule, wait for jobs, release the lock
        const after = await admin.query(
          `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        expect(Number(after.rows[0].n)).toBe(0);
      } finally {
        await admin.end();
      }
    });
  },
);
