import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { inspectXlsxArchive, looksLikeZip, type ArchiveCaps } from '../src/zip-guard.js';
import {
  HEADER,
  SMALL_MAP,
  asRefused,
  goodRow,
  handWorkbook,
  inlineRow,
  parse,
  sharedStringsXml,
  sheetXml,
  xlsx,
  zip,
} from './helpers.js';

const CAPS: ArchiveCaps = {
  maxEntries: 200,
  maxUnpackedBytes: 64 * 1024 * 1024,
  maxSheetRows: 80_000,
  maxSheetCells: 400_000,
};

const problemOf = (bytes: Uint8Array, caps: Partial<ArchiveCaps> = {}): string => {
  const result = inspectXlsxArchive(bytes, { ...CAPS, ...caps });
  return result.ok ? 'ok' : result.problem;
};

const MiB = 1024 * 1024;

describe('the archive guard', () => {
  it('passes a workbook written by exceljs and counts what it holds', async () => {
    const bytes = await xlsx([HEADER, goodRow('A-1'), goodRow('A-2')]);
    const result = inspectXlsxArchive(bytes, CAPS);
    expect(result).toMatchObject({ ok: true, report: { sheetRows: 3, sheetCells: 33 } });
    expect(result.ok && result.report.sharedStrings).toBeGreaterThan(10);
    expect(result.ok && result.report.unpackedBytes).toBeGreaterThan(bytes.length);
  });

  it('passes a hand-written workbook', () => {
    expect(problemOf(handWorkbook())).toBe('ok');
  });

  it('knows a zip by its first bytes', () => {
    expect(looksLikeZip(handWorkbook())).toBe(true);
    expect(looksLikeZip(new TextEncoder().encode('PK, not a zip'))).toBe(false);
    expect(looksLikeZip(new Uint8Array(2))).toBe(false);
  });

  it('works on a view into a larger buffer', () => {
    const file = handWorkbook();
    const padded = new Uint8Array(file.length + 64);
    padded.set(file, 32);
    expect(problemOf(padded.subarray(32, 32 + file.length))).toBe('ok');
  });
});

describe('zip bombs', () => {
  it('refuses an archive whose written unpacked size is over the cap, without unpacking it', () => {
    // 100 MiB of zeros packs to about 100 KiB: a small upload, a huge workbook.
    const bomb = handWorkbook({
      parts: [{ name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(100 * MiB) }],
    });
    expect(bomb.length).toBeLessThan(MiB);
    expect(problemOf(bomb)).toBe('unpacked_too_large');
  });

  it('refuses many medium entries that are over the cap together', () => {
    const parts = Array.from({ length: 5 }, (_, i) => ({
      name: `xl/media/image${i}.bin`,
      data: Buffer.alloc(3 * MiB),
    }));
    expect(problemOf(handWorkbook({ parts }), { maxUnpackedBytes: 10 * MiB })).toBe(
      'unpacked_too_large',
    );
    expect(problemOf(handWorkbook({ parts }), { maxUnpackedBytes: 20 * MiB })).toBe('ok');
  });

  it('refuses a directory that lies: a small written size over a large stream', () => {
    const lying = handWorkbook({
      parts: [{ name: 'xl/media/image1.bin', data: Buffer.alloc(20 * MiB), writtenSize: 1000 }],
    });
    expect(problemOf(lying)).toBe('unpacked_too_large');
  });

  it('refuses a written size larger than the real one', () => {
    const lying = handWorkbook({
      parts: [{ name: 'xl/media/image1.bin', data: Buffer.alloc(1000), writtenSize: 5000 }],
    });
    expect(problemOf(lying)).toBe('not_readable');
  });

  it('refuses entries that share the same packed bytes (the overlap trick)', () => {
    const kernel = { name: 'xl/media/a.bin', data: Buffer.alloc(MiB) };
    const copies = Array.from({ length: 20 }, (_, i) => ({
      name: `xl/media/copy${i}.bin`,
      data: Buffer.alloc(MiB),
      sameDataAs: 7,
    }));
    expect(problemOf(handWorkbook({ parts: [kernel, ...copies] }))).toBe('not_readable');
  });

  it('refuses too many entries, from the count alone', () => {
    const parts = Array.from({ length: 300 }, (_, i) => ({ name: `xl/media/${i}.bin`, data: 'x' }));
    expect(problemOf(handWorkbook({ parts }))).toBe('unpacked_too_large');
  });

  it('refuses a huge shared-string table', () => {
    const strings = sharedStringsXml(Array.from({ length: 50_001 }, () => 'a'));
    expect(problemOf(handWorkbook({ sharedStrings: strings }), { maxSheetCells: 50_000 })).toBe(
      'too_many_cells',
    );
  });

  it('refuses far more cells than the row limit and the map allow', () => {
    const cells = '<c r="A1"><v>1</v></c>'.repeat(50_001);
    const wide = handWorkbook({ sheet: sheetXml(`<row r="1">${cells}</row>`) });
    expect(problemOf(wide, { maxSheetCells: 50_000 })).toBe('too_many_cells');
  });

  it('reports far too many sheet rows as too many rows', () => {
    const rows = '<row r="1"/>'.repeat(1001) + '<row r="2" spans="1:3"></row>';
    expect(problemOf(handWorkbook({ sheet: sheetXml(rows) }), { maxSheetRows: 1000 })).toBe(
      'too_many_rows',
    );
  });

  it('counts <c> and <row>, not <col> or <cols>', () => {
    const sheet =
      '<worksheet><cols><col min="1" max="3" width="9"/></cols>' +
      `<sheetData>${inlineRow(1, ['a', 'b'])}<row r="2"><c r="A2"/><c\tr="B2"/></row></sheetData></worksheet>`;
    const result = inspectXlsxArchive(handWorkbook({ sheet }), CAPS);
    expect(result).toMatchObject({ ok: true, report: { sheetRows: 2, sheetCells: 4 } });
  });

  it('a bomb is refused by the parser with a fixed word, quickly', async () => {
    const bomb = handWorkbook({
      parts: [{ name: 'xl/sharedStrings.xml', data: Buffer.alloc(200 * MiB, 0x20) }],
    });
    const started = performance.now();
    const result = asRefused(await parse(bomb, { columnMap: SMALL_MAP }));
    expect(result).toEqual({ outcome: 'refused', reason: 'unpacked_too_large' });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('a workbook with far too many cells is refused by the parser before it is loaded', async () => {
    const cells = '<c r="A1"><v>1</v></c>'.repeat(60);
    const rows = Array.from({ length: 200 }, (_, i) => `<row r="${i + 1}">${cells}</row>`).join('');
    const wide = handWorkbook({ sheet: sheetXml(rows) });
    const result = asRefused(await parse(wide, { columnMap: SMALL_MAP, limits: { maxRows: 100 } }));
    expect(result.reason).toBe('too_many_cells');
  });
});

describe('archives the guard does not trust', () => {
  it('refuses what is not a zip, or is cut short', () => {
    expect(problemOf(new Uint8Array(10))).toBe('not_readable');
    expect(
      problemOf(new TextEncoder().encode('PK\u0003\u0004 and then nothing a zip would hold')),
    ).toBe('not_readable');
    const file = handWorkbook();
    expect(problemOf(file.slice(0, file.length - 30))).toBe('not_readable');
    expect(problemOf(file.slice(100))).toBe('not_readable');
  });

  it('refuses a zip that is not a workbook', () => {
    expect(problemOf(zip([{ name: 'readme.txt', data: 'hello' }]))).toBe('not_a_workbook');
    expect(problemOf(zip([]))).toBe('not_a_workbook');
  });

  it('refuses an encrypted entry', () => {
    const file = handWorkbook({
      parts: [{ name: 'xl/worksheets/sheet1.xml', data: 'x', flags: 1 }],
    });
    expect(problemOf(file)).toBe('not_readable');
  });

  it('refuses a compression method other than stored and deflate', () => {
    const file = handWorkbook();
    const copy = Buffer.from(file);
    // The method field of the first directory entry.
    const directory = copy.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    copy.writeUInt16LE(12, directory + 10);
    expect(problemOf(new Uint8Array(copy))).toBe('not_readable');
  });

  it('reads stored entries too', () => {
    const file = handWorkbook({ parts: [{ name: 'xl/media/a.bin', data: 'stored', method: 0 }] });
    expect(problemOf(file)).toBe('ok');
  });

  it('refuses two entries with one name', () => {
    const file = handWorkbook({ parts: [{ name: 'XL/workbook.xml', data: '<workbook/>' }] });
    expect(problemOf(file)).toBe('not_readable');
  });

  it('refuses a wrong CRC-32', () => {
    const file = handWorkbook({ parts: [{ name: 'xl/media/a.bin', data: 'abc', writtenCrc: 1 }] });
    expect(problemOf(file)).toBe('not_readable');
  });

  it('refuses zip64 and a directory that claims more entries than it holds', () => {
    const entries = [{ name: '[Content_Types].xml', data: '<Types/>' }];
    expect(problemOf(zip(entries, { entryCount: 0xffff }))).toBe('not_readable');
    expect(problemOf(zip(entries, { entryCount: 5 }))).toBe('not_readable');
  });

  it('refuses XML with a DOCTYPE or an entity declaration (entity expansion)', () => {
    const laughs =
      '<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;">]>' +
      '<sst><si><t>&lol2;</t></si></sst>';
    expect(problemOf(handWorkbook({ sharedStrings: laughs }))).toBe('unsafe_xml');
  });

  it('refuses UTF-16 XML, which would slip past the checks', () => {
    const utf16 = Buffer.from('\uFEFF<?xml version="1.0" encoding="UTF-16"?><sst/>', 'utf16le');
    expect(
      problemOf(handWorkbook({ parts: [{ name: 'xl/sharedStrings.xml', data: utf16 }] })),
    ).toBe('unsafe_xml');
  });

  it('refuses macro parts under any path or case', () => {
    for (const name of [
      'xl/vbaProject.bin',
      'XL/VBAPROJECT.BIN',
      'xl/vbaProjectSignature.bin',
      'xl/macrosheets/sheet1.xml',
    ]) {
      expect(problemOf(handWorkbook({ parts: [{ name, data: 'x' }] })), name).toBe('macros');
    }
  });

  it('the parser turns each of these into a refusal, never an exception', async () => {
    const dtd = handWorkbook({ sharedStrings: '<!DOCTYPE a [<!ENTITY b "c">]><sst/>' });
    expect(asRefused(await parse(dtd, { columnMap: SMALL_MAP })).reason).toBe('not_readable');
    const notWorkbook = zip([{ name: 'readme.txt', data: 'hello' }]);
    expect(asRefused(await parse(notWorkbook, { columnMap: SMALL_MAP })).reason).toBe(
      'unsupported_type',
    );
  });
});
