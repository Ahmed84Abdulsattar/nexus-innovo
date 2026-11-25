import type { Database, DB } from '@nexus/db';
import { sql, type Transaction } from 'kysely';

/**
 * One short transaction with its own limits, so a stuck lock or a slow statement fails the batch
 * instead of holding a connection (and blocking the API) for good. `signal` is checked first: after the
 * leader lock is lost no further write starts (L3).
 */
export function shortTx<T>(
  db: Database,
  signal: AbortSignal | undefined,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  return db.transaction().execute(async (trx) => {
    await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
    await sql`SET LOCAL statement_timeout = '60s'`.execute(trx);
    return fn(trx);
  });
}
