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
