import ExcelJS from 'exceljs';
import type { MaterialsTemplateFormat } from '@nexus/shared';
import {
  checkMaterialsColumnMap,
  isMaterialDateField,
  mappedColumns,
  type MaterialsSheetColumnMap,
} from './column-map.js';

/**
 * The empty template file of `GET /v1/admin/materials/template`: one header row with the mapped column names
 * of the map it is given, in the order of MATERIAL_COLUMN_FIELDS, and no data row. Ignored columns are not in
 * it. A filled template parses with the same map.
 */

export interface MaterialsTemplateFile {
  format: MaterialsTemplateFormat;
  /** A fixed name for the download. */
  fileName: string;
  contentType: string;
  bytes: Uint8Array;
}

/** The sheet name of the `.xlsx` template. */
export const MATERIALS_TEMPLATE_SHEET_NAME = 'Materials';

/** Thrown when the map cannot be used. The API checks a map before it stores it, so this is a set-up fault. */
export class MaterialsColumnMapError extends Error {
  constructor() {
    super('The materials column map cannot be used. Check it with checkMaterialsColumnMap.');
    this.name = 'MaterialsColumnMapError';
  }
}

const csvCell = (text: string): string =>
  /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;

async function xlsxTemplate(names: { column: string; isDate: boolean }[]): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Nexus';
  const sheet = workbook.addWorksheet(MATERIALS_TEMPLATE_SHEET_NAME, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = names.map(({ column, isDate }) => ({
    header: column,
    width: Math.min(40, Math.max(14, column.length + 4)),
    // Text columns are formatted as text, so a serial number such as 007 or 1E5 stays as typed. Date columns
    // show ISO days, whatever the regional settings of the computer.
    style: { numFmt: isDate ? 'yyyy-mm-dd' : '@' },
  }));
  const header = sheet.getRow(1);
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.numFmt = '@';
  });
  const buffer = await workbook.xlsx.writeBuffer();
  return new Uint8Array(buffer);
}

/**
 * Builds the template from a column map. `xlsx` when no format is given. Throws MaterialsColumnMapError for a
 * map that `checkMaterialsColumnMap` does not pass.
 */
export async function buildMaterialsTemplate(
  columnMap: MaterialsSheetColumnMap,
  format: MaterialsTemplateFormat = 'xlsx',
): Promise<MaterialsTemplateFile> {
  if (checkMaterialsColumnMap(columnMap).length > 0) throw new MaterialsColumnMapError();
  const names = mappedColumns(columnMap).map(({ field, column }) => ({
    column,
    isDate: isMaterialDateField(field),
  }));

  if (format === 'csv') {
    // The byte order mark makes a spreadsheet open the file as UTF-8.
    const text = `\uFEFF${names.map(({ column }) => csvCell(column)).join(',')}\r\n`;
    return {
      format,
      fileName: 'materials-template.csv',
      contentType: 'text/csv; charset=utf-8',
      bytes: new TextEncoder().encode(text),
    };
  }
  return {
    format,
    fileName: 'materials-template.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    bytes: await xlsxTemplate(names),
  };
}
