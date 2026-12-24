import type pg from 'pg';
import { databaseName, isLocalHost } from './guards.js';

export type AppEnv = 'local' | 'dev' | 'prod';

export function parseAppEnv(value: string | undefined): AppEnv {
  if (value === 'local' || value === 'dev' || value === 'prod') return value;
  throw new Error(`APP_ENV must be local, dev or prod (it is ${value ?? 'unset'}).`);
}

/** The table that holds the environment marker (migration 0011, docs/06 section 8). */
export const ENVIRONMENT_TABLE = 'public.nexus_environment';

/**
 * The environment marker of the current database, or null when there is none (no table yet, or no row).
 *
 * It is a one-row table owned by nexus_migrator, not an `ALTER DATABASE ... SET` setting: setting a custom
 * parameter on a database needs a superuser, and the Azure Flexible Server administrator is not one. A
 * session `SET` cannot fake a table row either. A table not owned by nexus_migrator counts as no marker (fail closed). A dump or restore carries the row, so a copy of a prod
 * database stays marked prod. The SQL seeds read the same table (db/seeds/dev-*.sql).
 */
export async function readEnvironmentMarker(client: pg.Client): Promise<string | null> {
  const exists = await client.query<{ ok: boolean | null }>(
    `SELECT relowner = to_regrole('nexus_migrator') AS ok FROM pg_class WHERE oid = to_regclass('${ENVIRONMENT_TABLE}')`,
  );
  // No table, or a table nobody trusted (not owned by nexus_migrator): the marker is missing, which fails closed.
  if (exists.rows[0]?.ok !== true) return null;
  const res = await client.query<{ environment: string }>(`SELECT environment FROM ${ENVIRONMENT_TABLE}`);
  return res.rows[0]?.environment ?? null;
}

function mismatch(marker: string, env: AppEnv): Error {
  return new Error(
    `This database is marked as ${marker} (public.nexus_environment), but APP_ENV is ${env}. Refusing to continue. ` +
      `Check DATABASE_ADMIN_URL and APP_ENV; if the marker is really wrong, the database owner corrects it by hand.`,
  );
}

function localOnRemoteHost(): Error {
  return new Error(
    'APP_ENV=local is for a database on this machine, but DATABASE_ADMIN_URL points to another host and the database has no environment marker. ' +
      'Use APP_ENV=dev or prod for a shared database.',
  );
}

/**
 * Checks done before the first migration of a run (S8-01 review M1, trust on first use), as nexus_migrator:
 *  - a marker that differs from APP_ENV is refused;
 *  - with no marker, APP_ENV=local is accepted only for a database on this machine;
 *  - with no marker on a database that already has migrations (it was set up before the marker existed),
 *    the database is claimed only on a local machine with APP_ENV=local, or when the caller repeats the
 *    database name (`--confirm-database=<name>`). A new, empty database needs no confirmation.
 * Returns the marker found (null when none).
 */
export async function assertMayMigrate(
  client: pg.Client,
  options: { env: AppEnv; url: string; confirmDatabase?: string | undefined },
): Promise<string | null> {
  const marker = await readEnvironmentMarker(client);
  if (marker !== null) {
    if (marker !== options.env) throw mismatch(marker, options.env);
    return marker;
  }
  const local = isLocalHost(options.url);
  if (options.env === 'local' && !local) {
    throw localOnRemoteHost();
  }
  if (!(options.env === 'local' && local)) {
    const applied = await client.query<{ t: string | null }>(`SELECT to_regclass('public.pgmigrations') AS t`);
    if (applied.rows[0]?.t != null) {
      const rows = await client.query<{ n: string }>('SELECT count(*) AS n FROM public.pgmigrations');
      if (Number(rows.rows[0]?.n ?? 0) > 0 && options.confirmDatabase !== databaseName(options.url)) {
        throw new Error(
          `This database already has migrations but no environment marker, so Nexus cannot tell which environment it is. ` +
            `To mark it as ${options.env}, repeat the database name: --confirm-database=${databaseName(options.url)}.`,
        );
      }
    }
  }
  return null;
}

/**
 * The same checks BEFORE the server-wide steps of a run (the role bootstrap, role-bootstrap.ts), so
 * a wrong APP_ENV or a missing --confirm-database stops the run with nothing changed. Run as the administrator
 * connection; it leaves the connection in the role it had.
 *
 * The marker table and pgmigrations belong to nexus_migrator, and the administrator of a managed server is not a
 * superuser: it reads them by working as nexus_migrator for the read. Returns true when the checks ran.
 *
 * Returns false when this login cannot do that yet, and has then changed nothing and read nothing:
 *  - nexus_migrator does not exist (the first run on a new server). No marker can exist either: only a table
 *    owned by nexus_migrator counts. The one rule that needs no read is applied (APP_ENV=local is for a
 *    database on this machine);
 *  - this login may not SET ROLE to nexus_migrator yet (its first run on a server whose roles it created itself
 *    or another login created). The role bootstrap gives it that right.
 * In both cases the caller runs assertMayMigrate right after the role bootstrap (bootstrapRoles) and before any
 * grant, as nexus_migrator (prepareRoles, `afterRoles`). The role bootstrap is idempotent and names nothing of
 * APP_ENV, so a refusal that comes only then leaves the three roles, this login's right to SET ROLE to
 * nexus_migrator and the database rights of every Nexus database, and nothing else: no app login and no
 * administrator login was made a member of anything.
 */
export async function assertMayMigrateBeforeRoles(
  client: pg.Client,
  options: { env: AppEnv; url: string; confirmDatabase?: string | undefined },
): Promise<boolean> {
  const can = await client.query<{ exists: boolean; may_set: boolean }>(
    `SELECT r.oid IS NOT NULL AS exists, coalesce(pg_has_role(current_user, r.oid, 'SET'), false) AS may_set
       FROM (SELECT 1) AS one LEFT JOIN pg_roles r ON r.rolname = 'nexus_migrator'`,
  );
  const row = can.rows[0];
  if (row?.exists !== true) {
    if (options.env === 'local' && !isLocalHost(options.url)) throw localOnRemoteHost();
    return false;
  }
  if (!row.may_set) return false;
  await client.query('SET ROLE nexus_migrator');
  try {
    await assertMayMigrate(client, options);
  } finally {
    await client.query('RESET ROLE');
  }
  return true;
}

/**
 * Writes the marker, as nexus_migrator, once the migrations have created the table. The insert does
 * nothing when a row exists, then the row is read back and compared, so two first runs with different
 * APP_ENV cannot both win. A mismatch is refused.
 */
export async function markEnvironment(client: pg.Client, env: AppEnv): Promise<void> {
  const exists = await client.query<{ t: string | null }>(`SELECT to_regclass('${ENVIRONMENT_TABLE}') AS t`);
  if (exists.rows[0]?.t == null) return; // migrated only part of the way (count), the table is not there yet
  await client.query(
    `INSERT INTO ${ENVIRONMENT_TABLE} (environment) VALUES ($1) ON CONFLICT (only_row) DO NOTHING`,
    [env],
  );
  const marker = await readEnvironmentMarker(client);
  if (marker !== env) throw mismatch(marker ?? 'unset', env);
}
