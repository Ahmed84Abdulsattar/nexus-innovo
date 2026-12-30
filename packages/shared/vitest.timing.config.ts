import { defineConfig, mergeConfig } from 'vitest/config';
import { base } from '@nexus/config/vitest';

/**
 * The timing tests of @nexus/shared (every `*.timing.test.ts` file): `pnpm test:timing` (every package's, one at a time). Each holds a
 * product time bound (for example the geometry checks of P2-48b, under 1 s), so it runs alone: one file at a time,
 * one worker, and after the parallel tests in CI (docs/14 "Timing tests in the unit suites").
 */
const config = mergeConfig(
  base,
  defineConfig({
    test: {
      fileParallelism: false,
      maxWorkers: 1,
      testTimeout: 30_000,
    },
  }),
);
// Set after the merge: mergeConfig adds arrays together, so an `include` given above would be added to the preset's
// `test/**/*.test.ts` and every test file of the package would run here.
config.test = { ...config.test, include: ['**/*.timing.test.ts'] };

export default config;
