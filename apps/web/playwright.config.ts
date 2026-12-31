import process from 'node:process';
import { defineConfig } from '@playwright/test';

// Not run by `pnpm test` (vitest only includes test/ and src/). Run with `pnpm --filter @nexus/web test:e2e`.
// Another worktree's dev server on the same port must not be reused: set E2E_PORT to a free port
// (default 5173). A running server is never reused.
const port = Number(process.env['E2E_PORT'] ?? 5173);
const origin = `http://localhost:${port}`;

export default defineConfig({
  testDir: './e2e',
  // A cold Vite dev server compiles each lazy route chunk the first time it is asked for, which
  // takes tens of seconds on a loaded machine. Generous limits keep a cold or lone run from failing
  // on that, while the specs that check behaviour (a drawer closing) stay strict about what they check.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  outputDir: './e2e/results',
  snapshotPathTemplate: '{testDir}/screenshots/{arg}{ext}',
  // Traces, videos and screenshots-on-failure stay off: with a real key the SDK puts it in tile URLs.
  // Reduced motion (UI-01): pages and panels enter at once, so axe never measures text mid-fade. The motion itself is
  // checked with motion on by e2e/motion.spec.ts.
  use: { baseURL: origin, trace: 'off', video: 'off', reducedMotion: 'reduce' },
  webServer: {
    command: `pnpm exec vite --port ${port}`,
    url: `${origin}/dev/components`,
    // Never reuse a server: it could be another worktree's dev server. Pick a free E2E_PORT.
    reuseExistingServer: false,
  },
});
