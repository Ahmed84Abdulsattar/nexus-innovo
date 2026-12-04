import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { defineConfig } from '@playwright/test';
import { E2E_DATABASE_URL_VARIABLE, e2eDatabaseName } from './e2e-api/db';
import { prepareRunDatabase } from './e2e-api/run-database';

// End-to-end against the REAL local API (AUTH_MODE=dev) and a local PostgreSQL, with the MSW mocks off.
// Run: `E2E_PORT=<free> E2E_API_PORT=<free> pnpm --filter @nexus/web test:e2e:api`. Never use 3000 or 5173 on a
// shared machine: both ports default to values that are likely to be free, and a running server is never reused.
// Runs started at the same time (from several worktrees, or one) stay apart when each has its own two ports: each
// run gets its own database and results folder (docs/14 "Real-API browser tests").
const port = Number(process.env['E2E_PORT'] ?? 5273);
const apiPort = Number(process.env['E2E_API_PORT'] ?? 3300);
const origin = `http://localhost:${port}`;

// This run's own database, `nexus_e2e_api_<suffix>` (the suffix is E2E_DB_SUFFIX, or the API port). It is dropped
// and created fresh below, before the servers start, and dropped again by e2e-api/global-teardown.ts. The developer's
// own `nexus` database is never touched: a branch with unmerged migrations must not change it.
const suffix = process.env['E2E_DB_SUFFIX'] || String(apiPort);
const database = e2eDatabaseName(suffix);
const databaseUrl = `postgres://nexus@localhost:5432/${database}`;

const apiEnv = {
  APP_ENV: 'local',
  AUTH_MODE: 'dev',
  DATABASE_URL: `postgres://nexus_api_local@localhost:5432/${database}`,
  CORS_ALLOWED_ORIGINS: origin,
  PORT: String(apiPort),
  // Present but empty blocks a value from the shell: this run checks "Map key not configured".
  ARCGIS_API_KEY: '',
};

// The specs reach the database only through e2e-api/db.ts, which reads this. Always set here (also in each worker,
// which loads this file again), so a value from the shell never counts.
process.env[E2E_DATABASE_URL_VARIABLE] = databaseUrl;

// Playwright loads this file again in every worker process (and `--list` runs no teardown). Only the runner itself
// creates the database, once; the workers inherit E2E_DB_READY from it.
const SETUP_MARK = 'E2E_DB_SET_UP_BY_PID';
const isRunner =
  process.env['TEST_WORKER_INDEX'] === undefined &&
  process.env[SETUP_MARK] !== String(process.ppid) &&
  !process.argv.includes('--list');
if (isRunner) {
  process.env[SETUP_MARK] = String(process.pid);
  process.env['E2E_DB_READY'] = (await prepareRunDatabase(databaseUrl)) ? '1' : '0';
}
const dbReady = process.env['E2E_DB_READY'] === '1';

export default defineConfig({
  testDir: './e2e-api',
  // One folder per run: Playwright empties it at the start, which must not hit a run that is still going.
  outputDir: `./e2e-api/results/${suffix}`,
  globalTeardown: './e2e-api/global-teardown.ts',
  // The first page load compiles the app in a cold Vite dev server, which is slow on a loaded machine.
  timeout: 180_000,
  workers: 1,
  expect: { timeout: 60_000 },
  use: { baseURL: origin, trace: 'off', video: 'off' },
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
