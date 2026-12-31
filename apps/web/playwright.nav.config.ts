import process from 'node:process';
import { defineConfig } from '@playwright/test';

// Navigation by role (S1-08) against the local dev sign-in picker (VITE_AUTH_MODE=dev) with the API
// answered by page.route mocks, so no API or PostgreSQL is needed and nothing listens on port 3000.
// The real-API variant of the same check lives in e2e-api/ (needs the API on 3000).
// Run: `E2E_PORT=<free port> pnpm --filter @nexus/web test:e2e:nav`.
const port = Number(process.env['E2E_PORT'] ?? 5173);
const origin = `http://localhost:${port}`;

export default defineConfig({
  testDir: './e2e-nav',
  outputDir: './e2e-nav/results',
  // Reduced motion (UI-01): pages and panels enter at once, so axe never measures text mid-fade. The motion itself is
  // checked with motion on by e2e/motion.spec.ts.
  // Motion stays on here (UI-01): these flows run as people see them; the specs settle before axe.
  use: { baseURL: origin, trace: 'off', video: 'off' },
  webServer: {
    command: `pnpm exec vite --port ${port}`,
    env: { VITE_AUTH_MODE: 'dev', VITE_USE_MOCKS: 'false' },
    url: origin,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
