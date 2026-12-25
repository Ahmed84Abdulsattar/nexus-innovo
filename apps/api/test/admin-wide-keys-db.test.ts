import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { ADMIN_WIDE_PERMISSION_KEYS } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * Q115 (migration 0022, docs/08 section 3): the admin-wide keys need all projects. The database refuses a grant to
 * a role without all projects (db/test/admin-wide-roles.test.ts); this file checks that the shared list equals the
 * database's, and the API's runtime backstop: with the triggers disabled, a scoped role given an admin-wide key
 * still cannot use it.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q115 admin-wide keys (API and database)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
    });
    afterAll(async () => {
      await admin?.end();
      await testDb?.drop();
    });

    it('ADMIN_WIDE_PERMISSION_KEYS (@nexus/shared) equals access.admin_wide_permission_keys()', async () => {
      const r = await admin.query<{ keys: string[] }>(
        `SELECT ARRAY(SELECT unnest(access.admin_wide_permission_keys()) ORDER BY 1) AS keys`,
      );
      expect(r.rows[0]?.keys).toEqual([...ADMIN_WIDE_PERMISSION_KEYS].sort());
    });

    it('with the triggers disabled, a scoped role given audit.read still gets 403 on /admin/audit', async () => {
      const triggers = [['access.role_permission', 'role_permission_admin_wide_chk']];
      for (const [table, trigger] of triggers) {
        await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      }
      let api: DbApp | undefined;
      try {
        await admin.query(
          `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'audit.read')`,
        );
        api = await createDbApp(testDb.adminUrl);
        const me = async (user: string): Promise<string[]> =>
          (await api!.get('/v1/me', user)).json<{ permissions: string[] }>().permissions;
        expect(await me('project_manager')).not.toContain('audit.read');
        expect((await api.get('/v1/admin/audit', 'project_manager')).statusCode).toBe(403);
        // The all-projects admin keeps every admin-wide key.
        expect(await me('admin')).toEqual(expect.arrayContaining([...ADMIN_WIDE_PERMISSION_KEYS]));
        expect((await api.get('/v1/admin/audit', 'admin')).statusCode).toBe(200);
      } finally {
        await api?.app.close();
        await admin.query(
          `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'audit.read'`,
        );
        for (const [table, trigger] of triggers) {
          await admin.query(`ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${trigger}`);
        }
      }
    });

    it('with the trigger disabled, a scoped role holding admin.users.manage never counts as "an admin remains"', async () => {
      // The dev seed maps one group to admin (Demo: Nexus-Admins) and one to project_manager.
      const adminGroup = '00000000-0000-4000-8000-00000000a001';
      await admin.query(
        `ALTER TABLE access.role_permission DISABLE TRIGGER role_permission_admin_wide_chk`,
      );
      let api: DbApp | undefined;
      try {
        await admin.query(
          `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.users.manage')`,
        );
        api = await createDbApp(testDb.adminUrl);
        // Both users sign in, so their token groups are recorded (the "recent member of an admin group" rule).
        expect((await api.get('/v1/me', 'project_manager')).statusCode).toBe(200);
        expect((await api.get('/v1/me', 'admin')).statusCode).toBe(200);
        // The backstop already gives project_manager no admin rights.
        expect((await api.get('/v1/admin/users', 'project_manager')).statusCode).toBe(403);
        // So the last mapping of the real admin role must not go: project_manager's mapping is no admin mapping.
        const res = await api.app.inject({
          method: 'DELETE',
          url: `/v1/admin/group-roles/${adminGroup}/admin`,
          headers: { authorization: `Bearer ${api.tokens['admin']}` },
        });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ code: 'last_admin_group_mapping' });
        const kept = await admin.query(
          `SELECT 1 FROM access.group_role WHERE entra_group_id = $1 AND role_code = 'admin'`,
          [adminGroup],
        );
        expect(kept.rowCount).toBe(1);
      } finally {
        await api?.app.close();
        await admin.query(
          `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'admin.users.manage'`,
        );
        await admin.query(
          `ALTER TABLE access.role_permission ENABLE ALWAYS TRIGGER role_permission_admin_wide_chk`,
        );
      }
    });
  },
);
