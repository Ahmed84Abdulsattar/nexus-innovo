import type { Database } from '@nexus/db';
import type { EventsSyncDetails } from '@nexus/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { shortTx } from '../db/tx.js';

/**
 * The events job's progress, in `integration.cursor` (`datoms` / `events_sync`; ADR 0015 section 2, D21-03f). A restart
 * reads it and goes on. Validated with zod; a damaged value is replaced and warned (`cursor_invalid`), as the rollup
 * job does. Saved after every complete window and every sweep chunk.
 *
 *   readThrough        end of the last forward window read completely (the smallest `readTo` of that walk)
 *   spanMs             the longest forward window or sweep chunk right now (at most 24 h): halved after
 *                      `totalCapped`, a 504 or a window that did not fit the tick's calls, doubled again after a
 *                      window of one page
 *   sweep              the hourly re-read of the last `events.sweep_hours`: when the last one finished, and the one in
 *                      progress (`from`, the fixed `to`, and `upTo`: what is still to read is `[from, upTo]`; DATOMS
 *                      sorts newest first, so a sweep paced over ticks moves `upTo` back to the oldest event read)
 *   forbiddenSince     the events endpoint answered 403 (no `events_read`); the job tries one call every
 *   lastForbiddenTryAt `events.forbidden_retry_minutes`
 *   lastState          the state of the last recorded run, so `events_disabled` and `events_forbidden` are recorded
 *                      and logged once per change, also across restarts
 *   lastResolveAt      the last resolve pass (hourly)
 */
const iso = z.iso.datetime({ offset: true });

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** The longest window the job reads at a time (ADR 0015 section 2; DATOMS allows 31 days). */
export const MAX_SPAN_MS = DAY_MS;
/** The shortest window a `totalCapped` split or a tick-budget split may make. */
export const MIN_SPAN_MS = 60_000;
/** A 504 or a timeout halves the window down to this; below it the run fails (ADR 0015 section 2). */
export const MIN_SLOW_SPAN_MS = HOUR_MS;

export const eventsStateSchema = z.object({
  v: z.literal(1),
  readThrough: iso.nullable(),
  spanMs: z.number().int().min(MIN_SPAN_MS).max(MAX_SPAN_MS),
  sweep: z.object({
    lastFinishedAt: iso.nullable(),
    active: z.object({ from: iso, to: iso, upTo: iso }).nullable(),
  }),
  forbiddenSince: iso.nullable(),
  lastForbiddenTryAt: iso.nullable(),
  lastState: z.enum(['on', 'forbidden', 'disabled']).nullable(),
  lastResolveAt: iso.nullable(),
});
export type EventsState = z.infer<typeof eventsStateSchema>;

export const EVENTS_CURSOR = { source_system: 'datoms', job: 'events_sync' } as const;

/** A fresh state: nothing read yet (the first run catches up from `now - events.backfill_days`). */
export function initialEventsState(nowMs: number): EventsState {
  return {
    v: 1,
    readThrough: null,
    spanMs: MAX_SPAN_MS,
    // The first sweep comes one interval after the first run: the catch-up has just read the same events.
    sweep: { lastFinishedAt: new Date(nowMs).toISOString(), active: null },
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: null,
    lastResolveAt: null,
  };
}

/**
 * Is a parsed state possible now? A saved time later than now (a damaged or tampered cursor, or a clock that went
 * back) is not trusted: the caller replaces it, as for a value that fails the schema.
 */
export function plausibleEventsState(state: EventsState, nowMs: number): boolean {
  const late = nowMs + 5 * 60_000;
  const times = [
    state.readThrough,
    state.sweep.lastFinishedAt,
    state.sweep.active?.from,
    state.sweep.active?.to,
    state.sweep.active?.upTo,
    state.forbiddenSince,
    state.lastForbiddenTryAt,
    state.lastResolveAt,
  ];
  return times.every((t) => t === null || t === undefined || Date.parse(t) <= late);
}

/** One `integration.sync_run` row of the events job. */
export interface EventsRunRecord {
  startedAt: Date;
  finishedAt: Date;
  status: 'ok' | 'partial' | 'failed' | 'skipped';
  itemsRead: number;
  itemsWritten: number;
  apiCalls: number;
  lagSeconds: number | null;
  details: EventsSyncDetails;
  /** Already cleaned (`sanitizeErrorText`): never event text, never a PostgreSQL `detail`. */
  error: string | null;
}

/** The database side of the job's bookkeeping: the cursor, the run log and the database clock. */
export class EventsStateStore {
  constructor(private readonly db: Database) {}

  /** The saved state, null when there is none, or 'invalid' when it cannot be read (it is then replaced). */
  async load(): Promise<EventsState | null | 'invalid'> {
    const row = await this.db
      .selectFrom('integration.cursor')
      .select('value')
      .where('source_system', '=', EVENTS_CURSOR.source_system)
      .where('job', '=', EVENTS_CURSOR.job)
      .executeTakeFirst();
    if (!row) return null;
    const parsed = eventsStateSchema.safeParse(row.value);
    return parsed.success ? parsed.data : 'invalid';
  }

  save(state: EventsState, signal: AbortSignal | undefined): Promise<void> {
    const value = JSON.stringify(state);
    return shortTx(this.db, signal, async (trx) => {
      await trx
        .insertInto('integration.cursor')
        .values({ ...EVENTS_CURSOR, value })
        .onConflict((oc) =>
          oc.columns(['source_system', 'job']).doUpdateSet({ value, updated_at: sql`now()` }),
        )
        .execute();
    });
  }

  /** The database clock (`clock_timestamp()`), so a skewed worker clock cannot shift a window. */
  async now(): Promise<number> {
    const r = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(this.db);
    return r.rows[0]!.now.getTime();
  }

  async recordRun(run: EventsRunRecord): Promise<void> {
    await shortTx(this.db, undefined, (trx) =>
      trx
        .insertInto('integration.sync_run')
        .values({
          source_system: EVENTS_CURSOR.source_system,
          job: 'events_sync',
          started_at: run.startedAt,
          finished_at: run.finishedAt,
          status: run.status,
          items_read: run.itemsRead,
          items_written: run.itemsWritten,
          api_calls: run.apiCalls,
          credits_used: 0,
          lag_seconds: run.lagSeconds,
          details: JSON.stringify(run.details),
          error: run.error === null ? null : JSON.stringify({ message: run.error }),
        })
        .execute(),
    );
  }
}
