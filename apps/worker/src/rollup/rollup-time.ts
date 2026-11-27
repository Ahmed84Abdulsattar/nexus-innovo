/**
 * Pure time rules of the rollup job (ADR 0007, hard rule 9). No database, no clock: epoch milliseconds in,
 * epoch milliseconds out. Hours are UTC hours; days are LOCAL days of Asia/Dubai, stored as the UTC instant
 * of local midnight (midnight Dubai = 20:00 UTC the day before).
 */
export const ROLLUP_TIME_ZONE = 'Asia/Dubai';
export const FIVE_MIN_MS = 5 * 60_000;
export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;

export const floorTo = (ms: number, width: number): number => Math.floor(ms / width) * width;
export const ceilTo = (ms: number, width: number): number => Math.ceil(ms / width) * width;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Offset of `tz` from UTC at the instant `atMs` (milliseconds; Dubai: always +4 h). */
export function zoneOffsetMs(tz: string, atMs: number): number {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(atMs)).map((x) => [x.type, x.value]));
  const local = Date.UTC(
    Number(p['year']),
    Number(p['month']) - 1,
    Number(p['day']),
    Number(p['hour']),
    Number(p['minute']),
    Number(p['second']),
  );
  return local - Math.floor(atMs / 1000) * 1000;
}

/** The UTC instant of local midnight of the day that contains `ms`. */
export function dayStartMs(ms: number, tz: string = ROLLUP_TIME_ZONE): number {
  const offset = zoneOffsetMs(tz, ms);
  const localMidnight = floorTo(ms + offset, DAY_MS);
  return localMidnight - zoneOffsetMs(tz, localMidnight - offset);
}

/** The start of the local day after the one that starts at `dayStart`. */
export function nextDayStartMs(dayStart: number, tz: string = ROLLUP_TIME_ZONE): number {
  return dayStartMs(dayStart + 36 * HOUR_MS, tz);
}

/** First local day start at or after `ms`. */
export function ceilDayMs(ms: number, tz: string = ROLLUP_TIME_ZONE): number {
  const d = dayStartMs(ms, tz);
  return d >= ms ? d : nextDayStartMs(d, tz);
}
