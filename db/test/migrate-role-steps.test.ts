import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { assertMayMigrateBeforeRoles, readEnvironmentMarker } from '../src/admin/environment.js';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

// What migrate() itself decides about the role steps of role-bootstrap.ts: when the login settings are read, and
// that the environment checks come before anything server-wide. The steps themselves: entra-app-roles.test.ts.

const SETTINGS = ['DATABASE_AUTH', 'DATABASE_API_LOGIN', 'DATABASE_WORKER_LOGIN', 'DATABASE_PASSWORD_ADMIN_LOGIN'];

describe('migrate() reads the login settings only for `up` with DATABASE_AUTH=entra', () => {
  const nowhere = 'postgres://nobody@127.0.0.1:1/nowhere';
  const apps = { api: 'id-nexus-dev-api', worker: 'id-nexus-dev-worker' };
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(SETTINGS.map((name) => [name, process.env[name]]));
    for (const name of SETTINGS) delete process.env[name];
  });
  afterEach(() => {
    for (const name of SETTINGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  const up = (options: Partial<Parameters<typeof migrate>[0]> = {}): Promise<unknown> =>
    migrate({ url: nowhere, direction: 'up', appEnv: 'local', ...options });

  it('entra, up: names from the caller are checked like the settings, before anything connects', async () => {
    process.env['DATABASE_AUTH'] = 'entra';
    await expect(up({ appLogins: { api: 'a"; DROP ROLE x; --', worker: apps.worker } })).rejects.toThrow(
      /DATABASE_API_LOGIN must be the name of a managed identity/,
    );
    await expect(up({ appLogins: { api: apps.api, worker: 'nexus_worker' } })).rejects.toThrow(
      /DATABASE_WORKER_LOGIN must be the name of a managed identity/,
    );
    await expect(up({ appLogins: { api: 'same', worker: 'same' } })).rejects.toThrow(/two different logins/);
    await expect(up({ appLogins: apps, adminLogin: 'two words' })).rejects.toThrow(
      /DATABASE_PASSWORD_ADMIN_LOGIN must be the name of the administrator login/,
    );
    for (const adminLogin of ['nexus_api_login', 'nexus_worker_login', apps.api]) {
      await expect(up({ appLogins: apps, adminLogin }), adminLogin).rejects.toThrow(
        /DATABASE_PASSWORD_ADMIN_LOGIN must not be the login of the api or the worker/,
      );
    }
  });

  it('entra, up: the settings of the job are required and checked', async () => {
    process.env['DATABASE_AUTH'] = 'entra';
    await expect(up()).rejects.toThrow(/DATABASE_API_LOGIN is required/);
    process.env['DATABASE_API_LOGIN'] = apps.api;
    process.env['DATABASE_WORKER_LOGIN'] = apps.worker;
    process.env['DATABASE_PASSWORD_ADMIN_LOGIN'] = 'nexus_api_login';
    await expect(up()).rejects.toThrow(/DATABASE_PASSWORD_ADMIN_LOGIN must not be the login of the api or the worker/);
    // With good names the next stop is the URL rule of the entra mode: nothing was connected.
    process.env['DATABASE_PASSWORD_ADMIN_LOGIN'] = 'nexusadmin';
    await expect(up()).rejects.toThrow(/postgres\.database\.azure\.com/);
  });

  it('C-4: entra, down: no login setting is read, a revert grants nothing', async () => {
    process.env['DATABASE_AUTH'] = 'entra';
    process.env['DATABASE_PASSWORD_ADMIN_LOGIN'] = 'two words';
    // No DATABASE_API_LOGIN at all, and a bad administrator name: neither is looked at.
    await expect(migrate({ url: nowhere, direction: 'down', appEnv: 'local' })).rejects.toThrow(
      /postgres\.database\.azure\.com/,
    );
  });

  it('S-1: password mode: the administrator login is not read, from the settings or from the caller', async () => {
    process.env['DATABASE_PASSWORD_ADMIN_LOGIN'] = 'two words';
    process.env['DATABASE_API_LOGIN'] = 'two words';
    await expect(up()).rejects.toThrow(/ECONNREFUSED/);
    await expect(up({ adminLogin: 'nexus_api_login', appLogins: { api: 'x y', worker: 'x y' } })).rejects.toThrow(
      /ECONNREFUSED/,
    );
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('migrate() checks the environment before the server-wide steps', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const login = `nexus_test_plain_${randomBytes(4).toString('hex')}`;

  /** bootstrapRoles takes CONNECT away from PUBLIC: when PUBLIC still has it, the role steps did not run. */
  const publicMayConnect = async (): Promise<boolean> =>
    (
      await admin.query<{ ok: boolean }>(`SELECT has_database_privilege('public', $1, 'CONNECT') AS ok`, [db.name])
    ).rows[0]!.ok;
  const openToPublic = (): Promise<unknown> => admin.query(`GRANT CONNECT ON DATABASE "${db.name}" TO PUBLIC`);

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${login}" LOGIN CREATEROLE NOSUPERUSER`);
  });
  afterAll(async () => {
    await admin?.query('RESET SESSION AUTHORIZATION').catch(() => undefined);
    await admin?.query(`DROP ROLE IF EXISTS "${login}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    await admin.query(
      `INSERT INTO public.nexus_environment (environment) VALUES ('local')
       ON CONFLICT (only_row) DO UPDATE SET environment = EXCLUDED.environment`,
    );
  });

  it('C-3: a wrong APP_ENV is refused before the role steps', async () => {
    await openToPublic();
    await expect(migrate({ url: db.adminUrl, direction: 'up', appEnv: 'dev' })).rejects.toThrow(
      /marked as local \(public\.nexus_environment\), but APP_ENV is dev/,
    );
    expect(await publicMayConnect()).toBe(true);
    // The probe works: a run that is allowed does take CONNECT away from PUBLIC.
    await migrate({ url: db.adminUrl, direction: 'up', appEnv: 'local' });
    expect(await publicMayConnect()).toBe(false);
  });

  it('C-3: an unmarked database with migrations needs --confirm-database, asked before the role steps', async () => {
    await admin.query('DELETE FROM public.nexus_environment');
    await openToPublic();
    await expect(migrate({ url: db.adminUrl, direction: 'up', appEnv: 'dev' })).rejects.toThrow(
      /already has migrations but no environment marker/,
    );
    await expect(
      migrate({ url: db.adminUrl, direction: 'up', appEnv: 'dev', confirmDatabase: 'another_name' }),
    ).rejects.toThrow(/already has migrations but no environment marker/);
    expect(await publicMayConnect()).toBe(true);
    expect(await readEnvironmentMarker(admin)).toBeNull();

    await migrate({ url: db.adminUrl, direction: 'up', appEnv: 'dev', confirmDatabase: db.name });
    expect(await readEnvironmentMarker(admin)).toBe('dev');
    expect(await publicMayConnect()).toBe(false);
  });

  it('C-3: a login that cannot work as nexus_migrator yet reads nothing and changes nothing (the check comes after the role steps)', async () => {
    // The superuser can: the checks ran, and the connection has its own role again.
    expect(await assertMayMigrateBeforeRoles(admin, { env: 'local', url: db.adminUrl })).toBe(true);
    expect((await admin.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).not.toBe('nexus_migrator');
    await expect(assertMayMigrateBeforeRoles(admin, { env: 'prod', url: db.adminUrl })).rejects.toThrow(
      /marked as local/,
    );
    expect((await admin.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).not.toBe('nexus_migrator');

    // An administrator that is not a member of nexus_migrator: even a wrong APP_ENV cannot be seen yet.
    await admin.query(`SET SESSION AUTHORIZATION "${login}"`);
    try {
      expect(await assertMayMigrateBeforeRoles(admin, { env: 'prod', url: db.adminUrl })).toBe(false);
      expect((await admin.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).toBe(login);
    } finally {
      await admin.query('RESET SESSION AUTHORIZATION');
    }
  });

  it('S-1: in the password mode a named administrator login gets nothing', async () => {
    const before = process.env['DATABASE_AUTH'];
    delete process.env['DATABASE_AUTH'];
    try {
      const lines: string[] = [];
      await migrate({
        url: db.adminUrl,
        direction: 'up',
        appEnv: 'local',
        adminLogin: login,
        log: (line) => void lines.push(line),
      });
      expect(lines.filter((line) => /granted|administrator login/.test(line))).toEqual([]);
      const held = await admin.query(
        `SELECT 1 FROM pg_auth_members a JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = $1`,
        [login],
      );
      expect(held.rowCount).toBe(0);
    } finally {
      if (before !== undefined) process.env['DATABASE_AUTH'] = before;
    }
  });
});
