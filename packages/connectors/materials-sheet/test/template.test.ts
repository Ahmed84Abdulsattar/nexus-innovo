import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { MATERIAL_COLUMN_FIELDS, materialsColumnMapSchema } from '@nexus/shared';
import {
  DEFAULT_MATERIALS_COLUMN_MAP,
  MATERIALS_TEMPLATE_SHEET_NAME,
  MaterialsColumnMapError,
  buildMaterialsTemplate,
  type MaterialsSheetColumnMap,
} from '../src/index.js';
import { asParsed, asRejected, parse, parseCsv, utf8 } from './helpers.js';

const STORE_MAP: MaterialsSheetColumnMap = {
  columns: {
    serialNo: 'Item Ref',
    package: 'Trade, package',
    status: 'Current "status"',
    requiredOnSiteDate: 'ROS',
    remarks: 'Notes',
  },
  ignoredColumns: ['Buyer'],
};

async function load(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(new Uint8Array(bytes).buffer);
  return workbook;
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
  it('is one sheet with the mapped column names in contract order and no data row', async () => {
    const file = await buildMaterialsTemplate(STORE_MAP);
    expect(file).toMatchObject({
      format: 'xlsx',
      fileName: 'materials-template.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const workbook = await load(file.bytes);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([MATERIALS_TEMPLATE_SHEET_NAME]);
    const sheet = workbook.worksheets[0] as ExcelJS.Worksheet;
    expect(sheet.rowCount).toBe(1);
    const header = (sheet.getRow(1).values as unknown[]).slice(1);
    // serialNo, package, status first (the order of MATERIAL_COLUMN_FIELDS). The ignored column is not there.
    expect(header).toEqual(['Item Ref', 'Trade, package', 'Current "status"', 'ROS', 'Notes']);
  });

  it('formats text columns as text and date columns as ISO days', async () => {
    const workbook = await load((await buildMaterialsTemplate(STORE_MAP)).bytes);
    const sheet = workbook.worksheets[0] as ExcelJS.Worksheet;
    expect(sheet.getColumn(1).numFmt).toBe('@');
    expect(sheet.getColumn(4).numFmt).toBe('yyyy-mm-dd');
  });

  it('an unfilled template is an empty file, not an import that retires every row', async () => {
    const file = await buildMaterialsTemplate(DEFAULT_MATERIALS_COLUMN_MAP);
    expect(asRejected(await parse(file.bytes)).rowErrors).toEqual([
      { row: 0, column: '', code: 'empty_file' },
    ]);
  });

  it('round trip: build it, fill it, parse it with the same map', async () => {
    const file = await buildMaterialsTemplate(DEFAULT_MATERIALS_COLUMN_MAP);
    const workbook = await load(file.bytes);
    const sheet = workbook.worksheets[0] as ExcelJS.Worksheet;
    sheet.addRow([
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
    ]);
    sheet.addRow(['008', 'Lifts', 'Ordered']);
    const filled = new Uint8Array(await workbook.xlsx.writeBuffer());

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
      expect.objectContaining({ row: 3, serialNo: '008', remarks: null }),
    ]);
  });

  it('round trip with the map of a store', async () => {
    const file = await buildMaterialsTemplate(STORE_MAP);
    const workbook = await load(file.bytes);
    (workbook.worksheets[0] as ExcelJS.Worksheet).addRow([
      'R-1',
      'MEP',
      'Late',
      '2027-03-01',
      'note',
    ]);
    const filled = new Uint8Array(await workbook.xlsx.writeBuffer());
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

describe('the .csv template', () => {
  it('is one header line, UTF-8 with a byte order mark, names quoted where needed', async () => {
    const file = await buildMaterialsTemplate(STORE_MAP, 'csv');
    expect(file).toMatchObject({
      format: 'csv',
      fileName: 'materials-template.csv',
      contentType: 'text/csv; charset=utf-8',
    });
    expect([...file.bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(file.bytes)).toBe(
      'Item Ref,"Trade, package","Current ""status""",ROS,Notes\r\n',
    );
  });

  it('round trip: build it, fill it, parse it with the same map', async () => {
    const file = await buildMaterialsTemplate(STORE_MAP, 'csv');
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
  it('throws instead of building a template nobody could import', async () => {
    const bad = { columns: { serialNo: 'A', package: 'a', status: 'S' } };
    await expect(buildMaterialsTemplate(bad)).rejects.toThrow(MaterialsColumnMapError);
  });
});
