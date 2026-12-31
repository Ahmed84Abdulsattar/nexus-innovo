import pg from 'pg';
import { pgConnectionOptions } from '../entra-auth.js';
import { parseAppEnv, readEnvironmentMarker, type AppEnv } from './environment.js';
import { isLocalHost } from './guards.js';
import { MIGRATOR_ROLE } from './migrate.js';
import { readSql, SEEDS_DIR } from './paths.js';
import { assertNoServerWide } from './server-wide.js';

export { parseAppEnv, type AppEnv };

interface SeedFile {
  file: string;
  /** Environments that run it. */
  envs: readonly AppEnv[];
  /** true: runs as the administrator (it creates roles); false: as nexus_migrator, the table owner. */
  asAdmin: boolean;
  why: string;
  /** true: refuse unless the database host is this machine (loopback, localhost or a unix socket). */
  localHostOnly?: boolean;
}

/**
 * The seeds `pnpm db:seed` runs, in order (docs/06 section 8, rule 5). Each file is idempotent.
 * Environment-specific data never goes into migrations.
 */
export const SEEDS: readonly SeedFile[] = [
  {
    file: 'datoms-parameters.sql',
    envs: ['local', 'dev', 'prod'],
    asAdmin: false,
    why: 'DATOMS parameter list and category names (ADR 0011): source data, every environment',
  },
  {
    file: 'dev-datoms-scope.sql',
    envs: ['local', 'dev'],
    asAdmin: false,
    why: 'small DATOMS budget share, a four-asset poll subset, and DATOMS events off and slowed for non-production (ADR 0005, ADR 0015)',
  },
  {
    file: 'dev-roles.sql',
    envs: ['local', 'dev'],
    asAdmin: false,
    why: 'demo Entra group to role mappings',
  },
  {
    file: 'dev-sample-projects.sql',
    envs: ['local', 'dev'],
    asAdmin: false,
    why: 'ten fictional sample projects, districts and demo project access, own sample source system (S2 D1)',
  },
  {
    file: 'dev-login-roles.sql',
    envs: ['local'],
    asAdmin: true,
    localHostOnly: true,
    why: 'passwordless LOGIN users nexus_api_local / nexus_worker_local (APP_ENV=local only)',
  },
];

export interface SeedResult {
  ran: string[];
  skipped: string[];
}

/**
 * Runs the seeds that belong to `appEnv`. The administrator connection is needed by
 * dev-login-roles.sql (it creates LOGIN roles); the others run as nexus_migrator, the owner of the
 * tables. Every dev file refuses to run unless the database's own marker says local or dev, as a second guard.
 *
 * Like `migrate` up, it first refuses a server-wide statement that is not on the allow-list (Q73): `seed` can be
 * run on its own (`pnpm db:seed`, the `seed` argument of the migrate job), and a seed runs as the administrator.
 */
export async function seed(options: {
  url: string;
  appEnv: AppEnv;
  log?: (message: string) => void;
  /**
   * Seed files of SEEDS not to run this time (`pnpm db:seed -- --skip <file>`). P2-25-PREP (Q831): the laptop
   * demo's real-content database skips `dev-sample-projects.sql`, so no fictional project sits next to a real one.
   * A name that is not in SEEDS is refused before anything runs.
   */
  skip?: readonly string[];
}): Promise<SeedResult> {
  const log = options.log ?? ((): void => undefined);
  const skip = new Set(options.skip ?? []);
  const unknown = [...skip].filter((file) => !SEEDS.some((s) => s.file === file));
  if (unknown.length > 0) {
    throw new Error(`Not a seed file: ${unknown.join(', ')}. The seeds are ${SEEDS.map((s) => s.file).join(', ')}.`);
  }
  assertNoServerWide();
  const client = new pg.Client({ ...pgConnectionOptions(options.url), application_name: 'nexus-seed' });
  await client.connect();
  const result: SeedResult = { ran: [], skipped: [] };
  try {
    const roles = await client.query<{ ok: boolean }>(
      `SELECT count(*) = 3 AS ok FROM pg_roles WHERE rolname IN ('nexus_migrator', 'nexus_api', 'nexus_worker')`,
    );
    if (!roles.rows[0]?.ok) throw new Error('The Nexus roles do not exist. Run `pnpm db:migrate` first.');
    // The database's own marker, written by `db:migrate` (environment.ts), must agree with APP_ENV. A
    // missing marker is refused too: the dev seeds would refuse it, and nothing should run unmarked.
    // Read as the table owner: the administrator login of a managed server is not guaranteed to see it.
    await client.query(`SET ROLE ${MIGRATOR_ROLE}`);
    let marker: string | null;
    try {
      marker = await readEnvironmentMarker(client);
    } finally {
      await client.query('RESET ROLE');
    }
    if (marker !== options.appEnv) {
      throw new Error(
        marker === null
          ? `This database has no environment marker (public.nexus_environment). Run \`pnpm db:migrate\` with APP_ENV=${options.appEnv} first.`
          : `This database is marked as ${marker} (public.nexus_environment), but APP_ENV is ${options.appEnv}. Refusing to seed.`,
      );
    }

    for (const s of SEEDS) {
      if (skip.has(s.file)) {
        result.skipped.push(s.file);
        log(`skip  ${s.file} (asked for: --skip)`);
        continue;
      }
      if (!s.envs.includes(options.appEnv)) {
        result.skipped.push(s.file);
        log(`skip  ${s.file} (not for APP_ENV=${options.appEnv})`);
        continue;
      }
      if (s.localHostOnly && !isLocalHost(options.url)) {
        throw new Error(`${s.file} creates passwordless login users and runs only against a local database (localhost, 127.0.0.1, ::1 or a unix socket); this host is remote.`);
      }
      log(`seed  ${s.file}: ${s.why}`);
      if (!s.asAdmin) await client.query(`SET ROLE ${MIGRATOR_ROLE}`);
      try {
        await client.query(readSql(`${SEEDS_DIR}/${s.file}`));
      } finally {
        await client.query('RESET ROLE');
      }
      result.ran.push(s.file);
    }
    return result;
  } finally {
    await client.end();
  }
}
