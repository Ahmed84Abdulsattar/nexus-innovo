import { describe, expect, it, vi } from 'vitest';

import { checkSchema } from '../src/admin/check.js';
import { migrate } from '../src/admin/migrate.js';
import { seed } from '../src/admin/seed.js';
import { createTestDatabase, testDatabaseAdminUrl } from '../src/testing.js';

vi.mock('../src/admin/server-wide.js', () => ({
  assertNoServerWide: () => {
    throw new Error('refused by the guard');
  },
  repositoryServerWideProblems: () => ['refused by the strict check'],
}));

/** Q73: the guard stands before everything that applies the SQL of `db/`, not only before `pnpm db:check`. */
describe('server-wide statements are refused before anything is applied', () => {
  // Nothing listens on port 1: an attempt to connect would give another error.
  const migrateNowhere = (direction: 'up' | 'down') =>
    migrate({ url: 'postgres://nobody@127.0.0.1:1/nowhere', direction, appEnv: 'local' });

  it('migrate up does not even connect', async () => {
    await expect(migrateNowhere('up')).rejects.toThrow('refused by the guard');
  });

  it('seed does not even connect (it also runs on its own: `pnpm db:seed`, the job argument `seed`)', async () => {
    await expect(
      seed({ url: 'postgres://nobody@127.0.0.1:1/nowhere', appEnv: 'local' }),
    ).rejects.toThrow('refused by the guard');
  });

  it('db:check uses the strict check (every allow-list file must exist) and does not connect either', async () => {
    const result = await checkSchema({ adminUrl: 'postgres://nobody@127.0.0.1:1/nowhere' });
    expect(result).toEqual({ ok: false, problems: ['refused by the strict check'] });
  });

  it('migrate down is not checked: it must work to take a bad migration back', async () => {
    await expect(migrateNowhere('down')).rejects.toThrow(/ECONNREFUSED/);
  });

  it.skipIf(testDatabaseAdminUrl === undefined)('a test database is not made', async () => {
    await expect(createTestDatabase()).rejects.toThrow('refused by the guard');
  });
});
