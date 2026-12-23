import { describe, expect, it } from 'vitest';
import { DEFAULT_MATERIALS_SHEET_LIMITS } from '../src/index.js';
import { HEADER, asParsed, asRejected, csv, parse, parseCsv, xlsx } from './helpers.js';

// The API runs the parser in a worker thread with 10 s and a memory limit (05 section 9.8). These tests hold
// the parser well inside that for the largest list it accepts, on a loaded laptop.
const TIME_LIMIT_MS = 10_000;
const HEAP_LIMIT_BYTES = 512 * 1024 * 1024;

const ROWS = DEFAULT_MATERIALS_SHEET_LIMITS.maxRows;

const fullRow = (i: number): unknown[] => [
  `LL-${String(i).padStart(6, '0')}`,
  `Package ${i % 40}`,
  `Status ${i % 7}`,
  `Description of item ${i}, a line of ordinary length`,
  `Example Supplier ${i % 90} LLC`,
  `LPO-${100000 + i}`,
  '2026-10-01',
  '2027-01-15',
  '2027-01-10',
  '2026-12-20',
  `Remark ${i}`,
];

async function measured<T>(
  run: () => Promise<T>,
): Promise<{ value: T; ms: number; heapGrowth: number }> {
  globalThis.gc?.();
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  const value = await run();
  const ms = performance.now() - started;
  return { value, ms, heapGrowth: process.memoryUsage().heapUsed - before };
}

describe('time and memory bounds at the row limit', () => {
  it(`parses an .xlsx list of ${ROWS} rows inside the limits`, async () => {
    const bytes = await xlsx([HEADER, ...Array.from({ length: ROWS }, (_, i) => fullRow(i))]);
    expect(bytes.length).toBeLessThan(DEFAULT_MATERIALS_SHEET_LIMITS.maxFileBytes);

    const { value, ms, heapGrowth } = await measured(() => parse(bytes));
    const result = asParsed(value);
    expect(result.rows).toHaveLength(ROWS);
    expect(result.rows.at(-1)).toMatchObject({
      row: ROWS + 1,
      serialNo: `LL-${String(ROWS - 1).padStart(6, '0')}`,
    });
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
    expect(heapGrowth).toBeLessThan(HEAP_LIMIT_BYTES);
  }, 60_000);

  it(`parses a .csv list of ${ROWS} rows inside the limits`, async () => {
    const bytes = csv([HEADER, ...Array.from({ length: ROWS }, (_, i) => fullRow(i))]);
    expect(bytes.length).toBeLessThan(DEFAULT_MATERIALS_SHEET_LIMITS.maxFileBytes);

    const { value, ms, heapGrowth } = await measured(() => parseCsv(bytes));
    expect(asParsed(value).rows).toHaveLength(ROWS);
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
    expect(heapGrowth).toBeLessThan(HEAP_LIMIT_BYTES);
  }, 60_000);

  it('a file of the largest size that is every row wrong still answers inside the limits', async () => {
    // 5 MiB of short bad rows: far more rows than the limit, every kept row with errors.
    const line = 'x,,,,,,not a date,,,,\r\n';
    const count = Math.floor((DEFAULT_MATERIALS_SHEET_LIMITS.maxFileBytes - 200) / line.length);
    const bytes = new TextEncoder().encode(`${HEADER.join(',')}\r\n${line.repeat(count)}`);
    expect(count).toBeGreaterThan(ROWS * 10);

    const { value, ms, heapGrowth } = await measured(() => parseCsv(bytes));
    const result = asRejected(value);
    expect(result.rowErrors[0]).toEqual({ row: 0, column: '', code: 'too_many_rows' });
    // Only the rows inside the limit are checked: package, status, the date, and the repeated serial number.
    expect(result.rowErrors.length).toBe(1 + ROWS * 4 - 1);
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
    expect(heapGrowth).toBeLessThan(HEAP_LIMIT_BYTES);
  }, 60_000);

  it('a file of nothing but line breaks costs next to nothing', async () => {
    const bytes = new Uint8Array(DEFAULT_MATERIALS_SHEET_LIMITS.maxFileBytes).fill(0x0a);
    const { value, ms, heapGrowth } = await measured(() => parseCsv(bytes));
    expect(asRejected(value).rowErrors).toEqual([{ row: 0, column: '', code: 'empty_file' }]);
    expect(ms).toBeLessThan(TIME_LIMIT_MS);
    expect(heapGrowth).toBeLessThan(64 * 1024 * 1024);
  }, 60_000);
});
