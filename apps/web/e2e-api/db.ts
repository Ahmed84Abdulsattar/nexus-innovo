import { createRequire } from 'node:module';
import process from 'node:process';

// The one way the real-API e2e run (playwright.api.config.ts) and its specs reach PostgreSQL. Every run has its own
// database, `nexus_e2e_api_<suffix>`, which the config creates fresh before the servers start and global-teardown.ts
// drops at the end. The config passes its URL to the specs in E2E_DATABASE_ADMIN_URL (the config always sets it, so
// a value from the shell never counts). The guard below refuses anything else: another host, another database
// (`nexus`, `nexus_preview`, ...) or a URL with query parameters, which could point the connection elsewhere.

/** The variable the config sets for the specs: the administrator URL of this run's database. */
export const E2E_DATABASE_URL_VARIABLE = 'E2E_DATABASE_ADMIN_URL';

/** The only database names the e2e run may create, seed or drop. */
export const E2E_DATABASE_NAME = /^nexus_e2e_api(_[a-z0-9]{1,32})?$/;

/** The database name for a run suffix (E2E_DB_SUFFIX, or the API port by default). */
export function e2eDatabaseName(suffix: string): string {
  const name = `nexus_e2e_api_${suffix}`;
  if (!E2E_DATABASE_NAME.test(name)) {
    throw new Error(
      `E2E_DB_SUFFIX must be 1 to 32 lower-case letters or digits (got "${suffix}").`,
    );
  }
  return name;
}

/**
 * Checks a connection URL before anything connects with it, and returns the database name. Throws for any host but
 * localhost or 127.0.0.1, any database whose name does not match E2E_DATABASE_NAME exactly, and any query string.
 */
export function assertE2eDatabaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Refusing the e2e database URL: it is not a valid URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(
      'Refusing the e2e database URL: it must start with postgres:// or postgresql://.',
    );
  }
  if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error(
      `Refusing ${url.hostname}: the e2e database must be on localhost or 127.0.0.1.`,
    );
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('Refusing the e2e database URL: it must carry no query parameters.');
  }
  const name = url.pathname.slice(1);
  if (url.pathname !== `/${name}` || !E2E_DATABASE_NAME.test(name)) {
    throw new Error(
      'Refusing the e2e database URL: the database must be nexus_e2e_api or nexus_e2e_api_<suffix>.',
    );
  }
  return name;
}

/** This run's database URL, from the config. Throws when it is missing or fails the guard. */
export function e2eDatabaseUrl(): string {
  const raw = process.env[E2E_DATABASE_URL_VARIABLE];
  if (raw === undefined || raw === '') {
    throw new Error(
      `${E2E_DATABASE_URL_VARIABLE} is not set: run the specs through playwright.api.config.ts.`,
    );
  }
  assertE2eDatabaseUrl(raw);
  return raw;
}

/** The part of `pg` the e2e run uses (typed here: the web app has no dependency on `pg` or its types). */
export interface PgClient {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  end(): Promise<void>;
}

type PgModule = { Client: new (config: { connectionString: string }) => PgClient };

/** `pg` is a dependency of the API, not of the web app: resolve it from there. */
export function loadPg(): PgModule {
  const requireFromApi = createRequire(new URL('../../api/package.json', import.meta.url));
  return requireFromApi('pg') as PgModule;
}

/** A query on the e2e database, with `$n` bindings for every value. */
export type Query = (text: string, args?: unknown[]) => Promise<{ rows: unknown[] }>;

/**
 * Runs `work` on one connection to this run's database (the guard is checked first) and closes it. The specs seed
 * and delete rows only through this.
 */
export async function withDb<T>(work: (query: Query) => Promise<T>): Promise<T> {
  const url = e2eDatabaseUrl();
  const { Client } = loadPg();
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await work((text, args) => client.query(text, args));
  } finally {
    await client.end();
  }
}
