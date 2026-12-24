import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { looksLikeZip, openXlsxArchive, type ArchiveCaps } from '../src/zip-guard.js';
import {
  HEADER,
  SMALL_HEADER_ROW,
  SMALL_MAP,
  asParsed,
  asRefused,
  goodRow,
  handEntries,
  handWorkbook,
  inlineRow,
  parse,
  sheetXml,
  workbookEntries,
  workbookRelsXml,
  xlsx,
  zip,
  zipEnd,
  zipRecord,
  type ZipEntrySpec,
} from './helpers.js';

const CAPS: ArchiveCaps = { maxEntries: 200, maxUnpackedBytes: 64 * 1024 * 1024 };
const MiB = 1024 * 1024;

const problemOf = (bytes: Uint8Array, caps: Partial<ArchiveCaps> = {}): string => {
  const result = openXlsxArchive(bytes, { ...CAPS, ...caps });
  return result.ok ? 'ok' : result.problem;
};

/** Opens the archive and reads one part. */
const readPart = (
  bytes: Uint8Array,
  name: string,
  caps: Partial<ArchiveCaps> = {},
): Buffer | string => {
  const result = openXlsxArchive(bytes, { ...CAPS, ...caps });
  return result.ok ? result.archive.read(name) : `open: ${result.problem}`;
};

const SHEET = 'xl/worksheets/sheet1.xml';
const EVIL_SHEET = sheetXml(SMALL_HEADER_ROW + inlineRow(2, ['EVIL-1', 'smuggled', 'S']));

/** Lays an archive out by hand: local records, then whatever directory and end record the test builds. */
function layout(
  entries: ZipEntrySpec[],
  from = 0,
): { locals: Buffer[]; centrals: Buffer[]; next: number } {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = from;
  for (const entry of entries) {
    const record = zipRecord(entry);
    centrals.push(record.central(offset));
    locals.push(record.local);
    offset += record.local.length;
  }
  return { locals, centrals, next: offset };
}

describe('the archive reader', () => {
  it('opens a workbook without unpacking anything, then reads parts one by one', async () => {
    const bytes = await xlsx([HEADER, goodRow('A-1')]);
    const opened = openXlsxArchive(bytes, CAPS);
    if (!opened.ok) throw new Error(opened.problem);
    expect(opened.archive.entryCount).toBe(7);
    expect(opened.archive.unpackedBytes).toBe(0);
    const sheet = opened.archive.read(SHEET);
    expect(Buffer.isBuffer(sheet) && sheet.toString()).toContain('<sheetData>');
    expect(opened.archive.unpackedBytes).toBe((sheet as Buffer).length);
    expect(opened.archive.has('xl/styles.xml')).toBe(true);
    expect(opened.archive.read('xl/nothing.xml')).toBe('not_readable');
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

  it('reads stored entries and entries written with a data descriptor, as Excel writes them', () => {
    const entries: ZipEntrySpec[] = handEntries().map((entry) => ({
      ...entry,
      dataDescriptor: true,
    }));
    entries.push({ name: 'xl/media/a.bin', data: 'stored', method: 0 });
    const file = zip(entries);
    expect(problemOf(file)).toBe('ok');
    expect((readPart(file, SHEET) as Buffer).toString()).toContain('A-1');
    expect((readPart(file, 'xl/media/a.bin') as Buffer).toString()).toBe('stored');
  });
});

describe('zip bombs', () => {
  it('never unpacks a part that is not read: a bomb beside the workbook costs nothing', async () => {
    const bomb = handWorkbook({
      parts: [{ name: 'xl/media/image1.png', data: Buffer.alloc(200 * MiB, 0x20) }],
    });
    expect(bomb.length).toBeLessThan(MiB);
    const started = performance.now();
    const result = asParsed(await parse(bomb, { columnMap: SMALL_MAP }));
    expect(result.rows).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 60_000);

  it('refuses a part whose written unpacked size is over the budget, without unpacking it', async () => {
    // 200 MiB of spaces packs to about 200 KiB: a small upload, a huge sheet.
    const bomb = handWorkbook({ parts: [{ name: SHEET, data: Buffer.alloc(200 * MiB, 0x20) }] });
    expect(bomb.length).toBeLessThan(MiB);
    expect(readPart(bomb, SHEET)).toBe('unpacked_too_large');
    const started = performance.now();
    expect(asRefused(await parse(bomb, { columnMap: SMALL_MAP }))).toEqual({
      outcome: 'refused',
      reason: 'unpacked_too_large',
    });
    expect(performance.now() - started).toBeLessThan(2000);
  }, 60_000);

  it('counts every part that is read against one budget', () => {
    const big = Buffer.alloc(6 * MiB, 0x20);
    const file = handWorkbook({
      parts: [
        { name: 'xl/sharedStrings.xml', data: big },
        { name: 'xl/styles.xml', data: big },
      ],
    });
    const opened = openXlsxArchive(file, { ...CAPS, maxUnpackedBytes: 10 * MiB });
    if (!opened.ok) throw new Error(opened.problem);
    expect(Buffer.isBuffer(opened.archive.read('xl/sharedStrings.xml'))).toBe(true);
    expect(opened.archive.read('xl/styles.xml')).toBe('unpacked_too_large');
  });

  it('refuses a directory that lies: a small written size over a large stream', async () => {
    const lying = handWorkbook({
      parts: [{ name: SHEET, data: Buffer.alloc(20 * MiB, 0x20), writtenSize: 1000 }],
    });
    expect(readPart(lying, SHEET)).toBe('unpacked_too_large');
    expect(asRefused(await parse(lying, { columnMap: SMALL_MAP })).reason).toBe(
      'unpacked_too_large',
    );
  });

  it('refuses a written size larger than the real one, and a wrong CRC-32', () => {
    const longer = handWorkbook({
      parts: [{ name: SHEET, data: Buffer.alloc(1000), writtenSize: 5000 }],
    });
    expect(readPart(longer, SHEET)).toBe('not_readable');
    const crc = handWorkbook({ parts: [{ name: SHEET, data: '<worksheet/>', writtenCrc: 1 }] });
    expect(readPart(crc, SHEET)).toBe('not_readable');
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
});

describe('archives that could be read two ways', () => {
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

  it('refuses an encrypted entry and a compression method other than stored and deflate', () => {
    expect(problemOf(handWorkbook({ parts: [{ name: SHEET, data: 'x', flags: 1 }] }))).toBe(
      'not_readable',
    );
    const copy = Buffer.from(handWorkbook());
    // The method field of the first directory entry.
    const directory = copy.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    copy.writeUInt16LE(12, directory + 10);
    expect(problemOf(new Uint8Array(copy))).toBe('not_readable');
  });

  it('refuses two entries with one name, case aside', () => {
    expect(
      problemOf(
        handWorkbook({
          parts: [
            { name: 'xl/media/A.bin', data: '1' },
            { name: 'xl/media/a.bin', data: '2' },
          ],
        }),
      ),
    ).toBe('not_readable');
  });

  it('refuses zip64 and a directory that claims more entries than it holds', () => {
    const entries = handEntries();
    expect(problemOf(zip(entries, { entryCount: 0xffff }))).toBe('not_readable');
    expect(problemOf(zip(entries, { entryCount: entries.length + 1 }))).toBe('not_readable');
  });

  it('refuses an archive with a comment after the end record (where a second end record hides)', () => {
    const { locals, centrals, next } = layout(handEntries());
    const directory = Buffer.concat(centrals);
    const comment = Buffer.concat([zipEnd(0, 0, 0), Buffer.from('junk')]);
    const file = Buffer.concat([
      ...locals,
      directory,
      zipEnd(centrals.length, directory.length, next, comment),
    ]);
    expect(problemOf(new Uint8Array(file))).toBe('not_readable');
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

  it('refuses names that look like workbook parts but are not named like them', () => {
    for (const name of [
      'XL/Workbook.xml',
      '/xl/workbook.xml',
      'xl\\workbook.xml',
      'xl/SharedStrings.xml',
      '/[Content_Types].xml',
      'xl/worksheets/sheet1.xml.bin',
      'xl/worksheets/Sheet2.xml',
      'xl/worksheets/data.xml',
      'xl/worksheets/sheet1.xml/',
      'xl/worksheets/sub/sheet1.xml',
    ]) {
      expect(problemOf(handWorkbook({ parts: [{ name, data: '<x/>' }] })), name).toBe(
        'not_readable',
      );
    }
    // The parts a real workbook has beside its sheets are fine.
    const real = [
      'xl/worksheets/_rels/sheet1.xml.rels',
      'xl/theme/theme1.xml',
      'docProps/core.xml',
      'xl/media/image1.png',
    ];
    expect(problemOf(handWorkbook({ parts: real.map((name) => ({ name, data: '<x/>' })) }))).toBe(
      'ok',
    );
  });
});

// ---- The four tricks of the review (H1), and a differential check ----

/**
 * A reader as forgiving as the common zip libraries: it looks for the last end record, takes bytes in front
 * of the archive in its stride, reads directory headers for as long as it finds them, and believes a Unicode
 * Path field. It is here only to show that the archives below really are two archives in one.
 */
function lenientRead(bytes: Uint8Array): Map<string, string> {
  const file = Buffer.from(bytes);
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const size = file.readUInt32LE(end + 12);
  const written = file.readUInt32LE(end + 16);
  const shift = end - (written + size);
  const parts = new Map<string, string>();
  let at = written + shift;
  while (at + 46 <= file.length && file.readUInt32LE(at) === 0x02014b50) {
    const method = file.readUInt16LE(at + 10);
    const packed = file.readUInt32LE(at + 20);
    const nameBytes = file.readUInt16LE(at + 28);
    const extraBytes = file.readUInt16LE(at + 30);
    const local = file.readUInt32LE(at + 42) + shift;
    let name = file.toString('utf8', at + 46, at + 46 + nameBytes);
    for (let extra = at + 46 + nameBytes; extra + 4 <= at + 46 + nameBytes + extraBytes;) {
      const length = file.readUInt16LE(extra + 2);
      if (file.readUInt16LE(extra) === 0x7075)
        name = file.toString('utf8', extra + 9, extra + 4 + length);
      extra += 4 + length;
    }
    const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
    const data = file.subarray(start, start + packed);
    parts.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    at += 46 + nameBytes + extraBytes + file.readUInt16LE(at + 32);
  }
  return parts;
}

/** What this package reads of the same archive, or the reason it refuses. */
function strictRead(bytes: Uint8Array): Map<string, string> | string {
  const opened = openXlsxArchive(bytes, CAPS);
  if (!opened.ok) return opened.problem;
  const parts = new Map<string, string>();
  for (const name of lenientRead(bytes).keys()) {
    if (!opened.archive.has(name)) return `missing ${name}`;
    const data = opened.archive.read(name);
    if (typeof data === 'string') return data;
    parts.set(name, data.toString('utf8'));
  }
  return parts;
}

const tricks: Record<string, () => Uint8Array> = {
  'D1: a directory header after the last counted one': () => {
    const good = layout(handEntries());
    const evil = zipRecord({ name: SHEET, data: EVIL_SHEET });
    const directory = Buffer.concat([...good.centrals, evil.central(good.next)]);
    const offset = good.next + evil.local.length;
    return new Uint8Array(
      Buffer.concat([
        ...good.locals,
        evil.local,
        directory,
        zipEnd(good.centrals.length, directory.length, offset),
      ]),
    );
  },
  'D2: a second directory in a gap, which a lenient reader takes for shifted offsets': () => {
    const good = layout(handEntries());
    const goodDirectory = Buffer.concat(good.centrals);
    // The second set of entries is written for a reader that shifts every offset by the size of the gap.
    const evil = layout(handEntries({ sheet: EVIL_SHEET }), good.next - goodDirectory.length);
    const evilDirectory = Buffer.concat(evil.centrals);
    expect(evilDirectory.length).toBe(goodDirectory.length);
    const offset = good.next + evil.locals.reduce((sum, local) => sum + local.length, 0);
    return new Uint8Array(
      Buffer.concat([
        ...good.locals,
        ...evil.locals,
        goodDirectory,
        evilDirectory,
        zipEnd(good.centrals.length, goodDirectory.length, offset),
      ]),
    );
  },
  'D3: a Unicode Path extra field that renames an entry': () => {
    const shown = 'xl/media/image1.bin';
    const real = Buffer.from(SHEET);
    const extra = Buffer.alloc(9 + real.length);
    extra.writeUInt16LE(0x7075, 0);
    extra.writeUInt16LE(5 + real.length, 2);
    extra.writeUInt8(1, 4);
    extra.writeUInt32LE(crc32(Buffer.from(shown)), 5);
    real.copy(extra, 9);
    const entries = handEntries().filter((entry) => entry.name !== SHEET);
    return zip([...entries, { name: shown, data: EVIL_SHEET, extra }]);
  },
  'D4: a sheet under a name only a loose pattern takes for sheet 1': () =>
    zip([
      ...handEntries({ workbookRels: workbookRelsXml(['worksheets/sheet1.xml.bin']) }).filter(
        (entry) => entry.name !== SHEET,
      ),
      { name: 'xl/worksheets/sheet1.xml.bin', data: EVIL_SHEET },
    ]),
};

describe('one archive, one reading (review H1)', () => {
  it('an honest workbook reads the same strictly and leniently', async () => {
    for (const bytes of [
      handWorkbook(),
      await xlsx([HEADER, goodRow('A-1')]),
      zip(workbookEntries([['a']], [['b']])),
    ]) {
      const lenient = lenientRead(bytes);
      expect(lenient.size).toBeGreaterThan(6);
      expect(strictRead(bytes)).toEqual(lenient);
    }
  });

  it.each(Object.keys(tricks))('%s is refused', async (name) => {
    const bytes = (tricks[name] as () => Uint8Array)();
    // The trick is real: a lenient reader finds the smuggled sheet.
    const lenient = lenientRead(bytes);
    expect([...lenient.values()].some((text) => text.includes('EVIL-1'))).toBe(true);
    // The strict reader never reads something else instead. It refuses the archive.
    expect(strictRead(bytes)).toBe('not_readable');
    expect(asRefused(await parse(bytes, { columnMap: SMALL_MAP })).reason).toBe('not_readable');
  });

  it('D1 with a bomb: the entry past the count is never unpacked', async () => {
    const good = layout(handEntries());
    const bomb = zipRecord({ name: 'xl/media/image1.png', data: Buffer.alloc(200 * MiB, 0x20) });
    const directory = Buffer.concat([...good.centrals, bomb.central(good.next)]);
    const offset = good.next + bomb.local.length;
    const bytes = new Uint8Array(
      Buffer.concat([
        ...good.locals,
        bomb.local,
        directory,
        zipEnd(good.centrals.length, directory.length, offset),
      ]),
    );
    const started = performance.now();
    expect(asRefused(await parse(bytes, { columnMap: SMALL_MAP })).reason).toBe('not_readable');
    expect(performance.now() - started).toBeLessThan(1000);
  }, 60_000);
});
