import { dubaiDaysWindow } from '../../lib/dubai-days';

export { dubaiDayStart, dubaiToday, formatDubaiDay } from '../../lib/dubai-days';

/**
 * Time on the Notifications screens. Events are stored in UTC and shown in Asia/Dubai (CLAUDE.md
 * rule 9); the custom range is a span of whole Dubai days (`lib/dubai-days`).
 */
const DUBAI = 'Asia/Dubai';

const full = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const timeOnly = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const dayMonthTime = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const withSeconds = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI });

const parse = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/** "05 Dec 2026, 14:32" in Dubai time; null for a missing or invalid time. */
export function formatEventTime(iso: string | null | undefined): string | null {
  const ms = parse(iso);
  return ms === null ? null : full.format(ms);
}

/** "05 Dec 2026, 14:32:07" in Dubai time, for the details. */
export function formatEventTimeExact(iso: string | null | undefined): string | null {
  const ms = parse(iso);
  return ms === null ? null : withSeconds.format(ms);
}

/**
 * "recorded 16:32" when DATOMS recorded the event a minute or more after (or before) it happened,
 * with the date when that is another Dubai day. Null otherwise (also when `recordedAt` is absent).
 */
export function recordedNote(occurredAt: string, recordedAt: string | null): string | null {
  const at = parse(occurredAt);
  const recorded = parse(recordedAt);
  if (at === null || recorded === null || Math.abs(recorded - at) < 60_000) return null;
  return dayKey.format(at) === dayKey.format(recorded)
    ? `recorded ${timeOnly.format(recorded)}`
    : `recorded ${dayMonthTime.format(recorded)}`;
}

/** The most days one request may span (the API's limit, D21-04a). */
export const MAX_RANGE_DAYS = 92;

/** The window of a custom range of Dubai days of at most 92 days, or null when the API would refuse it. */
export const customWindow = (from: string, to: string): { from: string; to: string } | null =>
  dubaiDaysWindow(from, to, MAX_RANGE_DAYS);
