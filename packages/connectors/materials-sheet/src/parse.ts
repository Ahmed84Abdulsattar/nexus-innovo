import type { MaterialRowError } from '@nexus/shared';
import {
  checkMaterialsColumnMap,
  mappedColumns,
  type MaterialsSheetColumnMap,
} from './column-map.js';
import {
  EXTRA_COLUMNS_ALLOWED,
  HEADER_SEARCH_ROWS,
  PHYSICAL_ROWS_FACTOR,
  resolveLimits,
  type MaterialsSheetLimits,
} from './limits.js';
import { readCsv } from './read-csv.js';
import { readXlsx } from './read-xlsx.js';
import type { RawSheet } from './raw-sheet.js';
import type {
  MaterialsFileRefusal,
  MaterialsSheetFormat,
  MaterialsSheetRefused,
  MaterialsSheetResult,
} from './types.js';
import { validateSheet } from './validate.js';
import { inspectXlsxArchive, looksLikeZip, type ArchiveProblem } from './zip-guard.js';

export interface ParseMaterialsSheetInput {
  /** The uploaded file, whole. It is only read. */
  bytes: Uint8Array;
  /** The name the file was uploaded with. Only its extension is used. */
  fileName: string;
  /** The column map of the source (the setting `materials.column_map.<source>`). */
  columnMap: MaterialsSheetColumnMap;
  /** The deploy settings. Anything left out takes DEFAULT_MATERIALS_SHEET_LIMITS. */
  limits?: Partial<MaterialsSheetLimits>;
  /** The delimiter of a `.csv` file: one character. A comma when left out. It is never guessed. */
  csvDelimiter?: string;
}

const refused = (reason: MaterialsFileRefusal): MaterialsSheetRefused => ({
  outcome: 'refused',
  reason,
});

const rejected = (
  format: MaterialsSheetFormat,
  rowErrors: MaterialRowError[],
): MaterialsSheetResult => ({
  outcome: 'rejected',
  format,
  rowErrors,
});

/** `.xlsx` and `.csv` only. `.xlsm`, `.xltm`, `.xlsb` and `.xls` are not accepted, whatever they hold. */
export function materialsSheetFormatOf(fileName: string): MaterialsSheetFormat | null {
  const name = fileName.trim().toLowerCase();
  if (name.endsWith('.xlsx')) return 'xlsx';
  if (name.endsWith('.csv')) return 'csv';
  return null;
}

const ARCHIVE_REFUSAL: Record<Exclude<ArchiveProblem, 'too_many_rows'>, MaterialsFileRefusal> = {
  not_readable: 'not_readable',
  not_a_workbook: 'unsupported_type',
  unpacked_too_large: 'unpacked_too_large',
  macros: 'macros',
  unsafe_xml: 'not_readable',
  too_many_cells: 'too_many_cells',
};

/**
 * Reads an uploaded materials list and checks all of it.
 *
 *  - `parsed`: every row is good, and the rows are returned.
 *  - `rejected`: one or more rows or columns are bad. Every error is returned (use `capRowErrors` for an
 *    answer), and no row is: nothing can be half applied.
 *  - `refused`: the file is not a list this parser reads (type, size, macros, a zip bomb, a damaged file).
 *
 * It never throws for what the file holds, calls no network and touches no file system. It does throw a
 * RangeError for limits or a delimiter that make no sense: that is a set-up mistake, not a bad file.
 * Run it in a worker thread with time and memory limits (ADR 0021, decision 9).
 */
export async function parseMaterialsSheet(
  input: ParseMaterialsSheetInput,
): Promise<MaterialsSheetResult> {
  const limits = resolveLimits(input.limits);
  const delimiter = input.csvDelimiter ?? ',';
  if (delimiter.length !== 1 || /["\r\n]/.test(delimiter)) {
    throw new RangeError(
      'materials sheet csvDelimiter must be one character, not a quote or a line break',
    );
  }

  const columnMapProblems = checkMaterialsColumnMap(input.columnMap);
  if (columnMapProblems.length > 0) {
    return { outcome: 'refused', reason: 'column_map_invalid', columnMapProblems };
  }

  const { bytes } = input;
  if (bytes.byteLength > limits.maxFileBytes) return refused('too_large');
  const format = materialsSheetFormatOf(input.fileName);
  if (format === null) return refused('unsupported_type');
  if (bytes.byteLength === 0) return rejected(format, [{ row: 0, column: '', code: 'empty_file' }]);

  // One more row than the limit is kept, so "too many" is seen without reading the rest.
  const keepRows = limits.maxRows + HEADER_SEARCH_ROWS + 1;
  let sheet: RawSheet;

  if (format === 'xlsx') {
    if (!looksLikeZip(bytes)) return refused('unsupported_type');
    const columnCount =
      mappedColumns(input.columnMap).length +
      (input.columnMap.ignoredColumns?.length ?? 0) +
      EXTRA_COLUMNS_ALLOWED;
    const inspection = inspectXlsxArchive(bytes, {
      maxEntries: limits.maxArchiveEntries,
      maxUnpackedBytes: limits.maxUnpackedBytes,
      maxSheetRows: keepRows * PHYSICAL_ROWS_FACTOR,
      maxSheetCells: keepRows * columnCount,
    });
    if (!inspection.ok) {
      if (inspection.problem === 'too_many_rows') {
        return rejected(format, [{ row: 0, column: '', code: 'too_many_rows' }]);
      }
      return refused(ARCHIVE_REFUSAL[inspection.problem]);
    }
    const read = await readXlsx(bytes, keepRows);
    if (!read.ok) return refused('not_readable');
    sheet = read.sheet;
  } else {
    if (looksLikeZip(bytes)) return refused('unsupported_type');
    const read = readCsv(bytes, keepRows, delimiter);
    if (!read.ok) {
      if (read.problem === 'binary') return refused('unsupported_type');
      return refused(read.problem);
    }
    sheet = read.sheet;
  }

  const checked = validateSheet(sheet, input.columnMap, limits);
  if (checked.kind === 'control_characters') {
    return { outcome: 'refused', reason: 'control_characters', at: checked.at };
  }
  if (checked.kind === 'rejected') return rejected(format, checked.rowErrors);
  return {
    outcome: 'parsed',
    format,
    headerRow: checked.headerRow,
    rows: checked.rows,
    ignoredColumns: checked.ignoredColumns,
  };
}
