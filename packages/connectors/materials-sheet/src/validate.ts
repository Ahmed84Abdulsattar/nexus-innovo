import {
  CONTROL_CHARACTERS,
  MATERIAL_COLUMN_NAME_MAX,
  MATERIAL_REQUIRED_COLUMN_FIELDS,
  type MaterialColumnField,
  type MaterialRowError,
} from '@nexus/shared';
import {
  isMaterialDateField,
  mappedColumns,
  normaliseColumnName,
  type MaterialsSheetColumnMap,
} from './column-map.js';
import { readDateCell } from './dates.js';
import {
  HEADER_SEARCH_ROWS,
  MATERIAL_FIELD_MAX_CHARS,
  type MaterialsSheetLimits,
} from './limits.js';
import {
  cellText,
  columnLetters,
  isBlank,
  type RawCell,
  type RawRow,
  type RawSheet,
} from './raw-sheet.js';
import type { MaterialSheetRow } from './types.js';

/**
 * Turns the cells of a sheet into checked rows, through the column map. The whole sheet is checked and every
 * problem is listed; the caller gets rows only when there is none.
 *
 * **The header row** is the row, among the first HEADER_SEARCH_ROWS rows that hold anything, that names the
 * most mapped columns (the first such row on a tie). So a title block above the list is skipped. If no row
 * names a mapped column, the first row is taken as the header and every mapped column is reported missing.
 *
 * **Columns:** every mapped column must be in the header row (`missing_column`). A column that is neither
 * mapped nor ignored is `unknown_column`, and so are a second column with the name of a mapped one and cells
 * under an empty header (reported as `[F]`, the column letter). Header problems carry row 0.
 *
 * **Rows:** a row with no cell at all is skipped, wherever it is. Any other row under the header is data.
 *
 * **Text that cannot be stored** has no row error code in the contract yet (Q414: `bad_text` comes with the
 * API task), so the first such cell refuses the file, with its row and column:
 *  - `control_characters`: a tab or a line break is allowed in every text field but the serial number and
 *    the status (the two that are matched exactly); any other control character is allowed nowhere (NUL
 *    would also fail in PostgreSQL). The serial number and the status also refuse what cannot be seen: C1
 *    controls, bidi controls, the line and paragraph separators and zero-width characters, so two values that
 *    look the same are the same.
 *  - `unreadable_cell`: an error value such as `#N/A`, or a date cell that is not a date, in a text column.
 *    (In a date column both are `bad_date`.)
 *
 * **Lengths** are counted in UTF-16 units, as zod counts them in the API answer.
 */

export type SheetValidation =
  | { kind: 'parsed'; headerRow: number; rows: MaterialSheetRow[]; ignoredColumns: string[] }
  | { kind: 'rejected'; rowErrors: MaterialRowError[] }
  | {
      kind: 'bad_text';
      reason: 'control_characters' | 'unreadable_cell';
      at: { row: number; column: string };
    };

const SINGLE_LINE_FIELDS: readonly MaterialColumnField[] = ['serialNo', 'status'];
const LINE_CHARACTERS = /[\t\n\r]/g;
// eslint-disable-next-line no-control-regex
const ALL_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;

/** A header cell as it is named in an error: one line, no control characters, at most the contract's length. */
function headerLabel(text: string): string {
  const oneLine = text.replace(ALL_CONTROL_CHARACTERS, ' ').replace(/\s+/gu, ' ').trim();
  return Array.from(oneLine).slice(0, MATERIAL_COLUMN_NAME_MAX).join('');
}

/** C1 controls, bidi controls, line and paragraph separators, zero-width characters. */
const INVISIBLE_CHARACTERS =
  /[\u0080-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/;

function hasForbiddenCharacter(field: MaterialColumnField, text: string): boolean {
  if (SINGLE_LINE_FIELDS.includes(field)) {
    return CONTROL_CHARACTERS.test(text) || INVISIBLE_CHARACTERS.test(text);
  }
  return CONTROL_CHARACTERS.test(text.replace(LINE_CHARACTERS, ''));
}

/** A cell as text for a header: an error value or an unreadable cell names no column. */
const headerText = (cell: RawCell): string => cellText(cell) ?? '';

function pickHeaderRow(rows: RawRow[], mapped: Map<string, MaterialColumnField>): number {
  let best = 0;
  let bestMatches = 0;
  const upTo = Math.min(rows.length, HEADER_SEARCH_ROWS);
  for (let index = 0; index < upTo; index += 1) {
    const found = new Set<MaterialColumnField>();
    for (const cell of rows[index]?.cells.values() ?? []) {
      const field = mapped.get(normaliseColumnName(headerText(cell)));
      if (field) found.add(field);
    }
    if (found.size > bestMatches) {
      best = index;
      bestMatches = found.size;
    }
  }
  return best;
}

const emptyRow = (row: number, externalId: string): MaterialSheetRow => ({
  row,
  externalId,
  serialNo: '',
  package: '',
  status: '',
  description: null,
  supplier: null,
  lpoNumber: null,
  orderDate: null,
  requiredOnSiteDate: null,
  expectedDeliveryDate: null,
  sourceUpdatedAt: null,
  remarks: null,
});

export function validateSheet(
  sheet: RawSheet,
  map: MaterialsSheetColumnMap,
  limits: Pick<MaterialsSheetLimits, 'maxRows' | 'maxCellChars'>,
): SheetValidation {
  // A row of nothing but white space holds nothing.
  const filled = sheet.rows.filter((row) => [...row.cells.values()].some((cell) => !isBlank(cell)));
  if (filled.length === 0) {
    return { kind: 'rejected', rowErrors: [{ row: 0, column: '', code: 'empty_file' }] };
  }

  const columns = mappedColumns(map);
  const columnOf = new Map(columns.map(({ field, column }) => [field, column]));
  const mappedByName = new Map(
    columns.map(({ field, column }) => [normaliseColumnName(column), field]),
  );
  const ignoredByName = new Map(
    (map.ignoredColumns ?? []).map((column) => [normaliseColumnName(column), column]),
  );

  const headerIndex = pickHeaderRow(filled, mappedByName);
  const header = filled[headerIndex] as RawRow;
  const headerErrors: MaterialRowError[] = [];

  // ---- Columns ----
  const indexOfField = new Map<MaterialColumnField, number>();
  const namedColumns = new Set<number>();
  const ignoredFound = new Set<string>();
  for (const [index, cell] of [...header.cells.entries()].sort((a, b) => a[0] - b[0])) {
    const text = headerText(cell);
    const name = normaliseColumnName(text);
    if (name === '') continue;
    namedColumns.add(index);
    const field = mappedByName.get(name);
    if (field && !indexOfField.has(field)) {
      indexOfField.set(field, index);
    } else if (field) {
      // The same mapped name twice: which column holds the field cannot be known.
      headerErrors.push({ row: 0, column: headerLabel(text), code: 'unknown_column' });
    } else if (ignoredByName.has(name)) {
      ignoredFound.add(ignoredByName.get(name) as string);
    } else {
      headerErrors.push({ row: 0, column: headerLabel(text), code: 'unknown_column' });
    }
  }
  for (const { field, column } of columns) {
    if (!indexOfField.has(field)) headerErrors.push({ row: 0, column, code: 'missing_column' });
  }

  // ---- Rows ----
  const dataRows = filled.slice(headerIndex + 1);
  const tooMany = sheet.truncated || dataRows.length > limits.maxRows;
  if (tooMany) headerErrors.push({ row: 0, column: '', code: 'too_many_rows' });
  if (dataRows.length === 0) headerErrors.push({ row: 0, column: '', code: 'empty_file' });

  const rowErrors: MaterialRowError[] = [];
  const rows: MaterialSheetRow[] = [];
  const firstRowOfSerial = new Map<string, number>();
  const unnamedColumns = new Set<number>();

  for (const raw of dataRows.slice(0, limits.maxRows)) {
    for (const [index, cell] of raw.cells) {
      if (!namedColumns.has(index) && !isBlank(cell)) unnamedColumns.add(index);
    }

    const row = emptyRow(raw.row, '');
    for (const { field, column } of columns) {
      const index = indexOfField.get(field);
      if (index === undefined) continue;
      const cell = raw.cells.get(index);

      if (isMaterialDateField(field)) {
        const read = readDateCell(cell);
        if (read.ok) row[field as 'orderDate'] = read.day;
        else rowErrors.push({ row: raw.row, column, code: 'bad_date' });
        continue;
      }

      const required = (MATERIAL_REQUIRED_COLUMN_FIELDS as readonly string[]).includes(field);
      if (isBlank(cell)) {
        if (required) rowErrors.push({ row: raw.row, column, code: 'required' });
        continue;
      }
      const text = cellText(cell as RawCell);
      if (text === null) {
        return { kind: 'bad_text', reason: 'unreadable_cell', at: { row: raw.row, column } };
      }
      // Whatever a cell holds, text that comes out empty is no value: `required` must see it.
      if (text.trim() === '') {
        if (required) rowErrors.push({ row: raw.row, column, code: 'required' });
        continue;
      }
      if (hasForbiddenCharacter(field, text)) {
        return { kind: 'bad_text', reason: 'control_characters', at: { row: raw.row, column } };
      }
      const max = Math.min(limits.maxCellChars, MATERIAL_FIELD_MAX_CHARS[field] ?? Infinity);
      if (text.length > max) {
        rowErrors.push({ row: raw.row, column, code: 'too_long' });
        continue;
      }
      row[field as 'serialNo'] = text;
    }

    if (row.serialNo !== '') {
      row.externalId = row.serialNo.trim();
      const first = firstRowOfSerial.get(row.externalId);
      if (first === undefined) firstRowOfSerial.set(row.externalId, raw.row);
      else {
        rowErrors.push({
          row: raw.row,
          column: columnOf.get('serialNo') ?? '',
          code: 'duplicate_serial',
        });
      }
    }
    rows.push(row);
  }

  for (const index of [...unnamedColumns].sort((a, b) => a - b)) {
    headerErrors.push({ row: 0, column: `[${columnLetters(index)}]`, code: 'unknown_column' });
  }

  const all = [...headerErrors, ...rowErrors];
  if (all.length > 0) return { kind: 'rejected', rowErrors: all };
  return {
    kind: 'parsed',
    headerRow: header.row,
    rows,
    ignoredColumns: (map.ignoredColumns ?? []).filter((column) => ignoredFound.has(column)),
  };
}
