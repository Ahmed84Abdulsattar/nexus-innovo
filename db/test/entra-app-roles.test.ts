import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  entraRolesProblem,
  grantAdminOption,
  grantAppRoles,
  parseAdminLogin,
  parseAppLogins,
} from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

// The migrate job with DATABASE_AUTH=entra (docs/runbooks/database-entra-auth.md): the ops script only creates
// the two login roles, and the migrate identity grants the memberships. No Azure here: plain roles of the local
// server stand in for the identities, and they are dropped at the end.

describe('parseAppLogins (DATABASE_API_LOGIN, DATABASE_WORKER_LOGIN)', () => {
  const good = { DATABASE_API_LOGIN: 'id-nexus-dev-api', DATABASE_WORKER_LOGIN: 'id-nexus-dev-worker' };

  it('reads the two names', () => {
    expect(parseAppLogins(good)).toEqual({ api: 'id-nexus-dev-api', worker: 'id-nexus-dev-worker' });
  });

  it('requires both', () => {
    expect(() => parseAppLogins({ ...good, DATABASE_API_LOGIN: undefined })).toThrow(/DATABASE_API_LOGIN is required/);
    expect(() => parseAppLogins({ ...good, DATABASE_WORKER_LOGIN: '' })).toThrow(/DATABASE_WORKER_LOGIN is required/);
  });

  it('refuses a bad name, and does not repeat it', () => {
    const bad = [
      'a"; GRANT nexus_migrator TO x; --',
      'two words',
      "o'brien",
      'semi;colon',
      'dot.name',
      '-starts-with-dash',
      'x'.repeat(64),
      'nexus_migrator',
      'NEXUS_API',
      'nexus_worker',
      'pg_read_all_data',
      'azure_pg_admin',
      'azuresu',
      'postgres',
      'PUBLIC',
      ' id-nexus-dev-api',
      'id-nexus-dev-api\n',
    ];
    for (const name of bad) {
      let message = '';
      try {
        parseAppLogins({ ...good, DATABASE_API_LOGIN: name });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(name)).toMatch(/DATABASE_API_LOGIN must be the name of a managed identity/);
      expect(message).not.toContain(name);
    }
  });

  it('refuses the same login twice', () => {
    expect(() => parseAppLogins({ ...good, DATABASE_WORKER_LOGIN: 'ID-nexus-dev-API' })).toThrow(
      /must name two different logins/,
    );
  });
});

describe('parseAdminLogin (DATABASE_PASSWORD_ADMIN_LOGIN)', () => {
  const apps = { api: 'id-nexus-dev-api', worker: 'id-nexus-dev-worker' };

  it('is undefined when no administrator login is configured', () => {
    expect(parseAdminLogin({})).toBeUndefined();
    expect(parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: '' }, apps)).toBeUndefined();
  });

  it('reads the name', () => {
    expect(parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: 'nexusadmin' }, apps)).toBe('nexusadmin');
  });

  it('refuses a bad name without repeating it, and the login of an app', () => {
    for (const name of ['a"; DROP ROLE x; --', 'two words', 'nexus_migrator', 'azure_pg_admin', 'postgres', 'x'.repeat(64)]) {
      let message = '';
      try {
        parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: name }, apps);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, name).toMatch(/DATABASE_PASSWORD_ADMIN_LOGIN must be the name of the administrator login/);
      expect(message).not.toContain(name);
    }
    expect(() => parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: 'ID-nexus-dev-api' }, apps)).toThrow(
      /must not be the login of the api or the worker/,
    );
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('the grant step of the migrate job (DATABASE_AUTH=entra)', () => {
  const suffix = randomBytes(4).toString('hex');
  // Stand-ins. `mig` and `ops` are administrators that are not superusers (CREATEROLE), like on Azure.
  const mig = `nexus_test_mig_${suffix}`;
  const ops = `nexus_test_ops_${suffix}`;
  const api = `nexus-test-api-${suffix}`;
  const worker = `nexus-test-worker-${suffix}`;
  const padmin = `nexus_test_padmin_${suffix}`;
  const logins = { api, worker };
  const adminGrants = async (): Promise<{ role: string; grantor: string }[]> =>
    (
      await client.query<{ role: string; grantor: string }>(
        `SELECT r.rolname AS role, g.rolname AS grantor
         FROM pg_auth_members a
         JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
         WHERE m.rolname = $1 AND a.admin_option ORDER BY 1`,
        [padmin],
      )
    ).rows;
  let db: TestDatabase;
  let client: pg.Client;

  const as = async <T>(role: string, fn: () => Promise<T>): Promise<T> => {
    await client.query(`SET SESSION AUTHORIZATION "${role}"`);
    try {
      return await fn();
    } finally {
      await client.query('RESET SESSION AUTHORIZATION');
    }
  };
  const memberships = async (): Promise<{ role: string; member: string; grantor: string }[]> =>
    (
      await client.query<{ role: string; member: string; grantor: string }>(
        `SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor
         FROM pg_auth_members a
         JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
         WHERE m.rolname = ANY ($1) ORDER BY 1, 2`,
        [[api, worker]],
      )
    ).rows;

  beforeAll(async () => {
    db = await createTestDatabase();
    client = new pg.Client({ connectionString: db.adminUrl });
    await client.connect();
    await client.query(`CREATE ROLE "${mig}" LOGIN CREATEROLE NOSUPERUSER`);
    await client.query(`CREATE ROLE "${ops}" LOGIN CREATEROLE NOSUPERUSER`);
    // On a new server the migrate identity creates the Nexus roles and so holds ADMIN OPTION on them. On this
    // shared local server they exist already, so the stand-in is given the same right.
    await client.query(
      `GRANT nexus_migrator, nexus_api, nexus_worker TO "${mig}" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`,
    );
    // The password administrator of the server: not a superuser either.
    await client.query(`CREATE ROLE "${padmin}" LOGIN CREATEROLE NOSUPERUSER`);
  });
  afterAll(async () => {
    if (client !== undefined) {
      await client.query('RESET SESSION AUTHORIZATION').catch(() => undefined);
      for (const role of [api, worker, ops, padmin, mig]) {
        await client.query(`DROP OWNED BY "${role}"`).catch(() => undefined);
      }
      for (const role of [api, worker, ops, padmin, mig]) {
        await client.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      }
      const left = await client.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE $1`, [`%${suffix}`]);
      expect(left.rows).toEqual([]);
      await client.end();
    }
    await db?.drop();
  });

  it('refuses when a principal is missing, and points at the runbook', async () => {
    const problem = await entraRolesProblem(client, logins);
    expect(problem).toMatch(/the role named by DATABASE_API_LOGIN does not exist/);
    expect(problem).toMatch(/the role named by DATABASE_WORKER_LOGIN does not exist/);
    expect(problem).toMatch(/db-entra-principals\.sh/);
    expect(problem).toMatch(/database-entra-auth\.md section 4/);
    expect(problem).not.toContain(suffix);

    // The ops stand-in creates the two logins, and grants nothing (what the script does).
    await as(ops, async () => {
      await client.query(`CREATE ROLE "${api}" LOGIN`);
    });
    expect(await entraRolesProblem(client, logins)).toMatch(/DATABASE_WORKER_LOGIN does not exist/);
    expect(await entraRolesProblem(client, logins)).not.toMatch(/DATABASE_API_LOGIN/);
    await as(ops, async () => {
      await client.query(`CREATE ROLE "${worker}" LOGIN`);
    });
    expect(await entraRolesProblem(client, logins)).toBeNull();
    expect(await memberships()).toEqual([]);
  });

  it('refuses a role that cannot log in, and the login of the job itself', async () => {
    expect(await entraRolesProblem(client, { api, worker: 'nexus_worker' })).toMatch(
      /DATABASE_WORKER_LOGIN cannot log in/,
    );
    const self = await as(mig, () => entraRolesProblem(client, { api: mig, worker }));
    expect(self).toMatch(/DATABASE_API_LOGIN is this login itself/);
  });

  it('grants the two memberships as the migrate login, and nothing on a second run', async () => {
    const first = await as(mig, () => grantAppRoles(client, logins));
    expect(first).toEqual(['nexus_api to the api login', 'nexus_worker to the worker login']);
    const expected = [
      { role: 'nexus_api', member: api, grantor: mig },
      { role: 'nexus_worker', member: worker, grantor: mig },
    ];
    expect(await memberships()).toEqual(expected);

    expect(await as(mig, () => grantAppRoles(client, logins))).toEqual([]);
    expect(await memberships()).toEqual(expected);
  });

  it('says what to do when the login may not grant the roles', async () => {
    await client.query(`REVOKE nexus_api FROM "${api}" GRANTED BY "${mig}"`);
    const error = await as(ops, () => grantAppRoles(client, logins)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Could not make the login named by DATABASE_API_LOGIN a member of nexus_api/);
    expect((error as Error).message).toMatch(/ADMIN OPTION/);
    expect((error as Error).message).not.toContain(suffix);
    // The advisory lock was released: the next run goes through.
    expect(await as(mig, () => grantAppRoles(client, logins))).toEqual(['nexus_api to the api login']);
  });

  it('gives a configured administrator login ADMIN OPTION on the three roles, once', async () => {
    // Not configured: migrate() does not call the step at all (parseAdminLogin gives undefined), and nothing is there.
    expect(parseAdminLogin({})).toBeUndefined();
    expect(await adminGrants()).toEqual([]);

    const first = await as(mig, () => grantAdminOption(client, padmin));
    expect(first).toEqual([
      'ADMIN OPTION on nexus_api to the administrator login',
      'ADMIN OPTION on nexus_migrator to the administrator login',
      'ADMIN OPTION on nexus_worker to the administrator login',
    ]);
    const expected = ['nexus_api', 'nexus_migrator', 'nexus_worker'].map((role) => ({ role, grantor: mig }));
    expect(await adminGrants()).toEqual(expected);

    expect(await as(mig, () => grantAdminOption(client, padmin))).toEqual([]);
    expect(await adminGrants()).toEqual(expected);
    // The app memberships are untouched.
    expect((await memberships()).map((m) => m.grantor)).toEqual([mig, mig]);
  });

  it('the administrator login can then do the way back: grant a role and work as nexus_migrator', async () => {
    const login = `nexus_test_wayback_${suffix}`;
    await client.query(`CREATE ROLE "${login}" LOGIN`);
    try {
      await as(padmin, async () => {
        await client.query(`GRANT nexus_api TO "${login}"`);
        await client.query('SET ROLE nexus_migrator');
        await client.query('RESET ROLE');
      });
      const has = await client.query<{ m: boolean }>(`SELECT pg_has_role($1, 'nexus_api', 'MEMBER') AS m`, [login]);
      expect(has.rows[0]?.m).toBe(true);
    } finally {
      await client.query('RESET SESSION AUTHORIZATION');
      await client.query(`REVOKE nexus_api FROM "${login}" GRANTED BY "${padmin}"`).catch(() => undefined);
      await client.query(`DROP ROLE IF EXISTS "${login}"`);
    }
  });

  it('grants nothing to a login that does not exist, to itself, or without the right', async () => {
    expect(await as(mig, () => grantAdminOption(client, `nexus_test_absent_${suffix}`))).toEqual([]);
    expect(await as(mig, () => grantAdminOption(client, mig))).toEqual([]);
    const other = `nexus_test_other_${suffix}`;
    await client.query(`CREATE ROLE "${other}" LOGIN`);
    try {
      const error = await as(ops, () => grantAdminOption(client, other)).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/Could not give the login named by DATABASE_PASSWORD_ADMIN_LOGIN ADMIN OPTION on nexus_api/);
      expect((error as Error).message).not.toContain(suffix);
    } finally {
      await client.query(`DROP ROLE IF EXISTS "${other}"`);
    }
  });

  it('closing the set-up window loses nothing: the ops login is no grantor, a plain DROP ROLE works', async () => {
    const before = await memberships();
    expect(before.map((m) => m.grantor)).toEqual([mig, mig]);
    // No DROP OWNED: PostgreSQL would refuse the DROP ROLE if anything depended on the ops login.
    await client.query(`DROP ROLE "${ops}"`);
    expect(await memberships()).toEqual(before);
    const has = await client.query<{ api: boolean; worker: boolean }>(
      `SELECT pg_has_role($1, 'nexus_api', 'MEMBER') AS api, pg_has_role($2, 'nexus_worker', 'MEMBER') AS worker`,
      [api, worker],
    );
    expect(has.rows[0]).toEqual({ api: true, worker: true });
  });
});
