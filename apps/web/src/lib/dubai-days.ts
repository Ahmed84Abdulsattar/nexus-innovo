/**
 * Whole days in Asia/Dubai (CLAUDE.md rule 9), for the date filters. Dubai is UTC+4 all year (no daylight saving), so
 * a Dubai day starts at 20:00 UTC the day before.
 */
const DUBAI = 'Asia/Dubai';
const DUBAI_OFFSET_MS = 4 * 3_600_000;
export const DAY_MS = 86_400_000;

const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI });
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

const FIRST = Date.parse('2000-01-01T00:00:00Z');
const LAST = Date.parse('2100-12-31T00:00:00Z');

/**
 * The window of a range of Dubai days, from the start of `from` to the end of `to`, or null when either date is
 * malformed, `to` is before `from`, the span is over `maxDays` days or it lies outside 2000 to 2100 (the API's
 * bounds).
 */
export function dubaiDaysWindow(
  from: string,
  to: string,
  maxDays: number,
): { from: string; to: string } | null {
  const start = dubaiDayStart(from);
  const lastDay = dubaiDayStart(to);
  if (start === null || lastDay === null) return null;
  const end = lastDay + DAY_MS;
  if (end <= start || end - start > maxDays * DAY_MS) return null;
  if (start < FIRST || end > LAST) return null;
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
}
