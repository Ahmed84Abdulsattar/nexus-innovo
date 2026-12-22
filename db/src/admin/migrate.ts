import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { parseDatabaseAuth, pgConnectionOptions } from '../entra-auth.js';
import {
  BOOTSTRAP_ADMIN_GROUP_ENV,
  bootstrapAdminGroup,
  parseBootstrapAdminGroupId,
  type BootstrapAdminOutcome,
} from './bootstrap-admin.js';
import { assertMayMigrate, markEnvironment, parseAppEnv } from './environment.js';
import { assertMayRevert } from './guards.js';
import { MIGRATIONS_DIR, readSql, ROLES_FILE } from './paths.js';
import { assertNoServerWide } from './server-wide.js';

/**
 * Serialises role bootstrap between sessions connected to the SAME database (two deploys, a retry). Advisory locks
 * belong to one database, so this does not serialise migrations of different databases on one server; callers that
 * migrate several databases at once take SERVER_ROLE_LOCK (../locks.ts) in the `postgres` database around it.
 */
const BOOTSTRAP_LOCK = 7_241_865_325_823_965n;

/** Table that records applied migrations. It lives in `public`, because `core` does not exist before 0001. */
export const MIGRATIONS_TABLE = 'pgmigrations';

/** The role that owns every table and function (db/roles.sql). Migrations and seeds run as it. */
export const MIGRATOR_ROLE = 'nexus_migrator';

export type MigrateDirection = 'up' | 'down';

export interface MigrateOptions {
  /** Connection of an administrator (DATABASE_ADMIN_URL) to the target database. */
  url: string;
  direction: MigrateDirection;
  /** How many migrations to run. Default: all pending (up), one (down). Infinity = all. */
  count?: number;
  /**
   * The exact database name. Needed for a revert outside APP_ENV=local or on a remote host (guards.ts), and for
   * an `up` that would give an existing, unmarked database its first environment marker there (environment.ts).
   */
  confirmDatabase?: string;
  /**
   * Defaults to process.env.APP_ENV. Required for `up` (local, dev or prod): it is written to the
   * database (public.nexus_environment), which the dev seeds check (docs/06 section 8).
   */
  appEnv?: string | undefined;
  /**
   * DATABASE_AUTH=entra only: the PostgreSQL logins of the api and worker identities. Defaults to
   * DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN of process.env (set by infra/modules/migrateJob.bicep).
   */
  appLogins?: AppLogins;
  /**
   * The password administrator login of the server, when one exists. Defaults to DATABASE_PASSWORD_ADMIN_LOGIN
   * of process.env (set by infra/modules/migrateJob.bicep while password logins are on). The job gives it
   * ADMIN OPTION on the three Nexus roles, for the emergency way back. Unset: nothing extra is granted.
   */
  adminLogin?: string | undefined;
  /**
   * Object id of the Entra group of the Nexus administrators (Q340, bootstrap-admin.ts). Defaults to
   * process.env.NEXUS_BOOTSTRAP_ADMIN_GROUP_ID. Optional; only `up` reads it. It fills the gap of a database without
   * an admin group mapping and never changes an existing mapping.
   */
  bootstrapAdminGroupId?: string | undefined;
  log?: (message: string) => void;
}

export interface MigrateResult {
  applied: string[];
  /** What the admin bootstrap did; absent when the setting is not set or the direction is down. */
  adminBootstrap?: BootstrapAdminOutcome;
}

/**
 * Applies or reverts migrations as nexus_migrator, then (after `up`) re-applies db/roles.sql so every
 * table and function has its grants. Safe to run again. `up` refuses to start, before it connects, when the SQL in
 * `db/` has a server-wide statement that is not on the allow-list (Q73, server-wide.ts).
 *
 * The administrator connection needs to be able to create roles (locally the superuser `nexus`; in
 * Azure a member of azure_pg_admin: the migrate job's managed identity, docs/runbooks/database-entra-auth.md). Everything after that runs as nexus_migrator, so the objects are
 * owned by it and the SECURITY DEFINER partition functions can do their job.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const log = options.log ?? ((): void => undefined);
  if (options.direction === 'down') {
    assertMayRevert({
      appEnv: 'appEnv' in options ? options.appEnv : process.env['APP_ENV'],
      url: options.url,
      confirmDatabase: options.confirmDatabase,
    });
  }
  // `up` needs a valid APP_ENV: it becomes the database's environment marker (environment.ts).
  const upEnv =
    options.direction === 'up'
      ? parseAppEnv('appEnv' in options ? options.appEnv : process.env['APP_ENV'])
      : undefined;
  if (options.direction === 'up') assertNoServerWide();
  // DATABASE_AUTH=entra: the migrate job signs in as its managed identity, an Entra administrator of the server.
  // The names of the two app logins are checked before anything connects.
  const appLogins =
    parseDatabaseAuth(process.env).mode === 'entra'
      ? (options.appLogins ?? parseAppLogins(process.env))
      : undefined;
  const adminLogin = 'adminLogin' in options ? options.adminLogin : parseAdminLogin(process.env, appLogins);
  // Checked before anything is connected or changed: a bad value stops the job with the database untouched.
  const adminGroupId =
    options.direction === 'up'
      ? parseBootstrapAdminGroupId(
          'bootstrapAdminGroupId' in options ? options.bootstrapAdminGroupId : process.env[BOOTSTRAP_ADMIN_GROUP_ENV],
        )
      : undefined;
  const client = new pg.Client({ ...pgConnectionOptions(options.url), application_name: 'nexus-migrate' });
  await client.connect();
  try {
    if (appLogins !== undefined) {
      const problem = await entraRolesProblem(client, appLogins);
      if (problem !== null) throw new Error(problem);
    }
    await bootstrapRoles(client);
    if (appLogins !== undefined) {
      for (const granted of await grantAppRoles(client, appLogins)) log(`granted ${granted}`);
    }
    if (adminLogin !== undefined) {
      for (const granted of await grantAdminOption(client, adminLogin)) log(`granted ${granted}`);
    }
    await client.query(`SET ROLE ${MIGRATOR_ROLE}`);
    if (upEnv !== undefined) {
      // Read (and the first-use checks) under the same lock as the role bootstrap; see markEnvironment for the write.
      await withBootstrapLock(client, () =>
        assertMayMigrate(client, { env: upEnv, url: options.url, confirmDatabase: options.confirmDatabase }),
      );
    }

    const before = await appliedMigrations(client);
    await runner({
      dbClient: client,
      dir: MIGRATIONS_DIR,
      direction: options.direction,
      // node-pg-migrate defaults: up = all pending, down = one.
      ...(options.count !== undefined ? { count: options.count } : {}),
      migrationsTable: MIGRATIONS_TABLE,
      migrationsSchema: 'public',
      schema: 'public',
      checkOrder: true,
      singleTransaction: true,
      log: (msg) => log(msg),
    });
    const after = await appliedMigrations(client);

    if (upEnv !== undefined) {
      await withBootstrapLock(client, () => markEnvironment(client, upEnv));
      await applyRoles(client);
    }
    const adminBootstrap =
      upEnv !== undefined && adminGroupId !== undefined
        ? await bootstrapAdminGroup(client, adminGroupId, log)
        : undefined;

    const applied =
      options.direction === 'up'
        ? after.filter((n) => !before.includes(n))
        : before.filter((n) => !after.includes(n));
    return { applied, ...(adminBootstrap !== undefined ? { adminBootstrap } : {}) };
  } finally {
    await client.end();
  }
}

async function withBootstrapLock<T>(client: pg.Client, fn: () => Promise<T>): Promise<T> {
  await client.query('SELECT pg_advisory_lock($1)', [BOOTSTRAP_LOCK.toString()]);
  try {
    return await fn();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [BOOTSTRAP_LOCK.toString()]);
  }
}

async function appliedMigrations(client: pg.Client): Promise<string[]> {
  const exists = await client.query<{ t: string | null }>(
    `SELECT to_regclass('public.${MIGRATIONS_TABLE}') AS t`,
  );
  if (exists.rows[0]?.t == null) return [];
  const res = await client.query<{ name: string }>(
    `SELECT name FROM public.${MIGRATIONS_TABLE} ORDER BY id`,
  );
  return res.rows.map((r) => r.name);
}

/** The PostgreSQL logins of the api and worker managed identities (DATABASE_AUTH=entra). */
export interface AppLogins {
  api: string;
  worker: string;
}

/** The settings of the migrate job that name the two logins (infra/modules/migrateJob.bicep). */
export const APP_LOGIN_SETTINGS = { api: 'DATABASE_API_LOGIN', worker: 'DATABASE_WORKER_LOGIN' } as const;

/** Which Nexus role each app login is a member of. Nothing else is ever granted to them here. */
const APP_ROLES = { api: 'nexus_api', worker: 'nexus_worker' } as const;

/** An identity name as Azure allows it, and short enough to be a PostgreSQL role name. */
const LOGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const RESERVED_LOGIN = /^(nexus_(migrator|api|worker)|pg_.*|azure.*|postgres|public)$/i;

/**
 * Reads and checks DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN. The names end up in GRANT statements (quoted
 * with format('%I')), so only plain identity names are accepted, they must differ, and they must not be a Nexus
 * role or a role of the server itself. A message names the setting, never its value.
 */
export function parseAppLogins(env: Record<string, string | undefined>): AppLogins {
  const read = (setting: string): string => {
    const value = env[setting];
    if (value === undefined || value === '') {
      throw new Error(
        `${setting} is required with DATABASE_AUTH=entra: the PostgreSQL login of the app's managed identity (docs/runbooks/database-entra-auth.md section 4).`,
      );
    }
    if (!LOGIN_NAME.test(value) || RESERVED_LOGIN.test(value)) {
      throw new Error(
        `${setting} must be the name of a managed identity: letters, digits, - and _ only, at most 63 characters, and not a Nexus or server role.`,
      );
    }
    return value;
  };
  const logins = { api: read(APP_LOGIN_SETTINGS.api), worker: read(APP_LOGIN_SETTINGS.worker) };
  if (logins.api.toLowerCase() === logins.worker.toLowerCase()) {
    throw new Error(
      `${APP_LOGIN_SETTINGS.api} and ${APP_LOGIN_SETTINGS.worker} must name two different logins.`,
    );
  }
  return logins;
}

/** The setting of the migrate job that names the password administrator login, when the server has one. */
export const ADMIN_LOGIN_SETTING = 'DATABASE_PASSWORD_ADMIN_LOGIN';

/**
 * Reads and checks DATABASE_PASSWORD_ADMIN_LOGIN. Unset or empty: undefined, and nothing extra is granted. The
 * name is checked like the app logins (it ends up in GRANT statements), and must not be one of them.
 */
export function parseAdminLogin(
  env: Record<string, string | undefined>,
  appLogins?: AppLogins,
): string | undefined {
  const value = env[ADMIN_LOGIN_SETTING];
  if (value === undefined || value === '') return undefined;
  if (!LOGIN_NAME.test(value) || RESERVED_LOGIN.test(value)) {
    throw new Error(
      `${ADMIN_LOGIN_SETTING} must be the name of the administrator login: letters, digits, - and _ only, at most 63 characters, and not a Nexus or server role.`,
    );
  }
  const lower = value.toLowerCase();
  if (appLogins !== undefined && [appLogins.api, appLogins.worker].some((l) => l.toLowerCase() === lower)) {
    throw new Error(`${ADMIN_LOGIN_SETTING} must not be the login of the api or the worker.`);
  }
  return value;
}

/**
 * Gives the password administrator login ADMIN OPTION on nexus_migrator, nexus_api and nexus_worker, where it
 * does not hold it yet. PostgreSQL 16 lets only a holder of ADMIN OPTION grant a role, and the creator of the
 * Nexus roles is the login of the migrate job; without this, the emergency way back (password logins, made by
 * infra/scripts/app-logins.sh as the administrator; docs/runbooks/database-entra-auth.md section 7) could not
 * grant the roles. Run after bootstrapRoles, as the administrator connection. Idempotent. Grants nothing when
 * the login does not exist on this server, or is the login of this connection. Returns what it granted.
 */
export async function grantAdminOption(client: pg.Client, adminLogin: string): Promise<string[]> {
  const granted: string[] = [];
  await client.query('SELECT pg_advisory_lock($1)', [BOOTSTRAP_LOCK.toString()]);
  try {
    const res = await client.query<{ role: string; statement: string }>(
      `SELECT r.rolname AS role, format('GRANT %I TO %I WITH ADMIN OPTION', r.rolname, a.rolname) AS statement
       FROM pg_roles a
       JOIN pg_roles r ON r.rolname IN ('nexus_migrator', 'nexus_api', 'nexus_worker')
       WHERE a.rolname = $1 AND a.rolname <> current_user
         AND NOT EXISTS (SELECT 1 FROM pg_auth_members m
                         WHERE m.roleid = r.oid AND m.member = a.oid AND m.admin_option)
       ORDER BY r.rolname`,
      [adminLogin],
    );
    for (const row of res.rows) {
      try {
        await client.query(row.statement);
      } catch (error) {
        throw new Error(
          `Could not give the login named by ${ADMIN_LOGIN_SETTING} ADMIN OPTION on ${row.role}: ${error instanceof Error ? error.message : String(error)}. ` +
            'This login must hold ADMIN OPTION on the Nexus roles itself: it has it when it created them (docs/runbooks/database-entra-auth.md section 5).',
        );
      }
      granted.push(`ADMIN OPTION on ${row.role} to the administrator login`);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [BOOTSTRAP_LOCK.toString()]);
  }
  return granted;
}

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

/**
 * DATABASE_AUTH=entra: makes the api login a member of nexus_api and the worker login a member of nexus_worker,
 * when they are not yet. Run after bootstrapRoles, as the administrator connection (before SET ROLE), so the
 * migrate identity is the grantor. Idempotent: a second run grants nothing. It grants these two memberships
 * and nothing else. Returns what it granted, for the log.
 */
export async function grantAppRoles(client: pg.Client, logins: AppLogins): Promise<string[]> {
  const granted: string[] = [];
  await client.query('SELECT pg_advisory_lock($1)', [BOOTSTRAP_LOCK.toString()]);
  try {
    for (const app of ['api', 'worker'] as const) {
      const role = APP_ROLES[app];
      // A direct membership, whoever granted it. format('%I') quotes both names.
      const res = await client.query<{ statement: string | null }>(
        `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM pg_auth_members m
                  WHERE m.roleid = to_regrole($1) AND m.member = (SELECT oid FROM pg_roles WHERE rolname = $2))
                THEN NULL ELSE format('GRANT %I TO %I', $1::text, $2::text) END AS statement`,
        [role, logins[app]],
      );
      const statement = res.rows[0]?.statement;
      if (statement == null) continue;
      try {
        await client.query(statement);
      } catch (error) {
        throw new Error(
          `Could not make the login named by ${APP_LOGIN_SETTINGS[app]} a member of ${role}: ${error instanceof Error ? error.message : String(error)}. ` +
            'This login must hold ADMIN OPTION on the Nexus roles: it has it when it created them (docs/runbooks/database-entra-auth.md section 5).',
        );
      }
      granted.push(`${role} to the ${app} login`);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [BOOTSTRAP_LOCK.toString()]);
  }
  return granted;
}

/**
 * Creates the three NOLOGIN roles if missing and lets nexus_migrator create things in this database.
 * Needs a role that can create roles. Idempotent.
 */
export async function bootstrapRoles(client: pg.Client): Promise<void> {
  await client.query('SELECT pg_advisory_lock($1)', [BOOTSTRAP_LOCK.toString()]);
  try {
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_migrator') THEN CREATE ROLE nexus_migrator NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api')      THEN CREATE ROLE nexus_api NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker')   THEN CREATE ROLE nexus_worker NOLOGIN; END IF;
        -- Needed for SET ROLE by an administrator that is not a superuser (Azure).
        IF NOT pg_has_role(current_user, 'nexus_migrator', 'MEMBER') THEN
          EXECUTE format('GRANT nexus_migrator TO %I', current_user);
        END IF;
        EXECUTE format('GRANT CREATE ON DATABASE %I TO nexus_migrator', current_database());
        -- Only the Nexus roles (and the owner / superusers) may connect or create temp tables: every
        -- other role of the server loses the default PUBLIC rights. One server per environment (docs/06 section 9).
        EXECUTE format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO nexus_migrator, nexus_api, nexus_worker', current_database());
      END $$;
      -- Databases upgraded in place from PostgreSQL 14 or older still let every role create objects in public.
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      GRANT USAGE, CREATE ON SCHEMA public TO nexus_migrator;`);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [BOOTSTRAP_LOCK.toString()]);
  }
}

/** db/roles.sql: roles and grants. Run as nexus_migrator after the schema exists. Idempotent. */
export async function applyRoles(client: pg.Client): Promise<void> {
  await client.query(readSql(ROLES_FILE));
}
