import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl } from '../src/testing.js';

/**
 * Migration 0035_bim_model_sync (P2-50; docs/06 section 3 item 27), its down (review L2): the flag project.bim goes
 * off, the guard of bim.model_version loses the step retired -> syncing, and the three columns go; up brings all of
 * it back.
 */

/** 0035 and every migration after it: the down reverts them all, so a later migration does not break this test. */
const FROM_0035 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0035_bim_model_sync')
  .sort();

describe.skipIf(testDatabaseAdminUrl === undefined)('0035_bim_model_sync (PostgreSQL)', () => {
  it('down turns the flag off, gives the guard its old steps back and drops the columns; up brings them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const state = async () =>
      (
        await c.query(
          `SELECT (SELECT enabled FROM core.feature_flag WHERE key = 'project.bim') AS flag,
                  (SELECT prosrc LIKE '%(''retired'', ''syncing'')%' FROM pg_proc
                    WHERE oid = 'bim.model_version_guard'::regproc) AS guard_step,
                  (SELECT array_agg(attrelid::regclass::text || '.' || attname ORDER BY attname)
                     FROM pg_attribute
                    WHERE attrelid IN ('bim.source_project'::regclass, 'bim.source_item'::regclass)
                      AND attname IN ('job_number', 'job_number_misses', 'model_sync_failed_at')
                      AND NOT attisdropped) AS columns`,
        )
      ).rows[0];
    const on = {
      flag: true,
      guard_step: true,
      columns: [
        'bim.source_project.job_number',
        'bim.source_project.job_number_misses',
        'bim.source_item.model_sync_failed_at',
      ],
    };
    try {
      expect(await state()).toEqual(on);
      const down = await migrate({
        url: fresh.adminUrl,
        direction: 'down',
        count: FROM_0035.length,
        confirmDatabase: fresh.name,
      });
      expect([...down.applied].sort()).toEqual(FROM_0035);
      expect(await state()).toEqual({ flag: false, guard_step: false, columns: null });

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect([...up.applied].sort()).toEqual(FROM_0035);
      expect(await state()).toEqual(on);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
