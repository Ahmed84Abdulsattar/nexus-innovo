import { defineConfig, mergeConfig } from 'vitest/config';
import { nest } from '@nexus/config/vitest';

// Database tests create and drop a migrated database in beforeAll / afterAll; on a loaded CI runner
// or laptop that takes longer than the 10 s default. Dropping a database waits for every pool backend
// to exit, which takes minutes when several suites share one PostgreSQL (seen at 60 s on 2026-11-25).
export default mergeConfig(nest, defineConfig({ test: { hookTimeout: 180_000 } }));
