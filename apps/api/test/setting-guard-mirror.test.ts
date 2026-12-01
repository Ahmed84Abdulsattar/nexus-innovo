import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { ADMIN_EDITABLE_SETTINGS } from '@nexus/shared';

/**
 * S8-01 review L1: the database trigger core.guard_setting_write() allows exactly the keys of
 * ADMIN_EDITABLE_SETTINGS, with the same bounds. The two lists are written twice (zod and SQL), so this test
 * compares them.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'settings trigger mirrors ADMIN_EDITABLE_SETTINGS',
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

    it('lists the same keys', async () => {
      const def = await admin.query<{ def: string }>(
        `SELECT pg_get_functiondef('core.guard_setting_write()'::regprocedure) AS def`,
      );
      const keys = [...def.rows[0]!.def.matchAll(/WHEN '([^']+)'/g)].map((m) => m[1]!).sort();
      expect(keys).toEqual(Object.keys(ADMIN_EDITABLE_SETTINGS).sort());
    });

    it('accepts and refuses the same values: both bounds, just outside, fractions and non-numbers', async () => {
      const c = new pg.Client({ connectionString: db.adminUrl });
      await c.connect();
      try {
        await c.query('SET ROLE nexus_api');
        for (const [key, schema] of Object.entries(ADMIN_EDITABLE_SETTINGS)) {
          const lo = schema.minValue!;
          const hi = schema.maxValue!;
          const tryWrite = async (value: unknown): Promise<boolean> => {
            const sp = 'SAVEPOINT s';
            await c.query('BEGIN');
            await c.query(sp);
            try {
              await c.query(`UPDATE core.setting SET value = $2::jsonb WHERE key = $1`, [
                key,
                JSON.stringify(value),
              ]);
              return true;
            } catch {
              return false;
            } finally {
              await c.query('ROLLBACK');
            }
          };
          for (const v of [
            lo,
            hi,
            lo + 1,
            hi - 1,
            lo - 1,
            hi + 1,
            lo + 0.5,
            '60',
            null,
            true,
            [lo],
          ]) {
            const sqlOk = await tryWrite(v);
            expect(sqlOk, `${key} = ${JSON.stringify(v)}`).toBe(schema.safeParse(v).success);
          }
        }
      } finally {
        await c.end();
      }
    });

    it('refuses the API role both location privacy lists, also a "show everything" value (Q71, Q55)', async () => {
      const seeded = await admin.query<{ value: unknown }>(
        `SELECT value FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids'`,
      );
      // Migration 0013 seeds the known categories that are not withheld.
      expect(seeded.rows[0]?.value).toEqual(['18', '71', '79', '93', '133', '135']);
      const c = new pg.Client({ connectionString: db.adminUrl });
      await c.connect();
      try {
        await c.query('SET ROLE nexus_api');
        for (const key of [
          'privacy.location_reviewed_category_ids',
          'privacy.location_withheld_category_ids',
        ]) {
          for (const value of [['18', '67', '999'], [], 1]) {
            const code = await c
              .query(`UPDATE core.setting SET value = $2::jsonb WHERE key = $1`, [
                key,
                JSON.stringify(value),
              ])
              .then(
                () => undefined,
                (e: { code?: string }) => e.code,
              );
            expect(code, `${key} = ${JSON.stringify(value)}`).toBe('42501');
          }
        }
      } finally {
        await c.end();
      }
      const after = await admin.query<{ value: unknown }>(
        `SELECT value FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids'`,
      );
      expect(after.rows[0]?.value).toEqual(seeded.rows[0]?.value);
    });
  },
);
