import process from 'node:process';
import { e2eDatabaseUrl } from './db';
import { dropRunDatabase, releaseRunLock } from './run-database';

/**
 * Drops this run's database at the end of `test:e2e:api` (playwright.api.config.ts created it), then releases the run
 * lock. E2E_KEEP_DB=1 keeps the database for a look after a failure; the next run with the same suffix drops and
 * recreates it anyway.
 */
export default async function globalTeardown(): Promise<void> {
  if (process.env['E2E_DB_READY'] !== '1') return;
  try {
    const url = e2eDatabaseUrl();
    if (process.env['E2E_KEEP_DB'] === '1') {
      console.log(`e2e: kept ${new URL(url).pathname.slice(1)} (E2E_KEEP_DB=1).`);
      return;
    }
    await dropRunDatabase(url);
  } finally {
    await releaseRunLock();
  }
}
