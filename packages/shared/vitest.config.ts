import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';
import { base } from '@nexus/config/vitest';

/**
 * The unit tests of @nexus/shared, run in parallel with every other package (`pnpm turbo run test`). The timing
 * tests (every `*.timing.test.ts` file) are left out: on a shared runner they would measure the other packages too. They run
 * alone in `test:timing` (vitest.timing.config.ts; docs/14 "Timing tests in the unit suites").
 */
export default mergeConfig(
  base,
  defineConfig({ test: { exclude: [...configDefaults.exclude, '**/*.timing.test.ts'] } }),
);
