import { describe, expect, it } from 'vitest';
import {
  HEADER,
  SMALL_MAP,
  asParsed,
  asRefused,
  asRejected,
  csv,
  csvText,
  goodRow,
  parseCsv,
  utf8,
} from './helpers.js';

const SMALL_HEADER = ['Serial No', 'Package', 'Status'];
const small = { columnMap: SMALL_MAP };

describe('a good .csv file', () => {
  it('gives every row with every field', async () => {
    const result = asParsed(await parseCsv(csv([HEADER, goodRow('LL-001'), goodRow('LL-002')])));
    expect(result.format).toBe('csv');
    expect(result.headerRow).toBe(1);
    expect(result.rows[0]).toEqual({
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
    });
    expect(result.rows[1]?.row).toBe(3);
  });

  it('reads a file with a byte order mark: the first column name is not spoiled', async () => {
    const bytes = utf8(`\uFEFF${csvText([SMALL_HEADER, ['A-1', 'Façade', 'تم الطلب']])}`);
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const [row] = asParsed(await parseCsv(bytes, small)).rows;
    expect(row).toMatchObject({ serialNo: 'A-1', package: 'Façade', status: 'تم الطلب' });
  });

  it('reads quoted cells: commas, quotes and line breaks inside a cell', async () => {
    const bytes = csv([
      [...SMALL_HEADER, 'Remarks'],
      ['A-1', 'Valves, 12" and 6"', 'Ordered', 'line 1\nline 2'],
      ['A-2', 'Pumps', 'Ordered', ''],
    ]);
    const map = { columns: { ...SMALL_MAP.columns, remarks: 'Remarks' } };
    const rows = asParsed(await parseCsv(bytes, { columnMap: map })).rows;
    expect(rows[0]).toMatchObject({ package: 'Valves, 12" and 6"', remarks: 'line 1\nline 2' });
    // The row number is the record number, as a spreadsheet shows it, not the line number.
    expect(rows[1]?.row).toBe(3);
  });

  it('reads a quote inside a cell that is not quoted as text', async () => {
    const bytes = utf8('Serial No,Package,Status\nA-1,12" pipe,Ordered\n');
    expect(asParsed(await parseCsv(bytes, small)).rows[0]?.package).toBe('12" pipe');
  });

  it('reads LF and CRLF line ends, and a last line with no line end', async () => {
    const bytes = utf8('Serial No,Package,Status\r\nA-1,P,S\nA-2,P,S\rA-3,P,S');
    const rows = asParsed(await parseCsv(bytes, small)).rows;
    expect(rows.map((row) => row.serialNo)).toEqual(['A-1', 'A-2', 'A-3']);
    expect(rows.map((row) => row.status)).toEqual(['S', 'S', 'S']);
  });

  it('skips empty lines and rows of empty cells, and keeps the row numbers', async () => {
    const bytes = utf8('Serial No,Package,Status\n\nA-1,P,S\n,,\n  , ,\nA-2,P,S\n\n\n');
    expect(asParsed(await parseCsv(bytes, small)).rows.map((row) => row.row)).toEqual([3, 6]);
  });

  it('accepts a row shorter than the header when what is missing is optional', async () => {
    const bytes = utf8('Serial No,Package,Status,Remarks\nA-1,P,S\n');
    const map = { columns: { ...SMALL_MAP.columns, remarks: 'Remarks' } };
    expect(asParsed(await parseCsv(bytes, { columnMap: map })).rows[0]?.remarks).toBeNull();
  });

  it('never evaluates: text that looks like a formula stays text', async () => {
    const texts = ['=1+1', '=cmd|" /C calc"!A0', '+971', '-1', '@SUM(A1)'];
    const bytes = csv([SMALL_HEADER, ...texts.map((text, i) => [`A-${i}`, 'P', text])]);
    expect(asParsed(await parseCsv(bytes, small)).rows.map((row) => row.status)).toEqual(texts);
  });

  it('keeps status words and leading zeros exactly', async () => {
    const bytes = csv([SMALL_HEADER, ['007', 'P', ' Delayed '], ['1E5', 'P', 'DELAYED']]);
    const rows = asParsed(await parseCsv(bytes, small)).rows;
    expect(rows.map((row) => row.serialNo)).toEqual(['007', '1E5']);
    expect(rows.map((row) => row.status)).toEqual([' Delayed ', 'DELAYED']);
  });
});

describe('the delimiter', () => {
  const semicolons = () => csv([SMALL_HEADER, ['A-1', 'Valves, 6 inch', 'Ordered']], ';');

  it('is a comma unless the caller says otherwise: a semicolon file is refused, not guessed', async () => {
    const result = asRejected(await parseCsv(semicolons(), small));
    expect(result.rowErrors).toEqual([
      { row: 0, column: 'Serial No;Package;Status', code: 'unknown_column' },
      { row: 0, column: 'Serial No', code: 'missing_column' },
      { row: 0, column: 'Package', code: 'missing_column' },
      { row: 0, column: 'Status', code: 'missing_column' },
      { row: 0, column: '[B]', code: 'unknown_column' },
    ]);
  });

  it('reads a semicolon file when the caller gives the delimiter', async () => {
    const result = asParsed(await parseCsv(semicolons(), { ...small, csvDelimiter: ';' }));
    expect(result.rows[0]).toMatchObject({
      serialNo: 'A-1',
      package: 'Valves, 6 inch',
      status: 'Ordered',
    });
  });
});

describe('dates in a .csv file', () => {
  it('reads ISO text only', async () => {
    const header = [...SMALL_HEADER, 'Order date'];
    const map = { columns: { ...SMALL_MAP.columns, orderDate: 'Order date' } };
    const good = csv([
      header,
      ['A-1', 'P', 'S', '2026-12-22'],
      ['A-2', 'P', 'S', ' 2026-12-22T10:00 '],
      ['A-3', 'P', 'S', '2026-12-22 23:59:59+04:00'],
      ['A-4', 'P', 'S', '2026-12-21T20:00:00.000Z'],
    ]);
    const days = asParsed(await parseCsv(good, { columnMap: map })).rows.map(
      (row) => row.orderDate,
    );
    expect(days).toEqual(['2026-12-22', '2026-12-22', '2026-12-22', '2026-12-22']);

    const bad = csv([header, ['A-1', 'P', 'S', '22/12/2026'], ['A-2', 'P', 'S', '46378']]);
    expect(asRejected(await parseCsv(bad, { columnMap: map })).rowErrors).toEqual([
      { row: 2, column: 'Order date', code: 'bad_date' },
      { row: 3, column: 'Order date', code: 'bad_date' },
    ]);
  });
});

describe('errors and refusals of a .csv file', () => {
  it('empty_file: no bytes, only a byte order mark, only line breaks, or a header alone', async () => {
    const empty = [{ row: 0, column: '', code: 'empty_file' }];
    for (const text of ['', '\uFEFF', '\r\n\r\n\n', ',,,\n', 'Serial No,Package,Status\n']) {
      expect(asRejected(await parseCsv(utf8(text), small)).rowErrors, JSON.stringify(text)).toEqual(
        empty,
      );
    }
  });

  it('too_many_rows: the rows past the limit are not kept', async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [`A-${i}`, 'P', 'S']);
    const result = asRejected(
      await parseCsv(csv([SMALL_HEADER, ...rows]), { ...small, limits: { maxRows: 100 } }),
    );
    expect(result.rowErrors).toEqual([{ row: 0, column: '', code: 'too_many_rows' }]);
  });

  it('lists row errors with their row numbers', async () => {
    const bytes = csv([
      SMALL_HEADER,
      ['A-1', '', 'S'],
      ['A-1', 'P', 'S'],
      ['A-2', 'x'.repeat(1001), ''],
    ]);
    expect(asRejected(await parseCsv(bytes, small)).rowErrors).toEqual([
      { row: 2, column: 'Package', code: 'required' },
      { row: 3, column: 'Serial No', code: 'duplicate_serial' },
      { row: 4, column: 'Package', code: 'too_long' },
      { row: 4, column: 'Status', code: 'required' },
    ]);
  });

  it('unknown_column: a cell past the last column name', async () => {
    const bytes = utf8('Serial No,Package,Status\nA-1,P,S,extra\n');
    expect(asRejected(await parseCsv(bytes, small)).rowErrors).toEqual([
      { row: 0, column: '[D]', code: 'unknown_column' },
    ]);
  });

  it('refuses bytes that are not UTF-8: the encoding is never guessed', async () => {
    const latin1 = new Uint8Array([
      ...utf8('Serial No,Package,Status\nA-1,Fa'),
      0xe7,
      ...utf8('ade,S\n'),
    ]);
    expect(asRefused(await parseCsv(latin1, small)).reason).toBe('bad_encoding');
    const utf16 = new Uint8Array([0xff, 0xfe, 0x53, 0x00, 0x65, 0x00]);
    expect(asRefused(await parseCsv(utf16, small)).reason).toBe('unsupported_type');
  });

  it('refuses a quote that is never closed', async () => {
    const bytes = utf8('Serial No,Package,Status\nA-1,"P,S\nA-2,P,S\n');
    expect(asRefused(await parseCsv(bytes, small)).reason).toBe('not_readable');
  });

  it('refuses a control character in a cell', async () => {
    const bytes = utf8('Serial No,Package,Status\nA-1,P,S\nA-2,P\u001b[31m,S\n');
    expect(asRefused(await parseCsv(bytes, small))).toEqual({
      outcome: 'refused',
      reason: 'control_characters',
      at: { row: 3, column: 'Package' },
    });
  });

  it('refuses a file that is too large', async () => {
    const bytes = csv([SMALL_HEADER, ['A-1', 'P', 'S']]);
    expect(
      asRefused(await parseCsv(bytes, { ...small, limits: { maxFileBytes: 10 } })).reason,
    ).toBe('too_large');
  });
});
