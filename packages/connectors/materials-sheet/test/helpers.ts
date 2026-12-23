import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import {
  DEFAULT_MATERIALS_COLUMN_MAP,
  parseMaterialsSheet,
  type MaterialsSheetColumnMap,
  type MaterialsSheetParsed,
  type MaterialsSheetRefused,
  type MaterialsSheetRejected,
  type MaterialsSheetResult,
  type ParseMaterialsSheetInput,
} from '../src/index.js';

// Every fixture is made here, in the test run. Nothing is a real list: the names are invented.

export const MAP: MaterialsSheetColumnMap = DEFAULT_MATERIALS_COLUMN_MAP;

/** The header row of the default map, in the order the template uses. */
export const HEADER = [
  'Serial No',
  'Package',
  'Status',
  'Description',
  'Supplier',
  'LPO number',
  'Order date',
  'Required-on-site date',
  'Expected delivery date',
  'Last update',
  'Remarks',
];

/** A good row for HEADER. */
export const goodRow = (serial: string): unknown[] => [
  serial,
  'Switchgear',
  'Ordered',
  'Main LV panel',
  'Example Electrical LLC',
  'LPO-1001',
  '2026-10-01',
  '2027-01-15',
  '2027-01-10',
  '2026-12-20',
  'Factory test booked',
];

export type Cell = ExcelJS.CellValue;

export interface SheetSpec {
  name?: string;
  state?: 'visible' | 'hidden' | 'veryHidden';
  rows: unknown[][];
}

/** A workbook written by exceljs. A `Date` becomes a real date cell. */
export async function xlsx(...sheets: (SheetSpec | unknown[][])[]): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  sheets.forEach((spec, index) => {
    const sheet = Array.isArray(spec) ? { rows: spec } : spec;
    const worksheet = workbook.addWorksheet(sheet.name ?? `Sheet${index + 1}`, {
      state: sheet.state ?? 'visible',
    });
    for (const row of sheet.rows) worksheet.addRow(row);
  });
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

/** A workbook built by a callback, for what `xlsx` cannot say (merged cells, hidden rows, formulas). */
export async function xlsxWith(build: (workbook: ExcelJS.Workbook) => void): Promise<Uint8Array> {
  const workbook = new ExcelJS.Workbook();
  build(workbook);
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** CSV text from rows, quoted where needed. */
export function csvText(rows: unknown[][], delimiter = ','): string {
  const cell = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return text.includes('"') || text.includes(delimiter) || /[\r\n]/.test(text)
      ? `"${text.replaceAll('"', '""')}"`
      : text;
  };
  return rows.map((row) => row.map(cell).join(delimiter)).join('\r\n') + '\r\n';
}

export const csv = (rows: unknown[][], delimiter = ','): Uint8Array =>
  utf8(csvText(rows, delimiter));

type Overrides = Partial<Omit<ParseMaterialsSheetInput, 'bytes'>>;

export function parse(bytes: Uint8Array, overrides: Overrides = {}): Promise<MaterialsSheetResult> {
  return parseMaterialsSheet({ bytes, fileName: 'list.xlsx', columnMap: MAP, ...overrides });
}

export function parseCsv(
  bytes: Uint8Array,
  overrides: Overrides = {},
): Promise<MaterialsSheetResult> {
  return parse(bytes, { fileName: 'list.csv', ...overrides });
}

export function asParsed(result: MaterialsSheetResult): MaterialsSheetParsed {
  if (result.outcome !== 'parsed')
    throw new Error(`expected parsed, got ${JSON.stringify(result)}`);
  return result;
}

export function asRejected(result: MaterialsSheetResult): MaterialsSheetRejected {
  if (result.outcome !== 'rejected') {
    throw new Error(`expected rejected, got ${JSON.stringify(result).slice(0, 400)}`);
  }
  return result;
}

export function asRefused(result: MaterialsSheetResult): MaterialsSheetRefused {
  if (result.outcome !== 'refused') {
    throw new Error(`expected refused, got ${JSON.stringify(result).slice(0, 400)}`);
  }
  return result;
}

// ---- A zip writer for hostile archives ----

export interface ZipEntrySpec {
  name: string;
  data: Buffer | string;
  /** 8 = deflate (default), 0 = stored. */
  method?: 0 | 8;
  /** Write this unpacked size in the headers instead of the real one. */
  writtenSize?: number;
  /** Write this CRC-32 instead of the real one. */
  writtenCrc?: number;
  /** General purpose flags (bit 0 = encrypted). */
  flags?: number;
  /** Point this entry at the packed bytes of an earlier entry (the overlap trick). */
  sameDataAs?: number;
}

/** Builds a zip archive byte by byte, so a test can write a directory that lies. */
export function zip(entries: ZipEntrySpec[], options: { entryCount?: number } = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  const offsets: number[] = [];
  let offset = 0;

  entries.forEach((entry, index) => {
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const method = entry.method ?? 8;
    const packed = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(entry.name, 'utf8');
    const size = entry.writtenSize ?? raw.length;
    const crc = entry.writtenCrc ?? crc32(raw);
    const flags = entry.flags ?? 0;

    let localOffset = offset;
    if (entry.sameDataAs === undefined) {
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(packed.length, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(name.length, 26);
      locals.push(local, name, packed);
      offset += 30 + name.length + packed.length;
    } else {
      localOffset = offsets[entry.sameDataAs] ?? 0;
    }
    offsets[index] = localOffset;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, name);
  });

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const count = options.entryCount ?? entries.length;
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

// ---- A workbook written by hand, part by part ----

const CONTENT_TYPES = (extra = ''): string =>
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
  '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
  extra +
  '</Types>';

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  '</Relationships>';

const WORKBOOK =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
  '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';

const WORKBOOK_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
  '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '</Relationships>';

const STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
  '</styleSheet>';

export const sheetXml = (sheetData: string): string =>
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  `<sheetData>${sheetData}</sheetData></worksheet>`;

export const sharedStringsXml = (strings: string[]): string =>
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">` +
  strings.map((text) => `<si><t>${text}</t></si>`).join('') +
  '</sst>';

/** An inline-string row: `<row>` with one `<c t="inlineStr">` per value. */
export function inlineRow(rowNumber: number, values: string[]): string {
  const cells = values
    .map((value, index) => {
      const ref = `${String.fromCharCode(65 + index)}${rowNumber}`;
      return `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
    })
    .join('');
  return `<row r="${rowNumber}">${cells}</row>`;
}

export interface HandWorkbook {
  sheet?: string;
  sharedStrings?: string;
  contentTypesExtra?: string;
  /** Replaces a part by name, or adds one. */
  parts?: ZipEntrySpec[];
}

/** A complete, loadable workbook written by hand, so a test can change any one part of it. */
export function handWorkbook(spec: HandWorkbook = {}): Uint8Array {
  const base: ZipEntrySpec[] = [
    { name: '[Content_Types].xml', data: CONTENT_TYPES(spec.contentTypesExtra) },
    { name: '_rels/.rels', data: ROOT_RELS },
    { name: 'xl/workbook.xml', data: WORKBOOK },
    { name: 'xl/_rels/workbook.xml.rels', data: WORKBOOK_RELS },
    { name: 'xl/styles.xml', data: STYLES },
    { name: 'xl/sharedStrings.xml', data: spec.sharedStrings ?? sharedStringsXml([]) },
    {
      name: 'xl/worksheets/sheet1.xml',
      data:
        spec.sheet ??
        sheetXml(
          inlineRow(1, ['Serial No', 'Package', 'Status']) + inlineRow(2, ['A-1', 'P', 'S']),
        ),
    },
  ];
  for (const part of spec.parts ?? []) {
    const at = base.findIndex((entry) => entry.name === part.name);
    if (at >= 0) base[at] = part;
    else base.push(part);
  }
  return zip(base);
}

/** A map with only the three required columns, for hand-written workbooks. */
export const SMALL_MAP: MaterialsSheetColumnMap = {
  columns: { serialNo: 'Serial No', package: 'Package', status: 'Status' },
};
