import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isDateFormat, isDateFormatCode, serialToDate } from '../src/number-formats.js';
import { decodeEscapes } from '../src/xml.js';
import { openXlsxArchive } from '../src/zip-guard.js';
import type { MaterialsSheetColumnMap } from '../src/index.js';
import {
  DATE_STYLE,
  HEADER,
  SMALL_HEADER_ROW,
  SMALL_MAP,
  asParsed,
  asRefused,
  asRejected,
  contentTypesXml,
  goodRow,
  handEntries,
  handWorkbook,
  inlineRow,
  parse,
  sharedStringsXml,
  sheetXml,
  stylesXml,
  workbookRelsXml,
  workbookXml,
  xlsx,
  zip,
} from './helpers.js';

const small = { columnMap: SMALL_MAP };
const GOOD = SMALL_HEADER_ROW + inlineRow(2, ['A-1', 'P', 'S']);
const DATE_MAP: MaterialsSheetColumnMap = {
  columns: { ...SMALL_MAP.columns, orderDate: 'Order date' },
};
const DATE_HEADER = inlineRow(1, ['Serial No', 'Package', 'Status', 'Order date']);
const dateRow = (cell: string): string =>
  `<row r="2"><c r="A2" t="inlineStr"><is><t>A</t></is></c><c r="B2" t="inlineStr"><is><t>P</t></is></c>` +
  `<c r="C2" t="inlineStr"><is><t>S</t></is></c>${cell}</row>`;

async function orderDate(sheetData: string, extra: Parameters<typeof handWorkbook>[0] = {}) {
  const result = await parse(handWorkbook({ sheet: sheetXml(sheetData), ...extra }), {
    columnMap: DATE_MAP,
  });
  return result.outcome === 'parsed' ? result.rows[0]?.orderDate : result;
}

/** Parses, and fails the test if it takes longer than a file of a few KiB ever should. */
async function quick(bytes: Uint8Array, limitMs = 1500) {
  const started = performance.now();
  const result = await parse(bytes, small);
  expect(performance.now() - started).toBeLessThan(limitMs);
  return result;
}

describe('ranges are never expanded (review H2)', () => {
  // Each of these is a file of a few KiB that made a spreadsheet library hang or run out of memory. The reader
  // never looks at the part of the sheet that holds the range, so the list reads as if it were not there.
  const ignored: Record<string, Parameters<typeof handWorkbook>[0]> = {
    'a data validation over the whole sheet': {
      sheet: sheetXml(
        GOOD,
        '<dataValidations count="1"><dataValidation type="list" allowBlank="1" sqref="A1:XFD1048576">' +
          '<formula1>"a,b"</formula1></dataValidation></dataValidations>',
      ),
    },
    'an honest drop-down over a whole column': {
      sheet: sheetXml(
        GOOD,
        '<dataValidations count="1"><dataValidation type="list" sqref="C2:C1048576">' +
          '<formula1>"Ordered,Delivered"</formula1></dataValidation></dataValidations>',
      ),
    },
    'a conditional format over the whole sheet': {
      sheet: sheetXml(
        GOOD,
        '<conditionalFormatting sqref="A1:XFD1048576"><cfRule type="expression" priority="1">' +
          '<formula>1</formula></cfRule></conditionalFormatting>',
      ),
    },
    'a defined name over the whole sheet': {
      workbook: workbookXml([{}], {
        after:
          '<definedNames><definedName name="x">Sheet1!$A$1:$XFD$1048576</definedName></definedNames>',
      }),
    },
    'twenty thousand defined names': {
      workbook: workbookXml([{}], {
        after: `<definedNames>${Array.from({ length: 20_000 }, (_, i) => `<definedName name="n${i}">Sheet1!$A$1:$Z$1000</definedName>`).join('')}</definedNames>`,
      }),
    },
    'two hundred thousand column definitions': {
      sheet: sheetXml(
        GOOD,
        '',
        `<cols>${'<col min="1" max="16384" width="9" customWidth="1"/>'.repeat(200_000)}</cols>`,
      ),
    },
    'half a million hyperlinks': {
      sheet: sheetXml(
        GOOD,
        `<hyperlinks>${'<hyperlink ref="A1" r:id="rId1"/>'.repeat(500_000)}</hyperlinks>`,
      ),
    },
    'rows and cells inside an extension list': {
      sheet: sheetXml(
        GOOD,
        `<extLst><ext><sheetData>${inlineRow(3, ['EVIL-1', 'P', 'S'])}</sheetData><mergeCell ref="A1:C2"/></ext></extLst>`,
      ),
    },
  };

  it.each(Object.keys(ignored))('%s is not read, and the list is', async (name) => {
    const result = asParsed(await quick(handWorkbook(ignored[name]), 4000));
    expect(result.rows.map((row) => row.serialNo)).toEqual(['A-1']);
  });

  it('a merged range over the whole sheet, or a whole column, is refused at once', async () => {
    for (const ref of ['E1:XFD1048576', 'E1:E1048576', 'A1:XFD100']) {
      const bytes = handWorkbook({
        sheet: sheetXml(GOOD, `<mergeCells count="1"><mergeCell ref="${ref}"/></mergeCells>`),
      });
      expect(asRefused(await quick(bytes)).reason, ref).toBe('too_many_cells');
    }
  });

  it('many merged ranges are refused once they cover more cells than the budget', async () => {
    const merges = Array.from({ length: 5_000 }, () => '<mergeCell ref="A1:Z100"/>').join('');
    const bytes = handWorkbook({ sheet: sheetXml(GOOD, `<mergeCells>${merges}</mergeCells>`) });
    expect(asRefused(await quick(bytes)).reason).toBe('too_many_cells');
  });

  it('a merged range that makes no sense is refused', async () => {
    for (const ref of ['B2:A1', 'A0:B2', 'A1:XFE1', 'A1:B2:C3x', '']) {
      const bytes = handWorkbook({
        sheet: sheetXml(GOOD, `<mergeCells><mergeCell ref="${ref}"/></mergeCells>`),
      });
      expect(asRefused(await quick(bytes)).reason, ref).toBe('not_readable');
    }
  });

  it('a cell at the far corner of the sheet is one cell, not a grid', async () => {
    const far = handWorkbook({
      sheet: sheetXml(
        `${SMALL_HEADER_ROW}<row r="1048576"><c r="XFD1048576" t="inlineStr"><is><t>x</t></is></c></row>`,
      ),
    });
    expect(asRejected(await quick(far)).rowErrors).toContainEqual({
      row: 0,
      column: '[XFD]',
      code: 'unknown_column',
    });
  });

  it('millions of rich text runs in one shared string cost one string', async () => {
    const strings = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si>${'<r><t>a</t></r>'.repeat(1_000_000)}</si></sst>`;
    const sheet = sheetXml(
      `${SMALL_HEADER_ROW}<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>0</v></c><c r="C2" t="inlineStr"><is><t>S</t></is></c></row>`,
    );
    const result = asRejected(await quick(handWorkbook({ sharedStrings: strings, sheet }), 8000));
    expect(result.rowErrors).toEqual([
      { row: 2, column: 'Serial No', code: 'too_long' },
      { row: 2, column: 'Package', code: 'too_long' },
    ]);
  }, 60_000);

  it('a shared string of 20 MiB is cut one character past the cell limit', async () => {
    const strings = sharedStringsXml(['a'.repeat(20 * 1024 * 1024)]);
    const sheet = sheetXml(
      `${SMALL_HEADER_ROW}<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="inlineStr"><is><t>P</t></is></c><c r="C2" t="inlineStr"><is><t>S</t></is></c></row>`,
    );
    const result = asRejected(await quick(handWorkbook({ sharedStrings: strings, sheet }), 8000));
    expect(result.rowErrors).toEqual([{ row: 2, column: 'Serial No', code: 'too_long' }]);
  }, 60_000);

  it('more shared strings, cell styles or number formats than any workbook has are refused', async () => {
    const xf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>';
    expect(
      asRefused(await quick(handWorkbook({ styles: stylesXml(xf.repeat(70_000)) }), 4000)).reason,
    ).toBe('not_readable');
    const formats = `<numFmts>${Array.from({ length: 10_001 }, (_, i) => `<numFmt numFmtId="${200 + i}" formatCode="0"/>`).join('')}</numFmts>`;
    expect(
      asRefused(await quick(handWorkbook({ styles: stylesXml('', formats) }), 4000)).reason,
    ).toBe('not_readable');
  });

  it('keeps no more shared strings than the cell budget, and refuses a cell that points past them', async () => {
    const strings = sharedStringsXml(Array.from({ length: 2_000 }, (_, i) => `s${i}`));
    const limits = { maxRows: 50 };
    const cell = (index: number): string =>
      sheetXml(
        `${SMALL_HEADER_ROW}<row r="2"><c r="A2" t="s"><v>${index}</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="s"><v>2</v></c></row>`,
      );
    // The budget here is (50 + 21) rows of 13 columns = 923 strings.
    const inside = await parse(handWorkbook({ sharedStrings: strings, sheet: cell(900) }), {
      ...small,
      limits,
    });
    expect(asParsed(inside).rows[0]?.serialNo).toBe('s900');
    const past = await parse(handWorkbook({ sharedStrings: strings, sheet: cell(1_500) }), {
      ...small,
      limits,
    });
    expect(asRefused(past).reason).toBe('too_many_cells');
    const nowhere = await parse(handWorkbook({ sharedStrings: strings, sheet: cell(5_000) }), {
      ...small,
      limits,
    });
    expect(asRefused(nowhere).reason).toBe('too_many_cells');
  });

  it('more cells than the row limit and the map allow are refused while the sheet is read', async () => {
    const cells = '<c><v>1</v></c>'.repeat(60);
    const rows = Array.from({ length: 80 }, (_, i) => `<row r="${i + 1}">${cells}</row>`).join('');
    const result = await parse(handWorkbook({ sheet: sheetXml(rows) }), {
      ...small,
      limits: { maxRows: 100 },
    });
    expect(asRefused(result).reason).toBe('too_many_cells');
  });

  it('far too many empty rows are too many rows', async () => {
    const rows = Array.from({ length: 1_000 }, (_, i) => `<row r="${i + 3}"/>`).join('');
    const result = await parse(handWorkbook({ sheet: sheetXml(GOOD + rows) }), {
      ...small,
      limits: { maxRows: 100 },
    });
    expect(asRejected(result).rowErrors).toEqual([{ row: 0, column: '', code: 'too_many_rows' }]);
  });
});

describe('dates of a workbook', () => {
  const dateCell = (value: number | string, style = DATE_STYLE): string =>
    `<c r="D2" s="${style}"><v>${value}</v></c>`;

  it('reads a date serial of the 1900 date system', async () => {
    expect(await orderDate(DATE_HEADER + dateRow(dateCell(46378)))).toBe('2026-12-22');
    expect(await orderDate(DATE_HEADER + dateRow(dateCell('46378.99999')))).toBe('2026-12-22');
  });

  it('reads the same day from a workbook in the 1904 date system', async () => {
    const workbook = workbookXml([{}], { properties: '<workbookPr date1904="1"/>' });
    expect(await orderDate(DATE_HEADER + dateRow(dateCell(44916)), { workbook })).toBe(
      '2026-12-22',
    );
    const spelled = workbookXml([{}], { properties: '<workbookPr date1904="true"/>' });
    expect(await orderDate(DATE_HEADER + dateRow(dateCell(44916)), { workbook: spelled })).toBe(
      '2026-12-22',
    );
    // The same number without the switch is four years and a day earlier.
    expect(await orderDate(DATE_HEADER + dateRow(dateCell(44916)))).toBe('2022-12-21');
  });

  it('a number is a date only when its cell style has a date format', async () => {
    // No style, and a style of cellStyleXfs that has a date format but is not a cell style: a bare number.
    const bare = await orderDate(DATE_HEADER + dateRow('<c r="D2"><v>46378</v></c>'));
    expect(bare).toMatchObject({ rowErrors: [{ row: 2, column: 'Order date', code: 'bad_date' }] });

    const custom = stylesXml(
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
        '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0"/>',
      '<numFmts count="2"><numFmt numFmtId="164" formatCode="[$-409]d\\-mmm\\-yyyy;@"/>' +
        '<numFmt numFmtId="165" formatCode="#,##0.00 &quot;days&quot;"/></numFmts>',
    );
    expect(await orderDate(DATE_HEADER + dateRow(dateCell(46378, 2)), { styles: custom })).toBe(
      '2026-12-22',
    );
    const notDate = await orderDate(DATE_HEADER + dateRow(dateCell(46378, 3)), { styles: custom });
    expect(notDate).toMatchObject({ rowErrors: [{ code: 'bad_date' }] });
  });

  it('an invalid date is a bad date, not a guess and not a crash', async () => {
    for (const value of ['1e300', '9e99', '-1e300', 'abc', 'Infinity']) {
      const result = await orderDate(DATE_HEADER + dateRow(dateCell(value)));
      expect(result, value).toMatchObject({
        rowErrors: [{ row: 2, column: 'Order date', code: 'bad_date' }],
      });
    }
  });

  it('reads an ISO date cell (t="d") of the strict format', async () => {
    expect(
      await orderDate(DATE_HEADER + dateRow('<c r="D2" t="d"><v>2026-12-22T00:00:00Z</v></c>')),
    ).toBe('2026-12-22');
  });

  it('knows which number formats are dates', () => {
    const custom = new Map<number, string>();
    expect(
      [14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47, 27, 36, 50, 58].every((id) =>
        isDateFormat(id, custom),
      ),
    ).toBe(true);
    expect(
      [0, 1, 2, 9, 10, 11, 37, 44, 48, 49, 59, 164].some((id) => isDateFormat(id, custom)),
    ).toBe(false);
    for (const code of [
      'yyyy-mm-dd',
      'dd/mm/yyyy',
      'd-mmm-yy',
      'h:mm AM/PM',
      '[h]:mm:ss',
      '[$-F800]dddd, mmmm dd, yyyy',
      'mm:ss.0',
    ]) {
      expect(isDateFormatCode(code), code).toBe(true);
    }
    for (const code of [
      'General',
      '0.00',
      '#,##0',
      '0%',
      '0.00E+00',
      '@',
      '[Red]0.00',
      '0 "days"',
      '_(* #,##0_)',
      '0\\d',
      '[$€-2] #,##0',
    ]) {
      expect(isDateFormatCode(code), code).toBe(false);
    }
  });

  it('turns a serial into the day as written', () => {
    expect(serialToDate(46378, false).toISOString()).toBe('2026-12-22T00:00:00.000Z');
    expect(serialToDate(46378.5, false).toISOString()).toBe('2026-12-22T12:00:00.000Z');
    expect(serialToDate(44916, true).toISOString()).toBe('2026-12-22T00:00:00.000Z');
    expect(Number.isNaN(serialToDate(1e300, false).getTime())).toBe(true);
  });
});

describe('cells', () => {
  const cellsRow = (cells: string): string => `<row r="2">${cells}</row>`;

  it('reads every cell type as its stored value', async () => {
    const sheet = sheetXml(
      SMALL_HEADER_ROW +
        cellsRow(
          '<c r="A2" t="s"><v>0</v></c>' +
            '<c r="B2" t="str"><f>A2&amp;"!"</f><v>shared!</v></c>' +
            '<c r="C2" t="b"><v>1</v></c>',
        ) +
        '<row r="3"><c r="A3"><v>7</v></c><c r="B3"><f>1/3</f><v>0.333333333333333</v></c><c r="C3" t="n"><v> 12 </v></c></row>',
    );
    const rows = asParsed(
      await parse(handWorkbook({ sheet, sharedStrings: sharedStringsXml(['shared']) }), small),
    ).rows;
    expect(rows.map((row) => [row.serialNo, row.package, row.status])).toEqual([
      ['shared', 'shared!', 'TRUE'],
      ['7', '0.333333333333333', '12'],
    ]);
  });

  it('never reads a formula: only the stored value beside it', async () => {
    const sheet = sheetXml(
      SMALL_HEADER_ROW +
        cellsRow(
          '<c r="A2" t="str"><f>"EVIL-FORMULA"</f><v>A-1</v></c>' +
            '<c r="B2" t="inlineStr"><is><t>P</t></is></c>' +
            '<c r="C2" t="str"><f t="shared" ref="C2:C9" si="0">WEBSERVICE("http://x.invalid")</f><v>S</v></c>',
        ),
    );
    const result = asParsed(await parse(handWorkbook({ sheet }), small));
    expect(JSON.stringify(result)).not.toContain('EVIL');
    expect(JSON.stringify(result)).not.toContain('WEBSERVICE');
    expect(result.rows[0]).toMatchObject({ serialNo: 'A-1', status: 'S' });
  });

  it('reads cells with no reference by their place, as some writers leave them out', async () => {
    const sheet = sheetXml(
      '<row><c t="inlineStr"><is><t>Serial No</t></is></c><c t="inlineStr"><is><t>Package</t></is></c><c t="inlineStr"><is><t>Status</t></is></c></row>' +
        '<row><c t="inlineStr"><is><t>A-1</t></is></c><c t="inlineStr"><is><t>P</t></is></c><c t="inlineStr"><is><t>S</t></is></c></row>',
    );
    const result = asParsed(await parse(handWorkbook({ sheet }), small));
    expect(result.rows).toEqual([
      expect.objectContaining({ row: 2, serialNo: 'A-1', status: 'S' }),
    ]);
  });

  it('reads a workbook whose XML uses a prefix for every element', async () => {
    const sheet =
      '<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>' +
      (SMALL_HEADER_ROW + inlineRow(2, ['A-1', 'P', 'S']))
        .replaceAll('<', '<x:')
        .replaceAll('<x:/', '</x:') +
      '</x:sheetData></x:worksheet>';
    expect(asParsed(await parse(handWorkbook({ sheet }), small)).rows[0]?.serialNo).toBe('A-1');
  });

  it('gives back the characters a workbook writes as _xHHHH_', async () => {
    expect(decodeEscapes('line 1_x000D__x000A_line 2')).toBe('line 1\r\nline 2');
    expect(decodeEscapes('a_x005F_x000D_b')).toBe('a_x000D_b');
    expect(decodeEscapes('plain_text_x')).toBe('plain_text_x');
    const bytes = await xlsx([HEADER, ['A-1', 'P', 'S', 'line 1_x000D__x000A_line 2']]);
    expect(asParsed(await parse(bytes)).rows[0]?.description).toBe('line 1\r\nline 2');
  });

  it('refuses a sheet that could be read two ways', async () => {
    const bad: Record<string, string> = {
      'rows out of order': inlineRow(2, ['A-1', 'P', 'S']) + SMALL_HEADER_ROW,
      'a row twice':
        SMALL_HEADER_ROW + inlineRow(2, ['A-1', 'P', 'S']) + inlineRow(2, ['A-2', 'P', 'S']),
      'a cell twice': `${SMALL_HEADER_ROW}<row r="2"><c r="A2"><v>1</v></c><c r="A2"><v>2</v></c></row>`,
      'a cell of another row': `${SMALL_HEADER_ROW}<row r="2"><c r="A3"><v>1</v></c></row>`,
      'a cell past the last column': `${SMALL_HEADER_ROW}<row r="2"><c r="XFE2"><v>1</v></c></row>`,
      'a row past the last row': `${SMALL_HEADER_ROW}<row r="1048577"><c><v>1</v></c></row>`,
      'a shared string that is not there': `${SMALL_HEADER_ROW}<row r="2"><c r="A2" t="s"><v>5</v></c></row>`,
      'a shared string index that is no number': `${SMALL_HEADER_ROW}<row r="2"><c r="A2" t="s"><v>-1</v></c></row>`,
    };
    for (const [what, sheetData] of Object.entries(bad)) {
      const result = await parse(handWorkbook({ sheet: sheetXml(sheetData) }), small);
      expect(asRefused(result).reason, what).toBe('not_readable');
    }
  });

  it('refuses XML with a DOCTYPE or an entity, in any part it reads, and UTF-16 XML', async () => {
    const laughs =
      '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]>' +
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>&lol2;</t></si></sst>';
    expect(asRefused(await parse(handWorkbook({ sharedStrings: laughs }), small)).reason).toBe(
      'not_readable',
    );
    const doctypeSheet = `<!DOCTYPE worksheet [<!ENTITY a "EVIL">]>${sheetXml(GOOD)}`;
    expect(asRefused(await parse(handWorkbook({ sheet: doctypeSheet }), small)).reason).toBe(
      'not_readable',
    );
    const unknownEntity = sheetXml(SMALL_HEADER_ROW + inlineRow(2, ['&nope;', 'P', 'S']));
    expect(asRefused(await parse(handWorkbook({ sheet: unknownEntity }), small)).reason).toBe(
      'not_readable',
    );
    const utf16 = Buffer.from(`\uFEFF${sheetXml(GOOD)}`, 'utf16le');
    const file = handWorkbook({ parts: [{ name: 'xl/worksheets/sheet1.xml', data: utf16 }] });
    expect(asRefused(await parse(file, small)).reason).toBe('not_readable');
    const notUtf8 = Buffer.concat([
      Buffer.from(sheetXml(SMALL_HEADER_ROW + '<row r="2"><c t="inlineStr"><is><t>')),
      Buffer.from([0xe7, 0x61]),
    ]);
    const latin = handWorkbook({ parts: [{ name: 'xl/worksheets/sheet1.xml', data: notUtf8 }] });
    expect(asRefused(await parse(latin, small)).reason).toBe('not_readable');
  });

  it('column names that are also names of object members are only names', async () => {
    const header = ['__proto__', 'constructor', 'hasOwnProperty', 'toString'];
    const bytes = await xlsx([header, ['A', 'P', 'S', 'x']]);
    const columnMap = {
      columns: { serialNo: '__proto__', package: 'constructor', status: 'hasOwnProperty' },
      ignoredColumns: ['toString'],
    };
    const result = asParsed(await parse(bytes, { columnMap }));
    expect(result.rows[0]).toMatchObject({ serialNo: 'A', package: 'P', status: 'S' });
    expect(result.ignoredColumns).toEqual(['toString']);
    expect(asRejected(await parse(bytes, small)).rowErrors).toContainEqual({
      row: 0,
      column: '__proto__',
      code: 'unknown_column',
    });
  });
});

describe('which sheet is read', () => {
  it('finds the sheet through the workbook relationships, by absolute or relative target', async () => {
    for (const target of ['worksheets/sheet7.xml', '/xl/worksheets/sheet7.xml']) {
      const entries = handEntries({ workbookRels: workbookRelsXml([target]) }).map((entry) =>
        entry.name === 'xl/worksheets/sheet1.xml'
          ? { ...entry, name: 'xl/worksheets/sheet7.xml' }
          : entry,
      );
      expect(asParsed(await parse(zip(entries), small)).rows[0]?.serialNo, target).toBe('A-1');
    }
  });

  it('refuses a sheet target that is not a sheet part of the archive', async () => {
    for (const target of [
      'worksheets/sheet2.xml',
      '../xl/worksheets/sheet1.xml',
      'media/image1.bin',
      'https://x.invalid/sheet1.xml',
    ]) {
      const file = handWorkbook({ workbookRels: workbookRelsXml([target]) });
      expect(asRefused(await parse(file, small)).reason, target).toBe('not_readable');
    }
  });

  it('skips a chart sheet and reads the first worksheet', async () => {
    const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const rels =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="rId1" Type="${REL}/chartsheet" Target="chartsheets/sheet1.xml"/>` +
      `<Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
    const file = handWorkbook({
      workbook: workbookXml([{ name: 'Chart' }, { name: 'List' }]),
      workbookRels: rels,
    });
    expect(asParsed(await parse(file, small)).rows[0]?.serialNo).toBe('A-1');
  });

  it('never unpacks a hidden sheet: a hidden sheet that is a bomb changes nothing', async () => {
    const entries = handEntries({
      workbook: workbookXml([{ name: 'Hidden', state: 'hidden' }, { name: 'List' }]),
      workbookRels: workbookRelsXml(['worksheets/sheet2.xml', 'worksheets/sheet1.xml']),
    });
    entries.push({ name: 'xl/worksheets/sheet2.xml', data: Buffer.alloc(150 * 1024 * 1024, 0x20) });
    expect(asParsed(await parse(zip(entries), small)).rows[0]?.serialNo).toBe('A-1');
  }, 60_000);

  it('refuses a workbook whose main part is somewhere else, or whose content types name macros', async () => {
    const moved = handEntries();
    const rootRels = moved.find((entry) => entry.name === '_rels/.rels');
    if (rootRels) rootRels.data = String(rootRels.data).replace('xl/workbook.xml', 'xl/other.xml');
    expect(asRefused(await parse(zip(moved), small)).reason).toBe('unsupported_type');
    const macro = handEntries();
    const types = macro.find((entry) => entry.name === '[Content_Types].xml');
    if (types)
      types.data = contentTypesXml(1).replace('sheet.main+xml', 'sheet.macroEnabled.main+xml');
    expect(asRefused(await parse(zip(macro), small)).reason).toBe('macros');
  });
});

describe('a workbook the way Excel writes it', () => {
  // Built by hand in the shape of a file saved by Excel: data descriptors on every entry, docProps, a theme,
  // shared strings with rich text and phonetic runs, a styles part with date formats, a defined name, a
  // drop-down over a whole column, a frozen pane, and a hidden lookup sheet. See also the fixture below.
  const excelLike = (): Uint8Array => {
    const entries = handEntries({
      workbook: workbookXml([{ name: 'Long lead' }, { name: 'Lists', state: 'hidden' }], {
        properties: '<workbookPr defaultThemeVersion="166925"/>',
        after:
          '<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'Long lead\'!$A$1:$D$3</definedName></definedNames><calcPr calcId="191029"/>',
      }),
      workbookRels: workbookRelsXml(['worksheets/sheet1.xml', 'worksheets/sheet2.xml']),
      sharedStrings: sharedStringsXml([
        'Serial No',
        'Package',
        'Status',
        'Order date',
        'LL-001',
        'Switchgear',
        'Ordered',
        'LL-002',
        'Chillers',
      ]),
      sheet: sheetXml(
        '<row r="1" spans="1:4"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' +
          `<row r="2" spans="1:4"><c r="A2" t="s"><v>4</v></c><c r="B2" t="s"><v>5</v></c><c r="C2" t="s"><v>6</v></c><c r="D2" s="${DATE_STYLE}"><v>46296</v></c></row>` +
          `<row r="3" spans="1:4"><c r="A3" t="s"><v>7</v></c><c r="B3" t="s"><v>8</v></c><c r="C3" t="str"><f>C2</f><v>Ordered</v></c><c r="D3" s="${DATE_STYLE}"><f>D2+30</f><v>46326</v></c></row>`,
        '<autoFilter ref="A1:D3"/><dataValidations count="1"><dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="C2:C1048576"><formula1>Lists!$A$1:$A$4</formula1></dataValidation></dataValidations><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>',
        '<dimension ref="A1:D3"/><sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols><col min="1" max="4" width="18" customWidth="1"/></cols>',
      ),
      parts: [
        { name: 'xl/worksheets/sheet2.xml', data: sheetXml(inlineRow(1, ['HIDDEN-1'])) },
        {
          name: 'xl/theme/theme1.xml',
          data: '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Theme"/>',
        },
        {
          name: 'docProps/core.xml',
          data: '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"/>',
        },
        {
          name: 'docProps/app.xml',
          data: '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Excel</Application></Properties>',
        },
        {
          name: 'xl/calcChain.xml',
          data: '<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="C3" i="1"/></calcChain>',
        },
      ],
    });
    return zip(entries.map((entry) => ({ ...entry, dataDescriptor: true })));
  };

  it('reads the list', async () => {
    const result = asParsed(await parse(excelLike(), { columnMap: DATE_MAP }));
    expect(result.rows).toEqual([
      expect.objectContaining({
        row: 2,
        serialNo: 'LL-001',
        package: 'Switchgear',
        status: 'Ordered',
        orderDate: '2026-10-01',
      }),
      expect.objectContaining({
        row: 3,
        serialNo: 'LL-002',
        package: 'Chillers',
        status: 'Ordered',
        orderDate: '2026-10-31',
      }),
    ]);
  });
});

describe('a good row through the whole reader', () => {
  it('reads a list written by the test builder the same as before', async () => {
    const result = asParsed(await parse(await xlsx([HEADER, goodRow('LL-001')])));
    expect(result.rows[0]).toMatchObject({ serialNo: 'LL-001', orderDate: '2026-10-01' });
  });
});

describe('a workbook saved by Microsoft Excel (test/fixtures/saved-by-excel.xlsx)', () => {
  const bytes = new Uint8Array(
    readFileSync(new URL('./fixtures/saved-by-excel.xlsx', import.meta.url)),
  );

  it('is read strictly: the archive Excel writes passes every check', () => {
    const opened = openXlsxArchive(bytes, { maxEntries: 200, maxUnpackedBytes: 64 * 1024 * 1024 });
    expect(opened.ok).toBe(true);
  });

  it('gives the list: the header under a merged title, stored values of formulas, dates as days', async () => {
    const result = asParsed(await parse(bytes, { fileName: 'saved-by-excel.xlsx' }));
    expect(result.headerRow).toBe(3);
    expect(result.rows).toEqual([
      {
        row: 4,
        externalId: '007',
        serialNo: '007',
        package: 'Chillers',
        status: 'Awaiting shipment',
        description: 'Air cooled\n4 units',
        supplier: 'Example Cooling LLC',
        lpoNumber: '4500012345',
        orderDate: '2026-09-01',
        requiredOnSiteDate: '2027-02-14',
        expectedDeliveryDate: '2027-02-10',
        sourceUpdatedAt: '2026-12-22',
        remarks: 'Shipped by sea',
      },
      expect.objectContaining({
        row: 5,
        serialNo: '008',
        package: 'Lifts',
        status: 'Ordered',
        orderDate: null,
      }),
      // Row 6 is hidden in the sheet. A hidden row is still a row of the list.
      expect.objectContaining({ row: 6, serialNo: '009', package: 'Facade', status: 'On hold' }),
    ]);
    // The hidden lookup sheet is never read.
    expect(JSON.stringify(result)).not.toContain('HIDDEN-1');
  });
});
