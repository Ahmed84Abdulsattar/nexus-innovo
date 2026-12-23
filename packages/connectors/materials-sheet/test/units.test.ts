import { describe, expect, it } from 'vitest';
import { MATERIAL_ROW_ERRORS_MAX, type MaterialRowError } from '@nexus/shared';
import {
  DEFAULT_MATERIALS_COLUMN_MAP,
  DEFAULT_MATERIALS_SHEET_LIMITS,
  capRowErrors,
  checkMaterialsColumnMap,
  countRowErrorCodes,
  materialsSheetFormatOf,
  normaliseColumnName,
} from '../src/index.js';
import { dubaiDayOf, readDateCell } from '../src/dates.js';
import { resolveLimits } from '../src/limits.js';
import { cellText, columnLetters } from '../src/raw-sheet.js';

const day = (cell: Parameters<typeof readDateCell>[0]) => {
  const read = readDateCell(cell);
  return read.ok ? read.day : 'bad';
};

describe('dates', () => {
  it('an empty cell is no date', () => {
    expect(day(undefined)).toBeNull();
    expect(day(null)).toBeNull();
    expect(day('   ')).toBeNull();
  });

  it('a date cell gives the day as written', () => {
    expect(day(new Date(Date.UTC(2026, 11, 22)))).toBe('2026-12-22');
    expect(day(new Date(Date.UTC(2026, 11, 22, 23, 59, 59)))).toBe('2026-12-22');
    expect(day(new Date(Number.NaN))).toBe('bad');
  });

  it('ISO text gives the day', () => {
    expect(day('2026-12-22')).toBe('2026-12-22');
    expect(day('2028-02-29')).toBe('2028-02-29');
    expect(day('2026-12-22T08:30')).toBe('2026-12-22');
    expect(day('2026-12-22 08:30:15.123')).toBe('2026-12-22');
  });

  it('an instant gives its Dubai day (UTC+4, no summer time)', () => {
    expect(day('2026-12-22T19:59:59Z')).toBe('2026-12-22');
    expect(day('2026-12-22T20:00:00Z')).toBe('2026-12-23');
    expect(day('2026-12-31T23:00:00+04:00')).toBe('2026-12-31');
    expect(day('2026-12-31T23:00:00+00:00')).toBe('2027-01-01');
    expect(day('2026-07-01T00:30:00-05:00')).toBe('2026-07-01');
    expect(day('2026-07-01T00:30:00+05:30')).toBe('2026-06-30');
    expect(dubaiDayOf(new Date('2026-06-30T20:00:00Z'))).toBe('2026-07-01');
  });

  it('anything else is a bad date', () => {
    for (const text of [
      '22/12/2026',
      '2026/12/22',
      '2026-12-32',
      '2026-00-10',
      '2027-02-29',
      '2026-1-5',
      '26-12-22',
      '2026-12-22T24:00',
      '2026-12-22T10:60',
      '2026-12-22T10:00+15:00',
      '2026-12-22T10:00+0400',
      '2026-12-22Z',
      'December 22, 2026',
      '46378',
      'n/a',
    ]) {
      expect(day(text), text).toBe('bad');
    }
    expect(day(46378)).toBe('bad');
    expect(day(false)).toBe('bad');
  });
});

describe('cells as text', () => {
  it('writes numbers as a sheet shows them', () => {
    expect(cellText(1001)).toBe('1001');
    expect(cellText(0.1 + 0.2)).toBe('0.3');
    expect(cellText(-2.5)).toBe('-2.5');
    expect(cellText(4500012345)).toBe('4500012345');
  });

  it('writes booleans and date cells', () => {
    expect(cellText(false)).toBe('FALSE');
    expect(cellText(new Date(Date.UTC(2026, 0, 5)))).toBe('2026-01-05');
    expect(cellText(new Date(Date.UTC(2026, 0, 5, 9, 7, 3)))).toBe('2026-01-05T09:07:03');
  });

  it('names columns by letter', () => {
    expect([0, 25, 26, 27, 701, 702, 16383].map(columnLetters)).toEqual([
      'A',
      'Z',
      'AA',
      'AB',
      'ZZ',
      'AAA',
      'XFD',
    ]);
  });
});

describe('the column map', () => {
  it('compares names without regard to case, spacing and Unicode form', () => {
    expect(normaliseColumnName('  Serial\r\n  No ')).toBe('serial no');
    expect(normaliseColumnName('ＬＰＯ number')).toBe('lpo number');
    expect(normaliseColumnName('Cafe\u0301')).toBe(normaliseColumnName('Café'));
    expect(normaliseColumnName('Serial No.')).not.toBe(normaliseColumnName('Serial No'));
  });

  it('passes the default map', () => {
    expect(checkMaterialsColumnMap(DEFAULT_MATERIALS_COLUMN_MAP)).toEqual([]);
  });

  it('finds every problem of a wrong map', () => {
    const problems = checkMaterialsColumnMap({
      columns: {
        serialNo: 'Ref',
        package: ' REF ',
        status: '   ',
        remarks: 'Notes\u0000',
        supplier: 'Supplier',
      },
      ignoredColumns: ['supplier', '', 'Price\n', 'Fine', 'Fine'],
    });
    expect(problems).toEqual([
      { at: 'package', column: ' REF ', problem: 'duplicate' },
      { at: 'status', column: '   ', problem: 'blank' },
      { at: 'remarks', column: 'Notes\u0000', problem: 'control_characters' },
      { at: 'ignoredColumns', column: 'supplier', problem: 'mapped_and_ignored' },
      { at: 'ignoredColumns', column: '', problem: 'blank' },
      { at: 'ignoredColumns', column: 'Price\n', problem: 'control_characters' },
    ]);
  });
});

describe('limits', () => {
  it('are the deploy settings of 05 section 8.7 by default', () => {
    expect(DEFAULT_MATERIALS_SHEET_LIMITS).toMatchObject({
      maxFileBytes: 5_242_880,
      maxRows: 20_000,
      maxCellChars: 1_000,
    });
  });

  it('take what the caller gives and refuse nonsense', () => {
    expect(resolveLimits({ maxRows: 10 })).toEqual({
      ...DEFAULT_MATERIALS_SHEET_LIMITS,
      maxRows: 10,
    });
    for (const maxRows of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(() => resolveLimits({ maxRows }), String(maxRows)).toThrow(RangeError);
    }
  });
});

describe('file names', () => {
  it('accept .xlsx and .csv only', () => {
    expect(materialsSheetFormatOf('Long lead.XLSX ')).toBe('xlsx');
    expect(materialsSheetFormatOf('a.b.csv')).toBe('csv');
    for (const name of ['a.xlsm', 'a.xlsx.exe', 'a.csv.xlsm', 'a.xls', '', '.xlsx.']) {
      expect(materialsSheetFormatOf(name), name).toBeNull();
    }
  });
});

describe('row error helpers', () => {
  const errors: MaterialRowError[] = Array.from({ length: 450 }, (_, i) => ({
    row: i + 2,
    column: 'Status',
    code: i % 3 === 0 ? 'bad_date' : 'required',
  }));

  it('cap the list at the contract length and count the rest', () => {
    const capped = capRowErrors(errors);
    expect(capped.rowErrors).toHaveLength(MATERIAL_ROW_ERRORS_MAX);
    expect(capped.rowErrors[0]).toEqual(errors[0]);
    expect(capped.rowErrorsOmitted).toBe(250);
    expect(capRowErrors(errors.slice(0, 3))).toEqual({
      rowErrors: errors.slice(0, 3),
      rowErrorsOmitted: 0,
    });
  });

  it('count the errors by code', () => {
    expect(countRowErrorCodes(errors)).toEqual({ bad_date: 150, required: 300 });
    expect(countRowErrorCodes([])).toEqual({});
  });
});
