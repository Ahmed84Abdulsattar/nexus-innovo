import { createHash } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { DATA_ISSUE_MAX_RANGE_DAYS, HISTORY_MAX_TIME, HISTORY_MIN_TIME } from '@nexus/shared';
import { z } from 'zod';

/**
 * Keyset paging and the time window of the two data issue lists (`GET /data-issues/mine`, DI-03, and
 * `GET /data-issues`, DI-04). The cursor only marks a position: it is NOT a security boundary. Scope (and, for
 * `mine`, the reporter) is applied again on every request, so a forged position can only move within what the caller
 * may see anyway. The cursor pins the window the first page resolved and carries a hash of the filters; another
 * window or other filters are 422 "Invalid cursor.".
 */

const DAY_MS = 86_400_000;

/** UTC with microseconds, as the repositories write `reported_at` (utcText). */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const cursorSchema = z.strictObject({
  /** reported_at of the last item of the previous page. */
  a: z.string().regex(TIMESTAMP),
  /** id of that item. */
  i: z.uuid(),
  /** The window the first page resolved, so a default window does not slide between pages. */
  f: z.iso.datetime(),
  t: z.iso.datetime(),
  /** The filters and window the cursor belongs to (a hash); others are 422. */
  h: z.string().regex(/^[0-9a-f]{16}$/),
});
export type Cursor = z.infer<typeof cursorSchema>;

export const INVALID_CURSOR = 'Invalid cursor.';

export function decodeCursor(cursor: string): Cursor {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    // `a` goes into a typed SQL comparison: it must be a real instant that reads back the same, and it must lie in
    // the cursor's window, `f` <= a <= `t` (security review L1: "0000-01-01..." passes the regex and the JS Date
    // check, but PostgreSQL refuses it with 22008, which was a 500). The window itself is checked to 2000..2100 by
    // resolveWindow, and the filter hash binds it to the request, so `a` is always a time PostgreSQL accepts.
    const instant = new Date(parsed.a);
    const at = instant.getTime();
    if (
      Number.isFinite(at) &&
      instant.toISOString().slice(0, 19) === parsed.a.slice(0, 19) &&
      Date.parse(parsed.f) <= at &&
      at <= Date.parse(parsed.t)
    ) {
      return parsed;
    }
  } catch {
    // falls through to the same error
  }
  throw new UnprocessableEntityException(INVALID_CURSOR);
}

export const encodeCursor = (c: Cursor): string =>
  Buffer.from(JSON.stringify(c)).toString('base64url');

/** The hash a cursor is bound to: the list's name, its filters and its window. */
export const filterHash = (parts: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

export interface ResolvedWindow {
  from: string;
  to: string;
}

/**
 * The window on `reported_at`: `to` from the query, else the cursor's, else the database clock (`reported_at` is the
 * database's clock, so the API's clock must not decide whether a report sent a moment ago is listed; QA D1); `from`
 * likewise, else `defaultDays` before `to`. `from` < `to`, at most DATA_ISSUE_MAX_RANGE_DAYS, 2000 to 2100, else 422.
 */
export async function resolveWindow(
  query: { from?: string | undefined; to?: string | undefined },
  decoded: Cursor | null,
  defaultDays: number,
  databaseNow: () => Promise<Date>,
): Promise<ResolvedWindow> {
  const to =
    query.to !== undefined
      ? Date.parse(query.to)
      : decoded
        ? Date.parse(decoded.t)
        : (await databaseNow()).getTime();
  const from =
    query.from !== undefined
      ? Date.parse(query.from)
      : decoded
        ? Date.parse(decoded.f)
        : to - defaultDays * DAY_MS;
  if (!(from < to)) throw new UnprocessableEntityException('`from` must be before `to`.');
  if (to - from > DATA_ISSUE_MAX_RANGE_DAYS * DAY_MS) {
    throw new UnprocessableEntityException(
      `The time range is at most ${DATA_ISSUE_MAX_RANGE_DAYS} days.`,
    );
  }
  if (from < HISTORY_MIN_TIME || to > HISTORY_MAX_TIME) {
    throw new UnprocessableEntityException('Must be between 2000-01-01 and 2100-12-31.');
  }
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}
