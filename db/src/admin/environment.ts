import type pg from 'pg';

export type AppEnv = 'local' | 'dev' | 'prod';

export function parseAppEnv(value: string | undefined): AppEnv {
  if (value === 'local' || value === 'dev' || value === 'prod') return value;
  throw new Error(`APP_ENV must be local, dev or prod (it is ${value ?? 'unset'}).`);
}

/** The database-level setting that says which environment a database belongs to (docs/06 section 8). */
export const ENVIRONMENT_SETTING = 'nexus.environment';

/**
 * The environment marker stored for the current database, or null when none is set.
 *
 * It is read from `pg_db_role_setting`, the catalogue behind `ALTER DATABASE ... SET`, and NOT with
 * `SHOW nexus.environment`: any session can `SET nexus.environment = 'dev'` and a SHOW would believe
 * it. What is stored for the database can only be changed by its owner or a superuser. The SQL seeds
 * read the marker the same way (db/seeds/dev-*.sql).
 */
export async function readEnvironmentMarker(client: pg.Client): Promise<string | null> {
  const res = await client.query<{ value: string }>(
    `SELECT substr(s, length($1::text) + 2) AS value
       FROM pg_db_role_setting r, unnest(r.setconfig) AS s
      WHERE r.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND r.setrole = 0
        AND s LIKE $1::text || '=%'`,
    [ENVIRONMENT_SETTING],
  );
  return res.rows[0]?.value ?? null;
}

/**
 * Writes the marker with `ALTER DATABASE ... SET nexus.environment` (needs the database owner, which
 * the administrator connection is). A database that already carries a different marker is refused:
 * pointing a prod database at APP_ENV=dev must not quietly turn it into a dev database. Changing a
 * marker on purpose is a manual ALTER DATABASE by an administrator (docs/06 section 8).
 */
export async function markEnvironment(client: pg.Client, env: AppEnv): Promise<void> {
  const current = await readEnvironmentMarker(client);
  if (current === env) return;
  if (current !== null) {
    throw new Error(
      `This database is marked ${ENVIRONMENT_SETTING} = ${current}, but APP_ENV is ${env}. Refusing to change the marker. ` +
        `Check DATABASE_ADMIN_URL and APP_ENV; if the marker is really wrong, an administrator fixes it with ALTER DATABASE.`,
    );
  }
  const name = (await client.query<{ n: string }>('SELECT current_database() AS n')).rows[0]?.n ?? '';
  await client.query(`ALTER DATABASE "${name.replaceAll('"', '""')}" SET ${ENVIRONMENT_SETTING} = '${env}'`);
}
