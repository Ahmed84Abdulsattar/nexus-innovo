import { parse } from 'csv-parse/sync';
import { CSV_MAX_RECORD_CHARS } from './limits.js';
import type { RawCell, RawRow, RawSheet } from './raw-sheet.js';

/**
 * Reads the list out of a `.csv` file. Only `parse.ts` calls this.
 *
 *  - **Encoding:** UTF-8, with or without a byte order mark. Bytes that are not UTF-8 (an "ANSI" or UTF-16
 *    export) are refused: the encoding is never guessed.
 *  - **Delimiter:** a comma unless the caller gives another one. It is never guessed either.
 *  - Every cell is text. Nothing is evaluated: `=1+1` is the four characters `=1+1`.
 *  - A row number is the record number, which is the row a spreadsheet shows when it opens the file (a quoted
 *    cell may hold line breaks; an empty line is an empty row).
 */

export const CSV_PROBLEMS = [
  /** The bytes are not UTF-8. */
  'bad_encoding',
  /** A NUL byte: a binary file with a `.csv` name. */
  'binary',
  /** A quote that is never closed, or a record too long to be a row. */
  'not_readable',
] as const;
export type CsvProblem = (typeof CSV_PROBLEMS)[number];

export type CsvRead = { ok: true; sheet: RawSheet } | { ok: false; problem: CsvProblem };

export function readCsv(bytes: Uint8Array, keepRows: number, delimiter: string): CsvRead {
  if (bytes.includes(0)) return { ok: false, problem: 'binary' };

  let text: string;
  try {
    // `fatal` refuses bytes that are not UTF-8. The decoder drops a leading byte order mark.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, problem: 'bad_encoding' };
  }

  const rows: RawRow[] = [];
  let truncated = false;
  let rowNumber = 0;
  try {
    parse(text, {
      delimiter,
      // Named, not detected: the library would take the first line end it meets as the only one, and a file
      // with mixed line ends would then keep line breaks inside cells.
      record_delimiter: ['\r\n', '\n', '\r'],
      // A row may be shorter or longer than the header row. The validator decides what that means.
      relax_column_count: true,
      // `12" pipe` in a cell that is not quoted is text, as a spreadsheet reads it.
      relax_quotes: true,
      skip_empty_lines: false,
      max_record_size: CSV_MAX_RECORD_CHARS,
      // Rows are taken here one by one and never collected by the library, so a file of empty lines or of
      // rows past the cap costs no memory.
      on_record: (record: string[]) => {
        rowNumber += 1;
        if (truncated) return undefined;
        const cells = new Map<number, RawCell>();
        record.forEach((value, index) => {
          if (value !== '') cells.set(index, value);
        });
        if (cells.size === 0) return undefined;
        if (rows.length >= keepRows) {
          truncated = true;
          return undefined;
        }
        rows.push({ row: rowNumber, cells });
        return undefined;
      },
    });
  } catch {
    return { ok: false, problem: 'not_readable' };
  }
  return { ok: true, sheet: { rows, truncated } };
}
