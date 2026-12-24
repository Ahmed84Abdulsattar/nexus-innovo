import type { MaterialsTemplateFormat } from '@nexus/shared';
import {
  checkMaterialsColumnMap,
  isMaterialDateField,
  mappedColumns,
  type MaterialsSheetColumnMap,
} from './column-map.js';
import { columnLetters } from './raw-sheet.js';
import { writeStoredZip } from './zip-write.js';

/**
 * The empty template file of `GET /v1/admin/materials/template`: one header row with the mapped column names
 * of the map it is given, in the order of MATERIAL_COLUMN_FIELDS, and no data row. Ignored columns are not in
 * it. A filled template parses with the same map.
 *
 * The `.xlsx` file is written by hand: a handful of fixed XML parts in a stored zip. Only the sheet depends on
 * the map. The same map always gives the same bytes.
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

const xmlText = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

// The cell styles of the template, by index in cellXfs.
const STYLE_HEADER = 1;
const STYLE_TEXT = 2;
const STYLE_DATE = 3;
/** The first id a workbook may give a format of its own. */
const DATE_FORMAT_ID = 164;
/** The built-in format `@`: the cell holds text, so `007` and `1E5` stay as typed. */
const TEXT_FORMAT_ID = 49;

const CONTENT_TYPES =
  XML +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  `<Override PartName="/xl/workbook.xml" ContentType="${SHEET_TYPE}.sheet.main+xml"/>` +
  `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SHEET_TYPE}.worksheet+xml"/>` +
  `<Override PartName="/xl/styles.xml" ContentType="${SHEET_TYPE}.styles+xml"/>` +
  '</Types>';

const ROOT_RELS =
  XML +
  `<Relationships xmlns="${PACKAGE_RELS}">` +
  `<Relationship Id="rId1" Type="${RELS}/officeDocument" Target="xl/workbook.xml"/>` +
  '</Relationships>';

const WORKBOOK =
  XML +
  `<workbook xmlns="${MAIN}" xmlns:r="${RELS}">` +
  '<bookViews><workbookView/></bookViews>' +
  `<sheets><sheet name="${MATERIALS_TEMPLATE_SHEET_NAME}" sheetId="1" r:id="rId1"/></sheets>` +
  '</workbook>';

const WORKBOOK_RELS =
  XML +
  `<Relationships xmlns="${PACKAGE_RELS}">` +
  `<Relationship Id="rId1" Type="${RELS}/worksheet" Target="worksheets/sheet1.xml"/>` +
  `<Relationship Id="rId2" Type="${RELS}/styles" Target="styles.xml"/>` +
  '</Relationships>';

const STYLES =
  XML +
  `<styleSheet xmlns="${MAIN}">` +
  `<numFmts count="1"><numFmt numFmtId="${DATE_FORMAT_ID}" formatCode="yyyy\\-mm\\-dd"/></numFmts>` +
  '<fonts count="2">' +
  '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  '</fonts>' +
  '<fills count="2">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '</fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="4">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  `<xf numFmtId="${TEXT_FORMAT_ID}" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>` +
  `<xf numFmtId="${TEXT_FORMAT_ID}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="${DATE_FORMAT_ID}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

function sheetXml(names: { column: string; isDate: boolean }[]): string {
  // Text columns are formatted as text, so a serial number such as 007 or 1E5 stays as typed. Date columns show
  // ISO days, whatever the regional settings of the computer.
  const columns = names
    .map(({ column, isDate }, index) => {
      const width = Math.min(40, Math.max(14, column.length + 4));
      const style = isDate ? STYLE_DATE : STYLE_TEXT;
      return `<col min="${index + 1}" max="${index + 1}" width="${width}" style="${style}" customWidth="1"/>`;
    })
    .join('');
  const header = names
    .map(
      ({ column }, index) =>
        `<c r="${columnLetters(index)}1" s="${STYLE_HEADER}" t="inlineStr">` +
        `<is><t xml:space="preserve">${xmlText(column)}</t></is></c>`,
    )
    .join('');
  return (
    XML +
    `<worksheet xmlns="${MAIN}">` +
    '<sheetViews><sheetView workbookViewId="0">' +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
    '</sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${columns}</cols>` +
    `<sheetData><row r="1">${header}</row></sheetData>` +
    '</worksheet>'
  );
}

/**
 * Builds the template from a column map. `xlsx` when no format is given. Throws MaterialsColumnMapError for a
 * map that `checkMaterialsColumnMap` does not pass.
 */
export function buildMaterialsTemplate(
  columnMap: MaterialsSheetColumnMap,
  format: MaterialsTemplateFormat = 'xlsx',
): MaterialsTemplateFile {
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
    bytes: writeStoredZip([
      { name: '[Content_Types].xml', data: CONTENT_TYPES },
      { name: '_rels/.rels', data: ROOT_RELS },
      { name: 'xl/workbook.xml', data: WORKBOOK },
      { name: 'xl/_rels/workbook.xml.rels', data: WORKBOOK_RELS },
      { name: 'xl/styles.xml', data: STYLES },
      { name: 'xl/worksheets/sheet1.xml', data: sheetXml(names) },
    ]),
  };
}
