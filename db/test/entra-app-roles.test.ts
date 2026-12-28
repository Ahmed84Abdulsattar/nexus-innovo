import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  adminLoginProblem,
  bootstrapRoles,
  checkAdminLogin,
  checkAppLogins,
  entraRolesProblem,
  grantAdminOption,
  grantAppRoles,
  parseAdminLogin,
  parseAppLogins,
  prepareRoles,
  revokeAdminMembership,
  type NexusRoleNames,
} from '../src/admin/role-bootstrap.js';
import { testDatabaseAdminUrl } from '../src/testing.js';
import { withDatabaseName } from '../src/urls.js';

// The role steps of the migrate job with DATABASE_AUTH=entra (docs/runbooks/database-entra-auth.md): the ops script
// only creates the two login roles, and the migrate identity creates the Nexus roles and grants the memberships.
// No Azure here: plain roles of the local server stand in for the identities and for azure_pg_admin, and the three
// "Nexus roles" are a private set with other names (the seams of role-bootstrap.ts), created by the stand-in of the
// migrate identity itself, as on a new server. The real nexus_* roles of this server are never touched. Everything
// is dropped at the end. The set-up is in beforeAll and every test starts without memberships, so each runs alone.

describe('parseAppLogins (DATABASE_API_LOGIN, DATABASE_WORKER_LOGIN)', () => {
  const good = { DATABASE_API_LOGIN: 'id-nexus-dev-api', DATABASE_WORKER_LOGIN: 'id-nexus-dev-worker' };
  const badNames = [
    'a"; GRANT nexus_migrator TO x; --',
    'two words',
    "o'brien",
    'semi;colon',
    'dot.name',
    '-starts-with-dash',
    '_starts_with_underscore',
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

  it('reads the two names', () => {
    expect(parseAppLogins(good)).toEqual({ api: 'id-nexus-dev-api', worker: 'id-nexus-dev-worker' });
  });

  it('requires both', () => {
    expect(() => parseAppLogins({ ...good, DATABASE_API_LOGIN: undefined })).toThrow(/DATABASE_API_LOGIN is required/);
    expect(() => parseAppLogins({ ...good, DATABASE_WORKER_LOGIN: '' })).toThrow(/DATABASE_WORKER_LOGIN is required/);
  });

  it('refuses a bad name, and does not repeat it', () => {
    for (const name of badNames) {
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

  it('names given by a caller of migrate() pass the same rule as the settings', () => {
    expect(checkAppLogins({ api: 'id-nexus-dev-api', worker: 'id-nexus-dev-worker' })).toEqual({
      api: 'id-nexus-dev-api',
      worker: 'id-nexus-dev-worker',
    });
    for (const name of badNames) {
      expect(() => checkAppLogins({ api: 'id-nexus-dev-api', worker: name }), JSON.stringify(name)).toThrow(
        /DATABASE_WORKER_LOGIN must be the name of a managed identity/,
      );
    }
    expect(() => checkAppLogins({ api: 'same', worker: 'SAME' })).toThrow(/must name two different logins/);
    expect(() => checkAppLogins({ api: 'id-nexus-dev-api', worker: undefined })).toThrow(
      /DATABASE_WORKER_LOGIN is required/,
    );
    // Not a string at all (a caller without types).
    expect(() => checkAppLogins({ api: 42 as unknown as string, worker: 'id-nexus-dev-worker' })).toThrow(
      /DATABASE_API_LOGIN must be the name of a managed identity/,
    );
  });
});

describe('parseAdminLogin (DATABASE_PASSWORD_ADMIN_LOGIN)', () => {
  const apps = { api: 'id-nexus-dev-api', worker: 'id-nexus-dev-worker' };

  it('is undefined when no administrator login is configured', () => {
    expect(parseAdminLogin({})).toBeUndefined();
    expect(parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: '' }, apps)).toBeUndefined();
    expect(checkAdminLogin(undefined, apps)).toBeUndefined();
  });

  it('reads the name', () => {
    expect(parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: 'nexusadmin' }, apps)).toBe('nexusadmin');
    expect(checkAdminLogin('nexusadmin')).toBe('nexusadmin');
  });

  it('refuses a bad name without repeating it', () => {
    const bad = [
      'a"; DROP ROLE x; --',
      'two words',
      '-dash',
      '_underscore',
      'nexus_migrator',
      'nexus_api',
      'azure_pg_admin',
      'postgres',
      'x'.repeat(64),
    ];
    for (const name of bad) {
      for (const read of [
        (): unknown => parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: name }, apps),
        (): unknown => checkAdminLogin(name, apps),
      ]) {
        let message = '';
        try {
          read();
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message, name).toMatch(/DATABASE_PASSWORD_ADMIN_LOGIN must be the name of the administrator login/);
        expect(message).not.toContain(name);
      }
    }
  });

  it('refuses the login of an app: the two identities, and the password logins Nexus makes for the apps', () => {
    const refused = /DATABASE_PASSWORD_ADMIN_LOGIN must not be the login of the api or the worker/;
    expect(() => parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: 'ID-nexus-dev-api' }, apps)).toThrow(refused);
    expect(() => parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: 'id-nexus-dev-worker' }, apps)).toThrow(refused);
    // infra/scripts/app-logins.sh and db/seeds/dev-login-roles.sql; refused with or without the identity names.
    const made = ['nexus_api_login', 'nexus_worker_login', 'NEXUS_API_LOGIN', 'nexus_api_local', 'nexus_worker_local'];
    for (const name of made) {
      expect(() => parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: name }, apps), name).toThrow(refused);
      expect(() => parseAdminLogin({ DATABASE_PASSWORD_ADMIN_LOGIN: name }), name).toThrow(refused);
    }
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('the role steps of the migrate job (DATABASE_AUTH=entra)', () => {
  const suffix = randomBytes(4).toString('hex');
  const dbName = `nexus_test_roles_${suffix}`;
  // Stand-ins. `mig`, `ops` and `padmin` are administrators that are not superusers (CREATEROLE), like on Azure.
  const mig = `nexus_test_mig_${suffix}`;
  const ops = `nexus_test_ops_${suffix}`;
  const padmin = `nexus_test_padmin_${suffix}`;
  /** Stands in for azure_pg_admin: the migrate identity and the password administrator are members. */
  const serverAdminRole = `nexus_test_srvadmin_${suffix}`;
  const api = `nexus-test-api-${suffix}`;
  const worker = `nexus-test-worker-${suffix}`;
  const logins = { api, worker };
  /** The private "Nexus roles" of this file, created by `mig` in beforeAll (bootstrapRoles). */
  const roles: NexusRoleNames = {
    migrator: `nexus_test_rmigrator_${suffix}`,
    api: `nexus_test_rapi_${suffix}`,
    worker: `nexus_test_rworker_${suffix}`,
  };
  const seams = { roles, serverAdminRole };
  const roleList = [roles.api, roles.migrator, roles.worker];

  /** The superuser, connected to the maintenance database: makes and drops the stand-ins. */
  let root: pg.Client;
  /** The superuser in the test database; `as` lets it act as a stand-in (current_user and rights are the stand-in's). */
  let su: pg.Client;
  /** A real session of the migrate stand-in in the database it owns. */
  let migClient: pg.Client;
  /** Roles a test made for itself; dropped after it. */
  let extra: string[] = [];

  const connectAs = async (role: string): Promise<pg.Client> => {
    const url = new URL(withDatabaseName(testDatabaseAdminUrl!, dbName));
    url.username = role;
    url.password = '';
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    return client;
  };
  const as = async <T>(role: string, fn: () => Promise<T>): Promise<T> => {
    await su.query(`SET SESSION AUTHORIZATION "${role}"`);
    try {
      return await fn();
    } finally {
      await su.query('RESET SESSION AUTHORIZATION');
    }
  };
  const makeRole = async (name: string, attributes: string): Promise<string> => {
    await root.query(`CREATE ROLE "${name}" ${attributes}`);
    extra.push(name);
    return name;
  };
  interface Membership {
    role: string;
    member: string;
    grantor: string;
    admin: boolean;
  }
  /** Memberships of the private Nexus roles held by the given logins. */
  const memberships = async (members: string[]): Promise<Membership[]> =>
    (
      await root.query<Membership>(
        `SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor, a.admin_option AS admin
         FROM pg_auth_members a
         JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
         WHERE r.rolname = ANY ($1) AND m.rolname = ANY ($2) ORDER BY 1, 2, 3`,
        [roleList, members],
      )
    ).rows;
  const appGrants = [
    { role: roles.api, member: api, grantor: mig, admin: false },
    { role: roles.worker, member: worker, grantor: mig, admin: false },
  ];
  const adminGrants = roleList.map((role) => ({ role, member: padmin, grantor: mig, admin: true }));
  /** Takes away every membership of the private roles, except those of `mig` (their creator). */
  const reset = async (): Promise<void> => {
    const rows = await root.query<{ role: string; member: string; grantor: string }>(
      `SELECT r.rolname AS role, m.rolname AS member, g.rolname AS grantor
       FROM pg_auth_members a
       JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member JOIN pg_roles g ON g.oid = a.grantor
       WHERE r.rolname = ANY ($1) AND m.rolname <> $2`,
      [roleList, mig],
    );
    for (const row of rows.rows) {
      await root
        .query(`REVOKE "${row.role}" FROM "${row.member}" GRANTED BY "${row.grantor}" CASCADE`)
        .catch(() => undefined); // already gone with the CASCADE of an earlier row
    }
  };

  beforeAll(async () => {
    root = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await root.connect();
    await root.query(`CREATE ROLE "${serverAdminRole}" NOLOGIN`);
    await root.query(`CREATE ROLE "${mig}" LOGIN CREATEROLE NOSUPERUSER IN ROLE "${serverAdminRole}"`);
    await root.query(`CREATE ROLE "${ops}" LOGIN CREATEROLE NOSUPERUSER`);
    // The password administrator of the server: a login, not a superuser, a member of the administrator role.
    await root.query(`CREATE ROLE "${padmin}" LOGIN CREATEROLE NOSUPERUSER IN ROLE "${serverAdminRole}"`);
    // An empty database of its own: the role steps need no table. The migrate stand-in owns it.
    await root.query(`CREATE DATABASE "${dbName}" OWNER "${mig}"`);
    su = new pg.Client({ connectionString: withDatabaseName(testDatabaseAdminUrl!, dbName) });
    await su.connect();
    migClient = await connectAs(mig);
    // What db-entra-principals.sh does: the ops login creates the two logins, and grants nothing.
    await as(ops, async () => {
      await su.query(`CREATE ROLE "${api}" LOGIN`);
      await su.query(`CREATE ROLE "${worker}" LOGIN`);
    });
    // A new server: the migrate login creates the three roles itself.
    await bootstrapRoles(migClient, seams);
  });

  beforeEach(async () => {
    await migClient.query('RESET ROLE');
    await reset();
  });

  // Roles a test made for itself go after it, so every test starts from the roles of beforeAll.
  afterEach(async () => {
    await su.query('RESET SESSION AUTHORIZATION');
    await reset();
    for (const name of extra) {
      await su.query(`DROP OWNED BY "${name}"`).catch(() => undefined);
      await root.query(`DROP ROLE IF EXISTS "${name}"`);
    }
    extra = [];
  });

  afterAll(async () => {
    await migClient?.end().catch(() => undefined);
    await su?.end().catch(() => undefined);
    if (root !== undefined) {
      await root.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await reset().catch(() => undefined);
      // The members first, then the roles they were members of, the creator of the roles last.
      const all = [...extra, api, worker, padmin, ops, ...roleList, mig, serverAdminRole];
      for (const name of all) await root.query(`DROP ROLE IF EXISTS "${name}"`).catch(() => undefined);
      const left = await root.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE $1`, [`%${suffix}%`]);
      expect(left.rows).toEqual([]);
      await root.end();
    }
  });

  describe('bootstrapRoles', () => {
    it('C-1: a login that created the roles itself is a member without SET; it gets SET and works as nexus_migrator', async () => {
      const own: NexusRoleNames = {
        migrator: `nexus_test_own_migrator_${suffix}`,
        api: `nexus_test_own_api_${suffix}`,
        worker: `nexus_test_own_worker_${suffix}`,
      };
      extra.push(own.migrator, own.api, own.worker);
      // PostgreSQL 16: the creator is a member WITH ADMIN TRUE, SET FALSE, INHERIT FALSE.
      for (const role of Object.values(own)) await migClient.query(`CREATE ROLE "${role}" NOLOGIN`);
      const has = async (): Promise<{ member: boolean; set: boolean }> =>
        (
          await migClient.query<{ member: boolean; set: boolean }>(
            `SELECT pg_has_role(current_user, $1, 'MEMBER') AS member, pg_has_role(current_user, $1, 'SET') AS set`,
            [own.migrator],
          )
        ).rows[0]!;
      expect(await has()).toEqual({ member: true, set: false });
      await expect(migClient.query(`SET ROLE "${own.migrator}"`)).rejects.toThrow(/permission denied to set role/);

      await bootstrapRoles(migClient, { roles: own });
      expect(await has()).toEqual({ member: true, set: true });
      await migClient.query(`SET ROLE "${own.migrator}"`);
      const who = await migClient.query<{ u: string }>('SELECT current_user AS u');
      expect(who.rows[0]?.u).toBe(own.migrator);
      // The rights on the database and on schema public arrived too.
      await migClient.query('CREATE TABLE public.creator_case (id int)');
      await migClient.query('DROP TABLE public.creator_case');
      await migClient.query('RESET ROLE');

      // A second run adds nothing.
      const rows = async (): Promise<number> =>
        Number(
          (
            await root.query<{ n: string }>(
              `SELECT count(*) AS n FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid WHERE r.rolname = ANY ($1)`,
              [Object.values(own)],
            )
          ).rows[0]?.n,
        );
      const before = await rows();
      await bootstrapRoles(migClient, { roles: own });
      expect(await rows()).toBe(before);
    });

    it('creates the three roles NOLOGIN, and only the three Nexus roles may connect to the database', async () => {
      const made = await root.query<{ rolname: string; rolcanlogin: boolean }>(
        'SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY ($1) ORDER BY 1',
        [roleList],
      );
      expect(made.rows).toEqual(roleList.map((rolname) => ({ rolname, rolcanlogin: false })));
      const rights = await root.query<{ pub: boolean; api: boolean; worker: boolean; mig_create: boolean }>(
        `SELECT has_database_privilege('public', $1, 'CONNECT') AS pub,
                has_database_privilege($2, $1, 'CONNECT') AS api,
                has_database_privilege($3, $1, 'CONNECT') AS worker,
                has_database_privilege($4, $1, 'CREATE') AS mig_create`,
        [dbName, roles.api, roles.worker, roles.migrator],
      );
      expect(rights.rows[0]).toEqual({ pub: false, api: true, worker: true, mig_create: true });
    });

    it('C-2: a login that did not create the roles is told what to do, and nothing stays half done', async () => {
      // The ops login can create roles but holds no ADMIN OPTION on these: PostgreSQL 16 refuses its grant.
      const error = await as(ops, () => bootstrapRoles(su, seams)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toMatch(/^Could not make this login a member of /);
      expect(message).toMatch(/permission denied to grant role/);
      expect(message).toMatch(/must hold ADMIN OPTION on the Nexus roles/);
      expect(message).toMatch(/database-entra-auth\.md section 5/);
      expect(message).not.toContain(ops);
      expect(await memberships([ops])).toEqual([]);
      // The transaction was closed and the advisory lock given back: the next run of the right login goes through.
      await bootstrapRoles(migClient, seams);
      const state = await su.query<{ s: string }>(`SELECT 'ok' AS s`);
      expect(state.rows[0]?.s).toBe('ok');
    });
  });

  describe('entraRolesProblem', () => {
    it('refuses when a principal is missing, and points at the runbook', async () => {
      const absent = { api: `nexus-test-noapi-${suffix}`, worker: `nexus-test-noworker-${suffix}` };
      const problem = await entraRolesProblem(migClient, absent);
      expect(problem).toMatch(/the role named by DATABASE_API_LOGIN does not exist/);
      expect(problem).toMatch(/the role named by DATABASE_WORKER_LOGIN does not exist/);
      expect(problem).toMatch(/db-entra-principals\.sh/);
      expect(problem).toMatch(/database-entra-auth\.md section 4/);
      expect(problem).not.toContain(suffix);

      const one = await entraRolesProblem(migClient, { api, worker: absent.worker });
      expect(one).toMatch(/DATABASE_WORKER_LOGIN does not exist/);
      expect(one).not.toMatch(/DATABASE_API_LOGIN/);
      expect(await entraRolesProblem(migClient, logins)).toBeNull();
      // The check itself grants nothing.
      expect(await memberships([api, worker])).toEqual([]);
    });

    it('refuses a role that cannot log in, and the login of the job itself', async () => {
      expect(await entraRolesProblem(migClient, { api, worker: roles.worker })).toMatch(
        /DATABASE_WORKER_LOGIN cannot log in/,
      );
      expect(await entraRolesProblem(migClient, { api: mig, worker })).toMatch(
        /DATABASE_API_LOGIN is this login itself/,
      );
    });
  });

  describe('grantAppRoles', () => {
    it('grants the two memberships as the migrate login, and nothing on a second run', async () => {
      expect(await grantAppRoles(migClient, logins, seams)).toEqual([
        `${roles.api} to the api login`,
        `${roles.worker} to the worker login`,
      ]);
      expect(await memberships([api, worker])).toEqual(appGrants);

      expect(await grantAppRoles(migClient, logins, seams)).toEqual([]);
      expect(await memberships([api, worker])).toEqual(appGrants);
    });

    it('says what to do when the login may not grant the roles', async () => {
      await grantAppRoles(migClient, logins, seams);
      await root.query(`REVOKE "${roles.api}" FROM "${api}" GRANTED BY "${mig}"`);
      const error = await as(ops, () => grantAppRoles(su, logins, seams)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/^Could not make the login named by DATABASE_API_LOGIN a member of /);
      expect((error as Error).message).toMatch(/must hold ADMIN OPTION/);
      expect((error as Error).message).toMatch(/database-entra-auth\.md section 5/);
      expect((error as Error).message).not.toContain(api);
      // The advisory lock was released: the next run goes through.
      expect(await grantAppRoles(migClient, logins, seams)).toEqual([`${roles.api} to the api login`]);
    });
  });

  describe('grantAdminOption (DATABASE_PASSWORD_ADMIN_LOGIN)', () => {
    it('gives the administrator login ADMIN OPTION on the three roles, once, and says so the second time', async () => {
      await grantAppRoles(migClient, logins, seams);
      const lines: string[] = [];
      const log = (line: string): void => void lines.push(line);
      expect(await memberships([padmin])).toEqual([]);

      expect(await grantAdminOption(migClient, padmin, { ...seams, log })).toEqual(
        roleList.map((role) => `ADMIN OPTION on ${role} to the administrator login`),
      );
      expect(await memberships([padmin])).toEqual(adminGrants);
      expect(lines).toEqual([]);

      expect(await grantAdminOption(migClient, padmin, { ...seams, log })).toEqual([]);
      expect(lines).toEqual(['the administrator login already holds ADMIN OPTION on the Nexus roles: nothing granted']);
      expect(await memberships([padmin])).toEqual(adminGrants);
      // The app memberships are untouched.
      expect(await memberships([api, worker])).toEqual(appGrants);
    });

    it('the administrator login can then do the way back: grant a role and work as nexus_migrator', async () => {
      await grantAdminOption(migClient, padmin, seams);
      const login = await makeRole(`nexus_test_wayback_${suffix}`, 'LOGIN');
      await as(padmin, async () => {
        await su.query(`GRANT "${roles.api}" TO "${login}"`);
        await su.query(`SET ROLE "${roles.migrator}"`);
        await su.query('RESET ROLE');
      });
      expect(await memberships([login])).toEqual([{ role: roles.api, member: login, grantor: padmin, admin: false }]);
    });

    it('C-5: grants nothing, and says why, when the login does not exist or is the login of the run', async () => {
      const lines: string[] = [];
      const log = (line: string): void => void lines.push(line);
      expect(await grantAdminOption(migClient, `nexus_test_absent_${suffix}`, { ...seams, log })).toEqual([]);
      expect(lines).toEqual([
        'the login named by DATABASE_PASSWORD_ADMIN_LOGIN was not found on this server: nothing granted',
      ]);
      lines.length = 0;
      expect(await grantAdminOption(migClient, mig, { ...seams, log })).toEqual([]);
      expect(lines).toEqual([
        'the login named by DATABASE_PASSWORD_ADMIN_LOGIN is the login of this run: nothing granted',
      ]);
    });

    it('S-1: a login that is not an administrator of the server is refused, and gets nothing', async () => {
      await grantAppRoles(migClient, logins, seams);
      // Shaped like the password logins of app-logins.sh (nexus_api_login, nexus_worker_login): a login that is a
      // member of one Nexus role. Those two names themselves never get this far (parseAdminLogin refuses them).
      const apiLogin = await makeRole(`nexus_test_api_login_${suffix}`, 'LOGIN');
      const workerLogin = await makeRole(`nexus_test_worker_login_${suffix}`, 'LOGIN');
      await migClient.query(`GRANT "${roles.api}" TO "${apiLogin}"`);
      await migClient.query(`GRANT "${roles.worker}" TO "${workerLogin}"`);
      // A role of administrators that is not itself a login (a group), and a plain login somebody made by hand.
      const group = await makeRole(`nexus_test_admingroup_${suffix}`, `NOLOGIN IN ROLE "${serverAdminRole}"`);
      const byHand = await makeRole(`nexus_test_byhand_${suffix}`, 'LOGIN CREATEROLE');

      // `api` and `worker` are the logins of the identities: an app login named as the administrator.
      for (const name of [apiLogin, workerLogin, api, worker, group, byHand]) {
        const before = await memberships([name]);
        const error = await grantAdminOption(migClient, name, seams).catch((e: unknown) => e);
        expect(error, name).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(
          /^The login named by DATABASE_PASSWORD_ADMIN_LOGIN is not an administrator login of this server/,
        );
        expect((error as Error).message).toMatch(/Nothing was granted/);
        expect((error as Error).message).not.toContain(name);
        expect(await memberships([name])).toEqual(before);
        expect(before.some((m) => m.admin)).toBe(false);
        expect(await adminLoginProblem(migClient, name, seams)).toMatch(/is not an administrator login/);
      }
      // The real administrator passes the same check, and a login that does not exist is not a problem.
      expect(await adminLoginProblem(migClient, padmin, seams)).toBeNull();
      expect(await adminLoginProblem(migClient, `nexus_test_absent_${suffix}`, seams)).toBeNull();
    });

    it('S-1: without the test seam the administrator role is azure_pg_admin; a server without it has no administrator', async () => {
      const exists = await root.query(`SELECT 1 FROM pg_roles WHERE rolname = 'azure_pg_admin'`);
      // Not on a plain PostgreSQL server (local, CI). On a server that has the role, this case does not apply.
      if (exists.rowCount !== 0) return;
      expect(await adminLoginProblem(migClient, padmin, { roles })).toMatch(/is not a member of azure_pg_admin/);
      await expect(grantAdminOption(migClient, padmin, { roles })).rejects.toThrow(/is not an administrator login/);
      expect(await memberships([padmin])).toEqual([]);
    });

    it('T-3: an administrator login that is already a plain member of nexus_api gets ADMIN OPTION on all three', async () => {
      await migClient.query(`GRANT "${roles.api}" TO "${padmin}"`);
      expect(await memberships([padmin])).toEqual([{ role: roles.api, member: padmin, grantor: mig, admin: false }]);
      expect(await grantAdminOption(migClient, padmin, seams)).toEqual(
        roleList.map((role) => `ADMIN OPTION on ${role} to the administrator login`),
      );
      expect(await memberships([padmin])).toEqual(adminGrants);
    });

    it('says what to do when the login of the run may not grant the roles', async () => {
      const error = await as(ops, () => grantAdminOption(su, padmin, seams)).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(
        /^Could not give the login named by DATABASE_PASSWORD_ADMIN_LOGIN ADMIN OPTION on /,
      );
      expect((error as Error).message).toMatch(/database-entra-auth\.md section 5/);
      expect((error as Error).message).not.toContain(padmin);
      expect(await memberships([padmin])).toEqual([]);
      // The advisory lock was released.
      expect(await grantAdminOption(migClient, padmin, seams)).toHaveLength(3);
    });
  });

  describe('revokeAdminMembership (S-2: after the way back)', () => {
    it('L1: takes back the whole membership this login gave WITH ADMIN OPTION, and nothing else', async () => {
      await grantAppRoles(migClient, logins, seams);
      await grantAdminOption(migClient, padmin, seams);
      // While the grant stands the administrator may work as nexus_migrator (the way back needs that).
      await as(padmin, async () => {
        await su.query(`SET ROLE "${roles.migrator}"`);
        await su.query('RESET ROLE');
      });
      const lines: string[] = [];
      const log = (line: string): void => void lines.push(line);
      expect(await revokeAdminMembership(migClient, { ...seams, log })).toEqual(roleList);
      expect(lines).toEqual(
        roleList.map(
          (role) =>
            `took the membership of ${role} (with ADMIN OPTION) back from a login that DATABASE_PASSWORD_ADMIN_LOGIN no longer names`,
        ),
      );
      // Nothing is left of it: no membership row at all, so neither the right to grant nor the right to SET ROLE.
      // The app memberships and the creator's own rows are untouched.
      expect(await memberships([padmin])).toEqual([]);
      for (const role of roleList) {
        await expect(as(padmin, () => su.query(`SET ROLE "${role}"`)), role).rejects.toThrow(
          /permission denied to set role/,
        );
        const may = await root.query<{ member: boolean; set: boolean }>(
          `SELECT pg_has_role($1, $2, 'MEMBER') AS member, pg_has_role($1, $2, 'SET') AS set`,
          [padmin, role],
        );
        expect(may.rows[0], role).toEqual({ member: false, set: false });
      }
      expect(await memberships([api, worker])).toEqual(appGrants);
      const login = await makeRole(`nexus_test_after_${suffix}`, 'LOGIN');
      await expect(as(padmin, () => su.query(`GRANT "${roles.api}" TO "${login}"`))).rejects.toThrow(
        /permission denied to grant role/,
      );
      expect((await migClient.query<{ ok: boolean }>(`SELECT pg_has_role(current_user, $1, 'SET') AS ok`, [roles.migrator])).rows[0]?.ok).toBe(true);

      // A second run finds nothing.
      lines.length = 0;
      expect(await revokeAdminMembership(migClient, { ...seams, log })).toEqual([]);
      expect(lines).toEqual([]);
    });

    it('never cascades: while the administrator still has grants of its own, nothing changes and a line says what to do', async () => {
      await grantAdminOption(migClient, padmin, seams);
      // The way back: the administrator made a password login a member of nexus_api.
      const appLogin = await makeRole(`nexus_test_pwlogin_${suffix}`, 'LOGIN');
      await as(padmin, () => su.query(`GRANT "${roles.api}" TO "${appLogin}"`));
      const lines: string[] = [];
      const revoked = await revokeAdminMembership(migClient, { ...seams, log: (line: string) => void lines.push(line) });
      expect(revoked).toEqual([roles.migrator, roles.worker]);
      expect(lines.filter((line) => line.startsWith('NOT taken back'))).toHaveLength(1);
      // L2: the line says how to get out when password logins are already off.
      expect(lines.join(' ')).toMatch(/turn them on again, drop the two logins, turn them off, then run the job again/);
      // What could not be taken back is whole: the administrator still holds nexus_api WITH ADMIN OPTION.
      expect(await memberships([padmin])).toEqual([{ role: roles.api, member: padmin, grantor: mig, admin: true }]);
      expect(lines.join(' ')).not.toContain(padmin);
      expect(await memberships([appLogin])).toEqual([{ role: roles.api, member: appLogin, grantor: padmin, admin: false }]);
      // Once that login is gone, the next run finishes the job.
      await root.query(`REVOKE "${roles.api}" FROM "${appLogin}" GRANTED BY "${padmin}"`);
      expect(await revokeAdminMembership(migClient, seams)).toEqual([roles.api]);
    });

    it('prepareRoles takes it back only when asked and no administrator login is named', async () => {
      await grantAdminOption(migClient, padmin, seams);
      await prepareRoles(migClient, { appLogins: logins, ...seams });
      await migClient.query('RESET ROLE');
      expect(await memberships([padmin])).toEqual(adminGrants);
      await prepareRoles(migClient, { appLogins: logins, adminLogin: padmin, takeBackAdminMembership: true, ...seams });
      await migClient.query('RESET ROLE');
      expect(await memberships([padmin])).toEqual(adminGrants);
      await prepareRoles(migClient, { appLogins: logins, takeBackAdminMembership: true, ...seams });
      expect(await memberships([padmin])).toEqual([]);
      expect(await memberships([api, worker])).toEqual(appGrants);
    });
  });

  describe('prepareRoles: the whole sequence, as the migrate login', () => {
    it('T-1: checks, roles, both kinds of grant, then the session is nexus_migrator; a second run grants nothing', async () => {
      const lines: string[] = [];
      const log = (line: string): void => void lines.push(line);
      await prepareRoles(migClient, { appLogins: logins, adminLogin: padmin, log, ...seams });
      expect(lines).toEqual([
        `granted ${roles.api} to the api login`,
        `granted ${roles.worker} to the worker login`,
        ...roleList.map((role) => `granted ADMIN OPTION on ${role} to the administrator login`),
      ]);
      expect(await memberships([api, worker])).toEqual(appGrants);
      expect(await memberships([padmin])).toEqual(adminGrants);
      const who = await migClient.query<{ current: string; session: string }>(
        'SELECT current_user AS current, session_user AS session',
      );
      expect(who.rows[0]).toEqual({ current: roles.migrator, session: mig });
      // As nexus_migrator it may create in the database: what the migrations do next.
      await migClient.query('CREATE TABLE public.prepare_roles_case (id int)');
      await migClient.query('DROP TABLE public.prepare_roles_case');

      // The next run starts as the login again (a new connection of the job).
      await migClient.query('RESET ROLE');
      lines.length = 0;
      await prepareRoles(migClient, { appLogins: logins, adminLogin: padmin, log, ...seams });
      expect(lines).toEqual(['the administrator login already holds ADMIN OPTION on the Nexus roles: nothing granted']);
      expect(await memberships([api, worker])).toEqual(appGrants);
      expect(await memberships([padmin])).toEqual(adminGrants);
    });

    it('C-4: without logins (a revert, or the password mode) it grants nothing and still ends as nexus_migrator', async () => {
      const lines: string[] = [];
      await prepareRoles(migClient, { log: (line) => void lines.push(line), ...seams });
      expect(lines).toEqual([]);
      expect(await memberships([api, worker, padmin])).toEqual([]);
      const who = await migClient.query<{ current: string }>('SELECT current_user AS current');
      expect(who.rows[0]?.current).toBe(roles.migrator);
    });

    it('L3: afterRoles runs as nexus_migrator between the roles and the grants; a refusal there leaves only the roles', async () => {
      // An earlier run gave the administrator its membership: a refused run must not take it back either.
      await grantAdminOption(migClient, padmin, seams);
      let seen: string | undefined;
      const refusal = new Error('refused after the role steps');
      for (const options of [
        { appLogins: logins, adminLogin: padmin },
        { appLogins: logins, takeBackAdminMembership: true },
      ]) {
        const lines: string[] = [];
        await expect(
          prepareRoles(migClient, {
            ...options,
            ...seams,
            log: (line: string) => void lines.push(line),
            afterRoles: async () => {
              seen = (await migClient.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u;
              throw refusal;
            },
          }),
        ).rejects.toBe(refusal);
        expect(seen).toBe(roles.migrator);
        // No grant and no take-back happened, and nothing was logged.
        expect(lines).toEqual([]);
        expect(await memberships([api, worker])).toEqual([]);
        expect(await memberships([padmin])).toEqual(adminGrants);
        // The session is the login again.
        expect((await migClient.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).toBe(mig);
      }
      // What remains is the role bootstrap: the three roles, and this login may SET ROLE to nexus_migrator only.
      const left = await root.query<{ rolname: string; rolcanlogin: boolean; may_set: boolean }>(
        `SELECT rolname, rolcanlogin, pg_has_role($2, oid, 'SET') AS may_set FROM pg_roles
          WHERE rolname = ANY ($1::text[]) ORDER BY rolname`,
        [roleList, mig],
      );
      expect(left.rows).toEqual(
        roleList.map((rolname) => ({ rolname, rolcanlogin: false, may_set: rolname === roles.migrator })),
      );

      // A run that is let through then does the grants.
      let ran = false;
      await prepareRoles(migClient, { appLogins: logins, ...seams, afterRoles: async () => void (ran = true) });
      expect(ran).toBe(true);
      expect(await memberships([api, worker])).toEqual(appGrants);
      expect((await migClient.query<{ u: string }>('SELECT current_user AS u')).rows[0]?.u).toBe(roles.migrator);
    });

    it('a problem with a login stops it before anything is granted, and names every problem', async () => {
      const notAdmin = await makeRole(`nexus_test_notadmin_${suffix}`, 'LOGIN');
      const error = await prepareRoles(migClient, {
        appLogins: { api, worker: `nexus-test-noworker-${suffix}` },
        adminLogin: notAdmin,
        ...seams,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/the role named by DATABASE_WORKER_LOGIN does not exist/);
      expect((error as Error).message).toMatch(/DATABASE_PASSWORD_ADMIN_LOGIN is not an administrator login/);
      expect(await memberships([api, worker, notAdmin])).toEqual([]);
      const who = await migClient.query<{ current: string }>('SELECT current_user AS current');
      expect(who.rows[0]?.current).toBe(mig);
    });
  });

  it('closing the set-up window loses nothing: the ops login is no grantor, a plain DROP ROLE works', async () => {
    // Its own ops login and app logins, so the DROP ROLE below takes nothing from the other tests.
    const ops2 = await makeRole(`nexus_test_ops2_${suffix}`, 'LOGIN CREATEROLE NOSUPERUSER');
    const own = { api: `nexus-test-api2-${suffix}`, worker: `nexus-test-worker2-${suffix}` };
    await as(ops2, async () => {
      await su.query(`CREATE ROLE "${own.api}" LOGIN`);
      await su.query(`CREATE ROLE "${own.worker}" LOGIN`);
    });
    extra.unshift(own.api, own.worker);
    await prepareRoles(migClient, { appLogins: own, ...seams });
    const before = await memberships([own.api, own.worker]);
    expect(before.map((m) => m.grantor)).toEqual([mig, mig]);
    // No DROP OWNED: PostgreSQL would refuse the DROP ROLE if anything depended on the ops login.
    await root.query(`DROP ROLE "${ops2}"`);
    expect(await memberships([own.api, own.worker])).toEqual(before);
    const has = await root.query<{ api: boolean; worker: boolean }>(
      `SELECT pg_has_role($1, $3, 'MEMBER') AS api, pg_has_role($2, $4, 'MEMBER') AS worker`,
      [own.api, own.worker, roles.api, roles.worker],
    );
    expect(has.rows[0]).toEqual({ api: true, worker: true });
  });
});
