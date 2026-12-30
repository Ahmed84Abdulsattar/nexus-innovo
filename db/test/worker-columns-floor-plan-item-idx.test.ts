import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl } from '../src/testing.js';

/**
 * Migration 0036_worker_columns_floor_plan_item_idx (P2-50b; docs/06 section 3 item 20 and section 9), its down (review
 * N4): the worker's column grants on core.project_module go back to the table-wide INSERT and UPDATE of 0026, the indexes
 * bim.floor_plan_live_item_idx and bim.source_project_project_idx go, and bim.api_source_item is the view of 0032
 * again; up (and roles.sql after it) gives all of it back.
 */
const FROM_0036 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0036_worker_columns_floor_plan_item_idx')
  .sort();

describe.skipIf(testDatabaseAdminUrl === undefined)(
  '0036_worker_columns_floor_plan_item_idx (PostgreSQL)',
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
                    to_regclass('bim.floor_plan_live_item_idx') IS NOT NULL AS item_idx,
                    to_regclass('bim.source_project_project_idx') IS NOT NULL AS project_idx,
                    -- PostgreSQL prints IS NOT DISTINCT FROM as NOT (... IS DISTINCT FROM ...).
                    pg_get_viewdef('bim.api_source_item'::regclass) LIKE '%IS DISTINCT FROM%' AS view_by_key`,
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
        project_idx: true,
        view_by_key: true,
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
        // The grant of 0026, for every column; still no DELETE. The two indexes are gone and the view is
        // that of 0032 again.
        expect(await state()).toEqual({
          table_insert: true,
          table_update: true,
          connected_at_insert: true,
          key_update: true,
          data_insert: true,
          retired_update: true,
          table_delete: false,
          item_idx: false,
          project_idx: false,
          view_by_key: false,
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
