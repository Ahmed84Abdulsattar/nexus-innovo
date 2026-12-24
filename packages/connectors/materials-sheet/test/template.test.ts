import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MATERIAL_COLUMN_FIELDS, materialsColumnMapSchema } from '@nexus/shared';
import {
  DEFAULT_MATERIALS_COLUMN_MAP,
  MATERIALS_TEMPLATE_SHEET_NAME,
  MaterialsColumnMapError,
  buildMaterialsTemplate,
  type MaterialsSheetColumnMap,
} from '../src/index.js';
import { isDateFormatCode } from '../src/number-formats.js';
import { openXlsxArchive } from '../src/zip-guard.js';
import {
  asParsed,
  asRejected,
  escapeXml,
  parse,
  parseCsv,
  serialOf,
  unzipStored,
  utf8,
  zip,
  type Cell,
} from './helpers.js';

const STORE_MAP: MaterialsSheetColumnMap = {
  columns: {
    serialNo: 'Item Ref',
    package: 'Trade, package',
    status: 'Current "status" <&>',
    requiredOnSiteDate: 'ROS',
    remarks: 'Notes',
  },
  ignoredColumns: ['Buyer'],
};

const SHEET = 'xl/worksheets/sheet1.xml';

/** The column styles of the template sheet, by column number. */
function columnStyles(sheet: string): Map<number, string> {
  const styles = new Map<number, string>();
  for (const match of sheet.matchAll(/<col min="(\d+)" max="\d+" width="\d+" style="(\d+)"/g)) {
    styles.set(Number(match[1]), match[2] as string);
  }
  return styles;
}

/**
 * Fills a template the way a spreadsheet does when a person types into it: text typed into a text column is
 * stored as text, a date typed into a date column is stored as a number with the style of the column.
 */
function fill(template: Uint8Array, rows: Cell[][]): Uint8Array {
  const parts = unzipStored(template);
  const sheet = parts.get(SHEET) as string;
  const styles = columnStyles(sheet);
  const xml = rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => {
          const ref = `${String.fromCharCode(65 + c)}${r + 2}`;
          const style = styles.get(c + 1);
          if (cell instanceof Date)
            return `<c r="${ref}" s="${style}"><v>${serialOf(cell)}</v></c>`;
          if (typeof cell !== 'string' || cell === '') return '';
          return `<c r="${ref}" s="${style}" t="inlineStr"><is><t>${escapeXml(cell)}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 2}">${cells}</row>`;
    })
    .join('');
  parts.set(SHEET, sheet.replace('</sheetData>', `${xml}</sheetData>`));
  return zip([...parts].map(([name, data]) => ({ name, data })));
}

describe('the default column map', () => {
  it('has the shape of the contract and maps every field', () => {
    expect(materialsColumnMapSchema.safeParse(DEFAULT_MATERIALS_COLUMN_MAP).success).toBe(true);
    expect(Object.keys(DEFAULT_MATERIALS_COLUMN_MAP.columns).sort()).toEqual(
      [...MATERIAL_COLUMN_FIELDS].sort(),
    );
  });
});

describe('the .xlsx template', () => {
  it('is a plain workbook: six fixed parts, the same bytes every time', () => {
    const file = buildMaterialsTemplate(STORE_MAP);
    expect(file).toMatchObject({
      format: 'xlsx',
      fileName: 'materials-template.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect([...unzipStored(file.bytes).keys()]).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/workbook.xml',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      SHEET,
    ]);
    expect(
      Buffer.from(buildMaterialsTemplate(STORE_MAP).bytes).equals(Buffer.from(file.bytes)),
    ).toBe(true);
    // The reader of this package opens what the writer of this package writes.
    expect(openXlsxArchive(file.bytes, { maxEntries: 10, maxUnpackedBytes: 1024 * 1024 }).ok).toBe(
      true,
    );
  });

  it('is one sheet with the mapped column names in contract order and no data row', () => {
    const parts = unzipStored(buildMaterialsTemplate(STORE_MAP).bytes);
    expect(parts.get('xl/workbook.xml')).toContain(
      `<sheet name="${MATERIALS_TEMPLATE_SHEET_NAME}"`,
    );
    const sheet = parts.get(SHEET) as string;
    const header = [...sheet.matchAll(/<t xml:space="preserve">([^<]*)<\/t>/g)].map(
      (match) => match[1],
    );
    // serialNo, package, status first (the order of MATERIAL_COLUMN_FIELDS). The ignored column is not there.
    expect(header).toEqual([
      'Item Ref',
      'Trade, package',
      'Current &quot;status&quot; &lt;&amp;&gt;',
      'ROS',
      'Notes',
    ]);
    expect(sheet.match(/<row /g)).toHaveLength(1);
    expect(sheet).toContain('state="frozen"');
  });

  it('formats text columns as text and date columns as ISO days', () => {
    const parts = unzipStored(buildMaterialsTemplate(STORE_MAP).bytes);
    const styles = parts.get('xl/styles.xml') as string;
    const xfs = [...(styles.split('<cellXfs')[1] as string).matchAll(/<xf numFmtId="(\d+)"/g)].map(
      (m) => m[1],
    );
    const byColumn = columnStyles(parts.get(SHEET) as string);
    // Text columns: the built-in format 49 (@). The date column (ROS, the fourth): the format of the file.
    expect([1, 2, 3, 5].map((column) => xfs[Number(byColumn.get(column))])).toEqual([
      '49',
      '49',
      '49',
      '49',
    ]);
    expect(xfs[Number(byColumn.get(4))]).toBe('164');
    const code = /numFmtId="164" formatCode="([^"]+)"/.exec(styles)?.[1] as string;
    expect(code.replaceAll('\\', '')).toBe('yyyy-mm-dd');
    expect(isDateFormatCode(code)).toBe(true);
  });

  it('an unfilled template is an empty file, not an import that retires every row', async () => {
    const file = buildMaterialsTemplate(DEFAULT_MATERIALS_COLUMN_MAP);
    expect(asRejected(await parse(file.bytes)).rowErrors).toEqual([
      { row: 0, column: '', code: 'empty_file' },
    ]);
  });

  it('round trip: build it, fill it, parse it with the same map', async () => {
    const file = buildMaterialsTemplate(DEFAULT_MATERIALS_COLUMN_MAP);
    const filled = fill(file.bytes, [
      [
        '007',
        'Chillers',
        'Awaiting shipment',
        'Air cooled, 4 units',
        'Example Cooling LLC',
        'LPO-77',
        new Date(Date.UTC(2026, 8, 1)),
        new Date(Date.UTC(2027, 1, 14)),
        '2027-02-10',
        new Date(Date.UTC(2026, 11, 22)),
        'Shipped by sea',
      ],
      ['1E5', 'Lifts', 'Ordered'],
    ]);

    const result = asParsed(await parse(filled, { fileName: file.fileName }));
    expect(result.rows).toEqual([
      {
        row: 2,
        externalId: '007',
        serialNo: '007',
        package: 'Chillers',
        status: 'Awaiting shipment',
        description: 'Air cooled, 4 units',
        supplier: 'Example Cooling LLC',
        lpoNumber: 'LPO-77',
        orderDate: '2026-09-01',
        requiredOnSiteDate: '2027-02-14',
        expectedDeliveryDate: '2027-02-10',
        sourceUpdatedAt: '2026-12-22',
        remarks: 'Shipped by sea',
      },
      expect.objectContaining({ row: 3, serialNo: '1E5', remarks: null }),
    ]);
  });

  it('round trip with the map of a store', async () => {
    const file = buildMaterialsTemplate(STORE_MAP);
    const filled = fill(file.bytes, [
      ['R-1', 'MEP', 'Late', new Date(Date.UTC(2027, 2, 1)), 'note'],
    ]);
    const [row] = asParsed(await parse(filled, { columnMap: STORE_MAP })).rows;
    expect(row).toMatchObject({
      serialNo: 'R-1',
      package: 'MEP',
      status: 'Late',
      requiredOnSiteDate: '2027-03-01',
      remarks: 'note',
    });
  });
});

describe('the template after real Excel opened it, a person typed a row, and Excel saved it', () => {
  // test/fixtures/template-filled-in-excel.xlsx: the default template of 2026-12-24, opened in Excel 16.0,
  // with `007`, `1E5` and a date typed in. Excel kept the text columns as text.
  it('parses with the same map', async () => {
    const bytes = new Uint8Array(
      readFileSync(new URL('./fixtures/template-filled-in-excel.xlsx', import.meta.url)),
    );
    expect(asParsed(await parse(bytes)).rows).toEqual([
      expect.objectContaining({
        row: 2,
        serialNo: '007',
        package: 'Chillers',
        status: 'Ordered',
        lpoNumber: '1E5',
        orderDate: '2026-09-01',
      }),
    ]);
  });
});

describe('the .csv template', () => {
  it('is one header line, UTF-8 with a byte order mark, names quoted where needed', () => {
    const file = buildMaterialsTemplate(STORE_MAP, 'csv');
    expect(file).toMatchObject({
      format: 'csv',
      fileName: 'materials-template.csv',
      contentType: 'text/csv; charset=utf-8',
    });
    expect([...file.bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(file.bytes)).toBe(
      'Item Ref,"Trade, package","Current ""status"" <&>",ROS,Notes\r\n',
    );
  });

  it('round trip: build it, fill it, parse it with the same map', async () => {
    const file = buildMaterialsTemplate(STORE_MAP, 'csv');
    const filled = new Uint8Array([...file.bytes, ...utf8('R-1,MEP,Late,2027-03-01,"a, b"\r\n')]);
    const result = asParsed(
      await parseCsv(filled, { columnMap: STORE_MAP, fileName: file.fileName }),
    );
    expect(result.rows).toEqual([
      expect.objectContaining({
        row: 2,
        serialNo: 'R-1',
        package: 'MEP',
        status: 'Late',
        requiredOnSiteDate: '2027-03-01',
        remarks: 'a, b',
      }),
    ]);
  });
});

describe('a map that cannot be used', () => {
  it('throws instead of building a template nobody could import', () => {
    const bad = { columns: { serialNo: 'A', package: 'a', status: 'S' } };
    expect(() => buildMaterialsTemplate(bad)).toThrow(MaterialsColumnMapError);
  });
});
