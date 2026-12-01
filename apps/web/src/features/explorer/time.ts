/**
 * Time helpers of the explorer. Times are stored and sent in UTC and shown in Asia/Dubai
 * (CLAUDE.md hard rule 9). The custom range is typed as Dubai wall-clock time.
 */
export const DUBAI = 'Asia/Dubai';

const parts = new Intl.DateTimeFormat('en-US', {
  timeZone: DUBAI,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function dubaiFields(ms: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of parts.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

/** Dubai's offset from UTC at `ms`, in milliseconds (from the time zone data, not a constant). */
export function dubaiOffsetMs(ms: number): number {
  const f = dubaiFields(ms);
  const asUtc = Date.UTC(f.year!, f.month! - 1, f.day!, f.hour!, f.minute!, f.second!);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** `2026-11-30T08:00` typed as Dubai time to UTC milliseconds; null when it is not such a value. */
export function dubaiLocalToUtcMs(local: string): number | null {
  const m = LOCAL_RE.exec(local);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number) as [number, number, number, number, number, number];
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return wall - dubaiOffsetMs(wall);
}

/** UTC milliseconds as a Dubai `YYYY-MM-DDTHH:mm` (the value of a datetime-local input). */
export function utcMsToDubaiLocal(ms: number): string {
  const f = dubaiFields(ms);
  const pad = (n: number | undefined) => String(n ?? 0).padStart(2, '0');
  return `${f.year}-${pad(f.month)}-${pad(f.day)}T${pad(f.hour)}:${pad(f.minute)}`;
}

const dateTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: DUBAI,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const dayOnly = new Intl.DateTimeFormat('en-GB', {
  timeZone: DUBAI,
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI });
const timeOnly = new Intl.DateTimeFormat('en-GB', {
  timeZone: DUBAI,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function valid(iso: string | number | null | undefined): Date | null {
  if (iso === null || iso === undefined) return null;
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? null : when;
}

/** "30 Nov 2026, 14:05" in Dubai time; null for a missing or invalid time. */
export function formatDubaiDateTime(iso: string | number | null | undefined): string | null {
  const when = valid(iso);
  return when ? dateTime.format(when) : null;
}

/** "30 Nov 2026" (a daily bucket starts at Dubai midnight). */
export function formatDubaiDay(iso: string | number | null | undefined): string | null {
  const when = valid(iso);
  return when ? dayOnly.format(when) : null;
}

/** "14:05" for today, else "30 Nov 2026, 14:05" (Dubai time). */
export function formatDubaiShort(iso: string | number | null | undefined): string | null {
  const when = valid(iso);
  if (!when) return null;
  return dayKey.format(when) === dayKey.format(new Date())
    ? timeOnly.format(when)
    : dateTime.format(when);
}

/** Today's Dubai date, `2026-11-30` (for a file name). */
export function dubaiDateKey(ms: number = Date.now()): string {
  return dayKey.format(new Date(ms));
}
