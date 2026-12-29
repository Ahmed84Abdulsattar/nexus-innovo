import { defineConfig } from 'vitest/config';

// The bench is outside the Nexus workspace, so it does not import the shared preset; the values are the same.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    passWithNoTests: false,
    hookTimeout: 120_000,
  },
});
