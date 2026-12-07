import type { EventsSettings } from '@nexus/shared';
import { DAY_MS, MAX_SPAN_MS, MIN_SPAN_MS, type EventsState } from './events-state.js';

/**
 * The window planner of the events job (ADR 0015 section 2; D21-03f). Pure, with the clock passed in (the database
 * clock in production, a fixed clock in tests).
 *
 * Forward windows move `readThrough` and are read oldest first: catch-up windows of at most `spanMs` (24 h at most)
 * from `max(readThrough - lookback, now - backfill_days)` (the first window of a tick only takes the lookback; on the
 * first run, with no `readThrough`, from `now - backfill_days`), up to the poll window that ends at `now`. A window
 * that ends at `now` is the poll; any earlier one is a catch-up. Then, once caught up, the sweep.
 */

export interface ForwardWindow {
  kind: 'poll' | 'catchup';
  from: number;
  to: number;
  /** `readThrough - lookback` was older than `now - backfill_days`: older events are not read. */
  backfillLimited: boolean;
}

/**
 * The next forward window, or undefined when everything up to `now` has been read. `firstOfTick`: the first window of
 * a tick starts `events.lookback_minutes` before `readThrough` (events DATOMS records late); later windows of the
 * same tick start at `readThrough`.
 */
export function nextForwardWindow(
  now: number,
  readThrough: number | null,
  spanMs: number,
  settings: Pick<EventsSettings, 'lookbackMinutes' | 'backfillDays'>,
  firstOfTick: boolean,
): ForwardWindow | undefined {
  const floor = now - settings.backfillDays * DAY_MS;
  let from: number;
  let backfillLimited = false;
  if (readThrough === null) {
    from = floor;
  } else {
    from = firstOfTick ? readThrough - settings.lookbackMinutes * 60_000 : readThrough;
    if (from < floor) {
      backfillLimited = true;
      from = floor;
    }
  }
  if (from >= now) return undefined;
  const span = Math.min(Math.max(1, spanMs), MAX_SPAN_MS);
  // A window always reaches at least a minute past readThrough: after the span was cut below the lookback, a tick of
  // one call must still move the mark (otherwise it would only ever re-read the lookback).
  const minTo = readThrough === null ? from : Math.max(from, readThrough) + MIN_SPAN_MS;
  const to = Math.min(Math.max(from + span, minTo), now);
  return { kind: to >= now ? 'poll' : 'catchup', from, to, backfillLimited };
}

/** Is a sweep due (or one in progress)? Never when `events.sweep_interval_minutes` is 0 (off). */
export function sweepDue(
  state: Pick<EventsState, 'sweep'>,
  now: number,
  settings: Pick<EventsSettings, 'sweepIntervalMinutes'>,
): boolean {
  if (settings.sweepIntervalMinutes <= 0) return false;
  if (state.sweep.active) return true;
  const last = state.sweep.lastFinishedAt;
  return last === null || now - Date.parse(last) >= settings.sweepIntervalMinutes * 60_000;
}

/** A new sweep: the last `events.sweep_hours` up to `readThrough` (the poll reads what is newer). */
export function startSweep(
  readThrough: number,
  settings: Pick<EventsSettings, 'sweepHours'>,
): NonNullable<EventsState['sweep']['active']> {
  const to = new Date(readThrough).toISOString();
  return {
    from: new Date(readThrough - settings.sweepHours * 3_600_000).toISOString(),
    to,
    upTo: to,
  };
}

/** The next sweep chunk: at most `spanMs` ending at `upTo` (the sweep is read newest first, like DATOMS sorts). */
export function sweepChunk(
  active: NonNullable<EventsState['sweep']['active']>,
  spanMs: number,
): { from: number; to: number } | undefined {
  const from = Date.parse(active.from);
  const upTo = Date.parse(active.upTo);
  if (upTo <= from) return undefined;
  return { from: Math.max(from, upTo - Math.min(spanMs, MAX_SPAN_MS)), to: upTo };
}
