import { defineConfig, mergeConfig } from 'vitest/config';
import { nest } from '@nexus/config/vitest';

/**
 * `pnpm perf:full` (P2-36a, docs/14 "Loading performance"): the full run of the loading measurement in Chromium,
 * `test/perf/site-layout.perf-full.ts`. On demand only; needs a PostgreSQL (`TEST_DATABASE_ADMIN_URL`) and
 * Chromium (`pnpm --filter @nexus/api exec playwright install chromium`).
 */
const config = mergeConfig(
  nest,
  defineConfig({
    test: {
      fileParallelism: false,
      testTimeout: 600_000,
      hookTimeout: 600_000,
    },
  }),
);
// Set after the merge: mergeConfig adds arrays together (vitest.perf.config.ts).
config.test = { ...config.test, include: ['test/perf/*.perf-full.ts'] };

export default config;
