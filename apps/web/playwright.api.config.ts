import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { defineConfig } from '@playwright/test';

// End-to-end against the REAL local API (AUTH_MODE=dev) and a local PostgreSQL, with the MSW mocks
// off. Run: `E2E_PORT=<free> E2E_API_PORT=<free> pnpm --filter @nexus/web test:e2e:api`. Never use
// 3000 or 5173 on a shared machine: both ports default to values that are likely to be free, and a
// running server is never reused. The specs skip themselves when PostgreSQL does not answer.
const port = Number(process.env['E2E_PORT'] ?? 5273);
const apiPort = Number(process.env['E2E_API_PORT'] ?? 3300);
const origin = `http://localhost:${port}`;

// A dedicated database, created on first use. The developer's own `nexus` database is never touched: a branch
// with unmerged migrations must not change it (node-pg-migrate checks the order of applied migrations).
const E2E_DB = 'nexus_e2e_api';

const localEnv = {
  APP_ENV: 'local',
  AUTH_MODE: 'dev',
  DATABASE_ADMIN_URL: `postgres://nexus@localhost:5432/${E2E_DB}`,
  DATABASE_URL: `postgres://nexus_api_local@localhost:5432/${E2E_DB}`,
  WORKER_DATABASE_URL: `postgres://nexus_worker_local@localhost:5432/${E2E_DB}`,
  CORS_ALLOWED_ORIGINS: origin,
  PORT: String(apiPort),
  // Present but empty blocks a value from the git-ignored .env: this run checks "Map key not configured".
  ARCGIS_API_KEY: '',
};

// The specs that seed rows read this; set it here so they never fall back to a value from the shell.
process.env['DATABASE_ADMIN_URL'] = localEnv.DATABASE_ADMIN_URL;

/** Create, migrate and seed the e2e database once, before the servers start (idempotent). */
const dbReady = (() => {
  const env = { ...process.env, ...localEnv };
  for (const command of [
    'node scripts/e2e-api-db.mjs',
    'pnpm --workspace-root db:migrate',
    'pnpm --workspace-root db:seed',
  ]) {
    if (spawnSync(command, { env, shell: true, stdio: 'ignore' }).status !== 0) return false;
  }
  return true;
})();
process.env['E2E_DB_READY'] = dbReady ? '1' : '0';

export default defineConfig({
  testDir: './e2e-api',
  outputDir: './e2e-api/results',
  // The first page load compiles the app in a cold Vite dev server, which is slow on a loaded machine.
  timeout: 180_000,
  workers: 1,
  expect: { timeout: 60_000 },
  use: { baseURL: origin, trace: 'off', video: 'off' },
  webServer: dbReady
    ? [
        {
          command: 'pnpm --filter @nexus/api dev',
          env: localEnv,
          url: `http://localhost:${apiPort}/health/live`,
          reuseExistingServer: false,
          timeout: 300_000,
        },
        {
          command: `pnpm exec vite --port ${port}`,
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
