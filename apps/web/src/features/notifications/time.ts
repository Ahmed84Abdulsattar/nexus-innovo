/**
 * Time on the Notifications screens. Events are stored in UTC and shown in Asia/Dubai (CLAUDE.md
 * rule 9). Dubai is UTC+4 all year (no daylight saving), so a Dubai day starts at 20:00 UTC the day
 * before; the custom range is a span of whole Dubai days.
 */
const DUBAI = 'Asia/Dubai';
const DUBAI_OFFSET_MS = 4 * 3_600_000;
const DAY_MS = 86_400_000;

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

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The UTC instant a Dubai day starts, or null for a malformed or impossible date. */
export function dubaiDayStart(day: string): number | null {
  const match = DATE.exec(day);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const utc = Date.UTC(y, m - 1, d);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d)
    return null;
  return utc - DUBAI_OFFSET_MS;
}

const dayLabel = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: DUBAI,
});

/**
 * "09 Sep 2026" for the Dubai day "2026-09-09", in the style of the event times; null for a malformed or impossible
 * date. (Newer ICU versions write September as "Sept".)
 */
export function formatDubaiDay(day: string): string | null {
  const start = dubaiDayStart(day);
  return start === null ? null : dayLabel.format(start);
}

/** Today's date in Dubai, "2026-12-04". */
export function dubaiToday(now: number = Date.now()): string {
  return dayKey.format(now);
}

/** The most days one request may span (the API's limit, D21-04a). */
export const MAX_RANGE_DAYS = 92;
const FIRST = Date.parse('2000-01-01T00:00:00Z');
const LAST = Date.parse('2100-12-31T00:00:00Z');

/**
 * The window of a custom range of Dubai days, from the start of `from` to the end of `to`, or null
 * when either date is malformed, `to` is before `from`, the span is over 92 days or it lies outside
 * 2000 to 2100 (the API's bounds).
 */
export function customWindow(from: string, to: string): { from: string; to: string } | null {
  const start = dubaiDayStart(from);
  const lastDay = dubaiDayStart(to);
  if (start === null || lastDay === null) return null;
  const end = lastDay + DAY_MS;
  if (end <= start || end - start > MAX_RANGE_DAYS * DAY_MS) return null;
  if (start < FIRST || end > LAST) return null;
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
}
