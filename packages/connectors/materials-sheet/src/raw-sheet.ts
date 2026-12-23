/**
 * What a reader (`.xlsx` or `.csv`) hands to the validator: the cells that hold something, nothing worked out.
 */

/** One cell as read. A `Date` carries the date and time as written in the sheet in its UTC fields. */
export type RawCell = string | number | boolean | Date | null;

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
 * A cell of a text column as text. Text stays as written, a leading `=` included: nothing is ever evaluated.
 * A number is written the way a sheet shows it in the General format (15 significant digits), `TRUE` / `FALSE`
 * for a boolean, ISO for a date cell.
 */
export function cellText(cell: RawCell): string {
  if (cell === null) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE';
  if (typeof cell === 'number') {
    return Number.isFinite(cell) ? String(Number(cell.toPrecision(15))) : String(cell);
  }
  if (Number.isNaN(cell.getTime())) return '';
  const day = `${pad(cell.getUTCFullYear(), 4)}-${pad(cell.getUTCMonth() + 1, 2)}-${pad(cell.getUTCDate(), 2)}`;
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
