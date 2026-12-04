import { spawn } from 'node:child_process';
import process from 'node:process';
import { assertE2eDatabaseUrl, loadPg } from './db';

// Creates and drops the database of one real-API e2e run (playwright.api.config.ts, global-teardown.ts). Every step
// checks the URL with the guard in db.ts first, so only `nexus_e2e_api_<suffix>` on this machine is ever dropped.

/**
 * Serialises the set-up of runs that start at the same time on one PostgreSQL server. `db:migrate` and `db:seed`
 * re-assert server-wide roles (db/roles.sql, db/seeds/dev-login-roles.sql), and two sessions changing one role at
 * once can fail. The lock is taken in the `postgres` database, which every run connects to for CREATE DATABASE.
 */
const SETUP_LOCK = 7_241_865_325_823_966n;

/** The same server and login, on the `postgres` maintenance database (CREATE and DROP DATABASE run there). */
function maintenanceUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.pathname = '/postgres';
  return url.toString();
}

const quote = (name: string) => `"${name}"`;

/** True when the server did not answer at all (no local PostgreSQL), as opposed to any other failure. */
function isUnreachable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') return true;
  const inner = (error as { errors?: unknown[] } | null)?.errors;
  return Array.isArray(inner) && inner.length > 0 && inner.every(isUnreachable);
}

/** Runs a command; on failure prints what it wrote (local database output only) and throws. */
function run(command: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { env, shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve();
      process.stderr.write(output);
      reject(new Error(`e2e database set-up: "${command}" exited with ${code}.`));
    });
  });
}

/**
 * Drops this run's database if it exists, creates it, migrates it (APP_ENV=local) and seeds it. Returns false, after
 * one warning, when PostgreSQL does not answer (the specs then skip); any other failure throws.
 */
export async function prepareRunDatabase(databaseUrl: string): Promise<boolean> {
  const name = assertE2eDatabaseUrl(databaseUrl);
  const { Client } = loadPg();
  const server = new Client({ connectionString: maintenanceUrl(databaseUrl) });
  try {
    await server.connect();
  } catch (error) {
    if (!isUnreachable(error)) throw error;
    console.warn('e2e: PostgreSQL on localhost:5432 does not answer; the real-API specs skip.');
    await server.end().catch(() => undefined);
    return false;
  }
  try {
    await server.query('SELECT pg_advisory_lock($1)', [SETUP_LOCK.toString()]);
    try {
      // FORCE: a database left by an interrupted run may still have connections from its API.
      await server.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
      await server.query(`CREATE DATABASE ${quote(name)}`);
      const env = { ...process.env, APP_ENV: 'local', DATABASE_ADMIN_URL: databaseUrl };
      await run('pnpm --workspace-root db:migrate', env);
      await run('pnpm --workspace-root db:seed', env);
    } finally {
      await server.query('SELECT pg_advisory_unlock($1)', [SETUP_LOCK.toString()]);
    }
  } finally {
    await server.end();
  }
  return true;
}

/** Drops this run's database (its API may still be connected, so with FORCE). */
export async function dropRunDatabase(databaseUrl: string): Promise<void> {
  const name = assertE2eDatabaseUrl(databaseUrl);
  const { Client } = loadPg();
  const server = new Client({ connectionString: maintenanceUrl(databaseUrl) });
  await server.connect();
  try {
    await server.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
  } finally {
    await server.end();
  }
}
