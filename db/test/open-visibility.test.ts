import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0027_open_visibility (ADR 0024, Ahmed 2026-12-23): every signed-in user sees every project, read-only.
 * Data only: every role has all_projects, and access.user_roles() gives the default role (access.role.is_default,
 * viewer) to a user who has no other role. Permissions are unchanged, so admin keys stay with admin. Per-project
 * access comes back by setting all_projects to false again.
 */

/**
 * The open_visibility migration and every one after it: the down test reverts them all, so a later migration does
 * not break it. Found by name, because its number is set when the branch merges.
 */
const MIGRATIONS = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .sort();
const FROM_OPEN_VISIBILITY = MIGRATIONS.slice(MIGRATIONS.findIndex((name) => /^\d{4}_open_visibility$/.test(name)));

const GROUP = 'bbbbbbbb-0033-4000-8000-000000000001';
const UNMAPPED_GROUP = 'bbbbbbbb-0033-4000-8000-000000000002';

interface PgError {
  code?: string;
  message?: string;
}
const failure = (p: Promise<unknown>): Promise<PgError | undefined> =>
  p.then(
    () => undefined,
    (e: PgError) => ({ code: e.code, message: e.message }),
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0027_open_visibility (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;

  const connect = async (role?: string): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    if (role) await c.query(`SET ROLE "${role}"`);
    return c;
  };
  /** Runs fn inside a transaction that is always rolled back. */
  const rolledBack = async <T>(fn: (c: pg.Client) => Promise<T>, role = 'nexus_migrator'): Promise<T> => {
    const c = await connect(role);
    try {
      await c.query('BEGIN');
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  };
  const newUser = async (c: pg.Client): Promise<string> =>
    (
      await c.query<{ id: string }>(
        `INSERT INTO access.app_user (entra_oid, tenant_id) VALUES (gen_random_uuid(), gen_random_uuid()) RETURNING id`,
      )
    ).rows[0]!.id;
  const rolesOf = async (c: pg.Client, userId: string, groups: string[] = []): Promise<string[]> =>
    (
      await c.query<{ r: string }>(`SELECT r FROM access.user_roles($1::uuid, $2::uuid[]) AS r ORDER BY r`, [
        userId,
        groups,
      ])
    ).rows.map((x) => x.r);

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = await connect();
  });
  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  describe('the seed', () => {
    it('every role sees all projects, and viewer alone is the default role', async () => {
      const { rows } = await admin.query<{ code: string; all_projects: boolean; is_default: boolean }>(
        `SELECT code, all_projects, is_default FROM access.role ORDER BY code`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(5);
      expect(rows.filter((r) => !r.all_projects)).toEqual([]);
      expect(rows.filter((r) => r.is_default).map((r) => r.code)).toEqual(['viewer']);
    });

    it('permissions are unchanged: only admin holds an admin or audit key, and the default role reads only', async () => {
      const holders = await admin.query<{ role_code: string }>(
        `SELECT DISTINCT role_code FROM access.role_permission
          WHERE permission_key LIKE 'admin.%' OR permission_key = 'audit.read'`,
      );
      expect(holders.rows.map((r) => r.role_code)).toEqual(['admin']);
      const viewer = await admin.query<{ k: string }>(
        `SELECT permission_key AS k FROM access.role_permission WHERE role_code = 'viewer' ORDER BY 1`,
      );
      expect(viewer.rows.map((r) => r.k)).toEqual(['asset.read', 'data_issue.report', 'portfolio.read', 'project.read']);
    });
  });

  describe('access.user_roles(): the default role is for a user without a role', () => {
    it('no direct role and no group: viewer', async () => {
      await rolledBack(async (c) => {
        expect(await rolesOf(c, await newUser(c))).toEqual(['viewer']);
      });
    });

    it('a group that is mapped to no role, and a null group list: viewer', async () => {
      await rolledBack(async (c) => {
        const user = await newUser(c);
        expect(await rolesOf(c, user, [UNMAPPED_GROUP])).toEqual(['viewer']);
        const viaNull = await c.query<{ r: string }>(`SELECT r FROM access.user_roles($1::uuid, NULL) AS r`, [user]);
        expect(viaNull.rows.map((x) => x.r)).toEqual(['viewer']);
      });
    });

    it('a user with a role gets that role only: the default adds nothing', async () => {
      await rolledBack(async (c) => {
        const direct = await newUser(c);
        await c.query(`INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'site_user')`, [direct]);
        expect(await rolesOf(c, direct)).toEqual(['site_user']);

        const viaGroup = await newUser(c);
        await c.query(`INSERT INTO access.group_role (entra_group_id, role_code) VALUES ($1, 'admin')`, [GROUP]);
        expect(await rolesOf(c, viaGroup, [GROUP])).toEqual(['admin']);
        // Without the group in the token the same user is a viewer again.
        expect(await rolesOf(c, viaGroup)).toEqual(['viewer']);
      });
    });

    it('the API role reads it the same way', async () => {
      const api = await connect('nexus_api');
      try {
        expect(await rolesOf(api, '00000000-0000-4000-8000-000000000033')).toEqual(['viewer']);
      } finally {
        await api.end();
      }
    });

    it('with no default role a user without a role has no role (the way back, by data)', async () => {
      await rolledBack(async (c) => {
        await c.query(`UPDATE access.role SET is_default = false`);
        expect(await rolesOf(c, await newUser(c))).toEqual([]);
      });
    });
  });

  describe('guards', () => {
    it('at most one default role', async () => {
      await rolledBack(async (c) => {
        const e = await failure(c.query(`UPDATE access.role SET is_default = true WHERE code = 'site_user'`));
        expect(e?.code).toBe('23505');
      });
    });

    it('the default role may not hold an admin-wide key or any admin.* key: the grant is refused', async () => {
      const keys = ['admin.integrations', 'admin.projects.manage', 'admin.settings', 'admin.users.manage', 'audit.read'];
      for (const key of keys) {
        await rolledBack(async (c) => {
          const e = await failure(c.query(`INSERT INTO access.role_permission VALUES ('viewer', $1)`, [key]));
          expect(e?.code, e?.message).toBe('23514');
          expect(e?.message).toBe(`Q115: the default role "viewer" may not hold the admin permission "${key}"`);
        });
      }
    });

    it('a role that holds an admin-wide key may not become the default role', async () => {
      await rolledBack(async (c) => {
        await c.query(`UPDATE access.role SET is_default = false WHERE code = 'viewer'`);
        const e = await failure(c.query(`UPDATE access.role SET is_default = true WHERE code = 'admin'`));
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toMatch(/^Q115: the default role "admin" may not hold the admin permission /);
      });
    });

    it('an admin.* key added later is refused on the default role too, and allowed on another role', async () => {
      await rolledBack(async (c) => {
        await c.query(`INSERT INTO access.permission (key, description) VALUES ('admin.future', 'a later admin key')`);
        const e = await failure(c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'admin.future')`));
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toBe('Q115: the default role "viewer" may not hold the admin permission "admin.future"');
      });
      await rolledBack(async (c) => {
        await c.query(`INSERT INTO access.role_permission VALUES ('site_user', 'admin.projects.manage')`);
        const e = await failure(c.query(`UPDATE access.role SET is_default = false WHERE code = 'viewer'`).then(() =>
          c.query(`UPDATE access.role SET is_default = true WHERE code = 'site_user'`),
        ));
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toBe(
          'Q115: the default role "site_user" may not hold the admin permission "admin.projects.manage"',
        );
      });
    });

    it('the role descriptions no longer say "Assigned projects"', async () => {
      const { rows } = await admin.query<{ code: string; description: string }>(
        'SELECT code, description FROM access.role ORDER BY code',
      );
      expect(rows.filter((r) => /assigned/i.test(r.description))).toEqual([]);
      expect(rows.find((r) => r.code === 'viewer')?.description).toBe(
        'All projects, limited read; also the role of a user without a role',
      );
    });

    it('a deferred violation is refused at COMMIT', async () => {
      const c = await connect('nexus_migrator');
      try {
        await c.query('BEGIN');
        await c.query('SET CONSTRAINTS access.role_permission_admin_wide_chk, access.role_admin_wide_chk DEFERRED');
        await c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'audit.read')`);
        const e = await failure(c.query('COMMIT'));
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toContain('the default role "viewer"');
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
      const left = await admin.query(
        `SELECT 1 FROM access.role_permission WHERE role_code = 'viewer' AND permission_key = 'audit.read'`,
      );
      expect(left.rowCount).toBe(0);
    });

    it('a role that is not the default may be given an admin-wide key (it has all projects), and then not be limited', async () => {
      await rolledBack(async (c) => {
        await c.query(`INSERT INTO access.role_permission VALUES ('project_manager', 'audit.read')`);
        const e = await failure(c.query(`UPDATE access.role SET all_projects = false WHERE code = 'project_manager'`));
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toMatch(/^Q115: role "project_manager" may not hold the admin-wide permission "audit.read"/);
      });
    });

    it('the API and the worker cannot change all_projects or the default role', async () => {
      for (const role of ['nexus_api', 'nexus_worker']) {
        const c = await connect(role);
        try {
          for (const sql of [
            `UPDATE access.role SET is_default = true WHERE code = 'admin'`,
            `UPDATE access.role SET is_default = false`,
            `UPDATE access.role SET all_projects = false`,
          ]) {
            expect((await failure(c.query(sql)))?.code, `${role}: ${sql}`).toBe('42501');
          }
        } finally {
          await c.end();
        }
      }
    });
  });

  describe('concurrent writers (an admin.* grant and is_default on the same role)', () => {
    /** Waits until `pid` is blocked on a lock. */
    const waitBlocked = async (pid: number): Promise<void> => {
      for (let i = 0; i < 100; i++) {
        const r = await admin.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid]);
        if (r.rows[0]?.wait_event_type === 'Lock') return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`backend ${pid} never waited for a lock`);
    };
    const grant = `INSERT INTO access.role_permission VALUES ('site_user', 'admin.projects.manage')`;
    const makeDefault = `UPDATE access.role SET is_default = true WHERE code = 'site_user'`;

    /** `first` runs and stays open; `second` must wait for it, then fail with 23514 once `first` commits. */
    const race = async (first: string, second: string): Promise<void> => {
      // No default role to start with, so that site_user may become it (at most one).
      await admin.query(`UPDATE access.role SET is_default = false WHERE code = 'viewer'`);
      const a = await connect('nexus_migrator');
      const b = await connect('nexus_migrator');
      try {
        const bPid = (await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await a.query('BEGIN');
        await a.query(first);
        await b.query('BEGIN');
        const late = failure(b.query(second));
        await waitBlocked(bPid);
        await a.query('COMMIT');
        const e = await late;
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toBe(
          'Q115: the default role "site_user" may not hold the admin permission "admin.projects.manage"',
        );
      } finally {
        await b.query('ROLLBACK').catch(() => undefined);
        await a.query('ROLLBACK').catch(() => undefined);
        await a.end();
        await b.end();
        // Undo what the first transaction committed, and put the seed back.
        await admin.query(
          `DELETE FROM access.role_permission WHERE role_code = 'site_user' AND permission_key = 'admin.projects.manage'`,
        );
        await admin.query(`UPDATE access.role SET is_default = false WHERE code = 'site_user'`);
        await admin.query(`UPDATE access.role SET is_default = true WHERE code = 'viewer'`);
      }
    };

    it('grant first: an is_default = true of another transaction waits, then is refused', async () => {
      await race(grant, makeDefault);
    });

    it('is_default = true first: a grant of another transaction waits, then is refused', async () => {
      await race(makeDefault, grant);
    });
  });

  describe('per-project access comes back by data', () => {
    it('all_projects = false on the roles to limit passes, and the 0022 rule binds them again', async () => {
      await rolledBack(async (c) => {
        await c.query(
          `UPDATE access.role SET all_projects = false WHERE code IN ('project_manager', 'site_user', 'viewer')`,
        );
        const limited = await c.query<{ code: string }>(
          `SELECT code FROM access.role WHERE NOT all_projects ORDER BY code`,
        );
        expect(limited.rows.map((r) => r.code)).toEqual(['project_manager', 'site_user', 'viewer']);
        const e = await failure(c.query(`INSERT INTO access.role_permission VALUES ('site_user', 'audit.read')`));
        expect(e?.code).toBe('23514');
        expect(e?.message).toContain('role "site_user"');
      });
    });

    it('a change of all_projects or is_default is announced to the API (NOTIFY nexus_access, scope all)', async () => {
      const listener = await connect();
      const heard: string[] = [];
      listener.on('notification', (n) => heard.push(n.payload ?? ''));
      try {
        await listener.query('LISTEN nexus_access');
        await admin.query(`UPDATE access.role SET all_projects = all_projects WHERE code = 'viewer'`);
        await listener.query('SELECT 1');
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(heard.map((p) => (JSON.parse(p) as { scope: string }).scope)).toContain('all');
      } finally {
        await listener.end();
      }
    });
  });

  it('down puts the phase 1 seed back and drops the column; up applies it again', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const roles = async (): Promise<string[]> =>
      (
        await c.query<{ r: string }>(`SELECT code || ':' || all_projects AS r FROM access.role ORDER BY code`)
      ).rows.map((x) => x.r);
    const hasColumn = async (): Promise<boolean> =>
      (
        await c.query(
          `SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'access' AND table_name = 'role' AND column_name = 'is_default'`,
        )
      ).rowCount === 1;
    try {
      await c.connect();
      const user = (
        await c.query<{ id: string }>(
          `INSERT INTO access.app_user (entra_oid, tenant_id) VALUES (gen_random_uuid(), gen_random_uuid()) RETURNING id`,
        )
      ).rows[0]!.id;
      const userRoles = async (): Promise<string[]> =>
        (await c.query<{ r: string }>(`SELECT r FROM access.user_roles($1::uuid, '{}') AS r`, [user])).rows.map(
          (x) => x.r,
        );
      expect(await userRoles()).toEqual(['viewer']);

      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_OPEN_VISIBILITY.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_OPEN_VISIBILITY);
      expect(await hasColumn()).toBe(false);
      expect(await roles()).toEqual([
        'admin:true',
        'leadership:true',
        'project_manager:false',
        'site_user:false',
        'viewer:false',
      ]);
      expect(await userRoles()).toEqual([]);
      const descriptions = await c.query<{ code: string; description: string }>(
        `SELECT code, description FROM access.role WHERE code IN ('project_manager', 'site_user', 'viewer') ORDER BY code`,
      );
      expect(descriptions.rows).toEqual([
        {
          code: 'project_manager',
          description: 'Assigned projects, read + explorer; receives and resolves data issue reports',
        },
        { code: 'site_user', description: 'Assigned projects, read' },
        { code: 'viewer', description: 'Assigned projects, limited read' },
      ]);
      // The 0022 guard is back: it locks the role row for an admin-wide key only.
      const guard = await c.query<{ src: string }>(
        `SELECT prosrc AS src FROM pg_proc WHERE oid = 'access.admin_wide_role_guard()'::regprocedure`,
      );
      expect(guard.rows[0]!.src).not.toContain('starts_with');
      // The 0022 rule is as before: a limited role may not hold an admin-wide key.
      const e = await failure(c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'audit.read')`));
      expect(e?.message).toMatch(/^Q115: role "viewer" may not hold/);

      // Up opens the three named roles only, so that down restores exactly those: another limited role stops it.
      await c.query(`INSERT INTO access.role (code, name, all_projects) VALUES ('extra', 'Extra', false)`);
      const refused = await failure(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' }));
      expect(refused?.message).toContain('role(s) extra still have all_projects = false');
      expect(await hasColumn()).toBe(false);
      await c.query(`DELETE FROM access.role WHERE code = 'extra'`);

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_OPEN_VISIBILITY);
      expect(await hasColumn()).toBe(true);
      expect((await roles()).every((r) => r.endsWith(':true'))).toBe(true);
      expect(await userRoles()).toEqual(['viewer']);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
