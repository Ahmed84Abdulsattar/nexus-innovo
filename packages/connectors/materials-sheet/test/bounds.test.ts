import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MATERIALS_SHEET_LIMITS } from '../src/index.js';
import { HEADER, csv, handWorkbook, sheetXml, xlsx } from './helpers.js';

/**
 * Time and peak memory at the limits, measured in a child process (`rss-child.mjs`): the peak resident memory
 * of a process that does nothing but read the file and parse it, so the number is honest. The child runs with
 * a 384 MiB heap, the low end of what the API gives the parser thread (P2.md, P2-12).
 *
 * The API runs the parser in a worker thread with 10 s (05 section 9.8). These tests hold the parser well
 * inside that, on a loaded laptop, for the largest lists it accepts and for the worst files it refuses.
 */
const TIME_LIMIT_MS = 10_000;
const RSS_LIMIT_MIB = 512;
const HEAP_MIB = 384;

const ROWS = DEFAULT_MATERIALS_SHEET_LIMITS.maxRows;
const MAX_BYTES = DEFAULT_MATERIALS_SHEET_LIMITS.maxFileBytes;

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
// Inside node_modules (never committed), so the compiled files find the same dependencies as the source.
const compiled = join(packageRoot, 'node_modules', '.cache', 'materials-sheet-bounds');
let work = '';

interface Measured {
  outcome: string;
  rows: number;
  rowErrors: number;
  reason: string | null;
  ms: number;
  rssBeforeMiB: number;
  maxRssMiB: number;
  heapUsedMiB: number;
}

function measure(name: string, bytes: Uint8Array, fileName: string): Measured {
  const file = join(work, fileName);
  writeFileSync(file, bytes);
  const child = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${HEAP_MIB}`,
      join(packageRoot, 'test', 'rss-child.mjs'),
      pathToFileURL(join(compiled, 'index.js')).href,
      file,
      fileName,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  if (child.status !== 0)
    throw new Error(`${name}: child failed: ${child.stderr || child.error?.message}`);
  const measured = JSON.parse(child.stdout) as Measured;
  // The numbers go to the test log: P2.md quotes them.
  console.log(
    `[bounds] ${name}: ${(bytes.length / 1024 / 1024).toFixed(2)} MiB file`,
    JSON.stringify(measured),
  );
  expect(measured.ms, `${name} time`).toBeLessThan(TIME_LIMIT_MS);
  expect(measured.maxRssMiB, `${name} peak RSS`).toBeLessThan(RSS_LIMIT_MIB);
  return measured;
}

const ordinaryRow = (i: number): string[] => [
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

beforeAll(() => {
  // Compile the sources to plain JavaScript for the child. Types are only stripped: `pnpm typecheck` checks them.
  mkdirSync(compiled, { recursive: true });
  const source = join(packageRoot, 'src');
  for (const name of readdirSync(source).filter((entry) => entry.endsWith('.ts'))) {
    const { outputText } = ts.transpileModule(readFileSync(join(source, name), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    });
    writeFileSync(join(compiled, name.replace(/\.ts$/, '.js')), outputText);
  }
  work = mkdtempSync(join(tmpdir(), 'materials-sheet-bounds-'));
});

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  rmSync(compiled, { recursive: true, force: true });
});

describe('time and peak memory at the limits, in a process of its own', () => {
  it(`an honest .xlsx list of ${ROWS} rows and 11 columns`, async () => {
    const bytes = await xlsx([HEADER, ...Array.from({ length: ROWS }, (_, i) => ordinaryRow(i))]);
    expect(bytes.length).toBeLessThan(MAX_BYTES);
    const measured = measure('xlsx, 20,000 x 11, ordinary text', bytes, 'list.xlsx');
    expect(measured).toMatchObject({ outcome: 'parsed', rows: ROWS });
  }, 120_000);

  it(`an .xlsx list of ${ROWS} rows with long descriptions and remarks`, async () => {
    // Every description and remark is different and 900 characters long: about 36 MiB of text once unpacked.
    const long = (i: number, word: string): string => `${word} ${i} `.repeat(90).slice(0, 900);
    const rows = Array.from({ length: ROWS }, (_, i) => {
      const row = ordinaryRow(i);
      row[3] = long(i, 'desc');
      row[10] = long(i, 'note');
      return row;
    });
    const bytes = await xlsx([HEADER, ...rows]);
    expect(bytes.length).toBeLessThan(MAX_BYTES);
    const measured = measure('xlsx, 20,000 x 11, 900-character texts', bytes, 'long.xlsx');
    expect(measured).toMatchObject({ outcome: 'parsed', rows: ROWS });
  }, 120_000);

  it(`a .csv list of ${ROWS} rows and 11 columns`, () => {
    const bytes = csv([HEADER, ...Array.from({ length: ROWS }, (_, i) => ordinaryRow(i))]);
    expect(bytes.length).toBeLessThan(MAX_BYTES);
    const measured = measure('csv, 20,000 x 11', bytes, 'list.csv');
    expect(measured).toMatchObject({ outcome: 'parsed', rows: ROWS });
  }, 120_000);

  it('a .csv file of the largest size with every row wrong', () => {
    // 5 MiB of short bad rows: far more rows than the limit, every kept row with errors.
    const line = 'x,,,,,,not a date,,,,\r\n';
    const count = Math.floor((MAX_BYTES - 200) / line.length);
    const bytes = new TextEncoder().encode(`${HEADER.join(',')}\r\n${line.repeat(count)}`);
    expect(count).toBeGreaterThan(ROWS * 10);
    const measured = measure('csv, 5 MiB of bad rows', bytes, 'bad.csv');
    // too_many_rows, then for each row inside the limit: package, status, the date, and the repeated serial.
    expect(measured).toMatchObject({ outcome: 'rejected', rowErrors: 1 + ROWS * 4 - 1 });
  }, 120_000);

  it('a .csv file of nothing but line breaks', () => {
    const measured = measure(
      'csv, 5 MiB of line breaks',
      new Uint8Array(MAX_BYTES).fill(0x0a),
      'empty.csv',
    );
    expect(measured).toMatchObject({ outcome: 'rejected', rowErrors: 1 });
  }, 120_000);

  it('an .xlsx file at the unpacked limit that is all cells', () => {
    // As many cells as fit in the budget of unpacked bytes: the read stops at the cell budget, not at the end.
    const cell = '<c><v>1</v></c>';
    const row = `<row>${cell.repeat(20)}</row>`;
    const count = Math.floor((60 * 1024 * 1024) / row.length);
    const bytes = handWorkbook({ sheet: sheetXml(row.repeat(count)) });
    expect(bytes.length).toBeLessThan(MAX_BYTES);
    const measured = measure('xlsx, 60 MiB of cells', bytes, 'cells.xlsx');
    expect(measured.outcome).not.toBe('parsed');
  }, 120_000);

  it('a workbook with a 200 MiB part it never reads', () => {
    const bytes = handWorkbook({
      parts: [{ name: 'xl/media/image1.png', data: Buffer.alloc(200 * 1024 * 1024, 0x20) }],
    });
    const measured = measure('xlsx, 200 MiB bomb beside the sheet', bytes, 'bomb.xlsx');
    expect(measured.maxRssMiB).toBeLessThan(150);
  }, 120_000);
});
