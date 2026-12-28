import { defineConfig, mergeConfig } from 'vitest/config';
import { nest } from '@nexus/config/vitest';

/**
 * The response time tests of the API (`test/*-perf.test.ts`, N-04): `pnpm --filter @nexus/api test:perf`.
 * One file at a time, and nothing else running: each file seeds a large data set and compares a p95 with a limit, so
 * another file on the same cores and the same PostgreSQL server would be measured with it (docs/14).
 */
const config = mergeConfig(
  nest,
  defineConfig({
    test: {
      fileParallelism: false,
      testTimeout: 30_000,
      // Seeding 1,000,000 events takes about a minute on the CI machine; the files set their own longer limits.
      hookTimeout: 120_000,
    },
  }),
);
// Set after the merge: mergeConfig adds arrays together, so an `include` given above would be added to the preset's
// `test/**/*.test.ts` and every test file of the package would run here.
config.test = { ...config.test, include: ['test/**/*-perf.test.ts'] };

export default config;
