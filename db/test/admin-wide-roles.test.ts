import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0022_admin_wide_roles (Q115, answered by Ahmed 2026-12-14: "(a) + (c)"): the admin-wide permission keys
 * (admin.users.manage, audit.read; docs/08 section 3, docs/10) may be held only by a role with all_projects = true.
 * Constraint triggers on access.role_permission, access.role and access.permission refuse every change that breaks
 * it (SQLSTATE 23514, message naming Q115). The writes run as nexus_migrator (the migrations' role) in a transaction
 * that is rolled back, unless the case is about COMMIT.
 */

/** 0022 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0022 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0022_admin_wide_roles')
  .sort();

const ADMIN_WIDE = ['admin.integrations', 'admin.settings', 'admin.users.manage', 'audit.read'];
/** What today's seed holds: admin has every admin-wide key, with all projects. */
const SEED_HOLDERS = ADMIN_WIDE.map((k) => `admin:${k}:true`);
/** leadership has all projects, so this grant passes at READ COMMITTED. */
const grantLeadership = `INSERT INTO access.role_permission VALUES ('leadership', 'audit.read')`;
/** viewer does not, so this grant is always refused. */
const grantViewer = `INSERT INTO access.role_permission VALUES ('viewer', 'audit.read')`;
const DEFER ='SET CONSTRAINTS access.role_permission_admin_wide_chk, access.role_admin_wide_chk DEFERRED';

interface PgError {
  code?: string;
  message?: string;
}
const failure = (p: Promise<unknown>): Promise<PgError | undefined> =>
  p.then(
    () => undefined,
    (e: PgError) => ({ code: e.code, message: e.message }),
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0022_admin_wide_roles (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const suffix = randomBytes(4).toString('hex');
  const entraApi = `nexus_test_q115_api_${suffix}`; // member of nexus_api only, like the Azure login
  const entraWide = `${entraApi}_w`; // the same, given the grants to reach the trigger (as a wrong grant would)
  const roles = [entraApi, entraWide];

  const connect = async (role?: string): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    if (role) await c.query(`SET ROLE "${role}"`);
    return c;
  };
  /** Runs fn as nexus_migrator inside a transaction that is always rolled back. */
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
  /** The statement fails with 23514 and a message that names Q115 (and the given words). */
  const refused = async (p: Promise<unknown>, ...words: string[]): Promise<void> => {
    const e = await failure(p);
    expect(e?.code, e?.message).toBe('23514');
    expect(e?.message).toMatch(/^Q115: /);
    for (const w of words) expect(e?.message).toContain(w);
  };
  /** Holders of an admin-wide key, with their all_projects flag. */
  const holders = async (c: pg.Client = admin): Promise<string[]> =>
    (
      await c.query<{ h: string }>(
        `SELECT rp.role_code || ':' || rp.permission_key || ':' || r.all_projects AS h
           FROM access.role_permission rp JOIN access.role r ON r.code = rp.role_code
          WHERE rp.permission_key = ANY (access.admin_wide_permission_keys())
          ORDER BY 1`,
      )
    ).rows.map((r) => r.h);

  beforeAll(async () => {
    db = await createTestDatabase({ seed: true });
    admin = await connect();
    // Open visibility (ADR 0024, migration 0027) gives every role all projects, so the rule binds nothing in the
    // seed. These tests put the three roles back to "their projects only", the data change that restores
    // per-project access, and prove that the rule then works as before. open-visibility.test.ts has the 0027 seed.
    await admin.query(
      `UPDATE access.role SET all_projects = false, is_default = false
        WHERE code IN ('project_manager', 'site_user', 'viewer')`,
    );
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${entraWide}" LOGIN IN ROLE nexus_api`);
    await admin.query(`GRANT INSERT, UPDATE ON access.role_permission TO "${entraWide}"`);
    await admin.query(`GRANT UPDATE (all_projects) ON access.role TO "${entraWide}"`);
    await admin.query(
      `GRANT EXECUTE ON FUNCTION access.admin_wide_permission_keys(), access.assert_admin_wide_roles() TO "${entraWide}"`,
    );
  });
  afterAll(async () => {
    for (const r of roles) await admin?.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    if (testDatabaseAdminUrl === undefined) return;
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      for (const r of roles) await cleanup.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
    } finally {
      await cleanup.end();
    }
  });

  describe('the list and the seed', () => {
    it('lists exactly admin.integrations, admin.settings, admin.users.manage and audit.read, all seeded', async () => {
      const r = await admin.query<{ keys: string[]; known: number }>(
        `SELECT access.admin_wide_permission_keys() AS keys,
                (SELECT count(*)::int FROM access.permission WHERE key = ANY (access.admin_wide_permission_keys())) AS known`,
      );
      expect(r.rows[0]).toEqual({ keys: ADMIN_WIDE, known: 4 });
    });

    it("today's seed passes: only admin holds the keys, and admin has all projects", async () => {
      expect(await holders()).toEqual(SEED_HOLDERS);
      await admin.query('SELECT access.assert_admin_wide_roles()');
    });

    it('has the three constraint triggers: deferrable, initially immediate, enabled ALWAYS (replica mode too)', async () => {
      const r = await admin.query<{ t: string }>(
        `SELECT c.conrelid::regclass || '.' || c.conname || ':' || c.condeferrable || ':' || c.condeferred
                || ':' || t.tgenabled::text AS t
           FROM pg_constraint c JOIN pg_trigger t ON t.tgconstraint = c.oid
          WHERE c.contype = 't' AND c.conname LIKE '%admin_wide_chk' ORDER BY 1`,
      );
      expect(r.rows.map((x) => x.t)).toEqual([
        'access.permission.permission_admin_wide_chk:true:false:A',
        'access.role.role_admin_wide_chk:true:false:A',
        'access.role_permission.role_permission_admin_wide_chk:true:false:A',
      ]);
    });
  });

  describe('refusals', () => {
    it.each([
      ['project_manager', 'admin.users.manage'],
      ['site_user', 'admin.users.manage'],
      ['viewer', 'audit.read'],
      ['project_manager', 'admin.integrations'],
      ['viewer', 'admin.settings'],
    ])('INSERT of %s + %s (a role without all projects)', async (role, key) => {
      await rolledBack(async (c) => {
        await refused(
          c.query(`INSERT INTO access.role_permission (role_code, permission_key) VALUES ($1, $2)`, [role, key]),
          `role "${role}"`,
          `"${key}"`,
          'all_projects is false',
        );
      });
    });

    it('INSERT of a new scoped role with every admin permission (the S7-04 "scoped admin" pattern)', async () => {
      await rolledBack(async (c) => {
        await c.query(
          `INSERT INTO access.role (code, name, all_projects) VALUES ('q115_scoped_admin', 'Scoped admin', false)`,
        );
        await refused(
          c.query(
            `INSERT INTO access.role_permission (role_code, permission_key)
               SELECT 'q115_scoped_admin', permission_key FROM access.role_permission WHERE role_code = 'admin'`,
          ),
          'role "q115_scoped_admin"',
          '"admin.integrations"',
          '(4 such grant(s))',
        );
      });
    });

    it('UPDATE of a grant that moves an admin-wide key to a scoped role', async () => {
      await rolledBack(async (c) => {
        await refused(
          c.query(
            `UPDATE access.role_permission SET role_code = 'project_manager'
              WHERE role_code = 'admin' AND permission_key = 'audit.read'`,
          ),
          'role "project_manager"',
          '"audit.read"',
        );
      });
    });

    it('UPDATE of a scoped role grant to an admin-wide key', async () => {
      await rolledBack(async (c) => {
        await refused(
          c.query(
            `UPDATE access.role_permission SET permission_key = 'admin.users.manage'
              WHERE role_code = 'project_manager' AND permission_key = 'explorer.use'`,
          ),
          'role "project_manager"',
          '"admin.users.manage"',
        );
      });
    });

    it('UPDATE access.role SET all_projects = false on a role that holds a key', async () => {
      await rolledBack(async (c) => {
        await refused(
          c.query(`UPDATE access.role SET all_projects = false WHERE code = 'admin'`),
          'role "admin"',
          '"admin.integrations"',
          '(4 such grant(s))',
        );
      });
      await rolledBack(async (c) => {
        // A whole-table flip in one statement: the check runs once the statement has changed every row.
        await refused(c.query(`UPDATE access.role SET all_projects = NOT all_projects`), 'role "admin"');
      });
    });

    it('role code changes: a holder cannot be renamed (foreign key), and a rename never escapes the check', async () => {
      const wideRole = async (c: pg.Client): Promise<void> => {
        await c.query(`INSERT INTO access.role (code, name, all_projects) VALUES ('q115_wide', 'Wide', true)`);
        await c.query(`INSERT INTO access.role_permission VALUES ('q115_wide', 'audit.read')`);
      };
      await rolledBack(async (c) => {
        await wideRole(c);
        expect((await failure(c.query(`UPDATE access.role SET code = 'q115_w2' WHERE code = 'q115_wide'`)))?.code).toBe(
          '23503',
        );
      });
      await rolledBack(async (c) => {
        // Even with ON UPDATE CASCADE (a later migration could add it), the cascaded grant update is checked.
        await c.query(`ALTER TABLE access.role_permission DROP CONSTRAINT role_permission_role_code_fkey`);
        await c.query(
          `ALTER TABLE access.role_permission ADD CONSTRAINT role_permission_role_code_fkey
             FOREIGN KEY (role_code) REFERENCES access.role(code) ON UPDATE CASCADE ON DELETE CASCADE`,
        );
        await wideRole(c);
        await c.query(`UPDATE access.role SET code = 'q115_w2' WHERE code = 'q115_wide'`); // still all projects: fine
        await refused(
          c.query(`UPDATE access.role SET code = 'q115_w3', all_projects = false WHERE code = 'q115_w2'`),
          'role "q115_w3"',
          '"audit.read"',
        );
      });
    });

    it('permission key renames: away from a listed key is refused, into one is checked', async () => {
      await rolledBack(async (c) => {
        // Held keys cannot be renamed at all (foreign key, no ON UPDATE CASCADE).
        expect(
          (await failure(c.query(`UPDATE access.permission SET key = 'audit.view' WHERE key = 'audit.read'`)))?.code,
        ).toBe('23503');
      });
      await rolledBack(async (c) => {
        // Not held any more: still refused, or the rule would silently stop covering a key the code names.
        await c.query(`DELETE FROM access.role_permission WHERE permission_key = 'audit.read'`);
        await refused(
          c.query(`UPDATE access.permission SET key = 'audit.view' WHERE key = 'audit.read'`),
          'the admin-wide permission key "audit.read" cannot be renamed (to "audit.view")',
        );
      });
      await rolledBack(async (c) => {
        // Into a listed key, with ON UPDATE CASCADE (a later migration could add it): the cascaded grant is checked.
        await c.query(`ALTER TABLE access.role_permission DROP CONSTRAINT role_permission_permission_key_fkey`);
        await c.query(
          `ALTER TABLE access.role_permission ADD CONSTRAINT role_permission_permission_key_fkey
             FOREIGN KEY (permission_key) REFERENCES access.permission(key) ON UPDATE CASCADE ON DELETE CASCADE`,
        );
        await c.query(`DELETE FROM access.permission WHERE key = 'audit.read'`); // cascades admin's grant
        await c.query(`INSERT INTO access.permission (key, description) VALUES ('q115.audit', 'x')`);
        await c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'q115.audit')`);
        await refused(
          c.query(`UPDATE access.permission SET key = 'audit.read' WHERE key = 'q115.audit'`),
          'role "viewer"',
          '"audit.read"',
        );
      });
    });

    it('a deferred violation is refused at COMMIT', async () => {
      const c = await connect('nexus_migrator');
      try {
        await c.query('BEGIN');
        await c.query(DEFER);
        await c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'audit.read')`);
        await refused(c.query('COMMIT'), 'role "viewer"', '"audit.read"');
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
      expect(await holders()).toEqual(SEED_HOLDERS);
    });

    it('SET CONSTRAINTS ALL DEFERRED changes nothing at COMMIT', async () => {
      const c = await connect('nexus_migrator');
      try {
        await c.query('BEGIN');
        await c.query('SET CONSTRAINTS ALL DEFERRED');
        await c.query(`UPDATE access.role SET all_projects = false WHERE code = 'admin'`);
        await refused(c.query('COMMIT'), 'role "admin"');
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
      expect(await holders()).toEqual(SEED_HOLDERS);
    });
  });

  describe('changes that keep the rule', () => {
    it('unrelated changes pass: descriptions, scoped keys, removing admin-wide grants', async () => {
      await rolledBack(async (c) => {
        await c.query(`UPDATE access.role SET description = 'x' WHERE code IN ('admin', 'viewer')`);
        await c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'explorer.use')`);
        await c.query(`UPDATE access.permission SET description = 'x' WHERE key = 'audit.read'`);
        await c.query(`INSERT INTO access.permission (key, description) VALUES ('q115.none', 'x')`);
        await c.query(`UPDATE access.permission SET key = 'q115.renamed' WHERE key = 'q115.none'`);
        await c.query(`DELETE FROM access.role_permission WHERE permission_key = ANY (access.admin_wide_permission_keys())`);
        await c.query(`UPDATE access.role SET all_projects = false WHERE code = 'admin'`);
      });
    });

    it('the natural order passes at once: all_projects first, then the grant; revoke, then all_projects off', async () => {
      await rolledBack(async (c) => {
        await c.query(`UPDATE access.role SET all_projects = true WHERE code = 'project_manager'`);
        await c.query(`INSERT INTO access.role_permission VALUES ('project_manager', 'audit.read')`);
        await c.query(`INSERT INTO access.role (code, name, all_projects) VALUES ('q115_auditor', 'Auditor', true)`);
        await c.query(`INSERT INTO access.role_permission VALUES ('q115_auditor', 'audit.read')`);
        await c.query(`DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'audit.read'`);
        await c.query(`UPDATE access.role SET all_projects = false WHERE code = 'project_manager'`);
      });
    });

    it('the other order is refused at once, unless the constraints are deferred', async () => {
      await rolledBack(async (c) => {
        await refused(c.query(`INSERT INTO access.role_permission VALUES ('project_manager', 'audit.read')`));
      });
    });

    it.each(['grant first', 'all_projects first'])(
      'a migration-style transaction, deferred, commits in either order (%s)',
      async (order) => {
        const c = await connect('nexus_migrator');
        const grant = `INSERT INTO access.role_permission VALUES ('project_manager', 'admin.users.manage')`;
        const widen = `UPDATE access.role SET all_projects = true WHERE code = 'project_manager'`;
        try {
          await c.query('BEGIN');
          await c.query(DEFER);
          for (const s of order === 'grant first' ? [grant, widen] : [widen, grant]) await c.query(s);
          await c.query('COMMIT');
          expect(await holders()).toContain('project_manager:admin.users.manage:true');
          // And back, again in the order the immediate check would refuse (all_projects off before the revoke).
          await c.query('BEGIN');
          await c.query(DEFER);
          await c.query(`UPDATE access.role SET all_projects = false WHERE code = 'project_manager'`);
          await c.query(
            `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'admin.users.manage'`,
          );
          await c.query('COMMIT');
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          await c.end();
        }
        expect(await holders()).toEqual(SEED_HOLDERS);
        expect((await admin.query(`SELECT all_projects FROM access.role WHERE code = 'project_manager'`)).rows[0]).toEqual({
          all_projects: false,
        });
      },
    );
  });

  describe('concurrent writers (no write skew between the two tables)', () => {
    /** Waits until `pid` is blocked on a lock. */
    const waitBlocked = async (pid: number): Promise<void> => {
      for (let i = 0; i < 100; i++) {
        const r = await admin.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pid]);
        if (r.rows[0]?.wait_event_type === 'Lock') return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`backend ${pid} never waited for a lock`);
    };
    const pidOf = async (c: pg.Client): Promise<number> =>
      (await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

    const grant = `INSERT INTO access.role_permission VALUES ('leadership', 'audit.read')`; // leadership: all projects
    const narrow = `UPDATE access.role SET all_projects = false WHERE code = 'leadership'`;

    /** `first` runs and stays open; `second` must wait for it, then fail with 23514 once `first` commits. */
    const race = async (first: string, second: string): Promise<void> => {
      const a = await connect('nexus_migrator');
      const b = await connect('nexus_migrator');
      try {
        const bPid = await pidOf(b);
        await a.query('BEGIN');
        await a.query(first);
        await b.query('BEGIN');
        const late = failure(b.query(second));
        await waitBlocked(bPid);
        await a.query('COMMIT');
        const e = await late;
        expect(e?.code, e?.message).toBe('23514');
        expect(e?.message).toContain('role "leadership"');
        expect(e?.message).toContain('"audit.read"');
      } finally {
        await b.query('ROLLBACK').catch(() => undefined);
        await a.query('ROLLBACK').catch(() => undefined);
        await a.end();
        await b.end();
        // Undo what the first transaction committed.
        await admin.query(`DELETE FROM access.role_permission WHERE role_code = 'leadership' AND permission_key = 'audit.read'`);
        await admin.query(`UPDATE access.role SET all_projects = true WHERE code = 'leadership'`);
      }
    };

    it('grant first: an all_projects = false of another transaction waits, then is refused', async () => {
      await race(grant, narrow);
    });

    it('all_projects = false first: a grant of another transaction waits, then is refused', async () => {
      await race(narrow, grant);
    });
  });

  describe('isolation level (review L1: no check on an old snapshot)', () => {
    it.each(['REPEATABLE READ', 'SERIALIZABLE'])('%s: every checked write is refused with 55000', async (level) => {
      const c = await connect('nexus_migrator');
      try {
        for (const sql of [
          grantLeadership,
          `UPDATE access.role SET description = description WHERE code = 'viewer'`,
          `INSERT INTO access.role (code, name, all_projects) VALUES ('q115_rr', 'RR', false)`,
          `UPDATE access.permission SET description = description WHERE key = 'audit.read'`,
        ]) {
          await c.query(`BEGIN ISOLATION LEVEL ${level}`);
          const e = await failure(c.query(sql));
          expect(e?.code, sql).toBe('55000');
          expect(e?.message).toBe(`Q115: change access reference data at READ COMMITTED (this transaction is ${level})`);
          await c.query('ROLLBACK');
        }
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    });

    it('REPEATABLE READ: the write skew the guard prevents (a grant on a snapshot where the role still sees all)', async () => {
      const a = await connect('nexus_migrator');
      const b = await connect('nexus_migrator');
      try {
        await a.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await a.query('SELECT 1 FROM access.role'); // the snapshot: leadership has all projects
        await b.query(`UPDATE access.role SET all_projects = false WHERE code = 'leadership'`); // commits
        expect((await failure(a.query(grantLeadership)))?.code).toBe('55000');
      } finally {
        await a.query('ROLLBACK').catch(() => undefined);
        await a.end();
        await b.end();
        await admin.query(`UPDATE access.role SET all_projects = true WHERE code = 'leadership'`);
      }
      expect(await holders()).toEqual(SEED_HOLDERS);
    });

    it('READ COMMITTED is the default and passes (DELETE is never checked at any level)', async () => {
      await rolledBack(async (c) => {
        await c.query(`UPDATE access.role SET description = description WHERE code = 'viewer'`);
      });
      const c = await connect('nexus_migrator');
      try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await c.query(`DELETE FROM access.role_permission WHERE role_code = 'viewer' AND permission_key = 'asset.read'`);
      } finally {
        await c.query('ROLLBACK');
        await c.end();
      }
    });
  });

  describe('replica mode (review L2: the triggers are ENABLE ALWAYS, the foreign keys are not)', () => {
    const replica = async (fn: (c: pg.Client) => Promise<void>): Promise<void> =>
      rolledBack(async (c) => {
        await c.query(`SET LOCAL session_replication_role = replica`);
        await fn(c);
      }, ''); // a superuser session: only a superuser may set session_replication_role

    it('a grant to a scoped role is still refused', async () => {
      await replica(async (c) => {
        await refused(c.query(grantViewer), 'role "viewer"', '"audit.read"');
      });
    });

    it('a grant to a role that does not exist yet, then the role inserted without all projects: refused', async () => {
      await replica(async (c) => {
        await c.query(`INSERT INTO access.role_permission VALUES ('q115_ghost', 'audit.read')`); // no foreign key
        await refused(
          c.query(`INSERT INTO access.role (code, name, all_projects) VALUES ('q115_ghost', 'Ghost', false)`),
          'role "q115_ghost"',
        );
      });
    });

    it('the same role inserted with all projects passes', async () => {
      await replica(async (c) => {
        await c.query(`INSERT INTO access.role_permission VALUES ('q115_ghost', 'audit.read')`);
        await c.query(`INSERT INTO access.role (code, name, all_projects) VALUES ('q115_ghost', 'Ghost', true)`);
      });
    });
  });

  describe('the service roles cannot bypass the rule', () => {
    it('nexus_api and nexus_worker have no write, trigger or execute right on the three tables and functions', async () => {
      const r = await admin.query<{ who: string; what: string }>(
        `SELECT who, what FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS who,
                LATERAL (
                  SELECT t || ' ' || p AS what
                    FROM unnest(ARRAY['access.role', 'access.permission', 'access.role_permission']) AS t,
                         unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) AS p
                   WHERE has_table_privilege(who, t, p)
                  UNION ALL
                  SELECT f FROM unnest(ARRAY['access.admin_wide_permission_keys()', 'access.assert_admin_wide_roles()',
                                             'access.admin_wide_role_guard()']) AS f
                   WHERE has_function_privilege(who, f, 'EXECUTE')
                ) x`,
      );
      expect(r.rows).toEqual([]);
    });

    it.each(['nexus_api', 'entraApi'])('%s gets 42501 for every write and cannot drop or disable a trigger', async (who) => {
      await rolledBack(
        async (c) => {
          for (const sql of [
            `INSERT INTO access.role_permission VALUES ('viewer', 'audit.read')`,
            `UPDATE access.role_permission SET role_code = 'viewer' WHERE role_code = 'admin'`,
            `UPDATE access.role SET all_projects = false WHERE code = 'admin'`,
            `UPDATE access.permission SET key = 'audit.view' WHERE key = 'audit.read'`,
          ]) {
            await c.query('SAVEPOINT s');
            expect((await failure(c.query(sql)))?.code, sql).toBe('42501');
            await c.query('ROLLBACK TO SAVEPOINT s');
          }
          for (const sql of [
            `ALTER TABLE access.role_permission DISABLE TRIGGER role_permission_admin_wide_chk`,
            `DROP TRIGGER role_admin_wide_chk ON access.role`,
            `CREATE OR REPLACE FUNCTION access.admin_wide_permission_keys() RETURNS text[] LANGUAGE sql AS $$ SELECT '{}'::text[] $$`,
          ]) {
            await c.query('SAVEPOINT s');
            expect((await failure(c.query(sql)))?.code, sql).toBe('42501');
            await c.query('ROLLBACK TO SAVEPOINT s');
          }
        },
        who === 'nexus_api' ? 'nexus_api' : entraApi,
      );
    });

    it('a member of nexus_api given write grants by mistake is still refused by the trigger (23514)', async () => {
      await rolledBack(async (c) => {
        await c.query('SAVEPOINT s');
        await refused(c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'audit.read')`), 'role "viewer"');
        await c.query('ROLLBACK TO SAVEPOINT s');
        await refused(c.query(`UPDATE access.role SET all_projects = false WHERE code = 'admin'`), 'role "admin"');
      }, entraWide);
    });
  });

  it('down drops the triggers and functions; up refuses data that breaks the rule, then puts them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const state = async (): Promise<{ triggers: number; functions: number }> =>
      (
        await c.query(`
          SELECT (SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE '%admin_wide_chk') AS triggers,
                 (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = 'access'
                     AND p.proname IN ('admin_wide_permission_keys', 'assert_admin_wide_roles', 'admin_wide_role_guard')) AS functions`)
      ).rows[0];
    try {
      await c.connect();
      expect(await state()).toEqual({ triggers: 3, functions: 3 });
      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0022.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_0022);
      expect(await state()).toEqual({ triggers: 0, functions: 0 });
      // Without the rule a bad grant goes in; the up then refuses to install the rule over it.
      await c.query(`INSERT INTO access.role_permission VALUES ('site_user', 'admin.users.manage')`);
      await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).rejects.toThrow(
        /Q115: role "site_user" may not hold the admin-wide permission "admin.users.manage"/,
      );
      expect(await state()).toEqual({ triggers: 0, functions: 0 });
      await c.query(`DELETE FROM access.role_permission WHERE role_code = 'site_user' AND permission_key = 'admin.users.manage'`);
      const again = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(again.applied).toEqual(FROM_0022);
      expect(await state()).toEqual({ triggers: 3, functions: 3 });
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
