import type { MaterialRowError } from '@nexus/shared';
import type { MaterialsColumnMapProblem } from './column-map.js';

/** The two file formats an admin may upload. */
export const MATERIALS_SHEET_FORMATS = ['xlsx', 'csv'] as const;
export type MaterialsSheetFormat = (typeof MATERIALS_SHEET_FORMATS)[number];

/**
 * One row of the list, read and checked. Text is as the store wrote it: not trimmed, not re-cased, and a status
 * is the store's own word. A field the list does not give is `null`, never a default. A date is a Dubai
 * calendar day, `YYYY-MM-DD`.
 */
export interface MaterialSheetRow {
  /** The row number in the file, as a spreadsheet shows it. */
  row: number;
  /** The serial number, trimmed: the identity of the row inside a project (`external_id`). */
  externalId: string;
  serialNo: string;
  package: string;
  status: string;
  description: string | null;
  supplier: string | null;
  lpoNumber: string | null;
  orderDate: string | null;
  requiredOnSiteDate: string | null;
  expectedDeliveryDate: string | null;
  sourceUpdatedAt: string | null;
  remarks: string | null;
}

/**
 * Why a file is refused before its rows are looked at. Fixed words, never file content. The API maps them to
 * its own answers (413 for `too_large`, 415 `materials_file_type` for the rest of the file reasons).
 */
export const MATERIALS_FILE_REFUSALS = [
  /** More bytes than `maxFileBytes`. */
  'too_large',
  /** Not `.xlsx` or `.csv` by name (so `.xlsm`, `.xls`, `.xlsb`), or the bytes are not what the name says. */
  'unsupported_type',
  /** A workbook with macros, whatever its name. */
  'macros',
  /** Damaged, encrypted, or built in a way the guard does not accept (zip64, a DOCTYPE, an open quote). */
  'not_readable',
  /** A workbook with too many archive entries, or too large once unpacked: a zip bomb, or close to one. */
  'unpacked_too_large',
  /** A workbook with far more cells, shared strings or merged cells than the row limit and the map allow. */
  'too_many_cells',
  /** A `.csv` file that is not UTF-8. */
  'bad_encoding',
  /** A control or invisible character in a cell of a mapped column (see `validate.ts` for the exact rule). */
  'control_characters',
  /** A cell of a mapped text column that holds an error value (`#N/A`) or a value that cannot be read. */
  'unreadable_cell',
  /** The column map itself cannot be used. `columnMapProblems` says why. */
  'column_map_invalid',
] as const;
export type MaterialsFileRefusal = (typeof MATERIALS_FILE_REFUSALS)[number];

/** Every row is good. Only this outcome carries rows, so a file can never be half applied. */
export interface MaterialsSheetParsed {
  outcome: 'parsed';
  format: MaterialsSheetFormat;
  /** The row number of the header row. */
  headerRow: number;
  rows: MaterialSheetRow[];
  /** The columns of the file that the map says to ignore, as the map names them. They were not read. */
  ignoredColumns: string[];
}

/** One or more rows or columns are bad. Every error is listed: header problems first (row 0), then by row. */
export interface MaterialsSheetRejected {
  outcome: 'rejected';
  format: MaterialsSheetFormat;
  rowErrors: MaterialRowError[];
}

/** The file was not read as a list at all. */
export interface MaterialsSheetRefused {
  outcome: 'refused';
  reason: MaterialsFileRefusal;
  /** For `control_characters` and `unreadable_cell`: the first such cell. `column` is the map's column name. */
  at?: { row: number; column: string };
  /** For `column_map_invalid`. */
  columnMapProblems?: MaterialsColumnMapProblem[];
}

export type MaterialsSheetResult =
  MaterialsSheetParsed | MaterialsSheetRejected | MaterialsSheetRefused;
