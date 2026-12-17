/**
 * How a number DATOMS reported is turned into text (docs/11 rule 5, CLAUDE.md hard rule 1). One place,
 * used by every screen that shows reported values.
 * - At most 2 decimals, never padded: 250.5 stays "250.5", 12.345 is "12.35".
 * - A value that is not zero never reads as zero: when 2 decimals would round it to 0 (or "-0"), it is
 *   shown with 2 significant digits instead, so 0.004 is "0.004" and -0.004 is "-0.004".
 * - A reported 0 is "0", never "-0".
 * - From 1e15 up (where every digit is no longer meaningful on a screen) the text is scientific, for
 *   example "1E21", and `exactReportedNumber` gives the full value for a title and screen readers.
 */
const LOCALE = 'en-AE';
const upToTwoDecimals = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 2 });
const twoSignificant = new Intl.NumberFormat(LOCALE, { maximumSignificantDigits: 2 });
const scientific = new Intl.NumberFormat(LOCALE, {
  notation: 'scientific',
  maximumFractionDigits: 2,
});
const exact = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 20 });

/** From this magnitude up a number is shown in scientific form, with the exact value alongside. */
export const LARGE_NUMBER = 1e15;

const isLarge = (value: number) => Number.isFinite(value) && Math.abs(value) >= LARGE_NUMBER;

/** A reported number as text, by the rules above. */
export function formatReportedNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (value === 0) return '0'; // also -0
  if (isLarge(value)) return scientific.format(value);
  const text = upToTwoDecimals.format(value);
  return /^-?0$/.test(text) ? twoSignificant.format(value) : text;
}

/** The full value of a number shown in scientific form; `undefined` when the shown text is enough. */
export function exactReportedNumber(value: number): string | undefined {
  return isLarge(value) ? exact.format(value) : undefined;
}

/** A reported value as text: numbers by the rules above, text and booleans exactly as sent. */
export function formatReported(value: string | number | boolean): string {
  return typeof value === 'number' ? formatReportedNumber(value) : String(value);
}

// ---- Display hints (Q84, Ahmed 2026-12-04) ----
// `displayFormat` comes with a parameter from the API (`telemetry.parameter.display_format`: data, never
// a key list here). It changes only how a value READS; the value itself, the CSV and the chart data stay
// as reported.
//
// The one rule: a hint turns a POSITIVE finite number into readable text. Every other value (0, a
// negative number, text, true / false, a time after the year 9999) is shown exactly as without a
// hint: the number by the rules above, with the API's unit. So a reported 0 always reads "0" (a 0 time
// never becomes 1970-01-01, a 0 duration never becomes "0 min"), and nothing is guessed.
// - `unix_seconds`: an Asia/Dubai date-time, "09 Oct 2025, 12:53:20".
// - `duration_seconds`: under 1 minute in seconds ("45 s", "0.5 s"); from 1 minute whole hours and
//   minutes, rounded down to the minute ("25 min", "3 h 25 min", "1 h 0 min").
// The readable text carries its own unit, so the API's unit (for example "Sec") is not added after it;
// the reported value with its unit stays in a title (`components/data/ReportedValue`).

/** The display hints the API can send (`displayFormat`); null or absent = show the value as reported. */
export type DisplayFormat = 'unix_seconds' | 'duration_seconds';
/**
 * How a chart series reads: its display hint, or `unix_number` for a `unix_seconds` series that holds a value after
 * the year 9999 (Q320, `seriesFormat` in `lib/bucket-line`): plain numbers with the API's unit. The API never sends it.
 */
export type SeriesFormat = DisplayFormat | 'unix_number';
type Hint = SeriesFormat | null | undefined;

/**
 * The last Unix time in seconds that reads as a date-time: 9999-12-31T23:59:59Z (Q320). A larger number, for example
 * one in milliseconds, is shown as reported. Nexus never divides it: that would be a guess.
 */
export const MAX_UNIX_SECONDS = 253_402_300_799;

const dubaiDateTime = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: 'Asia/Dubai',
});
const dubaiDateMinute = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Dubai',
});
const wholeNumber = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });

/** True when the hint changes this value (a positive finite number in range). */
function hinted(value: unknown, format: Hint): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return false;
  if (format === 'unix_seconds') return value <= MAX_UNIX_SECONDS;
  if (format === 'duration_seconds') return value < LARGE_NUMBER;
  return false;
}

/** Seconds as hours and minutes by the rule above: "45 s", "25 min", "3 h 25 min". */
function durationText(seconds: number): string {
  if (seconds < 60) return `${formatReportedNumber(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes % 60} min` : `${wholeNumber.format(hours)} h ${minutes % 60} min`;
}

/**
 * The readable text of a value with a display hint, or `null` when the value is shown as reported
 * (no hint, or a value the hint does not change: 0, negative, text, out of range).
 */
export function formatByHint(value: unknown, format: Hint): string | null {
  if (!hinted(value, format)) return null;
  return format === 'unix_seconds'
    ? dubaiDateTime.format(new Date(value * 1000))
    : durationText(value);
}

/** The ISO instant of a `unix_seconds` value that the hint shows as a date-time, else `null`. */
export function hintInstant(value: unknown, format: Hint): string | null {
  return format === 'unix_seconds' && hinted(value, format)
    ? new Date(value * 1000).toISOString()
    : null;
}

/**
 * The unit to print next to a series, a column or an axis of values with this hint: none when the
 * hint gives the values their own (a date-time, "h min"), so "Sec" is never shown twice.
 */
export function unitForHint(unit: string | null | undefined, format: Hint): string | null {
  return format && format !== 'unix_number' ? null : (unit ?? null);
}

/** A number in a chart tooltip or table: the readable text when the hint applies, else the number. */
export function formatHintedNumber(value: number, format: Hint): string {
  return formatByHint(value, format) ?? formatReportedNumber(value);
}

/**
 * A y-axis tick of a hinted series. The axis stays numeric (seconds); only its labels read as time. A
 * date-time tick on a whole minute drops the ":00" seconds; a duration tick that is not a whole minute
 * keeps its seconds ("1 h 23 min 20 s"), so a tick label never names a time it is not.
 */
export function hintAxisLabel(value: number, format: Hint): string {
  if (!hinted(value, format)) return formatReportedNumber(value);
  if (format === 'unix_seconds') {
    const when = new Date(value * 1000);
    return value % 60 === 0 ? dubaiDateMinute.format(when) : dubaiDateTime.format(when);
  }
  const rest = value % 60;
  return value >= 60 && rest !== 0
    ? `${durationText(value)} ${formatReportedNumber(rest)} s`
    : durationText(value);
}

/** Tick steps (seconds) of a hinted axis: whole minutes, hours and days, so the labels read cleanly. */
const HINT_STEPS = [
  1, 5, 10, 15, 30, 60, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400, 172_800,
  604_800, 2_592_000, 31_536_000,
];
const YEAR = 31_536_000;

/** Dubai is UTC+4 all year (no daylight saving), so a Dubai day starts at 20:00 UTC. */
const DUBAI_OFFSET_SECONDS = 4 * 3600;

/**
 * The y-axis scale of a hinted series whose drawn values run from `low` to `high` (seconds): a tick
 * step from whole minutes, hours, days or years (about five ticks), and a min and max on that step, so
 * every tick lands on a whole minute or hour (day steps of a date-time on Dubai midnight). `null` for a
 * plain axis or no data: ECharts then picks its own ticks. The axis stays numeric; nothing is moved.
 */
export function hintAxisScale(
  low: number,
  high: number,
  format: Hint,
): { interval: number; min: number; max: number } | null {
  if (!format || format === 'unix_number') return null;
  if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) return null;
  const target = Math.max(high - low, 60) / 5;
  const interval = HINT_STEPS.find((step) => step >= target) ?? Math.ceil(target / YEAR) * YEAR;
  const offset =
    format === 'unix_seconds' && interval >= 86_400 && interval <= 604_800
      ? DUBAI_OFFSET_SECONDS
      : 0;
  let min = Math.floor((low + offset) / interval) * interval - offset;
  if (low >= 0 && min < 0) min = 0;
  let max = Math.ceil((high + offset) / interval) * interval - offset;
  if (max <= min) max = min + interval;
  return { interval, min, max };
}
