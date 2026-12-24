/**
 * What a reader (`.xlsx` or `.csv`) hands to the validator: the cells that hold something, nothing worked out.
 */

/** A cell that holds an error value (`#N/A`, `#REF!`) or a value that cannot be read as anything. */
export interface CellError {
  error: string;
}

/** One cell as read. A `Date` carries the date and time as written in the sheet in its UTC fields. */
export type RawCell = string | number | boolean | Date | CellError | null;

export const isCellError = (cell: RawCell | undefined): cell is CellError =>
  typeof cell === 'object' && cell !== null && !(cell instanceof Date);

/** One sheet row that holds at least one cell. */
export interface RawRow {
  /** The row number as a spreadsheet shows it, from 1. */
  row: number;
  /** Column index from 0 to the cell. Empty cells are not kept. */
  cells: Map<number, RawCell>;
}

export interface RawSheet {
  /** The rows that hold something, in sheet order, at most the number of rows the reader was asked to keep. */
  rows: RawRow[];
  /** True when the sheet holds more such rows than were kept. */
  truncated: boolean;
}

/** True for a cell that holds nothing a person would see: no value, or only white space. */
export function isBlank(cell: RawCell | undefined): boolean {
  if (cell === undefined || cell === null) return true;
  return typeof cell === 'string' && cell.trim() === '';
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/**
 * A cell of a text column as text, or null when it cannot be shown as text: an error value, a date that does
 * not exist, or a date with a year outside 0001 to 9999. Text stays as written, a leading `=` included:
 * nothing is ever evaluated. A number is written the way a sheet shows it in the General format (15
 * significant digits), `TRUE` / `FALSE` for a boolean, ISO for a date cell.
 */
export function cellText(cell: RawCell): string | null {
  if (cell === null) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE';
  if (typeof cell === 'number') {
    return Number.isFinite(cell) ? String(Number(cell.toPrecision(15))) : null;
  }
  if (!(cell instanceof Date) || Number.isNaN(cell.getTime())) return null;
  const year = cell.getUTCFullYear();
  if (year < 1 || year > 9999) return null;
  const day = `${pad(year, 4)}-${pad(cell.getUTCMonth() + 1, 2)}-${pad(cell.getUTCDate(), 2)}`;
  const hasTime =
    cell.getUTCHours() + cell.getUTCMinutes() + cell.getUTCSeconds() + cell.getUTCMilliseconds() >
    0;
  if (!hasTime) return day;
  return `${day}T${pad(cell.getUTCHours(), 2)}:${pad(cell.getUTCMinutes(), 2)}:${pad(cell.getUTCSeconds(), 2)}`;
}

/** `A`, `B`, … `Z`, `AA`, … for a column index from 0. */
export function columnLetters(index: number): string {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}
