import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { defineConfig } from '@playwright/test';
import { assertE2eDatabaseUrl, e2ePort, runDatabaseUrl, runSuffix } from './e2e-api/db';
import { prepareRunDatabase } from './e2e-api/run-database';

// End-to-end against the REAL local API (AUTH_MODE=dev) and a local PostgreSQL, with the MSW mocks off.
// Run: `E2E_PORT=<free> E2E_API_PORT=<free> pnpm --filter @nexus/web test:e2e:api`. Never use 3000 or 5173 on a
// shared machine: both ports default to values that are likely to be free, and a running server is never reused.
// Runs started at the same time (from several worktrees, or one) stay apart when each has its own two ports: each
// run gets its own database and results folder (docs/14 "Real-API browser tests").
const port = e2ePort(process.env, 'E2E_PORT', 5273);
const apiPort = e2ePort(process.env, 'E2E_API_PORT', 3300);
const origin = `http://localhost:${port}`;

// This run's own database, `nexus_e2e_api_<suffix>` (the suffix is E2E_DB_SUFFIX, or the API port). It is dropped
// and created fresh below, before the servers start, and dropped again by e2e-api/global-teardown.ts. The data and
// schema of `nexus` are never touched; cluster roles are shared: migrate and seed re-assert the roles and role
// memberships that every database on the server uses, `nexus` included (docs/14, open question Q73).
// runDatabaseUrl also puts the URL in E2E_DATABASE_ADMIN_URL for the specs (e2e-api/db.ts), here and in each worker
// (which loads this file again), over any value from the shell.
const suffix = runSuffix(process.env);
const databaseUrl = runDatabaseUrl(process.env);
const database = assertE2eDatabaseUrl(databaseUrl);

const apiEnv = {
  APP_ENV: 'local',
  AUTH_MODE: 'dev',
  DATABASE_URL: `postgres://nexus_api_local@localhost:5432/${database}`,
  CORS_ALLOWED_ORIGINS: origin,
  PORT: String(apiPort),
  // Present but empty blocks a value from the shell: this run checks "Map key not configured".
  ARCGIS_API_KEY: '',
};

// Only the runner process of a `playwright test` run creates the database, once; the workers inherit E2E_DB_READY.
// Playwright loads this file again in every worker (TEST_WORKER_INDEX); children of the runner inherit SETUP_MARK
// (the runner's pid); a second load in the runner finds its own pid; other commands and `--list` run no teardown.
const SETUP_MARK = 'E2E_DB_SET_UP_BY_PID';
const isRunner =
  process.argv[2] === 'test' &&
  !process.argv.includes('--list') &&
  process.env['TEST_WORKER_INDEX'] === undefined &&
  process.env[SETUP_MARK] !== String(process.ppid) &&
  process.env[SETUP_MARK] !== String(process.pid);
if (isRunner) {
  process.env[SETUP_MARK] = String(process.pid);
  const ready = await prepareRunDatabase(databaseUrl, [port, apiPort]);
  // On a laptop the specs skip without PostgreSQL. In CI that would be a green run that checked nothing.
  if (!ready && process.env['CI']) {
    throw new Error(
      'e2e: PostgreSQL on localhost:5432 does not answer, and CI is set: the real-API specs must not skip in CI.',
    );
  }
  process.env['E2E_DB_READY'] = ready ? '1' : '0';
}
const dbReady = process.env['E2E_DB_READY'] === '1';

export default defineConfig({
  testDir: './e2e-api',
  // One folder per run: Playwright empties it at the start, which must not hit a run that is still going.
  outputDir: `./e2e-api/results/${suffix}`,
  globalTeardown: './e2e-api/global-teardown.ts',
  // The first page load compiles the app in a cold Vite dev server, which is slow on a loaded machine.
  timeout: 180_000,
  // One worker, always: the spec files share this run's database, and a file that tests project scope switches
  // the whole database to per-project access for its tests (e2e-api/access-mode.ts). Two files at once would
  // see each other's access mode and rows. setAccessMode refuses a run with more workers (`--workers` too),
  // and apps/web/test/e2e-api-db-guard.test.ts holds this line.
  workers: 1,
  fullyParallel: false,
  expect: { timeout: 60_000 },
  // Reduced motion (UI-01): pages and panels enter at once, so axe never measures text mid-fade. The motion itself is
  // checked with motion on by e2e/motion.spec.ts.
  use: { baseURL: origin, trace: 'off', video: 'off', reducedMotion: 'reduce' },
  webServer: dbReady
    ? [
        {
          // One process, no `--watch` (the dev script's watcher restarted the API during runs) and no .env file.
          command: 'node --import @swc-node/register/esm-register src/main.ts',
          cwd: fileURLToPath(new URL('../api', import.meta.url)),
          env: apiEnv,
          url: `http://localhost:${apiPort}/health/live`,
          reuseExistingServer: false,
          timeout: 300_000,
        },
        {
          command: `pnpm exec vite --port ${port} --strictPort`,
          env: {
            VITE_AUTH_MODE: 'dev',
            VITE_USE_MOCKS: 'false',
            VITE_API_BASE_URL: `http://localhost:${apiPort}`,
          },
          url: origin,
          reuseExistingServer: false,
          timeout: 300_000,
        },
      ]
    : [],
});
