import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl } from '../src/testing.js';

/**
 * Migration 0036_project_module_worker_columns (P2-50b; docs/06 section 3 item 20 and section 9), its down (review
 * N4): the worker's column grants on core.project_module go back to the table-wide INSERT and UPDATE of 0026 and the index
 * bim.floor_plan_live_item_idx goes; up (and roles.sql after it) narrows the grants again and makes the index.
 */
const FROM_0036 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0036_project_module_worker_columns')
  .sort();

describe.skipIf(testDatabaseAdminUrl === undefined)(
  '0036_project_module_worker_columns (PostgreSQL)',
  () => {
    it('down gives back the table-wide INSERT and UPDATE; up gives the column lists again', async () => {
      const fresh = await createTestDatabase();
      const c = new pg.Client({ connectionString: fresh.adminUrl });
      await c.connect();
      const state = async () =>
        (
          await c.query(
            `SELECT has_table_privilege('nexus_worker', 'core.project_module', 'INSERT') AS table_insert,
                    has_table_privilege('nexus_worker', 'core.project_module', 'UPDATE') AS table_update,
                    has_column_privilege('nexus_worker', 'core.project_module', 'connected_at', 'INSERT') AS connected_at_insert,
                    has_column_privilege('nexus_worker', 'core.project_module', 'module_key', 'UPDATE') AS key_update,
                    has_column_privilege('nexus_worker', 'core.project_module', 'last_data_at', 'INSERT') AS data_insert,
                    has_column_privilege('nexus_worker', 'core.project_module', 'retired_at', 'UPDATE') AS retired_update,
                    has_table_privilege('nexus_worker', 'core.project_module', 'DELETE') AS table_delete,
                    to_regclass('bim.floor_plan_live_item_idx') IS NOT NULL AS item_idx`,
          )
        ).rows[0];
      const narrowed = {
        table_insert: false,
        table_update: false,
        connected_at_insert: false,
        key_update: false,
        data_insert: true,
        retired_update: true,
        table_delete: false,
        item_idx: true,
      };
      try {
        expect(await state()).toEqual(narrowed);
        const down = await migrate({
          url: fresh.adminUrl,
          direction: 'down',
          count: FROM_0036.length,
          confirmDatabase: fresh.name,
        });
        expect([...down.applied].sort()).toEqual(FROM_0036);
        // The grant of 0026, for every column; still no DELETE. The index of the live links of a file is gone.
        expect(await state()).toEqual({
          table_insert: true,
          table_update: true,
          connected_at_insert: true,
          key_update: true,
          data_insert: true,
          retired_update: true,
          table_delete: false,
          item_idx: false,
        });

        const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
        expect([...up.applied].sort()).toEqual(FROM_0036);
        expect(await state()).toEqual(narrowed);
      } finally {
        await c.end();
        await fresh.drop();
      }
    });
  },
);
