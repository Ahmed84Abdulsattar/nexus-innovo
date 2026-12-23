import type { RawCell } from './raw-sheet.js';

/**
 * Dates of the store's list. Every date field is a calendar day in Asia/Dubai (CLAUDE.md rule 9: daily things
 * use Dubai days). A date is read, never guessed (03-data-sources, section 7.4):
 *
 *  1. a real date cell of a workbook: the day as written in the sheet;
 *  2. ISO text `YYYY-MM-DD`;
 *  3. ISO date and time, `YYYY-MM-DDTHH:mm[:ss[.fff]]` (a space may stand for the `T`). With `Z` or an offset
 *     it is an instant, and the day is the Dubai day of that instant. Without one it is the time as written in
 *     Dubai, so the day is the date part.
 *
 * Anything else (`22/12/2026`, a bare number, a day that does not exist) is a bad date.
 */

const dubaiDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dubai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

const isoDay = (year: number, month: number, day: number): string =>
  `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;

/** True for a day that exists in the calendar (no 30 February, leap years counted). */
function isRealDay(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const probe = new Date(Date.UTC(2000, month - 1, day));
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** The Dubai calendar day of an instant, as `YYYY-MM-DD`. */
export function dubaiDayOf(instant: Date): string {
  const parts = dubaiDay.formatToParts(instant);
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
}

export type DateCellResult = { ok: true; day: string | null } | { ok: false };

const BAD: DateCellResult = { ok: false };

/**
 * Reads one cell of a date column. An empty cell is `null` (the list gives no date). A date cell of a workbook
 * arrives as a `Date` whose UTC fields are the date and time as written in the sheet: a sheet has no time zone,
 * and the store writes Dubai days.
 */
export function readDateCell(cell: RawCell | undefined): DateCellResult {
  if (cell === undefined || cell === null) return { ok: true, day: null };

  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return BAD;
    const year = cell.getUTCFullYear();
    if (year < 1 || year > 9999) return BAD;
    return { ok: true, day: isoDay(year, cell.getUTCMonth() + 1, cell.getUTCDate()) };
  }

  if (typeof cell !== 'string') return BAD;
  const text = cell.trim();
  if (text === '') return { ok: true, day: null };

  const match = ISO.exec(text);
  if (!match) return BAD;
  const [, y, m, d, hh, mm, ss, zone] = match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  if (!isRealDay(year, month, day)) return BAD;
  if (hh === undefined) return { ok: true, day: isoDay(year, month, day) };

  const hour = Number(hh);
  const minute = Number(mm);
  const second = ss === undefined ? 0 : Number(ss);
  if (hour > 23 || minute > 59 || second > 59) return BAD;
  if (zone === undefined) return { ok: true, day: isoDay(year, month, day) };

  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetRest = Number(zone.slice(4, 6));
    if (offsetHours > 14 || offsetRest > 59) return BAD;
    offsetMinutes = (zone.startsWith('-') ? -1 : 1) * (offsetHours * 60 + offsetRest);
  }
  const instant = new Date(Date.UTC(2000, month - 1, day, hour, minute, second));
  instant.setUTCFullYear(year, month - 1, day);
  instant.setTime(instant.getTime() - offsetMinutes * 60_000);
  if (instant.getUTCFullYear() < 1 || instant.getUTCFullYear() > 9998) return BAD;
  return { ok: true, day: dubaiDayOf(instant) };
}
