import ExcelJS from 'exceljs';
import type { RawCell, RawRow, RawSheet } from './raw-sheet.js';

/**
 * Reads the list out of an `.xlsx` workbook that the archive guard has already passed (`zip-guard.ts`). Only
 * `parse.ts` calls this.
 *
 *  - **Which sheet:** the first visible sheet, in tab order. A hidden or very hidden sheet is never read, so
 *    nothing an admin cannot see in the file can reach Nexus. Hidden rows and columns of the sheet that is read
 *    are read: a filter hides rows, and a list with a filter left on must not lose (and so retire) rows.
 *  - **Formulas** are never evaluated. A formula cell gives the value the workbook stored for it when it was
 *    last saved, the one the store saw. A formula with no stored value is an empty cell.
 *  - **Merged cells:** only the top-left cell of a merged range holds the value, as in the file. The other
 *    cells are empty; the value is not copied down.
 */

export type XlsxRead = { ok: true; sheet: RawSheet } | { ok: false };

function plainValue(value: unknown): RawCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) return value;
  if (typeof value !== 'object') return null;

  const record = value as Record<string, unknown>;
  // A formula: the stored result, never the formula.
  if ('formula' in record || 'sharedFormula' in record) return plainValue(record['result']);
  if (Array.isArray(record['richText'])) {
    return (record['richText'] as { text?: unknown }[])
      .map((run) => (typeof run.text === 'string' ? run.text : ''))
      .join('');
  }
  // A hyperlink cell: the text shown, not the address.
  if ('hyperlink' in record) return plainValue(record['text']);
  // An error value such as #N/A or #REF!: the word the sheet shows.
  if (typeof record['error'] === 'string') return record['error'];
  return null;
}

/**
 * Loads the workbook and returns the rows of the first visible sheet that hold something, at most `keepRows`.
 * `ok: false` means the library could not read the file.
 */
export async function readXlsx(bytes: Uint8Array, keepRows: number): Promise<XlsxRead> {
  const workbook = new ExcelJS.Workbook();
  try {
    // exceljs wants an ArrayBuffer of exactly the file.
    const copy = new Uint8Array(bytes).buffer;
    await workbook.xlsx.load(copy);
  } catch {
    return { ok: false };
  }

  const sheet = workbook.worksheets.find((candidate) => candidate.state === 'visible');
  const rows: RawRow[] = [];
  let truncated = false;
  if (!sheet) return { ok: true, sheet: { rows, truncated } };

  try {
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (truncated) return;
      const cells = new Map<number, RawCell>();
      row.eachCell({ includeEmpty: false }, (cell, columnNumber) => {
        if (cell.isMerged && cell.master !== cell) return;
        const value = plainValue(cell.value);
        if (value === null || value === '') return;
        cells.set(columnNumber - 1, value);
      });
      if (cells.size === 0) return;
      if (rows.length >= keepRows) {
        truncated = true;
        return;
      }
      rows.push({ row: rowNumber, cells });
    });
  } catch {
    return { ok: false };
  }
  return { ok: true, sheet: { rows, truncated } };
}
