import { defineConfig, mergeConfig } from 'vitest/config';
import { nest } from '@nexus/config/vitest';

/**
 * `pnpm perf:check` (P2-36a, docs/14 "Loading performance"): the CI gate of the loading measurement,
 * `test/perf/site-layout.perf-check.ts`. Its file name does not end in `.test.ts`, so `pnpm test` and the api-perf
 * part never run it; it runs alone, in the CI job `perf-check`.
 */
const config = mergeConfig(
  nest,
  defineConfig({
    test: {
      fileParallelism: false,
      testTimeout: 60_000,
      // Writing the made-up site and the 499 other projects.
      hookTimeout: 300_000,
    },
  }),
);
// Set after the merge: mergeConfig adds arrays together (vitest.perf.config.ts).
config.test = { ...config.test, include: ['test/perf/*.perf-check.ts'] };

export default config;
