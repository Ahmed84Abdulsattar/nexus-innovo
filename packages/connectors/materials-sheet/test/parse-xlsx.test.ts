import { describe, expect, it } from 'vitest';
import {
  MATERIAL_ROW_ERROR_CODES,
  MATERIAL_STATUS_MAX,
  materialRowErrorSchema,
  materialSchema,
} from '@nexus/shared';
import type { MaterialsSheetColumnMap } from '../src/index.js';
import {
  HEADER,
  MAP,
  DATE_STYLE,
  SMALL_MAP,
  asParsed,
  asRefused,
  asRejected,
  goodRow,
  handWorkbook,
  inlineRow,
  parse,
  sheetXml,
  xlsx,
} from './helpers.js';

describe('a good workbook', () => {
  it('gives every row with every field, as written', async () => {
    const bytes = await xlsx([HEADER, goodRow('LL-001'), goodRow('LL-002')]);
    const result = asParsed(await parse(bytes));

    expect(result.format).toBe('xlsx');
    expect(result.headerRow).toBe(1);
    expect(result.ignoredColumns).toEqual([]);
    expect(result.rows).toEqual([
      {
        row: 2,
        externalId: 'LL-001',
        serialNo: 'LL-001',
        package: 'Switchgear',
        status: 'Ordered',
        description: 'Main LV panel',
        supplier: 'Example Electrical LLC',
        lpoNumber: 'LPO-1001',
        orderDate: '2026-10-01',
        requiredOnSiteDate: '2027-01-15',
        expectedDeliveryDate: '2027-01-10',
        sourceUpdatedAt: '2026-12-20',
        remarks: 'Factory test booked',
      },
      expect.objectContaining({ row: 3, externalId: 'LL-002' }),
    ]);
  });

  it('gives null for what the list does not give, never a default', async () => {
    const bytes = await xlsx([HEADER, ['LL-001', 'Chillers', 'On hold']]);
    const [row] = asParsed(await parse(bytes)).rows;
    expect(row).toMatchObject({
      description: null,
      supplier: null,
      lpoNumber: null,
      orderDate: null,
      requiredOnSiteDate: null,
      expectedDeliveryDate: null,
      sourceUpdatedAt: null,
      remarks: null,
    });
  });

  it("keeps the store's status words exactly: case, spaces and all", async () => {
    const words = ['Delayed', 'DELAYED', ' delayed ', 'On Site ✔', 'متأخر', '=late'];
    const bytes = await xlsx([HEADER, ...words.map((word, i) => [`S-${i}`, 'P', word])]);
    expect(asParsed(await parse(bytes)).rows.map((row) => row.status)).toEqual(words);
  });

  it('keeps the serial number as written and trims only the identity', async () => {
    const bytes = await xlsx([HEADER, ['  LL-007 ', 'P', 'S']]);
    const [row] = asParsed(await parse(bytes)).rows;
    expect(row?.serialNo).toBe('  LL-007 ');
    expect(row?.externalId).toBe('LL-007');
  });

  it('reads number and boolean cells of a text column as the sheet shows them', async () => {
    const bytes = await xlsx([HEADER, [1001, 0.1 + 0.2, true, 4500012345]]);
    const [row] = asParsed(await parse(bytes)).rows;
    expect(row).toMatchObject({
      serialNo: '1001',
      package: '0.3',
      status: 'TRUE',
      description: '4500012345',
    });
  });

  it('skips empty rows and keeps the sheet row numbers', async () => {
    const bytes = await xlsx([HEADER, [], goodRow('A'), [], ['   ', ' '], goodRow('B')]);
    expect(asParsed(await parse(bytes)).rows.map((row) => row.row)).toEqual([3, 6]);
  });

  it('finds the header row under a title block', async () => {
    const bytes = await xlsx([
      ['Long lead items'],
      ['Issued by the site store', 'Rev 4'],
      [],
      HEADER,
      goodRow('A'),
    ]);
    const result = asParsed(await parse(bytes));
    expect(result.headerRow).toBe(4);
    expect(result.rows.map((row) => row.row)).toEqual([5]);
  });

  it('matches column names without regard to case and spacing, in any column order', async () => {
    const bytes = await xlsx([
      ['  STATUS', 'package ', 'Serial\n No'],
      ['Ordered', 'Lifts', 'L-1'],
    ]);
    const [row] = asParsed(await parse(bytes, { columnMap: SMALL_MAP })).rows;
    expect(row).toMatchObject({ serialNo: 'L-1', package: 'Lifts', status: 'Ordered' });
  });

  it('reads rich text and hyperlink cells as their text', async () => {
    const bytes = await xlsx({
      rows: [
        ['Serial No', 'Package', 'Status'],
        [
          { richText: [{ text: 'LL-' }, { text: '9' }] },
          { text: 'Facade', hyperlink: 'https://example.invalid/facade' },
          'Ordered',
        ],
      ],
      after: '<hyperlinks><hyperlink ref="B2" r:id="rId1"/></hyperlinks>',
    });
    const [row] = asParsed(await parse(bytes, { columnMap: SMALL_MAP })).rows;
    expect(row).toMatchObject({ serialNo: 'LL-9', package: 'Facade' });
  });

  it('a row at the longest lengths the parser allows fits the contract of the API answer', async () => {
    const long = (n: number) => 'x'.repeat(n);
    const bytes = await xlsx([
      HEADER,
      [
        long(1000),
        long(1000),
        long(MATERIAL_STATUS_MAX),
        long(1000),
        long(600),
        long(600),
        '',
        '',
        '',
        '',
        long(1000),
      ],
    ]);
    const [row] = asParsed(await parse(bytes)).rows;
    const answer = materialSchema.safeParse({
      ...row,
      id: '0b5e0c8e-6f0f-4c59-9d0e-0d2f3d1c7a11',
      statusTone: 'unknown',
      updatedAt: '2026-12-22T08:00:00.000Z',
    });
    expect(answer.success).toBe(true);
  });
});

describe('two maps over one file', () => {
  const file = () =>
    xlsx([
      ['Item Ref', 'Trade Package', 'Current Status', 'ROS', 'Buyer notes'],
      ['X-1', 'MEP', 'Awaiting LPO', '2027-02-01', 'call on Sunday'],
    ]);

  it("reads the store's own column names through its map", async () => {
    const storeMap: MaterialsSheetColumnMap = {
      columns: {
        serialNo: 'Item Ref',
        package: 'Trade Package',
        status: 'Current Status',
        requiredOnSiteDate: 'ROS',
      },
      ignoredColumns: ['Buyer notes', 'Not in this file'],
    };
    const result = asParsed(await parse(await file(), { columnMap: storeMap }));
    expect(result.rows).toEqual([
      expect.objectContaining({
        serialNo: 'X-1',
        package: 'MEP',
        status: 'Awaiting LPO',
        requiredOnSiteDate: '2027-02-01',
        remarks: null,
      }),
    ]);
    // Only the ignored columns that are in the file are reported.
    expect(result.ignoredColumns).toEqual(['Buyer notes']);
  });

  it('refuses the same file under the default map', async () => {
    const result = asRejected(await parse(await file()));
    expect(result.rowErrors).toContainEqual({
      row: 0,
      column: 'Serial No',
      code: 'missing_column',
    });
    expect(result.rowErrors).toContainEqual({ row: 0, column: 'Item Ref', code: 'unknown_column' });
  });

  it('maps the same column to another field under another map', async () => {
    const otherMap: MaterialsSheetColumnMap = {
      columns: {
        serialNo: 'Item Ref',
        package: 'Trade Package',
        status: 'Current Status',
        expectedDeliveryDate: 'ROS',
        remarks: 'Buyer notes',
      },
    };
    const [row] = asParsed(await parse(await file(), { columnMap: otherMap })).rows;
    expect(row).toMatchObject({
      requiredOnSiteDate: null,
      expectedDeliveryDate: '2027-02-01',
      remarks: 'call on Sunday',
    });
  });
});

describe('row and column errors', () => {
  it('lists every error of the file, not only the first', async () => {
    const bytes = await xlsx([
      [...HEADER, 'Unit price'],
      ['A-1', '', 'Ordered', '', '', '', '31/12/2026', 'soon', '', '', ''],
      ['', 'Pumps', '', '', '', '', '', '', '', '', ''],
      ['A-1', 'Pumps', 'Ordered', 'x'.repeat(1001), '', '', '', '', '', '', '', 12.5],
    ]);
    const result = asRejected(await parse(bytes));
    expect(result.rowErrors).toEqual([
      { row: 0, column: 'Unit price', code: 'unknown_column' },
      { row: 2, column: 'Package', code: 'required' },
      { row: 2, column: 'Order date', code: 'bad_date' },
      { row: 2, column: 'Required-on-site date', code: 'bad_date' },
      { row: 3, column: 'Serial No', code: 'required' },
      { row: 3, column: 'Status', code: 'required' },
      { row: 4, column: 'Description', code: 'too_long' },
      { row: 4, column: 'Serial No', code: 'duplicate_serial' },
    ]);
    expect('rows' in result).toBe(false);
    for (const error of result.rowErrors) {
      expect(materialRowErrorSchema.safeParse(error).success).toBe(true);
    }
  });

  it('missing_column: a required column is not in the file', async () => {
    const bytes = await xlsx([HEADER.filter((name) => name !== 'Status'), ['A-1', 'P']]);
    expect(asRejected(await parse(bytes)).rowErrors).toEqual([
      { row: 0, column: 'Status', code: 'missing_column' },
    ]);
  });

  it('missing_column: a mapped optional column is not in the file either (a renamed column)', async () => {
    const renamed = HEADER.map((name) => (name === 'Remarks' ? 'Comments' : name));
    const result = asRejected(await parse(await xlsx([renamed, goodRow('A-1')])));
    expect(result.rowErrors).toEqual([
      { row: 0, column: 'Comments', code: 'unknown_column' },
      { row: 0, column: 'Remarks', code: 'missing_column' },
    ]);
  });

  it('unknown_column: a column that is neither mapped nor ignored; an ignored one is reported and not read', async () => {
    const header = [...HEADER, 'Unit price', 'Internal code'];
    const row = [...goodRow('A-1'), 99, 'x'.repeat(5000)];
    const refused = asRejected(await parse(await xlsx([header, row])));
    expect(refused.rowErrors).toEqual([
      { row: 0, column: 'Unit price', code: 'unknown_column' },
      { row: 0, column: 'Internal code', code: 'unknown_column' },
    ]);

    const map = { ...MAP, ignoredColumns: ['unit PRICE', 'Internal code'] };
    const accepted = asParsed(await parse(await xlsx([header, row]), { columnMap: map }));
    expect(accepted.ignoredColumns).toEqual(['unit PRICE', 'Internal code']);
    expect(JSON.stringify(accepted.rows)).not.toContain('99');
  });

  it('unknown_column: a mapped name twice, and cells under an empty header', async () => {
    const bytes = await xlsx([
      ['Serial No', 'Package', 'Status', 'Status', '', 'x'],
      ['A-1', 'P', 'Ordered', 'Late', 'stray note'],
    ]);
    const map = { ...SMALL_MAP, ignoredColumns: ['x'] };
    expect(asRejected(await parse(bytes, { columnMap: map })).rowErrors).toEqual([
      { row: 0, column: 'Status', code: 'unknown_column' },
      { row: 0, column: '[E]', code: 'unknown_column' },
    ]);
  });

  it('unknown_column never carries more of a header cell than a column name may hold', async () => {
    const bytes = await xlsx([[...HEADER, `bad_x0007_ ${'h'.repeat(500)}`], goodRow('A-1')]);
    const [error] = asRejected(await parse(bytes)).rowErrors;
    expect(error?.column).toBe(`bad ${'h'.repeat(116)}`);
  });

  it('required and duplicate_serial see a cell whose text comes out empty or unreadable', async () => {
    // A number far outside any calendar, with a date format: not a date, and not text either.
    const notADate = { xml: `<c r="REF" s="${DATE_STYLE}"><v>1e300</v></c>` };
    const twice = await xlsx([HEADER, [notADate, 'P', 'S'], [notADate, 'P', 'S']]);
    expect(asRefused(await parse(twice))).toEqual({
      outcome: 'refused',
      reason: 'unreadable_cell',
      at: { row: 2, column: 'Serial No' },
    });
    // The same cell in a date column is a bad date.
    const inDate = await xlsx([HEADER, ['A-1', 'P', 'S', '', '', '', notADate]]);
    expect(asRejected(await parse(inDate)).rowErrors).toEqual([
      { row: 2, column: 'Order date', code: 'bad_date' },
    ]);
    // A date before year 1 in a text column cannot be written as text.
    const negative = { xml: `<c r="REF" s="${DATE_STYLE}"><v>-800000</v></c>` };
    const old = await xlsx([HEADER, ['A-1', negative, 'S']]);
    expect(asRefused(await parse(old)).at).toEqual({ row: 2, column: 'Package' });
    // An empty string from a formula is no value.
    const empty = await xlsx([HEADER, ['A-1', 'P', { formula: 'IF(1,"","x")', result: '' }]]);
    expect(asRejected(await parse(empty)).rowErrors).toEqual([
      { row: 2, column: 'Status', code: 'required' },
    ]);
  });

  it('required: white space only is not a value', async () => {
    const bytes = await xlsx([HEADER, ['A-1', 'P', '   ']]);
    expect(asRejected(await parse(bytes)).rowErrors).toEqual([
      { row: 2, column: 'Status', code: 'required' },
    ]);
  });

  it('too_long: over the cell limit, and over the shorter limit of a field', async () => {
    const bytes = await xlsx([
      HEADER,
      [
        'A-1',
        'P',
        's'.repeat(MATERIAL_STATUS_MAX + 1),
        '',
        'c'.repeat(601),
        '',
        '',
        '',
        '',
        '',
        'r'.repeat(1001),
      ],
      [
        'A-2',
        'P',
        's'.repeat(MATERIAL_STATUS_MAX),
        '',
        'c'.repeat(600),
        '',
        '',
        '',
        '',
        '',
        'r'.repeat(1000),
      ],
    ]);
    expect(asRejected(await parse(bytes)).rowErrors).toEqual([
      { row: 2, column: 'Status', code: 'too_long' },
      { row: 2, column: 'Supplier', code: 'too_long' },
      { row: 2, column: 'Remarks', code: 'too_long' },
    ]);
  });

  it('too_long counts UTF-16 units, as zod does in the API answer', async () => {
    const header = ['Serial No', 'Package', 'Status'];
    const limits = { maxCellChars: 10 };
    // One of these signs is two units.
    const fits = await xlsx([header, ['A-1', '🏗'.repeat(5), 'S']]);
    asParsed(await parse(fits, { columnMap: SMALL_MAP, limits }));
    const over = await xlsx([header, ['A-1', `${'🏗'.repeat(5)}x`, 'S']]);
    expect(asRejected(await parse(over, { columnMap: SMALL_MAP, limits })).rowErrors).toEqual([
      { row: 2, column: 'Package', code: 'too_long' },
    ]);
  });

  it('duplicate_serial: the same serial number again, spaces aside; case is not folded', async () => {
    const bytes = await xlsx([
      HEADER,
      goodRow('A-1'),
      goodRow('a-1'),
      goodRow(' A-1 '),
      goodRow('A-1'),
    ]);
    expect(asRejected(await parse(bytes)).rowErrors).toEqual([
      { row: 4, column: 'Serial No', code: 'duplicate_serial' },
      { row: 5, column: 'Serial No', code: 'duplicate_serial' },
    ]);
  });

  it('too_many_rows: one row over the limit', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => goodRow(`A-${i}`));
    const limits = { maxRows: 5 };
    expect(asRejected(await parse(await xlsx([HEADER, ...rows]), { limits })).rowErrors).toEqual([
      { row: 0, column: '', code: 'too_many_rows' },
    ]);
    asParsed(await parse(await xlsx([HEADER, ...rows.slice(0, 5)]), { limits }));
  });

  it('too_many_rows: far over the limit is seen before the workbook is loaded', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => goodRow(`A-${i}`));
    const result = asRejected(
      await parse(await xlsx([HEADER, ...rows]), { limits: { maxRows: 5 } }),
    );
    expect(result.rowErrors).toEqual([{ row: 0, column: '', code: 'too_many_rows' }]);
  });

  it('empty_file: no bytes, no cells, or a header and no row', async () => {
    const empty = [{ row: 0, column: '', code: 'empty_file' }];
    expect(asRejected(await parse(new Uint8Array(0))).rowErrors).toEqual(empty);
    expect(asRejected(await parse(await xlsx([]))).rowErrors).toEqual(empty);
    expect(asRejected(await parse(await xlsx([HEADER]))).rowErrors).toEqual(empty);
  });

  it('has a test above for every row error code of the contract', () => {
    expect([...MATERIAL_ROW_ERROR_CODES].sort()).toEqual(
      [
        'bad_date',
        'duplicate_serial',
        'empty_file',
        'missing_column',
        'required',
        'too_long',
        'too_many_rows',
        'unknown_column',
      ].sort(),
    );
  });
});

describe('dates in a workbook', () => {
  it('reads a date in three forms as the same Dubai day', async () => {
    const bytes = await xlsx([
      HEADER,
      // A real date cell, ISO text, and an instant: 21:30 UTC on the 21st is 01:30 on the 22nd in Dubai.
      [
        'A-1',
        'P',
        'S',
        '',
        '',
        '',
        new Date(Date.UTC(2026, 11, 22)),
        '2026-12-22',
        '2026-12-21T21:30:00Z',
        '',
      ],
    ]);
    const [row] = asParsed(await parse(bytes)).rows;
    expect(row).toMatchObject({
      orderDate: '2026-12-22',
      requiredOnSiteDate: '2026-12-22',
      expectedDeliveryDate: '2026-12-22',
    });
  });

  it('takes the day of a date cell as written, late evening included', async () => {
    const bytes = await xlsx([
      HEADER,
      [
        'A-1',
        'P',
        'S',
        '',
        '',
        '',
        new Date(Date.UTC(2026, 11, 22, 23, 45)),
        new Date(Date.UTC(2028, 1, 29)),
      ],
    ]);
    const [row] = asParsed(await parse(bytes)).rows;
    expect(row).toMatchObject({ orderDate: '2026-12-22', requiredOnSiteDate: '2028-02-29' });
  });

  it('bad_date: never guesses', async () => {
    const bad = [
      '22/12/2026',
      '12-22-2026',
      '22 Dec 2026',
      '2026-02-30',
      '2026-13-01',
      46378,
      true,
      'tbc',
    ];
    const bytes = await xlsx([
      HEADER,
      ...bad.map((value, i) => [`A-${i}`, 'P', 'S', '', '', '', value]),
    ]);
    const result = asRejected(await parse(bytes));
    expect(result.rowErrors).toEqual(
      bad.map((_, i) => ({ row: i + 2, column: 'Order date', code: 'bad_date' })),
    );
  });
});

describe('formulas are never evaluated', () => {
  it('reads the value the workbook stored, not the formula', async () => {
    const bytes = await xlsx([
      HEADER,
      [
        { formula: '"LL-"&TEXT(1,"000")', result: 'LL-001' },
        { formula: 'VLOOKUP(A2,Lists!A:B,2,0)', result: 'Switchgear' },
        { formula: 'IF(TODAY()>H2,"Delayed","On track")', result: 'On track' },
        '',
        '',
        '',
        { formula: 'DATE(2026,10,1)', result: new Date(Date.UTC(2026, 9, 1)) },
      ],
    ]);
    const [row] = asParsed(await parse(bytes)).rows;
    expect(row).toMatchObject({
      serialNo: 'LL-001',
      package: 'Switchgear',
      status: 'On track',
      orderDate: '2026-10-01',
    });
  });

  it('a formula with no stored value is an empty cell', async () => {
    const sheet = sheetXml(
      inlineRow(1, ['Serial No', 'Package', 'Status']) +
        '<row r="2"><c r="A2" t="inlineStr"><is><t>A-1</t></is></c>' +
        '<c r="B2" t="inlineStr"><is><t>P</t></is></c><c r="C2"><f>1+1</f></c></row>',
    );
    const result = asRejected(await parse(handWorkbook({ sheet }), { columnMap: SMALL_MAP }));
    expect(result.rowErrors).toEqual([{ row: 2, column: 'Status', code: 'required' }]);
  });

  it('keeps text that looks like a formula as text', async () => {
    const texts = [
      '=1+1',
      '+971 4 000 0000',
      '-pending',
      '@home',
      '=HYPERLINK("http://x.invalid","go")',
    ];
    const sheet = sheetXml(
      inlineRow(1, ['Serial No', 'Package', 'Status']) +
        texts
          .map((text, i) => inlineRow(i + 2, [`A-${i}`, 'P', text.replaceAll('"', '&quot;')]))
          .join(''),
    );
    const result = asParsed(await parse(handWorkbook({ sheet }), { columnMap: SMALL_MAP }));
    expect(result.rows.map((row) => row.status)).toEqual(texts);
  });

  it('an error value is never stored as a word: a bad date in a date column, a refusal in a text column', async () => {
    const inDate = await xlsx([
      HEADER,
      [
        'A-1',
        'P',
        'S',
        '',
        '',
        '',
        { formula: '1/0', result: { error: '#DIV/0!' } },
        { error: '#N/A' },
      ],
    ]);
    expect(asRejected(await parse(inDate)).rowErrors).toEqual([
      { row: 2, column: 'Order date', code: 'bad_date' },
      { row: 2, column: 'Required-on-site date', code: 'bad_date' },
    ]);

    const inText = await xlsx([
      HEADER,
      goodRow('A-1'),
      ['A-2', 'P', { formula: 'VLOOKUP(1,A:A,9,0)', result: { error: '#REF!' } }],
    ]);
    expect(asRefused(await parse(inText))).toEqual({
      outcome: 'refused',
      reason: 'unreadable_cell',
      at: { row: 3, column: 'Status' },
    });
  });
});

describe('sheets, hidden parts and merged cells', () => {
  it('never reads a hidden or very hidden sheet: the first visible sheet is the list', async () => {
    const bytes = await xlsx(
      { name: 'Lookups', state: 'hidden', rows: [HEADER, goodRow('HIDDEN-1')] },
      { name: 'Secret', state: 'veryHidden', rows: [HEADER, goodRow('HIDDEN-2')] },
      { name: 'List', rows: [HEADER, goodRow('SEEN-1')] },
      { name: 'Old list', rows: [HEADER, goodRow('SECOND-1')] },
    );
    expect(asParsed(await parse(bytes)).rows.map((row) => row.serialNo)).toEqual(['SEEN-1']);
  });

  it('a workbook with no visible sheet holds no list', async () => {
    const bytes = await xlsx({ name: 'Lookups', state: 'hidden', rows: [HEADER, goodRow('A')] });
    expect(asRejected(await parse(bytes)).rowErrors).toEqual([
      { row: 0, column: '', code: 'empty_file' },
    ]);
  });

  it('reads hidden rows and hidden columns of the visible sheet (a filter left on)', async () => {
    const bytes = await xlsx({
      rows: [HEADER, goodRow('A-1'), goodRow('A-2')],
      hiddenRows: [3],
      before: '<cols><col min="2" max="2" width="9" hidden="1"/></cols>',
    });
    const rows = asParsed(await parse(bytes)).rows;
    expect(rows.map((row) => row.serialNo)).toEqual(['A-1', 'A-2']);
    expect(rows[1]?.package).toBe('Switchgear');
  });

  it('does not copy the value of a merged cell down', async () => {
    const bytes = await xlsx({
      rows: [
        ['Serial No', 'Package', 'Status'],
        ['A-1', 'Lifts', 'Ordered'],
        // A value stored under a merged range, which no spreadsheet shows.
        ['A-2', 'never shown', 'Ordered'],
      ],
      merges: ['B2:B3'],
    });
    expect(asRejected(await parse(bytes, { columnMap: SMALL_MAP })).rowErrors).toEqual([
      { row: 3, column: 'Package', code: 'required' },
    ]);
  });
});

describe('files that are refused', () => {
  it('refuses a file that is too large, before anything else', async () => {
    const bytes = await xlsx([HEADER, goodRow('A-1')]);
    const result = asRefused(await parse(bytes, { limits: { maxFileBytes: bytes.length - 1 } }));
    expect(result.reason).toBe('too_large');
    asParsed(await parse(bytes, { limits: { maxFileBytes: bytes.length } }));
  });

  it.each([
    'list.xlsm',
    'list.xltm',
    'list.xlsb',
    'list.xls',
    'list.ods',
    'list.txt',
    'list',
    'xlsx',
  ])('refuses %s by its name, whatever it holds', async (fileName) => {
    const bytes = await xlsx([HEADER, goodRow('A-1')]);
    expect(asRefused(await parse(bytes, { fileName })).reason).toBe('unsupported_type');
  });

  it('accepts the extension in any case', async () => {
    asParsed(await parse(await xlsx([HEADER, goodRow('A-1')]), { fileName: 'LIST.XLSX' }));
  });

  it('refuses bytes that are not what the name says', async () => {
    const text = new TextEncoder().encode('Serial No,Package,Status\r\nA-1,P,S\r\n');
    expect(asRefused(await parse(text, { fileName: 'list.xlsx' })).reason).toBe('unsupported_type');
    const workbook = await xlsx([HEADER, goodRow('A-1')]);
    expect(asRefused(await parse(workbook, { fileName: 'list.csv' })).reason).toBe(
      'unsupported_type',
    );
  });

  it('refuses a workbook with macros that is named .xlsx', async () => {
    const withProject = handWorkbook({
      parts: [{ name: 'xl/vbaProject.bin', data: 'not really vba' }],
    });
    expect(asRefused(await parse(withProject, { columnMap: SMALL_MAP })).reason).toBe('macros');

    const withType = handWorkbook({
      contentTypesExtra:
        '<Override PartName="/xl/other.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>',
    });
    expect(asRefused(await parse(withType, { columnMap: SMALL_MAP })).reason).toBe('macros');

    const macroSheet = handWorkbook({
      parts: [{ name: 'xl/macrosheets/sheet1.xml', data: '<x/>' }],
    });
    expect(asRefused(await parse(macroSheet, { columnMap: SMALL_MAP })).reason).toBe('macros');
  });

  it('reads the same hand-written workbook when it has no macro part', async () => {
    const result = asParsed(await parse(handWorkbook(), { columnMap: SMALL_MAP }));
    expect(result.rows).toEqual([
      expect.objectContaining({ serialNo: 'A-1', package: 'P', status: 'S' }),
    ]);
  });

  it('refuses a damaged workbook', async () => {
    const bytes = await xlsx([HEADER, goodRow('A-1')]);
    const cut = bytes.slice(0, bytes.length - 40);
    expect(asRefused(await parse(cut)).reason).toBe('not_readable');
    const broken = handWorkbook({ sheet: '<worksheet><sheetData><row r="1"><c' });
    expect(asRefused(await parse(broken, { columnMap: SMALL_MAP })).reason).toBe('not_readable');
  });

  it('refuses a control character in a cell and says where; line breaks are fine in free text', async () => {
    const multiLine = await xlsx([
      HEADER,
      ['A-1', 'Lifts\nand escalators', 'Ordered', 'line 1\nline 2', '', '', '', '', '', '', 'a\tb'],
    ]);
    expect(asParsed(await parse(multiLine)).rows[0]?.description).toBe('line 1\nline 2');

    const statusBreak = await xlsx([HEADER, goodRow('A-1'), ['A-2', 'P', 'On\nhold']]);
    expect(asRefused(await parse(statusBreak))).toEqual({
      outcome: 'refused',
      reason: 'control_characters',
      at: { row: 3, column: 'Status' },
    });

    // A workbook writes a character XML cannot hold as _xHHHH_. It is read back as that character.
    const bell = await xlsx([HEADER, ['A-1', 'P', 'S', 'ding_x0007_']]);
    expect(asRefused(await parse(bell)).at).toEqual({ row: 2, column: 'Description' });
    const nul = await xlsx([HEADER, ['A_x0000_1', 'P', 'S']]);
    expect(asRefused(await parse(nul)).at).toEqual({ row: 2, column: 'Serial No' });
  });

  it('refuses what cannot be seen in a serial number or a status', async () => {
    const hidden = {
      'zero width space': 'A-1\u200b',
      'byte order mark': '\ufeffA-1',
      'right-to-left override': 'A\u202e1-',
      'C1 control': 'A-1\u0085',
      'line separator': 'A-1\u2028',
    };
    for (const [what, serial] of Object.entries(hidden)) {
      const result = asRefused(await parse(await xlsx([HEADER, [serial, 'P', 'S']])));
      expect(result, what).toMatchObject({
        reason: 'control_characters',
        at: { row: 2, column: 'Serial No' },
      });
    }
    const status = await xlsx([HEADER, ['A-1', 'P', 'Deli\u202edereviv']]);
    expect(asRefused(await parse(status)).at).toEqual({ row: 2, column: 'Status' });
    // Free text may hold them: only the two fields that are matched exactly are held to this.
    const free = await xlsx([HEADER, ['A-1', 'P\u200b', 'S', 'note\u200f']]);
    asParsed(await parse(free));
  });

  it('refuses a column map that cannot be used, and says why', async () => {
    const columnMap = { columns: { serialNo: 'Ref', package: 'ref ', status: 'Status' } };
    const result = asRefused(await parse(await xlsx([HEADER]), { columnMap }));
    expect(result.reason).toBe('column_map_invalid');
    expect(result.columnMapProblems).toEqual([
      { at: 'package', column: 'ref ', problem: 'duplicate' },
    ]);
  });

  it('throws for limits that make no sense: a set-up mistake, not a bad file', async () => {
    await expect(parse(new Uint8Array(1), { limits: { maxRows: 0 } })).rejects.toThrow(RangeError);
    await expect(parse(new Uint8Array(1), { csvDelimiter: '""' })).rejects.toThrow(RangeError);
  });
});
