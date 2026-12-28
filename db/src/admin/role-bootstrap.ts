import type pg from 'pg';
import { SERVER_ADMIN_ROLE } from '../runtime-guard.js';

/**
 * The server-wide part of a migration run: the three Nexus roles, the memberships of the app logins and the
 * ADMIN OPTION of the password administrator. Everything here runs as the administrator connection, BEFORE
 * migrate() works as nexus_migrator (migrate.ts); `prepareRoles` is the whole sequence. The first admin group
 * of a database is not here: it is data of one database (bootstrap-admin.ts).
 *
 * Runbook: docs/runbooks/database-entra-auth.md (section 4 the set-up, section 5 roles made by another login,
 * section 7 the way back).
 */

/**
 * Serialises role bootstrap between sessions connected to the SAME database (two deploys, a retry). Advisory locks
 * belong to one database, so this does not serialise migrations of different databases on one server; callers that
 * migrate several databases at once take SERVER_ROLE_LOCK (../locks.ts) in the `postgres` database around it.
 */
const BOOTSTRAP_LOCK = 7_241_865_325_823_965n;

/** The role that owns every table and function (db/roles.sql). Migrations and seeds run as it. */
export const MIGRATOR_ROLE = 'nexus_migrator';

/** The three NOLOGIN roles of db/roles.sql. */
export interface NexusRoleNames {
  migrator: string;
  api: string;
  worker: string;
}

export const NEXUS_ROLES: Readonly<NexusRoleNames> = {
  migrator: MIGRATOR_ROLE,
  api: 'nexus_api',
  worker: 'nexus_worker',
};

/**
 * Tests only (as `serverAdminRole` of ../runtime-guard.ts): other role names, so a test can create its own three
 * roles as a stand-in for the Azure administrator, and needs no role called azure_pg_admin, on a server where the
 * real Nexus roles already exist. Production code never passes these.
 */
export interface RoleBootstrapSeams {
  roles?: NexusRoleNames | undefined;
  serverAdminRole?: string | undefined;
}

/** Runs `fn` with the role-bootstrap advisory lock held, and gives the lock back whatever happens. */
export async function withBootstrapLock<T>(client: pg.Client, fn: () => Promise<T>): Promise<T> {
  await client.query('SELECT pg_advisory_lock($1)', [BOOTSTRAP_LOCK.toString()]);
  try {
    return await fn();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [BOOTSTRAP_LOCK.toString()]);
  }
}

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What to do when PostgreSQL refuses a grant of a Nexus role (roles made by another login). */
const NEEDS_ADMIN_OPTION =
  'This login must hold ADMIN OPTION on the Nexus roles: it has it when it created them (docs/runbooks/database-entra-auth.md section 5).';

// ---------------------------------------------------------------------------------------------
// The settings that name logins
// ---------------------------------------------------------------------------------------------

/** The PostgreSQL logins of the api and worker managed identities (DATABASE_AUTH=entra). */
export interface AppLogins {
  api: string;
  worker: string;
}

/** The settings of the migrate job that name the two logins (infra/modules/migrateJob.bicep). */
export const APP_LOGIN_SETTINGS = { api: 'DATABASE_API_LOGIN', worker: 'DATABASE_WORKER_LOGIN' } as const;

/** The setting of the migrate job that names the password administrator login, when the server has one. */
export const ADMIN_LOGIN_SETTING = 'DATABASE_PASSWORD_ADMIN_LOGIN';

/**
 * THE rule for the name of a login that ends up in a GRANT: an identity name as Azure allows it, short enough to
 * be a PostgreSQL role name, starting with a letter or a digit. This is the single source. Two files cannot import
 * TypeScript and hold a copy under the same name, LOGIN_NAME: infra/scripts/release.mjs and
 * infra/scripts/db-entra-principals.sh. A test keeps the three equal (infra/scripts/release.test.mjs).
 */
export const LOGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const RESERVED_LOGIN = /^(nexus_(migrator|api|worker)|pg_.*|azure.*|postgres|public)$/i;
/** The logins Nexus itself makes for the api and the worker (infra/scripts/app-logins.sh, db/seeds/dev-login-roles.sql). */
const NEXUS_APP_LOGIN = /^nexus_(api|worker)_(login|local)$/i;

const isLoginName = (value: unknown): value is string =>
  typeof value === 'string' && LOGIN_NAME.test(value) && !RESERVED_LOGIN.test(value);

/**
 * Checks the names of the two app logins, wherever they come from (the settings, or the options of migrate()).
 * The names end up in GRANT statements (quoted with format('%I')), so only plain identity names are accepted,
 * they must differ, and they must not be a Nexus role or a role of the server itself. A message names the
 * setting, never its value.
 */
export function checkAppLogins(logins: { api: string | undefined; worker: string | undefined }): AppLogins {
  const check = (app: 'api' | 'worker'): string => {
    const setting = APP_LOGIN_SETTINGS[app];
    const value: unknown = logins[app];
    if (value === undefined || value === '') {
      throw new Error(
        `${setting} is required with DATABASE_AUTH=entra: the PostgreSQL login of the app's managed identity (docs/runbooks/database-entra-auth.md section 4).`,
      );
    }
    if (!isLoginName(value)) {
      throw new Error(
        `${setting} must be the name of a managed identity: letters, digits, - and _ only, at most 63 characters, and not a Nexus or server role.`,
      );
    }
    return value;
  };
  const checked = { api: check('api'), worker: check('worker') };
  if (checked.api.toLowerCase() === checked.worker.toLowerCase()) {
    throw new Error(
      `${APP_LOGIN_SETTINGS.api} and ${APP_LOGIN_SETTINGS.worker} must name two different logins.`,
    );
  }
  return checked;
}

/** Reads and checks DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN (checkAppLogins). */
export function parseAppLogins(env: Record<string, string | undefined>): AppLogins {
  return checkAppLogins({ api: env[APP_LOGIN_SETTINGS.api], worker: env[APP_LOGIN_SETTINGS.worker] });
}

/**
 * Checks the name of the password administrator login. Unset or empty: undefined, and nothing extra is granted.
 * The name is checked like the app logins (it ends up in GRANT statements). It must not be a login of the api or
 * the worker: neither the two identities, nor the password logins Nexus makes for them. That the name really is
 * the administrator of this server is checked in the database (adminLoginProblem) and by the release check.
 */
export function checkAdminLogin(value: string | undefined, appLogins?: AppLogins): string | undefined {
  const name: unknown = value;
  if (name === undefined || name === '') return undefined;
  if (!isLoginName(name)) {
    throw new Error(
      `${ADMIN_LOGIN_SETTING} must be the name of the administrator login: letters, digits, - and _ only, at most 63 characters, and not a Nexus or server role.`,
    );
  }
  const lower = name.toLowerCase();
  const isAppLogin =
    NEXUS_APP_LOGIN.test(name) ||
    (appLogins !== undefined && [appLogins.api, appLogins.worker].some((l) => l.toLowerCase() === lower));
  if (isAppLogin) throw new Error(`${ADMIN_LOGIN_SETTING} must not be the login of the api or the worker.`);
  return name;
}

/** Reads and checks DATABASE_PASSWORD_ADMIN_LOGIN (checkAdminLogin). */
export function parseAdminLogin(
  env: Record<string, string | undefined>,
  appLogins?: AppLogins,
): string | undefined {
  return checkAdminLogin(env[ADMIN_LOGIN_SETTING], appLogins);
}

// ---------------------------------------------------------------------------------------------
// Checks that change nothing
// ---------------------------------------------------------------------------------------------

/**
 * DATABASE_AUTH=entra (Azure): the login roles of the api and worker identities must exist BEFORE a migration.
 * They are created once per environment by infra/scripts/db-entra-principals.sh (only an Entra administrator
 * can create them, and it is a server-wide step that names one environment's identities, so it is not in db/).
 * Everything else is done here, by the migrate identity: it creates the Nexus roles (bootstrapRoles) and grants
 * the memberships (grantAppRoles), so it is the only grantor and the ops identity is never one.
 * Returns the problem as text, or null when all is ready.
 */
export async function entraRolesProblem(client: pg.Client, logins: AppLogins): Promise<string | null> {
  const res = await client.query<{ setting: string; state: string }>(
    `SELECT e.setting,
            CASE WHEN r.oid IS NULL THEN 'missing'
                 WHEN NOT r.rolcanlogin THEN 'nologin'
                 WHEN r.rolname = current_user THEN 'self'
                 ELSE 'ok' END AS state
     FROM (VALUES ($1::text, $2::text), ($3, $4)) AS e(setting, login)
     LEFT JOIN pg_roles r ON r.rolname = e.login`,
    [APP_LOGIN_SETTINGS.api, logins.api, APP_LOGIN_SETTINGS.worker, logins.worker],
  );
  const reasons = { missing: 'does not exist', nologin: 'cannot log in', self: 'is this login itself' };
  const problems = res.rows
    .filter((row) => row.state !== 'ok')
    .map((row) => `the role named by ${row.setting} ${reasons[row.state as keyof typeof reasons]}`);
  if (problems.length === 0) return null;
  return (
    `DATABASE_AUTH=entra: the database logins of the managed identities are not set up yet (${problems.join('; ')}). ` +
    'Run infra/scripts/db-entra-principals.sh once, before the first migration (docs/runbooks/database-entra-auth.md section 4).'
  );
}

type AdminLoginState = 'absent' | 'self' | 'administrator' | 'not_administrator';

async function adminLoginState(
  client: pg.Client,
  adminLogin: string,
  serverAdminRole: string,
): Promise<AdminLoginState> {
  // Exact names (no to_regrole: it reads its argument as SQL text). No such server role: nobody is an administrator.
  const res = await client.query<{ found: boolean; self: boolean; administrator: boolean }>(
    `SELECT a.oid IS NOT NULL AS found,
            coalesce(a.rolname = current_user, false) AS self,
            coalesce(a.rolcanlogin AND pg_has_role(a.oid, s.oid, 'MEMBER'), false) AS administrator
     FROM (SELECT $1::text AS login, $2::text AS server_admin) AS e
     LEFT JOIN pg_roles a ON a.rolname = e.login
     LEFT JOIN pg_roles s ON s.rolname = e.server_admin`,
    [adminLogin, serverAdminRole],
  );
  const row = res.rows[0];
  if (row === undefined || !row.found) return 'absent';
  if (row.self) return 'self';
  return row.administrator ? 'administrator' : 'not_administrator';
}

/**
 * DATABASE_PASSWORD_ADMIN_LOGIN is bound to the real administrator: the login it names gets ADMIN OPTION on
 * nexus_migrator, so it must be a login that is an administrator of the server already (a member of
 * azure_pg_admin). Anything else that exists under that name (an app login, a group role, a role somebody made by
 * hand) is refused, and nothing is granted. Returns the problem as text, or null. A login that does not exist is
 * no problem: grantAdminOption then grants nothing and says so.
 */
export async function adminLoginProblem(
  client: pg.Client,
  adminLogin: string,
  seams: RoleBootstrapSeams = {},
): Promise<string | null> {
  const serverAdminRole = seams.serverAdminRole ?? SERVER_ADMIN_ROLE;
  if ((await adminLoginState(client, adminLogin, serverAdminRole)) !== 'not_administrator') return null;
  return notAnAdministrator(serverAdminRole);
}

const notAnAdministrator = (serverAdminRole: string): string =>
  `The login named by ${ADMIN_LOGIN_SETTING} is not an administrator login of this server (it cannot log in, or is not a member of ${serverAdminRole}). ` +
  'Nothing was granted to it. Only the password administrator of the server may be named there; the template sets it (docs/runbooks/database-entra-auth.md section 7).';

// ---------------------------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------------------------

/**
 * Creates the three NOLOGIN roles if missing, lets this login work as nexus_migrator, and lets nexus_migrator
 * create things in this database. Needs a role that can create roles. Idempotent, and all or nothing (one
 * transaction).
 *
 * The self-grant asks for the SET right, not for membership. Since PostgreSQL 16 the creator of a role is a
 * member of it WITH ADMIN TRUE, SET FALSE, INHERIT FALSE: `pg_has_role(.., 'MEMBER')` is true for it, and
 * `SET ROLE` is still refused. That is exactly the migrate identity on a new Azure server (it is not a superuser).
 * It may grant the role to itself, because it holds ADMIN OPTION.
 */
export async function bootstrapRoles(client: pg.Client, seams: RoleBootstrapSeams = {}): Promise<void> {
  const roles = seams.roles ?? NEXUS_ROLES;
  await withBootstrapLock(client, async () => {
    await client.query('BEGIN');
    try {
      for (const role of [roles.migrator, roles.api, roles.worker]) {
        const create = await client.query<{ statement: string }>(
          `SELECT format('CREATE ROLE %I NOLOGIN', $1::text) AS statement
           WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1::text)`,
          [role],
        );
        for (const row of create.rows) await client.query(row.statement);
      }
      // Needed for SET ROLE by an administrator that is not a superuser (Azure). A superuser has SET on every role.
      const self = await client.query<{ statement: string }>(
        `SELECT format('GRANT %I TO %I', r.rolname, current_user) AS statement
         FROM pg_roles r WHERE r.rolname = $1 AND NOT pg_has_role(current_user, r.oid, 'SET')`,
        [roles.migrator],
      );
      for (const row of self.rows) {
        try {
          await client.query(row.statement);
        } catch (error) {
          throw new Error(
            `Could not make this login a member of ${roles.migrator}: ${reasonOf(error)}. ${NEEDS_ADMIN_OPTION}`,
          );
        }
      }
      const rights = await client.query<{ statement: string }>(
        `SELECT unnest(ARRAY[
           format('GRANT CREATE ON DATABASE %I TO %I', current_database(), $1::text),
           -- Only the Nexus roles (and the owner / superusers) may connect or create temp tables: every other
           -- role of the server loses the default PUBLIC rights. One server per environment (docs/06 section 9).
           format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()),
           format('GRANT CONNECT ON DATABASE %I TO %I, %I, %I', current_database(), $1::text, $2::text, $3::text),
           -- Databases upgraded in place from PostgreSQL 14 or older still let every role create objects in public.
           'REVOKE CREATE ON SCHEMA public FROM PUBLIC',
           format('GRANT USAGE, CREATE ON SCHEMA public TO %I', $1::text)]) AS statement`,
        [roles.migrator, roles.api, roles.worker],
      );
      for (const row of rights.rows) await client.query(row.statement);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

/**
 * DATABASE_AUTH=entra: makes the api login a member of nexus_api and the worker login a member of nexus_worker,
 * when they are not yet. Run after bootstrapRoles, as the administrator connection (before SET ROLE), so the
 * migrate identity is the grantor. Idempotent: a second run grants nothing. It grants these two memberships
 * and nothing else. Returns what it granted, for the log.
 */
export async function grantAppRoles(
  client: pg.Client,
  logins: AppLogins,
  seams: RoleBootstrapSeams = {},
): Promise<string[]> {
  const roles = seams.roles ?? NEXUS_ROLES;
  const granted: string[] = [];
  await withBootstrapLock(client, async () => {
    for (const app of ['api', 'worker'] as const) {
      const role = roles[app];
      // A direct membership, whoever granted it. format('%I') quotes both names.
      const res = await client.query<{ statement: string | null }>(
        `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM pg_auth_members m
                  WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = $1::text)
                    AND m.member = (SELECT oid FROM pg_roles WHERE rolname = $2::text))
                THEN NULL ELSE format('GRANT %I TO %I', $1::text, $2::text) END AS statement`,
        [role, logins[app]],
      );
      const statement = res.rows[0]?.statement;
      if (statement == null) continue;
      try {
        await client.query(statement);
      } catch (error) {
        throw new Error(
          `Could not make the login named by ${APP_LOGIN_SETTINGS[app]} a member of ${role}: ${reasonOf(error)}. ${NEEDS_ADMIN_OPTION}`,
        );
      }
      granted.push(`${role} to the ${app} login`);
    }
  });
  return granted;
}

/**
 * Gives the password administrator login ADMIN OPTION on nexus_migrator, nexus_api and nexus_worker, where it
 * does not hold it yet. PostgreSQL 16 lets only a holder of ADMIN OPTION grant a role, and the creator of the
 * Nexus roles is the login of the migrate job; without this, the emergency way back (password logins, made by
 * infra/scripts/app-logins.sh as the administrator; docs/runbooks/database-entra-auth.md section 7) could not
 * grant the roles. Run after bootstrapRoles, as the administrator connection. Idempotent.
 *
 * The grant is a membership WITH ADMIN OPTION, so while it stands that login may also SET ROLE to the three roles.
 * The way back needs that (in the password mode the administrator runs the migrations as nexus_migrator);
 * revokeAdminMembership takes the whole membership away again.
 *
 * Throws, and grants nothing, when the login exists but is not an administrator login of the server
 * (adminLoginProblem). Grants nothing, and says so through `log`, when the login does not exist on this server,
 * is the login of this connection, or holds everything already. Returns what it granted.
 */
export async function grantAdminOption(
  client: pg.Client,
  adminLogin: string,
  options: RoleBootstrapSeams & { log?: ((message: string) => void) | undefined } = {},
): Promise<string[]> {
  const roles = options.roles ?? NEXUS_ROLES;
  const log = options.log ?? ((): void => undefined);
  const granted: string[] = [];
  await withBootstrapLock(client, async () => {
    // Read once, under the lock: the same answer decides the refusal and what is logged.
    const serverAdminRole = options.serverAdminRole ?? SERVER_ADMIN_ROLE;
    const state = await adminLoginState(client, adminLogin, serverAdminRole);
    if (state === 'not_administrator') throw new Error(notAnAdministrator(serverAdminRole));
    if (state === 'absent') {
      log(`the login named by ${ADMIN_LOGIN_SETTING} was not found on this server: nothing granted`);
      return;
    }
    if (state === 'self') {
      log(`the login named by ${ADMIN_LOGIN_SETTING} is the login of this run: nothing granted`);
      return;
    }
    const res = await client.query<{ role: string; statement: string }>(
      `SELECT r.rolname AS role, format('GRANT %I TO %I WITH ADMIN OPTION', r.rolname, a.rolname) AS statement
       FROM pg_roles a
       JOIN pg_roles r ON r.rolname = ANY ($2::text[])
       WHERE a.rolname = $1
         AND NOT EXISTS (SELECT 1 FROM pg_auth_members m
                         WHERE m.roleid = r.oid AND m.member = a.oid AND m.admin_option)
       ORDER BY r.rolname`,
      [adminLogin, [roles.migrator, roles.api, roles.worker]],
    );
    if (res.rows.length === 0) {
      log('the administrator login already holds ADMIN OPTION on the Nexus roles: nothing granted');
      return;
    }
    for (const row of res.rows) {
      try {
        await client.query(row.statement);
      } catch (error) {
        throw new Error(
          `Could not give the login named by ${ADMIN_LOGIN_SETTING} ADMIN OPTION on ${row.role}: ${reasonOf(error)}. ${NEEDS_ADMIN_OPTION}`,
        );
      }
      granted.push(`ADMIN OPTION on ${row.role} to the administrator login`);
    }
  });
  return granted;
}

/**
 * The other direction of grantAdminOption (review S-2): takes back every membership WITH ADMIN OPTION of the three
 * Nexus roles that this login granted to another login. migrate() runs it when the job signs in with Entra and
 * names no password administrator any more, which is the state after the way back is closed and password logins
 * are off again (docs/runbooks/database-entra-auth.md section 7, step 3). Only the grantor can take a grant back,
 * and nobody can sign in as the migrate identity by hand, so the job does it.
 *
 * The whole membership goes, not only the right to grant: a plain member of nexus_migrator could still SET ROLE
 * to it and work as the owner of every table. It touches nothing but its own grants WITH ADMIN OPTION: the
 * memberships of the app logins (granted without it) and memberships granted by another role stay.
 *
 * It never uses CASCADE: when the login has itself granted a role (the password logins of the apps still exist),
 * PostgreSQL refuses, nothing changes, and a line says what to do. That is not an error of the migration.
 * Idempotent. Returns the roles it was taken back on.
 */
export async function revokeAdminMembership(
  client: pg.Client,
  options: RoleBootstrapSeams & { log?: ((message: string) => void) | undefined } = {},
): Promise<string[]> {
  const roles = options.roles ?? NEXUS_ROLES;
  const log = options.log ?? ((): void => undefined);
  const revoked: string[] = [];
  await withBootstrapLock(client, async () => {
    const res = await client.query<{ role: string; statement: string }>(
      `SELECT r.rolname AS role,
              format('REVOKE %I FROM %I GRANTED BY %I', r.rolname, m.rolname, current_user) AS statement
       FROM pg_auth_members a
       JOIN pg_roles r ON r.oid = a.roleid
       JOIN pg_roles m ON m.oid = a.member
       JOIN pg_roles g ON g.oid = a.grantor
       WHERE r.rolname = ANY ($1::text[]) AND a.admin_option
         AND g.rolname = current_user AND m.rolname <> current_user
       ORDER BY r.rolname, m.rolname`,
      [[roles.migrator, roles.api, roles.worker]],
    );
    for (const row of res.rows) {
      try {
        await client.query(row.statement);
      } catch (error) {
        log(
          `NOT taken back: the membership of ${row.role} (with ADMIN OPTION), held by a login that ${ADMIN_LOGIN_SETTING} no longer names (${reasonOf(error)}). ` +
            'The password logins of the apps (nexus_api_login, nexus_worker_login) still exist and only that login can drop them. ' +
            'If password logins are already off: turn them on again, drop the two logins, turn them off, then run the job again ' +
            '(docs/runbooks/database-entra-auth.md section 7, step 3).',
        );
        continue;
      }
      revoked.push(row.role);
      log(
        `took the membership of ${row.role} (with ADMIN OPTION) back from a login that ${ADMIN_LOGIN_SETTING} no longer names`,
      );
    }
  });
  return revoked;
}

export interface PrepareRolesOptions extends RoleBootstrapSeams {
  /** DATABASE_AUTH=entra, `up` only: the two app logins that become members of nexus_api and nexus_worker. */
  appLogins?: AppLogins | undefined;
  /** DATABASE_AUTH=entra, `up` only: the password administrator login of the server, when it has one. */
  adminLogin?: string | undefined;
  /**
   * DATABASE_AUTH=entra, `up`, and no administrator login named: take back the memberships WITH ADMIN OPTION this
   * login gave earlier (revokeAdminMembership). Ignored when `adminLogin` is set.
   */
  takeBackAdminMembership?: boolean | undefined;
  /**
   * Runs as nexus_migrator after the role bootstrap and BEFORE any grant or take-back. migrate() puts the
   * environment checks here (assertMayMigrate), so a refusal leaves the three roles and the database rights and
   * nothing else: no login was made a member of anything. When it throws, the session is the login again.
   */
  afterRoles?: (() => Promise<unknown>) | undefined;
  log?: ((message: string) => void) | undefined;
}

/**
 * Everything a migration run does as the administrator connection, in order, ending as nexus_migrator:
 *
 *   1. the checks that change nothing: both app logins exist (entraRolesProblem), and the administrator login,
 *      when it exists, is an administrator of the server (adminLoginProblem). A problem stops the run here;
 *   2. bootstrapRoles: the three roles, this login may SET ROLE, the rights on the database. Idempotent, and the
 *      same in every environment;
 *   3. `afterRoles`, as nexus_migrator: the caller's last word before anything is granted;
 *   4. as the login again: grantAppRoles and grantAdminOption, only when the caller names the logins. migrate()
 *      names them only for `up` with DATABASE_AUTH=entra: taking a migration back grants nothing. With no
 *      administrator login named there, revokeAdminMembership takes back what an earlier run gave;
 *   5. SET ROLE nexus_migrator. The caller's connection stays in that role.
 */
export async function prepareRoles(client: pg.Client, options: PrepareRolesOptions = {}): Promise<void> {
  const { appLogins, adminLogin } = options;
  const log = options.log ?? ((): void => undefined);
  const seams: RoleBootstrapSeams = { roles: options.roles, serverAdminRole: options.serverAdminRole };
  const asMigrator = `SET ROLE ${quoteIdent((options.roles ?? NEXUS_ROLES).migrator)}`;
  const problems = [
    appLogins !== undefined ? await entraRolesProblem(client, appLogins) : null,
    adminLogin !== undefined ? await adminLoginProblem(client, adminLogin, seams) : null,
  ].filter((problem): problem is string => problem !== null);
  if (problems.length > 0) throw new Error(problems.join(' '));

  await bootstrapRoles(client, seams);
  if (options.afterRoles !== undefined) {
    await client.query(asMigrator);
    try {
      await options.afterRoles();
    } finally {
      await client.query('RESET ROLE');
    }
  }
  if (appLogins !== undefined) {
    for (const granted of await grantAppRoles(client, appLogins, seams)) log(`granted ${granted}`);
  }
  if (adminLogin !== undefined) {
    for (const granted of await grantAdminOption(client, adminLogin, { ...seams, log })) log(`granted ${granted}`);
  } else if (options.takeBackAdminMembership === true) {
    await revokeAdminMembership(client, { ...seams, log });
  }
  await client.query(asMigrator);
}
