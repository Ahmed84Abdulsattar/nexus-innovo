// The site store's materials list (ADR 0021): the column map, the parser of `.xlsx` and `.csv`, the template.
// No network, no file system: bytes in, rows or fixed error codes out.
export const PACKAGE_NAME = '@nexus/connectors-materials-sheet';

export {
  DEFAULT_MATERIALS_COLUMN_MAP,
  MATERIAL_DATE_FIELDS,
  MATERIALS_COLUMN_MAP_PROBLEMS,
  checkMaterialsColumnMap,
  normaliseColumnName,
  type MaterialsColumnMapProblem,
  type MaterialsColumnMapProblemCode,
  type MaterialsSheetColumnMap,
} from './column-map.js';
export {
  DEFAULT_MATERIALS_SHEET_LIMITS,
  MATERIAL_FIELD_MAX_CHARS,
  type MaterialsSheetLimits,
} from './limits.js';
export {
  materialsSheetFormatOf,
  parseMaterialsSheet,
  type ParseMaterialsSheetInput,
} from './parse.js';
export { capRowErrors, countRowErrorCodes } from './row-errors.js';
export {
  MATERIALS_TEMPLATE_SHEET_NAME,
  MaterialsColumnMapError,
  buildMaterialsTemplate,
  type MaterialsTemplateFile,
} from './template.js';
export {
  MATERIALS_FILE_REFUSALS,
  MATERIALS_SHEET_FORMATS,
  type MaterialSheetRow,
  type MaterialsFileRefusal,
  type MaterialsSheetFormat,
  type MaterialsSheetParsed,
  type MaterialsSheetRefused,
  type MaterialsSheetRejected,
  type MaterialsSheetResult,
} from './types.js';
