import type { ConflictException } from '@nestjs/common';
import { conflict } from '../http/problem-code.js';

/** PostgreSQL error codes an admin write can meet when another change or a long query holds the same data. */
export const PG_QUERY_CANCELED = '57014'; // statement_timeout, or a cancel
export const PG_LOCK_NOT_AVAILABLE = '55P03'; // lock_timeout, or NOWAIT
export const PG_DEADLOCK_DETECTED = '40P01';

/**
 * The PostgreSQL codes that mean "the data was busy". A Set, not an object: a code such as `constructor` or
 * `__proto__` must not match an inherited property (L3).
 */
const BUSY_CODES: ReadonlySet<string> = new Set([
  PG_QUERY_CANCELED,
  PG_LOCK_NOT_AVAILABLE,
  PG_DEADLOCK_DETECTED,
]);

/**
 * One text for every busy code (L3): which of the three it was is an internal detail, and the advice is the same.
 */
export const BUSY_DETAIL =
  'Other work was using the same data. Nothing was changed. Try again.';

function pgCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * The 409 for an admin transaction that was rolled back because the data was busy: a statement timeout (57014),
 * a lock that was not available (55P03) or a deadlock (40P01). Null for any other error. The client may retry;
 * nothing was written (the transaction, and its audit row, rolled back).
 */
export function busyConflict(error: unknown): ConflictException | null {
  const code = pgCode(error);
  return code !== undefined && BUSY_CODES.has(code) ? conflict('data_busy', BUSY_DETAIL) : null;
}

/**
 * Runs an admin write (its transaction promise) and turns "the data was busy" into a 409 instead of a 500
 * (S4-03 follow-up). Every admin write transaction goes through this:
 *
 *   return adminWrite(this.db.transaction().execute(async (trx) => { ... }));
 */
export async function adminWrite<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw busyConflict(error) ?? error;
  }
}
