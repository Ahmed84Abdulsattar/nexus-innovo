import { describe, expect, it, vi } from 'vitest';

import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl } from '../src/testing.js';

vi.mock('../src/admin/server-wide.js', () => ({
  assertNoServerWide: () => {
    throw new Error('refused by the guard');
  },
}));

/** Q73: the guard stands before everything that applies the SQL of `db/`, not only before `pnpm db:check`. */
describe('server-wide statements are refused before anything is applied', () => {
  // Nothing listens on port 1: an attempt to connect would give another error.
  const migrateNowhere = (direction: 'up' | 'down') =>
    migrate({ url: 'postgres://nobody@127.0.0.1:1/nowhere', direction, appEnv: 'local' });

  it('migrate up does not even connect', async () => {
    await expect(migrateNowhere('up')).rejects.toThrow('refused by the guard');
  });

  it('migrate down is not checked: it must work to take a bad migration back', async () => {
    await expect(migrateNowhere('down')).rejects.toThrow(/ECONNREFUSED/);
  });

  it.skipIf(testDatabaseAdminUrl === undefined)('a test database is not made', async () => {
    await expect(createTestDatabase()).rejects.toThrow('refused by the guard');
  });
});
