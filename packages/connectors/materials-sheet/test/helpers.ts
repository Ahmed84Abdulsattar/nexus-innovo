import { Buffer } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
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
export const goodRow = (serial: string): string[] => [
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
  /** An extra field block for the directory header. */
  extra?: Buffer;
  /** Write the sizes after the data (a data descriptor), as a streaming writer such as Excel does. */
  dataDescriptor?: boolean;
}

export interface ZipRecord {
  /** The local header, the name and the packed bytes (and the data descriptor). */
  local: Buffer;
  /** The directory header for a local record at `offset`. */
  central: (offset: number) => Buffer;
}

/** The two records of one entry, so a test can lay an archive out by hand. */
export function zipRecord(entry: ZipEntrySpec): ZipRecord {
  const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
  const method = entry.method ?? 8;
  const packed = method === 8 ? deflateRawSync(raw) : raw;
  const name = Buffer.from(entry.name, 'utf8');
  const size = entry.writtenSize ?? raw.length;
  const crc = entry.writtenCrc ?? crc32(raw);
  const flags = (entry.flags ?? 0) | (entry.dataDescriptor ? 0x08 : 0);
  const extra = entry.extra ?? Buffer.alloc(0);

  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt16LE(method, 8);
  if (!entry.dataDescriptor) {
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(size, 22);
  }
  header.writeUInt16LE(name.length, 26);
  const descriptor = Buffer.alloc(entry.dataDescriptor ? 16 : 0);
  if (entry.dataDescriptor) {
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(packed.length, 8);
    descriptor.writeUInt32LE(size, 12);
  }

  return {
    local: Buffer.concat([header, name, packed, descriptor]),
    central: (offset) => {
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
      central.writeUInt16LE(extra.length, 30);
      central.writeUInt32LE(offset, 42);
      return Buffer.concat([central, name, extra]);
    },
  };
}

/** The end record of an archive. */
export function zipEnd(
  entryCount: number,
  directoryBytes: number,
  directoryOffset: number,
  comment: Buffer = Buffer.alloc(0),
): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entryCount, 8);
  end.writeUInt16LE(entryCount, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(directoryOffset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([end, comment]);
}

/** Builds a zip archive byte by byte, so a test can write a directory that lies. */
export function zip(entries: ZipEntrySpec[], options: { entryCount?: number } = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  const offsets: number[] = [];
  let offset = 0;
  entries.forEach((entry, index) => {
    const record = zipRecord(entry);
    if (entry.sameDataAs === undefined) {
      offsets[index] = offset;
      locals.push(record.local);
      offset += record.local.length;
    } else {
      offsets[index] = offsets[entry.sameDataAs] ?? 0;
    }
    centrals.push(record.central(offsets[index] ?? 0));
  });
  const directory = Buffer.concat(centrals);
  const end = zipEnd(options.entryCount ?? entries.length, directory.length, offset);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

/** The entries of a stored-only archive (the template), by name. For tests that fill the template. */
export function unzipStored(bytes: Uint8Array): Map<string, string> {
  const file = Buffer.from(bytes);
  const parts = new Map<string, string>();
  let at = 0;
  while (file.readUInt32LE(at) === 0x04034b50) {
    const size = file.readUInt32LE(at + 18);
    const nameBytes = file.readUInt16LE(at + 26);
    const start = at + 30 + nameBytes + file.readUInt16LE(at + 28);
    parts.set(
      file.toString('utf8', at + 30, at + 30 + nameBytes),
      file.toString('utf8', start, start + size),
    );
    at = start + size;
  }
  return parts;
}

// ---- Workbooks written by hand, part by part ----

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

export const contentTypesXml = (sheetCount = 1, extra = ''): string =>
  `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  `<Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/>` +
  Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${TYPE}.worksheet+xml"/>`,
  ).join('') +
  `<Override PartName="/xl/sharedStrings.xml" ContentType="${TYPE}.sharedStrings+xml"/>` +
  `<Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>` +
  extra +
  '</Types>';

export const ROOT_RELS_XML =
  `${XML}<Relationships xmlns="${PKG_REL}">` +
  `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

export interface WorkbookSheetSpec {
  name?: string;
  state?: 'visible' | 'hidden' | 'veryHidden';
}

/** `xl/workbook.xml`. `properties` goes in front of the sheets (`<workbookPr date1904="1"/>`), `after` behind. */
export function workbookXml(
  sheets: WorkbookSheetSpec[] = [{}],
  options: { properties?: string; after?: string } = {},
): string {
  const list = sheets
    .map((sheet, i) => {
      const state = sheet.state && sheet.state !== 'visible' ? ` state="${sheet.state}"` : '';
      return `<sheet name="${sheet.name ?? `Sheet${i + 1}`}" sheetId="${i + 1}"${state} r:id="rId${i + 1}"/>`;
    })
    .join('');
  return (
    `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}">${options.properties ?? ''}` +
    `<sheets>${list}</sheets>${options.after ?? ''}</workbook>`
  );
}

/** `xl/_rels/workbook.xml.rels` for sheets at the given targets. */
export function workbookRelsXml(targets: string[] = ['worksheets/sheet1.xml']): string {
  const sheets = targets
    .map(
      (target, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="${target}"/>`,
    )
    .join('');
  return (
    `${XML}<Relationships xmlns="${PKG_REL}">${sheets}` +
    `<Relationship Id="rIdS" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>` +
    `<Relationship Id="rIdT" Type="${REL}/styles" Target="styles.xml"/></Relationships>`
  );
}

/** Style 0 is General. Style 1 is the built-in short date (format 14). More styles can be added. */
export const stylesXml = (moreCellXfs = '', numFmts = ''): string =>
  `${XML}<styleSheet xmlns="${MAIN}">${numFmts}` +
  '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  // A style of cellStyleXfs with a date format: it must not be counted as a cell style.
  '<cellStyleXfs count="1"><xf numFmtId="14" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  `<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>${moreCellXfs}</cellXfs>` +
  '</styleSheet>';

/** The cell style of `stylesXml` that shows a number as a date. */
export const DATE_STYLE = 1;

/** A worksheet part. `before` and `after` are raw XML around `sheetData` (cols, mergeCells, dataValidations). */
export const sheetXml = (sheetData: string, after = '', before = ''): string =>
  `${XML}<worksheet xmlns="${MAIN}" xmlns:r="${REL}">${before}<sheetData>${sheetData}</sheetData>${after}</worksheet>`;

export const sharedStringsXml = (strings: string[]): string =>
  `${XML}<sst xmlns="${MAIN}" count="${strings.length}" uniqueCount="${strings.length}">` +
  strings.map((text) => `<si><t xml:space="preserve">${text}</t></si>`).join('') +
  '</sst>';

export const escapeXml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const letters = (index: number): string => {
  let out = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  }
  return out;
};

/** An inline-string row: `<row>` with one `<c t="inlineStr">` per value. The values are raw XML text. */
export function inlineRow(rowNumber: number, values: string[]): string {
  const cells = values
    .map(
      (value, index) =>
        `<c r="${letters(index)}${rowNumber}" t="inlineStr"><is><t>${value}</t></is></c>`,
    )
    .join('');
  return `<row r="${rowNumber}">${cells}</row>`;
}

/** The serial number of a date in the 1900 date system, as a workbook stores it. */
export const serialOf = (date: Date): number => date.getTime() / 86_400_000 + 25_569;

/** What a test can put in a cell. A `Date` becomes a real date cell: a number with a date format. */
export type Cell =
  | string
  | number
  | boolean
  | Date
  | null
  | undefined
  | { formula: string; result?: string | number | boolean | Date | { error: string } }
  | { error: string }
  | { richText: { text: string }[] }
  | { text: string; hyperlink: string }
  /** A whole `<c>` element. `REF` is replaced with the cell reference. */
  | { xml: string };

export interface SheetSpec extends WorkbookSheetSpec {
  rows: Cell[][];
  /** Merged ranges, such as `B2:B3`. */
  merges?: string[];
  /** Row numbers that are hidden. */
  hiddenRows?: number[];
  /** Raw XML in front of and behind `sheetData`. */
  before?: string;
  after?: string;
}

function valueXml(
  value: string | number | boolean | Date | { error: string },
  ref: string,
  formula = '',
): string {
  if (typeof value === 'string')
    return `<c r="${ref}" t="str">${formula}<v>${escapeXml(value)}</v></c>`;
  if (typeof value === 'number') return `<c r="${ref}">${formula}<v>${value}</v></c>`;
  if (typeof value === 'boolean')
    return `<c r="${ref}" t="b">${formula}<v>${value ? 1 : 0}</v></c>`;
  if (value instanceof Date)
    return `<c r="${ref}" s="${DATE_STYLE}">${formula}<v>${serialOf(value)}</v></c>`;
  return `<c r="${ref}" t="e">${formula}<v>${escapeXml(value.error)}</v></c>`;
}

function sheetOf(spec: SheetSpec, shared: string[]): string {
  const share = (item: string): number => shared.push(item) - 1;
  const rows = spec.rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => {
          const ref = `${letters(c)}${r + 1}`;
          if (cell === null || cell === undefined || cell === '') return '';
          if (typeof cell === 'string') {
            return `<c r="${ref}" t="s"><v>${share(`<t xml:space="preserve">${escapeXml(cell)}</t>`)}</v></c>`;
          }
          if (typeof cell !== 'object' || cell instanceof Date || 'error' in cell)
            return valueXml(cell, ref);
          if ('xml' in cell) return cell.xml.replaceAll('REF', ref);
          if ('richText' in cell) {
            const runs = cell.richText
              .map(
                (run) => `<r><rPr><b/></rPr><t xml:space="preserve">${escapeXml(run.text)}</t></r>`,
              )
              .join('');
            // Phonetic text is stored inside the string and is not part of it.
            return `<c r="${ref}" t="s"><v>${share(`${runs}<rPh sb="0" eb="1"><t>PHONETIC</t></rPh>`)}</v></c>`;
          }
          if ('hyperlink' in cell) {
            return `<c r="${ref}" t="s"><v>${share(`<t>${escapeXml(cell.text)}</t>`)}</v></c>`;
          }
          const formula = `<f>${escapeXml(cell.formula)}</f>`;
          return cell.result === undefined
            ? `<c r="${ref}">${formula}</c>`
            : valueXml(cell.result, ref, formula);
        })
        .join('');
      if (cells === '') return '';
      const hidden = spec.hiddenRows?.includes(r + 1) ? ' hidden="1"' : '';
      return `<row r="${r + 1}"${hidden}>${cells}</row>`;
    })
    .join('');
  const merges = spec.merges?.length
    ? `<mergeCells count="${spec.merges.length}">${spec.merges.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`
    : '';
  return sheetXml(rows, merges + (spec.after ?? ''), spec.before ?? '');
}

/** The entries of a workbook, so a test can add to them or lay them out by hand. */
export function workbookEntries(...sheets: (SheetSpec | Cell[][])[]): ZipEntrySpec[] {
  const specs = sheets.map((sheet) => (Array.isArray(sheet) ? { rows: sheet } : sheet));
  const shared: string[] = [];
  const sheetParts = specs.map((spec, i) => ({
    name: `xl/worksheets/sheet${i + 1}.xml`,
    data: sheetOf(spec, shared),
  }));
  const sst =
    `${XML}<sst xmlns="${MAIN}" count="${shared.length}" uniqueCount="${shared.length}">` +
    shared.map((item) => `<si>${item}</si>`).join('') +
    '</sst>';
  return [
    { name: '[Content_Types].xml', data: contentTypesXml(specs.length) },
    { name: '_rels/.rels', data: ROOT_RELS_XML },
    { name: 'xl/workbook.xml', data: workbookXml(specs) },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: workbookRelsXml(specs.map((_, i) => `worksheets/sheet${i + 1}.xml`)),
    },
    { name: 'xl/styles.xml', data: stylesXml() },
    { name: 'xl/sharedStrings.xml', data: sst },
    ...sheetParts,
  ];
}

/**
 * A workbook from rows, written by this file (no spreadsheet library). Text goes to the shared strings, a
 * `Date` becomes a number with a date format. Async only so tests read the same as before.
 */
export function xlsx(...sheets: (SheetSpec | Cell[][])[]): Promise<Uint8Array> {
  return Promise.resolve(zip(workbookEntries(...sheets)));
}

export interface HandWorkbook {
  sheet?: string;
  sharedStrings?: string;
  styles?: string;
  workbook?: string;
  workbookRels?: string;
  contentTypesExtra?: string;
  /** Replaces a part by name, or adds one. */
  parts?: ZipEntrySpec[];
}

/** The entries of a small workbook with one inline-string sheet, any part of which a test can change. */
export function handEntries(spec: HandWorkbook = {}): ZipEntrySpec[] {
  const base: ZipEntrySpec[] = [
    { name: '[Content_Types].xml', data: contentTypesXml(1, spec.contentTypesExtra) },
    { name: '_rels/.rels', data: ROOT_RELS_XML },
    { name: 'xl/workbook.xml', data: spec.workbook ?? workbookXml() },
    { name: 'xl/_rels/workbook.xml.rels', data: spec.workbookRels ?? workbookRelsXml() },
    { name: 'xl/styles.xml', data: spec.styles ?? stylesXml() },
    { name: 'xl/sharedStrings.xml', data: spec.sharedStrings ?? sharedStringsXml([]) },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: spec.sheet ?? sheetXml(SMALL_HEADER_ROW + inlineRow(2, ['A-1', 'P', 'S'])),
    },
  ];
  for (const part of spec.parts ?? []) {
    const at = base.findIndex((entry) => entry.name === part.name);
    if (at >= 0) base[at] = part;
    else base.push(part);
  }
  return base;
}

/** A complete workbook written by hand. */
export const handWorkbook = (spec: HandWorkbook = {}): Uint8Array => zip(handEntries(spec));

/** The header row of SMALL_MAP as inline strings. */
export const SMALL_HEADER_ROW = inlineRow(1, ['Serial No', 'Package', 'Status']);

/** A map with only the three required columns, for hand-written workbooks. */
export const SMALL_MAP: MaterialsSheetColumnMap = {
  columns: { serialNo: 'Serial No', package: 'Package', status: 'Status' },
};
