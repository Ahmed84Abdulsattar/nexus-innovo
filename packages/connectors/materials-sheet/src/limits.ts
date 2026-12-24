import {
  MATERIAL_SHORT_TEXT_MAX,
  MATERIAL_STATUS_MAX,
  type MaterialColumnField,
} from '@nexus/shared';

/**
 * The limits of one uploaded list. The first three are the deploy-only settings `materials.max_file_bytes`,
 * `materials.max_rows` and `materials.max_cell_chars` (05-architecture.md section 8.7): the API reads them and
 * passes them in. The last two guard the archive of an `.xlsx` file.
 */
export interface MaterialsSheetLimits {
  /** Most bytes of the uploaded file. */
  maxFileBytes: number;
  /** Most data rows (rows under the header that hold anything). */
  maxRows: number;
  /**
   * Most characters in one cell of a mapped column, counted in UTF-16 units as zod and JavaScript count them.
   * A field can be shorter: see MATERIAL_FIELD_MAX_CHARS.
   */
  maxCellChars: number;
  /** Most entries in the zip archive of an `.xlsx` file. */
  maxArchiveEntries: number;
  /** Most bytes of the parts of an `.xlsx` file that are read, once unpacked, all together. */
  maxUnpackedBytes: number;
}

export const DEFAULT_MATERIALS_SHEET_LIMITS: MaterialsSheetLimits = {
  maxFileBytes: 5 * 1024 * 1024,
  maxRows: 20_000,
  maxCellChars: 1_000,
  maxArchiveEntries: 200,
  maxUnpackedBytes: 64 * 1024 * 1024,
};

/**
 * A field that the contract keeps shorter than a cell may be (`materialSchema` and the status word in
 * `@nexus/shared`): a longer value could be stored but never returned. The cap of a field is the smaller of this
 * and `maxCellChars`.
 */
export const MATERIAL_FIELD_MAX_CHARS: Partial<Record<MaterialColumnField, number>> = {
  status: MATERIAL_STATUS_MAX,
  supplier: MATERIAL_SHORT_TEXT_MAX,
  lpoNumber: MATERIAL_SHORT_TEXT_MAX,
};

/** The header row is looked for in the first rows that hold anything: a list may start with a title block. */
export const HEADER_SEARCH_ROWS = 20;

/**
 * Sheet columns the workbook reader allows for on top of the columns the map names. Styled empty cells beside
 * a list are common; a sheet far wider than its map is refused while it is read.
 */
export const EXTRA_COLUMNS_ALLOWED = 10;

/** Physical sheet rows allowed for each row that may hold data (styled empty rows under a list are common). */
export const PHYSICAL_ROWS_FACTOR = 4;

/** Most characters of one CSV record. A record this long is a quote that was never closed, not a row. */
export const CSV_MAX_RECORD_CHARS = 1024 * 1024;

/** Merges the limits a caller gives over the defaults. A limit that is not a whole number above zero throws. */
export function resolveLimits(limits?: Partial<MaterialsSheetLimits>): MaterialsSheetLimits {
  const resolved = { ...DEFAULT_MATERIALS_SHEET_LIMITS };
  for (const key of Object.keys(resolved) as (keyof MaterialsSheetLimits)[]) {
    const value = limits?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`materials sheet limit ${key} must be a whole number above zero`);
    }
    resolved[key] = value;
  }
  return resolved;
}
