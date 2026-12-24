import type { Buffer } from 'node:buffer';
import { isDateFormat, serialToDate, type CustomFormats } from './number-formats.js';
import type { RawCell, RawRow, RawSheet } from './raw-sheet.js';
import {
  StopRead,
  attr,
  decodeEscapes,
  isTrue,
  isUnsafeXml,
  readXml,
  relationshipId,
} from './xml.js';
import {
  CONTENT_TYPES_PART,
  ROOT_RELS_PART,
  WORKBOOK_PART,
  WORKBOOK_RELS_PART,
  WORKSHEET_PART,
  openXlsxArchive,
  type ArchiveCaps,
  type XlsxArchive,
} from './zip-guard.js';

/**
 * The workbook reader of this package: a small reader of its own, with no spreadsheet library behind it. It
 * reads what a materials list needs and nothing else. Only `parse.ts` calls it.
 *
 * **What is read:** the sheet list and the date system (`xl/workbook.xml`), where the sheets are
 * (`xl/_rels/workbook.xml.rels`), the shared strings, the number formats of the cell styles (only to know
 * which numbers are dates), and of ONE sheet the cells of `sheetData` and the merged ranges.
 *
 * **What is never read:** formulas, data validations, conditional formats, defined names, hyperlinks,
 * comments, drawings, extension lists, other sheets. A range in any of them is never expanded, because it is
 * never looked at. A formula is never evaluated: a formula cell gives the value the workbook stored for it
 * when it was last saved, and a formula with no stored value is an empty cell.
 *
 * **Which sheet:** the first visible worksheet, in tab order. A hidden or very hidden sheet is never unpacked,
 * so nothing an admin cannot see in the file can reach Nexus. Hidden rows and columns of that sheet are read:
 * a filter hides rows, and a list with a filter left on must not lose (and so retire) rows.
 *
 * **Merged cells:** only the top-left cell of a merged range holds a value, as a spreadsheet shows it. A value
 * stored in any other cell of the range is dropped; nothing is copied down or across.
 *
 * **Budgets:** every count is checked while the part is read, and the read stops at once when one is passed.
 */

export interface XlsxReadOptions extends ArchiveCaps {
  /** Rows that hold something to keep. One more than that sets `truncated` and stops the read. */
  keepRows: number;
  /** Most `<row>` elements of the sheet, empty ones included. */
  maxSheetRows: number;
  /** Most `<c>` elements of the sheet, most shared strings, and most cells under merged ranges. */
  maxSheetCells: number;
  /** A text longer than this is cut one character past it: enough for the validator to say "too long". */
  maxCellChars: number;
}

export const XLSX_PROBLEMS = [
  'not_readable',
  'not_a_workbook',
  'unpacked_too_large',
  'macros',
  'too_many_rows',
  'too_many_cells',
] as const;
export type XlsxProblem = (typeof XLSX_PROBLEMS)[number];

export type XlsxRead = { ok: true; sheet: RawSheet } | { ok: false; problem: XlsxProblem };

const MAX_SHEETS = 1_000;
const MAX_RELATIONSHIPS = 5_000;
/** A workbook holds at most 64,000 cell styles. */
const MAX_CELL_STYLES = 65_536;
const MAX_NUMBER_FORMATS = 10_000;
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const MACRO_CONTENT = ['macroenabled', 'vbaproject', 'macrosheet'];

const fail = (problem: XlsxProblem): XlsxRead => ({ ok: false, problem });
const stop = (problem: XlsxProblem): never => {
  throw new StopRead<XlsxProblem>(problem);
};

/** Runs a read and turns a stop into its problem. `not_readable` when the XML itself is bad. */
function guarded(xml: Buffer, handlers: Parameters<typeof readXml>[1]): XlsxProblem | null {
  try {
    return readXml(xml, handlers) ? null : 'not_readable';
  } catch (error) {
    if (error instanceof StopRead) return (error as StopRead<XlsxProblem | null>).outcome;
    throw error;
  }
}

/** A whole number written in digits only, or NaN. */
function wholeNumber(text: string | undefined): number {
  return text !== undefined && /^[0-9]{1,9}$/.test(text) ? Number(text) : Number.NaN;
}

/** `B7` as a column index from 0 and a row number from 1, or null. */
function cellRef(ref: string): { column: number; row: number } | null {
  const match = /^\$?([A-Z]{1,3})\$?([0-9]{1,7})$/.exec(ref);
  if (!match) return null;
  let column = 0;
  for (const letter of match[1] as string) column = column * 26 + (letter.charCodeAt(0) - 64);
  const row = Number(match[2]);
  if (column < 1 || column > MAX_COLUMN || row < 1 || row > MAX_ROW) return null;
  return { column: column - 1, row };
}

interface Relationship {
  type: string;
  target: string;
  external: boolean;
}

function readRelationships(xml: Buffer): Map<string, Relationship> | XlsxProblem {
  const relationships = new Map<string, Relationship>();
  const problem = guarded(xml, {
    open: (name, attributes, depth) => {
      if (name !== 'Relationship' || depth !== 2) return;
      if (relationships.size >= MAX_RELATIONSHIPS) stop('not_readable');
      const id = attr(attributes, 'Id');
      if (id === undefined) return;
      relationships.set(id, {
        type: attr(attributes, 'Type') ?? '',
        target: attr(attributes, 'Target') ?? '',
        external: attr(attributes, 'TargetMode') === 'External',
      });
    },
  });
  return problem ?? relationships;
}

/** The part a relationship target names, seen from the folder `base` (`xl/` or the root). */
function resolveTarget(base: string, target: string): string | null {
  const path = target.startsWith('/') ? target.slice(1) : base + target;
  return path.split('/').some((step) => step === '..' || step === '.' || step === '') ? null : path;
}

interface WorkbookSheet {
  state: string;
  relationshipId: string | undefined;
}

function readWorkbook(xml: Buffer): { sheets: WorkbookSheet[]; date1904: boolean } | XlsxProblem {
  const sheets: WorkbookSheet[] = [];
  let date1904 = false;
  let inSheets = false;
  const problem = guarded(xml, {
    open: (name, attributes, depth) => {
      if (name === 'workbookPr' && depth === 2) date1904 = isTrue(attr(attributes, 'date1904'));
      else if (name === 'sheets' && depth === 2) inSheets = true;
      else if (name === 'sheet' && inSheets && depth === 3) {
        if (sheets.length >= MAX_SHEETS) stop('not_readable');
        sheets.push({
          state: attr(attributes, 'state') ?? 'visible',
          relationshipId: relationshipId(attributes),
        });
      }
    },
    close: (name, depth) => {
      if (name === 'sheets' && depth === 2) inSheets = false;
    },
  });
  return problem ?? { sheets, date1904 };
}

/** For each cell style, in order: does it show a number as a date? */
function readDateStyles(xml: Buffer): boolean[] | XlsxProblem {
  const custom: CustomFormats = new Map();
  const formatIds: number[] = [];
  let inFormats = false;
  let inCellStyles = false;
  const problem = guarded(xml, {
    open: (name, attributes, depth) => {
      if (depth === 2) {
        if (name === 'numFmts') inFormats = true;
        else if (name === 'cellXfs') inCellStyles = true;
      } else if (depth === 3 && name === 'numFmt' && inFormats) {
        if (custom.size >= MAX_NUMBER_FORMATS) stop('not_readable');
        const id = wholeNumber(attr(attributes, 'numFmtId'));
        if (!Number.isNaN(id)) custom.set(id, attr(attributes, 'formatCode') ?? '');
      } else if (depth === 3 && name === 'xf' && inCellStyles) {
        if (formatIds.length >= MAX_CELL_STYLES) stop('not_readable');
        const id = wholeNumber(attr(attributes, 'numFmtId'));
        formatIds.push(Number.isNaN(id) ? 0 : id);
      }
    },
    close: (name, depth) => {
      if (depth !== 2) return;
      if (name === 'numFmts') inFormats = false;
      else if (name === 'cellXfs') inCellStyles = false;
    },
  });
  return problem ?? formatIds.map((id) => isDateFormat(id, custom));
}

/** Collects the text of one string and stops growing one character past the cap. */
class TextBuffer {
  private parts: string[] = [];
  private length = 0;

  constructor(private readonly max: number) {}

  add(text: string): void {
    if (this.length > this.max) return;
    const room = this.max + 1 - this.length;
    this.parts.push(text.length > room ? text.slice(0, room) : text);
    this.length += Math.min(text.length, room);
  }

  take(): string {
    const text = this.parts.length === 1 ? (this.parts[0] as string) : this.parts.join('');
    this.parts = [];
    this.length = 0;
    return text;
  }
}

interface SharedStrings {
  strings: string[];
  /** There were more strings than the cell budget: the rest was not read. */
  cut: boolean;
}

/**
 * The shared strings, in order. Rich text is its runs joined; phonetic text (`rPh`) is not part of it. At most
 * as many strings as the cell budget are kept. A list with far too many rows has more: the read stops there,
 * and the sheet reader still gets to say `too_many_rows`, which is the answer the person can act on.
 */
function readSharedStrings(xml: Buffer, options: XlsxReadOptions): SharedStrings | XlsxProblem {
  const strings: string[] = [];
  let cut = false;
  const buffer = new TextBuffer(options.maxCellChars);
  let inItem = false;
  let inPhonetic = false;
  let inText = false;
  const problem = guarded(xml, {
    open: (name, _attributes, depth) => {
      if (name === 'si' && depth === 2) {
        if (strings.length >= options.maxSheetCells) {
          cut = true;
          throw new StopRead<XlsxProblem | null>(null);
        }
        inItem = true;
      } else if (name === 'rPh') inPhonetic = true;
      else if (name === 't') inText = inItem && !inPhonetic;
    },
    close: (name, depth) => {
      if (name === 'si' && depth === 2) {
        strings.push(decodeEscapes(buffer.take()));
        inItem = false;
      } else if (name === 'rPh') inPhonetic = false;
      else if (name === 't') inText = false;
    },
    wantsText: () => inText,
    text: (text) => buffer.add(text),
  });
  return problem ?? { strings, cut };
}

interface Merge {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

interface SheetContext {
  options: XlsxReadOptions;
  sharedStrings: string[];
  sharedStringsCut: boolean;
  dateStyles: boolean[];
  date1904: boolean;
}

function cellValue(
  type: string | undefined,
  style: number,
  value: string | null,
  inline: string | null,
  context: SheetContext,
): RawCell {
  if (type === 'inlineStr') return inline === null ? null : decodeEscapes(inline);
  if (value === null) return null;
  switch (type) {
    case 's': {
      const text = context.sharedStrings[wholeNumber(value.trim())];
      if (text !== undefined) return text;
      // A string past the ones that were kept: the workbook has more text than a list of this size can.
      return stop(
        context.sharedStringsCut && /^[0-9]{1,9}$/.test(value.trim())
          ? 'too_many_cells'
          : 'not_readable',
      );
    }
    case 'str':
      return decodeEscapes(value);
    // An ISO 8601 date written as text (the strict form of the format): the date reader takes ISO text.
    case 'd':
      return value.trim();
    case 'b':
      return value.trim() === '1';
    case 'e':
      return { error: value.trim() || '#VALUE!' };
    case undefined:
    case 'n': {
      const text = value.trim();
      if (text === '') return null;
      const number = Number(text);
      if (!Number.isFinite(number)) return { error: '#NUM!' };
      return context.dateStyles[style] === true ? serialToDate(number, context.date1904) : number;
    }
    default:
      return { error: '#VALUE!' };
  }
}

function readSheet(xml: Buffer, context: SheetContext): RawSheet | XlsxProblem {
  const { options } = context;
  const rows: RawRow[] = [];
  const merges: Merge[] = [];
  let truncated = false;
  let physicalRows = 0;
  let cellCount = 0;
  let mergedCells = 0;

  let inSheetData = false;
  let inMerges = false;
  let row: RawRow | null = null;
  let lastRow = 0;
  let lastColumn = -1;
  let inCell = false;
  let column = 0;
  let type: string | undefined;
  let style = 0;
  let inValue = false;
  let inInline = false;
  let inPhonetic = false;
  let inInlineText = false;
  let hasValue = false;
  let hasInline = false;
  const value = new TextBuffer(options.maxCellChars);
  const inline = new TextBuffer(options.maxCellChars);

  const problem = guarded(xml, {
    open: (name, attributes, depth) => {
      if (!inSheetData) {
        // Only the sheetData and the mergeCells of the worksheet itself: never one deeper down.
        if (name === 'sheetData' && depth === 2) inSheetData = true;
        else if (name === 'mergeCells' && depth === 2) inMerges = true;
        else if (name === 'mergeCell' && inMerges && depth === 3) {
          const ends = (attr(attributes, 'ref') ?? '').split(':');
          const first = cellRef(ends[0] ?? '');
          const last = ends.length === 1 ? first : cellRef(ends[1] ?? '');
          if (
            ends.length > 2 ||
            !first ||
            !last ||
            last.row < first.row ||
            last.column < first.column
          ) {
            return stop('not_readable');
          }
          // A merged range is walked cell by cell later, so its size is part of the cell budget.
          mergedCells += (last.row - first.row + 1) * (last.column - first.column + 1);
          if (mergedCells > options.maxSheetCells) stop('too_many_cells');
          merges.push({ top: first.row, left: first.column, bottom: last.row, right: last.column });
        }
        return;
      }
      if (name === 'row' && depth === 3 && row === null) {
        physicalRows += 1;
        if (physicalRows > options.maxSheetRows) stop('too_many_rows');
        const written = attr(attributes, 'r');
        const number = written === undefined ? lastRow + 1 : wholeNumber(written);
        // Rows come in order, each once. Anything else could be read two ways.
        if (Number.isNaN(number) || number <= lastRow || number > MAX_ROW) stop('not_readable');
        lastRow = number;
        lastColumn = -1;
        row = { row: number, cells: new Map() };
      } else if (name === 'c' && depth === 4 && row !== null && !inCell) {
        cellCount += 1;
        if (cellCount > options.maxSheetCells) stop('too_many_cells');
        const written = attr(attributes, 'r');
        const ref = written === undefined ? null : cellRef(written);
        if (written !== undefined && (ref === null || ref.row !== row.row)) stop('not_readable');
        column = ref === null ? lastColumn + 1 : ref.column;
        if (column <= lastColumn || column >= MAX_COLUMN) stop('not_readable');
        lastColumn = column;
        type = attr(attributes, 't');
        const styleIndex = wholeNumber(attr(attributes, 's'));
        style = Number.isNaN(styleIndex) ? 0 : styleIndex;
        inCell = true;
        hasValue = false;
        hasInline = false;
      } else if (inCell) {
        if (name === 'v' && depth === 5) {
          inValue = true;
          hasValue = true;
        } else if (name === 'is' && depth === 5) {
          inInline = true;
          hasInline = true;
        } else if (name === 'rPh') inPhonetic = true;
        else if (name === 't') inInlineText = inInline && !inPhonetic;
      }
    },
    close: (name, depth) => {
      if (!inSheetData) {
        if (name === 'mergeCells' && depth === 2) inMerges = false;
        return;
      }
      if (name === 'v') inValue = false;
      else if (name === 't') inInlineText = false;
      else if (name === 'rPh') inPhonetic = false;
      else if (name === 'is') inInline = false;
      else if (name === 'c' && depth === 4 && inCell && row !== null) {
        inCell = false;
        const text = hasValue ? value.take() : null;
        const inlineText = hasInline ? inline.take() : null;
        const cell = cellValue(type, style, text, inlineText, context);
        if (cell !== null && cell !== '') row.cells.set(column, cell);
      } else if (name === 'row' && depth === 3 && row !== null) {
        if (row.cells.size > 0) {
          if (rows.length >= options.keepRows) {
            // More rows than the limit: the answer is known, and the rest of the sheet is not read.
            truncated = true;
            throw new StopRead<XlsxProblem | null>(null);
          }
          rows.push(row);
        }
        row = null;
      } else if (name === 'sheetData' && depth === 2) inSheetData = false;
    },
    wantsText: () => inValue || inInlineText,
    text: (text) => (inValue ? value : inline).add(text),
  });
  if (problem !== null) return problem;
  if (truncated) return { rows, truncated };

  // Only the top-left cell of a merged range holds a value. The work is bounded by the cell budget above.
  for (const merge of merges) {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((rows[middle] as RawRow).row < merge.top) low = middle + 1;
      else high = middle;
    }
    for (let at = low; at < rows.length && (rows[at] as RawRow).row <= merge.bottom; at += 1) {
      const cells = (rows[at] as RawRow).cells;
      const isTop = (rows[at] as RawRow).row === merge.top;
      for (let index = merge.left; index <= merge.right; index += 1) {
        if (!(isTop && index === merge.left)) cells.delete(index);
      }
    }
  }
  return { rows: rows.filter((kept) => kept.cells.size > 0), truncated };
}

function part(archive: XlsxArchive, name: string): Buffer | XlsxProblem {
  return archive.read(name);
}

/**
 * Reads the first visible sheet of a workbook: the rows that hold something, at most `keepRows`. Never throws
 * for what the bytes hold.
 */
export function readXlsx(bytes: Uint8Array, options: XlsxReadOptions): XlsxRead {
  const opening = openXlsxArchive(bytes, options);
  if (!opening.ok) return fail(opening.problem);
  const { archive } = opening;

  const contentTypes = part(archive, CONTENT_TYPES_PART);
  if (typeof contentTypes === 'string') return fail(contentTypes);
  if (isUnsafeXml(contentTypes)) return fail('not_readable');
  const types = contentTypes.toString('latin1').toLowerCase();
  if (MACRO_CONTENT.some((mark) => types.includes(mark))) return fail('macros');

  const rootRelsXml = part(archive, ROOT_RELS_PART);
  if (typeof rootRelsXml === 'string') return fail(rootRelsXml);
  const rootRels = readRelationships(rootRelsXml);
  if (typeof rootRels === 'string') return fail(rootRels);
  const main = [...rootRels.values()].find((rel) => rel.type.endsWith('/officeDocument'));
  if (!main || main.external || resolveTarget('', main.target) !== WORKBOOK_PART) {
    return fail('not_a_workbook');
  }

  const workbookXml = part(archive, WORKBOOK_PART);
  if (typeof workbookXml === 'string') return fail(workbookXml);
  const workbook = readWorkbook(workbookXml);
  if (typeof workbook === 'string') return fail(workbook);

  const workbookRelsXml = part(archive, WORKBOOK_RELS_PART);
  if (typeof workbookRelsXml === 'string') return fail(workbookRelsXml);
  const workbookRels = readRelationships(workbookRelsXml);
  if (typeof workbookRels === 'string') return fail(workbookRels);

  // The first visible worksheet, in tab order. A chart sheet is not a list.
  let sheetPart: string | null = null;
  for (const sheet of workbook.sheets) {
    if (sheet.state !== 'visible') continue;
    const rel =
      sheet.relationshipId === undefined ? undefined : workbookRels.get(sheet.relationshipId);
    if (!rel) return fail('not_readable');
    if (!rel.type.endsWith('/worksheet')) continue;
    const target = rel.external ? null : resolveTarget('xl/', rel.target);
    if (target === null || !WORKSHEET_PART.test(target) || !archive.has(target)) {
      return fail('not_readable');
    }
    sheetPart = target;
    break;
  }
  if (sheetPart === null) return { ok: true, sheet: { rows: [], truncated: false } };

  let dateStyles: boolean[] = [];
  if (archive.has('xl/styles.xml')) {
    const xml = part(archive, 'xl/styles.xml');
    if (typeof xml === 'string') return fail(xml);
    const styles = readDateStyles(xml);
    if (typeof styles === 'string') return fail(styles);
    dateStyles = styles;
  }

  let sharedStrings: string[] = [];
  let sharedStringsCut = false;
  if (archive.has('xl/sharedStrings.xml')) {
    const xml = part(archive, 'xl/sharedStrings.xml');
    if (typeof xml === 'string') return fail(xml);
    const strings = readSharedStrings(xml, options);
    if (typeof strings === 'string') return fail(strings);
    sharedStrings = strings.strings;
    sharedStringsCut = strings.cut;
  }

  const sheetXml = part(archive, sheetPart);
  if (typeof sheetXml === 'string') return fail(sheetXml);
  const sheet = readSheet(sheetXml, {
    options,
    sharedStrings,
    sharedStringsCut,
    dateStyles,
    date1904: workbook.date1904,
  });
  if (typeof sheet === 'string') return fail(sheet);
  return { ok: true, sheet };
}
