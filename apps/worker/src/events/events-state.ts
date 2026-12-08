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
 *                      window of one page, but not within an hour of the last cut (`spanCutAt`)
 *   sweep              the hourly re-read of the last `events.sweep_hours`: when the last one finished, and the one in
 *                      progress (`from`, the fixed `to`, and `upTo`: what is still to read is `[from, upTo]`; DATOMS
 *                      sorts newest first, so a sweep paced over ticks moves `upTo` back to the oldest event read),
 *                      the `to` of the last finished sweep (`lastTo`: the next one starts no later than it, so no stretch
 *                      is left unswept when a sweep took longer than `sweep_hours`), and when a sweep last made
 *                      progress (`progressAt`, for the `sweep_starved` warning)
 *   forwardWalk        a forward window at the shortest span that did not fit a tick's calls, read page by page over
 *                      ticks (security re-check 3 M1): the fixed window, the next page, and the smallest `readTo` so
 *                      far. `readThrough` moves only when it completes. The sweep has the same for a chunk that made
 *                      no progress (`sweep.active.walk`, re-check 3 L1)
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
/** The last page DATOMS serves for one window (100 pages of 1,000; more is `totalCapped`). */
export const MAX_SOURCE_PAGE = 100;

/**
 * A window read page by page over ticks (security re-check 3, M1 and L1): the same fixed `[from, to]` every tick, from
 * `nextPage` on. DATOMS sorts by occurrence time descending, then id, with offset paging: an event inserted later
 * into the window only moves the rows after it down a place, so a page may repeat a row (the store is insert-only and
 * idempotent: harmless), never skip one. An event recorded late, inside pages already read, is the sweep's job, as
 * for any window.
 */
const pageWalkSchema = z.object({
  from: iso,
  to: iso,
  nextPage: z.number().int().min(2).max(MAX_SOURCE_PAGE),
});

export const eventsStateSchema = z.object({
  v: z.literal(1),
  readThrough: iso.nullable(),
  spanMs: z.number().int().min(MIN_SPAN_MS).max(MAX_SPAN_MS),
  /** When `spanMs` was last cut: it grows again only an hour later (security review M1). */
  spanCutAt: iso.nullable().default(null),
  sweep: z.object({
    lastFinishedAt: iso.nullable(),
    active: z
      .object({
        from: iso,
        to: iso,
        upTo: iso,
        /** A chunk being read page by page (re-check 3 L1): `[walk.from, walk.to]` inside `[from, upTo]`. */
        walk: pageWalkSchema.nullable().default(null),
      })
      .nullable(),
    /** The `to` of the last finished sweep (security re-check N2). */
    lastTo: iso.nullable().default(null),
    /** When a sweep last moved `upTo` or finished (security re-check N2). */
    progressAt: iso.nullable().default(null),
  }),
  /** A forward window being read page by page (re-check 3 M1), with the smallest `readTo` of its pages so far. */
  forwardWalk: pageWalkSchema
    .extend({
      readTo: iso,
      /** What the window was when it was planned (for the run's details only). */
      kind: z.enum(['poll', 'catchup']).default('catchup'),
    })
    .nullable()
    .default(null),
  forbiddenSince: iso.nullable(),
  lastForbiddenTryAt: iso.nullable(),
  lastState: z.enum(['on', 'forbidden', 'disabled']).nullable(),
  lastResolveAt: iso.nullable(),
});
export type EventsState = z.infer<typeof eventsStateSchema>;

export const EVENTS_CURSOR = { source_system: 'datoms', job: 'events_sync' } as const;

/**
 * What a cursor load gives: the state, nothing saved yet (null), a cursor that cannot be read ('invalid', replaced
 * whole), or a cursor whose page-by-page walk (`forwardWalk`, `sweep.active.walk`) failed the schema and was dropped
 * alone (`walksDropped`): the read mark and the rest stand, as for an implausible walk (re-check 4).
 */
export type LoadedEventsState = EventsState | null | 'invalid' | { walksDropped: EventsState };

/** Parses a saved cursor; a bad page walk is dropped alone (see `LoadedEventsState`). */
export function parseEventsState(raw: unknown): Exclude<LoadedEventsState, null> {
  const full = eventsStateSchema.safeParse(raw);
  if (full.success) return full.data;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
  const value = raw as Record<string, unknown>;
  let sweep = value.sweep;
  if (sweep !== null && typeof sweep === 'object' && !Array.isArray(sweep)) {
    const s = sweep as Record<string, unknown>;
    const active = s.active;
    sweep =
      active !== null && typeof active === 'object' && !Array.isArray(active)
        ? { ...s, active: { ...(active as Record<string, unknown>), walk: null } }
        : s;
  }
  const retry = eventsStateSchema.safeParse({ ...value, forwardWalk: null, sweep });
  return retry.success ? { walksDropped: retry.data } : 'invalid';
}

/** A fresh state: nothing read yet (the first run catches up from `now - events.backfill_days`). */
export function initialEventsState(nowMs: number): EventsState {
  return {
    v: 1,
    readThrough: null,
    spanMs: MAX_SPAN_MS,
    spanCutAt: null,
    // The first sweep comes one interval after the first run: the catch-up has just read the same events.
    sweep: {
      lastFinishedAt: new Date(nowMs).toISOString(),
      active: null,
      lastTo: null,
      progressAt: null,
    },
    forwardWalk: null,
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: null,
    lastResolveAt: null,
  };
}

/** The longest sweep the settings allow (`events.sweep_hours` is 1 to 168). */
export const MAX_SWEEP_MS = 168 * HOUR_MS;
/** DATOMS keeps events 365 days; a sweep must start a day inside that (security review L3). */
const SOURCE_RETENTION_MS = 365 * DAY_MS;

/**
 * Is a parsed state possible now? A saved time later than now (a damaged or tampered cursor, or a clock that went
 * back) is not trusted: the caller replaces it, as for a value that fails the schema. The sweep in progress is
 * checked separately (`plausibleSweep`).
 */
export function plausibleEventsState(state: EventsState, nowMs: number): boolean {
  const late = nowMs + 5 * 60_000;
  const times = [
    state.readThrough,
    state.spanCutAt,
    state.sweep.lastFinishedAt,
    state.sweep.lastTo,
    state.sweep.progressAt,
    state.forbiddenSince,
    state.lastForbiddenTryAt,
    state.lastResolveAt,
  ];
  return times.every((t) => t === null || t === undefined || Date.parse(t) <= late);
}

/**
 * Is the sweep in progress possible (security review L3)? `from <= upTo <= to <= readThrough`, at most 168 h long,
 * and starting at least a day inside DATOMS's 365 days. When not, the caller drops only the sweep in progress (a new
 * one starts when due) and warns `cursor_invalid`.
 */
export function plausibleSweep(state: EventsState, nowMs: number): boolean {
  const a = state.sweep.active;
  if (a === null) return true;
  if (state.readThrough === null) return false;
  const from = Date.parse(a.from);
  const upTo = Date.parse(a.upTo);
  const to = Date.parse(a.to);
  const w = a.walk;
  return (
    from <= upTo &&
    upTo <= to &&
    to <= Date.parse(state.readThrough) &&
    to - from <= MAX_SWEEP_MS &&
    from >= nowMs - SOURCE_RETENTION_MS + DAY_MS &&
    // A paged chunk always ends at `upTo` (the runner never moves `upTo` while it pages; re-check 4 Low-2).
    (w === null ||
      (Date.parse(w.from) >= from &&
        Date.parse(w.from) <= Date.parse(w.to) &&
        Date.parse(w.to) === upTo))
  );
}

/**
 * Is the forward window being read page by page possible (re-check 3 M1)? At most the shortest span long (re-check 4
 * Low-2: the only windows the runner pages), not after now, inside
 * DATOMS's 365 days, and around the read mark (`from <= readThrough <= to`, when there is one). When not, the caller
 * drops only it (the window is planned again) and warns `cursor_invalid`.
 */
export function plausibleForwardWalk(state: EventsState, nowMs: number): boolean {
  const w = state.forwardWalk;
  if (w === null) return true;
  const from = Date.parse(w.from);
  const to = Date.parse(w.to);
  const readTo = Date.parse(w.readTo);
  const rt = state.readThrough === null ? null : Date.parse(state.readThrough);
  return (
    from <= to &&
    // Only a window at the shortest span is ever read page by page (re-check 4 Low-2).
    to - from <= MIN_SPAN_MS &&
    to <= nowMs + 5 * 60_000 &&
    from >= nowMs - SOURCE_RETENTION_MS + DAY_MS &&
    readTo >= from &&
    readTo <= to &&
    (rt === null || (from <= rt && rt <= to))
  );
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

  /**
   * The saved state, null when there is none, 'invalid' when it cannot be read (it is then replaced), or the state with
   * a bad page walk dropped (`walksDropped`).
   */
  async load(): Promise<LoadedEventsState> {
    const row = await this.db
      .selectFrom('integration.cursor')
      .select('value')
      .where('source_system', '=', EVENTS_CURSOR.source_system)
      .where('job', '=', EVENTS_CURSOR.job)
      .executeTakeFirst();
    if (!row) return null;
    return parseEventsState(row.value);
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
