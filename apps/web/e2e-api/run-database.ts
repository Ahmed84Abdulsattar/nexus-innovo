import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertE2eDatabaseUrl, E2E_DATABASE_NAME, loadPg, type PgClient } from './db';

// Creates and drops the database of one real-API e2e run (playwright.api.config.ts, global-teardown.ts). Every step
// checks the URL with the guard in db.ts first, so only `nexus_e2e_api_<suffix>` on localhost:5432 is ever dropped.
// The data and schema of `nexus` are never touched; cluster roles are shared: migrate and seed re-assert the roles
// and role memberships that every database on the server uses (db/roles.sql, db/seeds/dev-login-roles.sql).

/** This worktree's repository root: migrate and seed run from here, never from another checkout. */
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** How long a set-up waits for SERVER_ROLE_LOCK before it gives up. */
const ROLE_LOCK_WAIT_MS = 10 * 60_000;

/** Where the runner keeps the connection that holds the run lock until global teardown (same process). */
const RUN_LOCK_HOLDER = Symbol.for('nexus.e2e-api.run-lock');
type Holder = { [RUN_LOCK_HOLDER]?: PgClient };

/** The same server, login and port, on the `postgres` maintenance database (CREATE and DROP DATABASE run there). */
export function maintenanceUrl(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  url.pathname = '/postgres';
  return url.toString();
}

/** The database name as an SQL identifier; the guard is checked again here, right before the name enters SQL. */
function quote(client: PgClient, name: string): string {
  if (!E2E_DATABASE_NAME.test(name)) throw new Error(`Refusing to quote "${name}".`);
  return client.escapeIdentifier(name);
}

/** SERVER_ROLE_LOCK from @nexus/db (a dependency of the API, like `pg`; the web app has none on it). */
async function serverRoleLock(): Promise<bigint> {
  const requireFromApi = createRequire(new URL('../../api/package.json', import.meta.url));
  const entry = requireFromApi.resolve('@nexus/db');
  const db = (await import(pathToFileURL(entry).href)) as { SERVER_ROLE_LOCK: bigint };
  return db.SERVER_ROLE_LOCK;
}

/** Takes an advisory lock, polling, and throws after ROLE_LOCK_WAIT_MS instead of waiting for ever. */
async function lockWithDeadline(client: PgClient, key: bigint): Promise<void> {
  const deadline = Date.now() + ROLE_LOCK_WAIT_MS;
  for (;;) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [key.toString()]);
    if ((rows[0] as { ok: boolean }).ok) return;
    if (Date.now() > deadline) {
      throw new Error(
        'e2e: waited 10 minutes for the server role lock (SERVER_ROLE_LOCK). Another e2e set-up or a test-database ' +
          'template build still holds it; look for a stuck process, or retry.',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** True when something on this machine accepts connections on `port`. */
function portAnswers(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (answer: boolean) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** Refuses to start when a port of this run is taken: that is most likely another run with the same suffix. */
async function assertPortsFree(ports: number[]): Promise<void> {
  for (const port of ports) {
    for (const host of ['127.0.0.1', '::1']) {
      if (await portAnswers(port, host)) {
        throw new Error(
          `e2e: port ${port} on localhost is already in use (another run?). Nothing was dropped. ` +
            'Choose free ports with E2E_PORT and E2E_API_PORT.',
        );
      }
    }
  }
}

/** True when the server did not answer at all (no local PostgreSQL), as opposed to any other failure. */
function isUnreachable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') return true;
  const inner = (error as { errors?: unknown[] } | null)?.errors;
  return Array.isArray(inner) && inner.length > 0 && inner.every(isUnreachable);
}

/** Runs a command from the repo root; on failure prints what it wrote (local database output only) and throws. */
function run(command: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: REPO_ROOT,
      env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
 * Prepares this run's database: refuses when one of `ports` is taken or another run holds this database's run lock,
 * then drops the database if it exists, creates it, migrates it (APP_ENV=local) and seeds it. The run lock stays held
 * on an open connection until releaseRunLock (global teardown) or the end of the process. Returns false, after one
 * warning, when PostgreSQL does not answer (the specs then skip); any other failure throws.
 */
export async function prepareRunDatabase(databaseUrl: string, ports: number[]): Promise<boolean> {
  const name = assertE2eDatabaseUrl(databaseUrl);
  await assertPortsFree(ports);
  const { Client } = loadPg();
  const server = new Client({ connectionString: maintenanceUrl(databaseUrl) });
  // An idle connection that the server closes must not crash the runner.
  server.on('error', () => undefined);
  try {
    await server.connect();
  } catch (error) {
    if (!isUnreachable(error)) throw error;
    console.warn('e2e: PostgreSQL on localhost:5432 does not answer; the real-API specs skip.');
    await server.end().catch(() => undefined);
    return false;
  }
  try {
    const { rows } = await server.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [name]);
    if (!(rows[0] as { ok: boolean }).ok) {
      throw new Error(
        `e2e: another run is using ${name} right now. Nothing was dropped. Choose other ports (or E2E_DB_SUFFIX).`,
      );
    }
    const roleLock = await serverRoleLock();
    await lockWithDeadline(server, roleLock);
    try {
      // FORCE: a database left by an interrupted run may still have connections from its API.
      await server.query(`DROP DATABASE IF EXISTS ${quote(server, name)} WITH (FORCE)`);
      await server.query(`CREATE DATABASE ${quote(server, name)}`);
      const env = { ...process.env, APP_ENV: 'local', DATABASE_ADMIN_URL: databaseUrl };
      await run('pnpm db:migrate', env);
      await run('pnpm db:seed', env);
    } finally {
      await server
        .query('SELECT pg_advisory_unlock($1)', [roleLock.toString()])
        .catch(() => undefined);
    }
  } catch (error) {
    await server.end().catch(() => undefined);
    throw error;
  }
  (globalThis as Holder)[RUN_LOCK_HOLDER] = server;
  return true;
}

/** Drops this run's database (its API may still be connected, so with FORCE). */
export async function dropRunDatabase(databaseUrl: string): Promise<void> {
  const name = assertE2eDatabaseUrl(databaseUrl);
  const { Client } = loadPg();
  const server = new Client({ connectionString: maintenanceUrl(databaseUrl) });
  server.on('error', () => undefined);
  await server.connect();
  try {
    await server.query(`DROP DATABASE IF EXISTS ${quote(server, name)} WITH (FORCE)`);
  } finally {
    await server.end();
  }
}

/** Ends the connection that holds the run lock (global teardown); the lock goes with it. */
export async function releaseRunLock(): Promise<void> {
  const holder = globalThis as Holder;
  const server = holder[RUN_LOCK_HOLDER];
  delete holder[RUN_LOCK_HOLDER];
  await server?.end().catch(() => undefined);
}
