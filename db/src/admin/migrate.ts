import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { parseDatabaseAuth, pgConnectionOptions } from '../entra-auth.js';
import {
  BOOTSTRAP_ADMIN_GROUP_ENV,
  bootstrapAdminGroup,
  parseBootstrapAdminGroupId,
  type BootstrapAdminOutcome,
} from './bootstrap-admin.js';
import { assertMayMigrate, assertMayMigrateBeforeRoles, markEnvironment, parseAppEnv } from './environment.js';
import { assertMayRevert } from './guards.js';
import { MIGRATIONS_DIR, readSql, ROLES_FILE } from './paths.js';
import {
  ADMIN_LOGIN_SETTING,
  checkAdminLogin,
  checkAppLogins,
  MIGRATOR_ROLE,
  parseAppLogins,
  prepareRoles,
  withBootstrapLock,
  type AppLogins,
} from './role-bootstrap.js';
import { assertNoServerWide } from './server-wide.js';

// The role steps live in role-bootstrap.ts; the name of the owner role is still exported from here.
export { MIGRATOR_ROLE };

/** Table that records applied migrations. It lives in `public`, because `core` does not exist before 0001. */
export const MIGRATIONS_TABLE = 'pgmigrations';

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
   * `up` with DATABASE_AUTH=entra only: the PostgreSQL logins of the api and worker identities. Defaults to
   * DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN of process.env (set by infra/modules/migrateJob.bicep). Checked
   * like the settings (role-bootstrap.ts checkAppLogins).
   */
  appLogins?: AppLogins;
  /**
   * `up` with DATABASE_AUTH=entra only: the password administrator login of the server, when one exists.
   * Defaults to DATABASE_PASSWORD_ADMIN_LOGIN of process.env (set by infra/modules/migrateJob.bicep while
   * password logins are on). The job gives it ADMIN OPTION on the three Nexus roles, for the emergency way back
   * (docs/runbooks/database-entra-auth.md section 7), after checking that it is an administrator login of the
   * server. Unset: nothing extra is granted. Checked like the setting (checkAdminLogin).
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
 * The administrator connection needs to be able to create roles (locally the superuser `nexus`; in Azure a
 * member of azure_pg_admin: the migrate job's managed identity, docs/runbooks/database-entra-auth.md section 1).
 * Everything after the role steps (role-bootstrap.ts prepareRoles) runs as nexus_migrator, so the objects are
 * owned by it and the SECURITY DEFINER partition functions can do their job.
 *
 * Order of an `up`: settings checked, connect, environment checks where this login can already read the marker
 * (nothing changed yet), the three roles, environment checks as nexus_migrator, the grants, migrations, marker,
 * db/roles.sql, the first admin group. A `down` creates the roles when missing and grants nothing.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const log = options.log ?? ((): void => undefined);
  const up = options.direction === 'up';
  if (!up) {
    assertMayRevert({
      appEnv: 'appEnv' in options ? options.appEnv : process.env['APP_ENV'],
      url: options.url,
      confirmDatabase: options.confirmDatabase,
    });
  }
  // `up` needs a valid APP_ENV: it becomes the database's environment marker (environment.ts).
  const upEnv = up ? parseAppEnv('appEnv' in options ? options.appEnv : process.env['APP_ENV']) : undefined;
  if (up) assertNoServerWide();
  // DATABASE_AUTH=entra: the migrate job signs in as its managed identity, an Entra administrator of the server,
  // and is the one grantor of the role memberships. The names it grants to are read only then, and only for
  // `up`: the password mode and a revert grant nothing. They are checked before anything connects, the same way
  // whether they come from the settings or from the caller.
  const grants = up && parseDatabaseAuth(process.env).mode === 'entra';
  const appLogins = grants
    ? options.appLogins !== undefined
      ? checkAppLogins(options.appLogins)
      : parseAppLogins(process.env)
    : undefined;
  const adminLogin = grants
    ? checkAdminLogin('adminLogin' in options ? options.adminLogin : process.env[ADMIN_LOGIN_SETTING], appLogins)
    : undefined;
  // Checked before anything is connected or changed: a bad value stops the job with the database untouched.
  const adminGroupId = up
    ? parseBootstrapAdminGroupId(
        'bootstrapAdminGroupId' in options ? options.bootstrapAdminGroupId : process.env[BOOTSTRAP_ADMIN_GROUP_ENV],
      )
    : undefined;
  const client = new pg.Client({ ...pgConnectionOptions(options.url), application_name: 'nexus-migrate' });
  await client.connect();
  try {
    const environment = { url: options.url, confirmDatabase: options.confirmDatabase };
    if (upEnv !== undefined) {
      // A wrong APP_ENV or a missing --confirm-database stops the run before the server-wide steps below, wherever
      // this login can read the marker already (assertMayMigrateBeforeRoles says when it cannot).
      await withBootstrapLock(client, () => assertMayMigrateBeforeRoles(client, { env: upEnv, ...environment }));
    }
    // The roles, then the environment checks once more, then the grants, then SET ROLE nexus_migrator
    // (role-bootstrap.ts prepareRoles). The checks run as the owner of the marker, which can always read it, and
    // before any grant: a refusal that comes only here (the first run of this login on a server) leaves the three
    // roles and the database rights, and no membership. Read under the same lock as the role bootstrap; see
    // markEnvironment for the write.
    // With Entra sign-in and no password administrator named, the job takes back the memberships WITH ADMIN OPTION
    // an earlier run gave one (after the way back; role-bootstrap.ts revokeAdminMembership).
    await prepareRoles(client, {
      appLogins,
      adminLogin,
      takeBackAdminMembership: grants,
      ...(upEnv !== undefined
        ? { afterRoles: () => withBootstrapLock(client, () => assertMayMigrate(client, { env: upEnv, ...environment })) }
        : {}),
      log,
    });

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

/** db/roles.sql: roles and grants. Run as nexus_migrator after the schema exists. Idempotent. */
export async function applyRoles(client: pg.Client): Promise<void> {
  await client.query(readSql(ROLES_FILE));
}
