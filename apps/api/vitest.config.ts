import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';
import { nest } from '@nexus/config/vitest';

export default mergeConfig(
  nest,
  defineConfig({
    test: {
      // The response time tests (`*-perf.test.ts`) are not part of this run: next to the other files they share the
      // cores and the PostgreSQL server, and their p95 figures doubled. They run alone and one after the other with
      // `pnpm --filter @nexus/api test:perf` (vitest.perf.config.ts; its own CI part, docs/14).
      exclude: [...configDefaults.exclude, 'test/**/*-perf.test.ts'],
      // The PostgreSQL tests create and migrate a database in beforeAll; under a loaded machine
      // (turbo runs every package at once) that takes longer than the 10 s default.
      testTimeout: 30_000,
      hookTimeout: 120_000,
    },
  }),
);
