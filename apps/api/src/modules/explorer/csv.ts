/**
 * CSV writing for the explorer export (R-50). Pure functions, so the escaping is unit-tested.
 *
 * Formula injection: a text cell that starts with `=`, `+`, `-` or `@` (or a tab / carriage return, which
 * spreadsheets also treat as a start of a formula) gets a leading `'` so Excel and Sheets show it as text.
 * Only text cells are guarded: the numeric columns are written by this code from stored numbers
 * (`-5.2` is a number, not a formula) and never hold caller-controlled text.
 */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * The UTF-8 byte order mark (the bytes EF BB BF), the first thing in the file. Without it Excel reads a CSV in the
 * computer's own code page and shows a non-ASCII asset name wrongly. It belongs to no cell and comes once only.
 */
export const CSV_BOM = '\uFEFF';

/** A text cell, guarded against formula injection, quoted when it holds a comma, quote or line break. */
export function csvText(value: string | null): string {
  if (value === null) return '';
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  // Always quoted, so a `;`-separator locale does not split a cell that holds a `;`.
  return `"${safe.replace(/"/g, '""')}"`;
}

/** A numeric cell: empty for null (never 0), otherwise the number as stored. */
export function csvNumber(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '' : String(value);
}

export function csvRow(cells: readonly string[]): string {
  return `${cells.join(',')}\r\n`;
}

const dubaiFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Dubai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** `2026-11-30 14:05:00` in Asia/Dubai (the local time beside the UTC column). */
export function dubaiLocal(iso: string): string {
  return dubaiFormat.format(new Date(iso));
}
