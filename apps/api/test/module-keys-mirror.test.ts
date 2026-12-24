import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { FEED_KINDS, MODULE_FEATURE_FLAGS, MODULE_FEED_KINDS, MODULE_KEYS } from '@nexus/shared';

/**
 * P2-02: the module keys and feed kinds are written twice, in `packages/shared/src/schemas/modules.ts` (zod) and in
 * the CHECKs of `core.project_module` (migration 0026), so this test compares them. It also checks that every
 * feature flag a module names exists, and that the modules an API session may write are the static ones.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'core.project_module mirrors the shared module lists',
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

    const quoted = (text: string): string[] =>
      [...text.matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort();
    const check = async (name: string): Promise<string[]> => {
      const { rows } = await admin.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'core.project_module'::regclass AND conname = $1`,
        [name],
      );
      return quoted(rows[0]!.def);
    };

    it('the CHECK on module_key lists MODULE_KEYS', async () => {
      expect(await check('project_module_key_chk')).toEqual([...MODULE_KEYS].sort());
    });

    it('the CHECK on feed_kind lists FEED_KINDS', async () => {
      expect(await check('project_module_feed_kind_chk')).toEqual([...FEED_KINDS].sort());
    });

    it('every feature flag a module names exists, and is off in a new database', async () => {
      const names = Object.values(MODULE_FEATURE_FLAGS).filter(
        (f): f is NonNullable<typeof f> => f !== null,
      );
      const { rows } = await admin.query<{ key: string; enabled: boolean }>(
        `SELECT key, enabled FROM core.feature_flag WHERE key = ANY($1) ORDER BY key`,
        [names],
      );
      expect(rows).toEqual([...names].sort().map((key) => ({ key, enabled: false })));
    });

    it('an API session may write exactly the static modules', async () => {
      const { rows } = await admin.query<{ def: string }>(
        `SELECT pg_get_functiondef('core.project_module_api_guard()'::regprocedure) AS def`,
      );
      const lists = [...rows[0]!.def.matchAll(/module_key NOT IN \(([^)]*)\)/g)].map((m) =>
        quoted(m[1]!),
      );
      const staticModules = MODULE_KEYS.filter((key) => MODULE_FEED_KINDS[key] === 'static').sort();
      expect(lists.length).toBeGreaterThan(0);
      for (const list of lists) expect(list).toEqual(staticModules);
    });
  },
);
