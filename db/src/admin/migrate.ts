import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { parseDatabaseAuth, pgConnectionOptions } from '../entra-auth.js';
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
  log?: (message: string) => void;
}

export interface MigrateResult {
  applied: string[];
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
  const client = new pg.Client({ ...pgConnectionOptions(options.url), application_name: 'nexus-migrate' });
  await client.connect();
  try {
    if (parseDatabaseAuth(process.env).mode === 'entra') {
      const problem = await entraRolesProblem(client);
      if (problem !== null) throw new Error(problem);
    }
    await bootstrapRoles(client);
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

    const applied =
      options.direction === 'up'
        ? after.filter((n) => !before.includes(n))
        : before.filter((n) => !after.includes(n));
    return { applied };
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

/**
 * DATABASE_AUTH=entra (Azure): the three Nexus roles must exist and this login must be a member of
 * nexus_migrator BEFORE the first migration, both done once by infra/scripts/db-entra-principals.sh. If the
 * migrate job created the roles itself, its identity would be the only one that may grant them (PostgreSQL 16:
 * the creator holds ADMIN OPTION), and nobody could make the api and worker identities members any more.
 * Returns the problem as text, or null when all is ready.
 */
export async function entraRolesProblem(client: pg.Client): Promise<string | null> {
  const res = await client.query<{ roles: number; member: boolean }>(`
    SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname IN ('nexus_migrator', 'nexus_api', 'nexus_worker')) AS roles,
           CASE WHEN to_regrole('nexus_migrator') IS NULL THEN false
                ELSE pg_has_role(current_user, 'nexus_migrator', 'MEMBER') END AS member`);
  const row = res.rows[0];
  if (row?.roles === 3 && row.member) return null;
  return (
    'DATABASE_AUTH=entra: the database roles of the managed identities are not set up yet ' +
    (row?.roles !== 3 ? '(the Nexus roles are missing)' : '(this login is not a member of nexus_migrator)') +
    '. Run infra/scripts/db-entra-principals.sh once, before the first migration (docs/runbooks/database-entra-auth.md section 4).'
  );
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
