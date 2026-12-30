import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * P2-26, the phase 2 QA pass: two hard rules of CLAUDE.md checked on the migrated database as a whole, read from
 * the catalogue, so a table a later migration adds is covered the day it is added (the per-table grant tests of
 * `bim.test.ts`, `bim-source.test.ts` and `hardening.test.ts` name their tables one by one).
 *
 * - Rule 8, "never delete synced rows": a SYNCED ROW is one that carries the source key, `source_system` and
 *   `external_id`. On every such table neither service role (`nexus_api`, `nexus_worker`) has DELETE or TRUNCATE,
 *   by a grant or through a role it is a member of. Retiring is the only way a synced row goes.
 * - Rule 9, "store UTC (`timestamptz`)": no column of any Nexus schema is a `timestamp without time zone`.
 */

const NEXUS_SCHEMAS = ['core', 'access', 'telemetry', 'events', 'integration', 'audit', 'bim'];

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'P2-26 hard rules on the whole schema (PostgreSQL)',
  () => {
    let db: TestDatabase;
    let admin: pg.Client;

    beforeAll(async () => {
      db = await createTestDatabase();
      admin = new pg.Client({ connectionString: db.adminUrl });
      await admin.connect();
    });
    afterAll(async () => {
      await admin?.end();
      await db?.drop();
    });

    it('the schemas checked are every schema the migrations made, and nothing else', async () => {
      const schemas = await admin.query<{ name: string }>(
        `SELECT nspname AS name FROM pg_namespace
          WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public')
          ORDER BY 1`,
      );
      expect(schemas.rows.map((r) => r.name).sort()).toEqual([...NEXUS_SCHEMAS].sort());
    });

    it('rule 8: no service role can DELETE or TRUNCATE a synced row (a table with source_system and external_id)', async () => {
      const synced = await admin.query<{ t: string }>(
        `SELECT format('%I.%I', c.table_schema, c.table_name) AS t
           FROM information_schema.columns c
           JOIN information_schema.tables tb
             ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
          WHERE c.table_schema = ANY ($1::text[]) AND c.column_name IN ('source_system', 'external_id')
          GROUP BY c.table_schema, c.table_name
         HAVING count(*) = 2
          ORDER BY 1`,
        [NEXUS_SCHEMAS],
      );
      const tables = synced.rows.map((r) => r.t);
      // The check is not empty: the synced tables of phase 1 and of phase 2 are all found.
      expect(tables).toEqual(
        expect.arrayContaining([
          'core.asset',
          'core.building',
          'core.level',
          'core.zone',
          'bim.model',
          'bim.source_project',
        ]),
      );
      const wrong = await admin.query<{ who: string }>(
        `SELECT r || ' ' || p || ' ' || t AS who
           FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r,
                unnest($1::text[]) AS t,
                unnest(ARRAY['DELETE', 'TRUNCATE']) AS p
          WHERE has_table_privilege(r, t, p)
          ORDER BY 1`,
        [tables],
      );
      expect(wrong.rows.map((r) => r.who)).toEqual([]);
    });

    it('rule 9: no column of a Nexus schema is a timestamp without time zone', async () => {
      const columns = await admin.query<{ c: string }>(
        `SELECT format('%I.%I.%I', table_schema, table_name, column_name) AS c
           FROM information_schema.columns
          WHERE table_schema = ANY ($1::text[]) AND data_type = 'timestamp without time zone'
          ORDER BY 1`,
        [NEXUS_SCHEMAS],
      );
      expect(columns.rows.map((r) => r.c)).toEqual([]);
      // The check reads real columns: there are time columns, all of them with the time zone.
      const tz = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_schema = ANY ($1::text[]) AND data_type = 'timestamp with time zone'`,
        [NEXUS_SCHEMAS],
      );
      expect(tz.rows[0]!.n).toBeGreaterThan(20);
    });
  },
);
