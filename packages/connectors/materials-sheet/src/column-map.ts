import {
  CONTROL_CHARACTERS,
  MATERIAL_COLUMN_FIELDS,
  type MaterialColumnField,
  type MaterialsColumnMap,
} from '@nexus/shared';

/**
 * The column map: which of the store's own column names holds each field (the setting
 * `materials.column_map.<source>`, ADR 0021). Nothing here knows a store's format. The default below only
 * matches the template Nexus offers.
 */

/** The part of the setting the parser and the template use. `sourceSystem` and `version` belong to the API. */
export type MaterialsSheetColumnMap = Pick<MaterialsColumnMap, 'columns' | 'ignoredColumns'>;

/**
 * The map of the template file Nexus offers (03-data-sources, section 7.3). The seed of the setting
 * `materials.column_map.materials_sheet` (migration 0029) must be this map.
 */
export const DEFAULT_MATERIALS_COLUMN_MAP = {
  columns: {
    serialNo: 'Serial No',
    package: 'Package',
    status: 'Status',
    description: 'Description',
    supplier: 'Supplier',
    lpoNumber: 'LPO number',
    orderDate: 'Order date',
    requiredOnSiteDate: 'Required-on-site date',
    expectedDeliveryDate: 'Expected delivery date',
    sourceUpdatedAt: 'Last update',
    remarks: 'Remarks',
  },
  ignoredColumns: [],
} as const satisfies MaterialsSheetColumnMap;

/** The fields read as dates. Every other field is text. */
export const MATERIAL_DATE_FIELDS = [
  'orderDate',
  'requiredOnSiteDate',
  'expectedDeliveryDate',
  'sourceUpdatedAt',
] as const satisfies readonly MaterialColumnField[];

export const isMaterialDateField = (field: MaterialColumnField): boolean =>
  (MATERIAL_DATE_FIELDS as readonly MaterialColumnField[]).includes(field);

/**
 * How a column name is compared: Unicode-normalised, trimmed, runs of white space (a line break in a header cell
 * too) as one space, and without regard to case. So "Serial No", " serial  no " and "SERIAL NO" are one column.
 * Nothing else is matched: a renamed column is a missing column.
 */
export function normaliseColumnName(name: string): string {
  return name.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

/** The mapped fields of a map with their column names, in the order of MATERIAL_COLUMN_FIELDS. */
export function mappedColumns(
  map: MaterialsSheetColumnMap,
): { field: MaterialColumnField; column: string }[] {
  const out: { field: MaterialColumnField; column: string }[] = [];
  for (const field of MATERIAL_COLUMN_FIELDS) {
    const column = map.columns[field];
    if (column !== undefined) out.push({ field, column });
  }
  return out;
}

/** Why a map that has the right shape still cannot be used. */
export const MATERIALS_COLUMN_MAP_PROBLEMS = [
  /** A column name that is empty once trimmed. */
  'blank',
  /** Two fields name the same column. */
  'duplicate',
  /** A column is both mapped and ignored. */
  'mapped_and_ignored',
  /** A column name holds a control character. */
  'control_characters',
] as const;
export type MaterialsColumnMapProblemCode = (typeof MATERIALS_COLUMN_MAP_PROBLEMS)[number];

export interface MaterialsColumnMapProblem {
  /** The field, or `ignoredColumns` for an ignored column name. */
  at: MaterialColumnField | 'ignoredColumns';
  /** The column name as the map has it. */
  column: string;
  problem: MaterialsColumnMapProblemCode;
}

/**
 * Checks a map that already has the shape of `materialsColumnMapSchema`. An empty list means the map can be
 * used. The API answers 422 `materials_column_map_invalid` with this list when an admin sets a wrong map.
 */
export function checkMaterialsColumnMap(map: MaterialsSheetColumnMap): MaterialsColumnMapProblem[] {
  const problems: MaterialsColumnMapProblem[] = [];
  const seen = new Map<string, MaterialColumnField>();

  for (const { field, column } of mappedColumns(map)) {
    const key = normaliseColumnName(column);
    if (CONTROL_CHARACTERS.test(column)) {
      problems.push({ at: field, column, problem: 'control_characters' });
    } else if (key === '') {
      problems.push({ at: field, column, problem: 'blank' });
    } else if (seen.has(key)) {
      problems.push({ at: field, column, problem: 'duplicate' });
    } else {
      seen.set(key, field);
    }
  }

  for (const column of map.ignoredColumns ?? []) {
    const key = normaliseColumnName(column);
    if (CONTROL_CHARACTERS.test(column)) {
      problems.push({ at: 'ignoredColumns', column, problem: 'control_characters' });
    } else if (key === '') {
      problems.push({ at: 'ignoredColumns', column, problem: 'blank' });
    } else if (seen.has(key)) {
      problems.push({ at: 'ignoredColumns', column, problem: 'mapped_and_ignored' });
    }
  }
  return problems;
}
