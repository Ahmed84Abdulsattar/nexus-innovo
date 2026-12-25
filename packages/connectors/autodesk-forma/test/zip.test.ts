import { describe, expect, it } from 'vitest';
import { ZipReadError, crc32, readZipEntry } from '../src/zip.js';
import { makeZip } from './zip-builder.js';

/** P2-29 (Q505, option A): the small zip reader. It reads bytes from outside, so most of these are attacks. */

const cap = { maxEntryBytes: 1024 * 1024 };
const reasonOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof ZipReadError) return error.reason;
    throw error;
  }
  return 'no error';
};

describe('reading one entry', () => {
  it('knows the CRC-32 of the standard check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('reads a deflated and a stored entry by exact name, with an archive comment or without', () => {
    const zip = makeZip(
      [
        { name: 'manifest.json', data: '{"a":1}' },
        { name: 'metadata.json', data: '{"metadata":{}}'.repeat(50) },
        { name: 'stored.bin', data: Buffer.from([1, 2, 3, 4]), method: 0 },
      ],
      { comment: 'synthetic' },
    );
    expect(readZipEntry(zip, 'metadata.json', cap).toString()).toBe('{"metadata":{}}'.repeat(50));
    expect([...readZipEntry(zip, 'stored.bin', cap)]).toEqual([1, 2, 3, 4]);
    expect(readZipEntry(makeZip([{ name: 'a', data: '' }]), 'a', cap)).toHaveLength(0);
  });

  it('says so when the entry is not there, or the bytes are not a zip', () => {
    const zip = makeZip([{ name: 'other.json', data: '{}' }]);
    expect(reasonOf(() => readZipEntry(zip, 'metadata.json', cap))).toBe('entry_not_found');
    expect(reasonOf(() => readZipEntry(Buffer.from('not a zip at all'), 'a', cap))).toBe(
      'not_a_zip',
    );
    expect(reasonOf(() => readZipEntry(Buffer.alloc(0), 'a', cap))).toBe('not_a_zip');
    expect(reasonOf(() => readZipEntry(Buffer.alloc(100_000, 0x50), 'a', cap))).toBe('not_a_zip');
  });
});

describe('an archive that tries something', () => {
  it('path traversal: a name is only ever compared, never used as a path', () => {
    const zip = makeZip([
      { name: '../metadata.json', data: 'outside' },
      { name: '/etc/metadata.json', data: 'absolute' },
      { name: 'x/../metadata.json', data: 'roundabout' },
      { name: 'METADATA.JSON', data: 'other case' },
    ]);
    expect(reasonOf(() => readZipEntry(zip, 'metadata.json', cap))).toBe('entry_not_found');
  });

  it('zip bomb: an entry that claims to be larger than the cap is not inflated', () => {
    const zip = makeZip([{ name: 'metadata.json', data: Buffer.alloc(200_000) }]);
    expect(reasonOf(() => readZipEntry(zip, 'metadata.json', { maxEntryBytes: 1000 }))).toBe(
      'entry_too_large',
    );
  });

  it('zip bomb: an entry that claims to be small and inflates to much more is stopped at the cap', () => {
    const zip = makeZip([
      { name: 'metadata.json', data: Buffer.alloc(8 * 1024 * 1024), claimedSize: 10 },
    ]);
    // 8 MB of zeros is a few KB packed. The inflater stops at 1,000 bytes.
    expect(zip.length).toBeLessThan(20_000);
    expect(reasonOf(() => readZipEntry(zip, 'metadata.json', { maxEntryBytes: 1000 }))).toBe(
      'entry_too_large',
    );
    // Under the cap, a size that is not the claimed one is refused too.
    expect(
      reasonOf(() => readZipEntry(zip, 'metadata.json', { maxEntryBytes: 16 * 1024 * 1024 })),
    ).toBe('corrupt');
  });

  it('bytes after the end record, or a comment length that does not reach the end', () => {
    const good = makeZip([{ name: 'a', data: 'abc' }], { comment: 'synthetic' });
    expect(readZipEntry(good, 'a', cap).toString()).toBe('abc');
    expect(
      reasonOf(() => readZipEntry(Buffer.concat([good, Buffer.from('extra')]), 'a', cap)),
    ).toBe('corrupt');
    const longer = Buffer.from(good);
    longer.writeUInt16LE(500, good.length - 'synthetic'.length - 2);
    expect(reasonOf(() => readZipEntry(longer, 'a', cap))).toBe('corrupt');
    expect(reasonOf(() => readZipEntry(good.subarray(0, good.length - 1), 'a', cap))).toBe(
      'corrupt',
    );
  });

  it('too many entries', () => {
    const many = makeZip(Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, data: 'x' })));
    expect(reasonOf(() => readZipEntry(many, 'f1', { ...cap, maxEntries: 29 }))).toBe(
      'too_many_entries',
    );
    expect(readZipEntry(many, 'f1', { ...cap, maxEntries: 30 }).toString()).toBe('x');
    // The default cap.
    const claimed = makeZip([{ name: 'a', data: 'x' }], { claimedEntries: 1001 });
    expect(reasonOf(() => readZipEntry(claimed, 'a', cap))).toBe('too_many_entries');
  });

  it('the same name twice, a wrong checksum, a local header that tells another story', () => {
    const twice = makeZip([
      { name: 'metadata.json', data: 'one' },
      { name: 'metadata.json', data: 'two' },
    ]);
    expect(reasonOf(() => readZipEntry(twice, 'metadata.json', cap))).toBe('corrupt');
    const crc = makeZip([{ name: 'metadata.json', data: 'abc', claimedCrc: 1 }]);
    expect(reasonOf(() => readZipEntry(crc, 'metadata.json', cap))).toBe('corrupt');
    const other = makeZip([{ name: 'metadata.json', data: 'abc', localName: 'something.exe' }]);
    expect(reasonOf(() => readZipEntry(other, 'metadata.json', cap))).toBe('corrupt');
  });

  it('refuses what it does not read: encrypted, another method, ZIP64, more entries than it holds', () => {
    const encrypted = makeZip([{ name: 'a', data: 'abc', flags: 1 }]);
    expect(reasonOf(() => readZipEntry(encrypted, 'a', cap))).toBe('unsupported');
    const method = makeZip([{ name: 'a', data: 'abc', method: 0 }]);
    method.writeUInt16LE(12, method.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
    expect(reasonOf(() => readZipEntry(method, 'a', cap))).toBe('unsupported');
    const zip64 = makeZip([{ name: 'a', data: 'abc' }], { claimedEntries: 0xffff });
    expect(reasonOf(() => readZipEntry(zip64, 'a', cap))).toBe('unsupported');
    const short = makeZip([{ name: 'a', data: 'abc' }], { claimedEntries: 5 });
    expect(reasonOf(() => readZipEntry(short, 'a', cap))).toBe('corrupt');
  });

  it('never reads outside the archive: every offset and length is turned against it', () => {
    const good = makeZip([
      { name: 'metadata.json', data: '{"metadata":{}}' },
      { name: 'b', data: 'bbbb', method: 0 },
    ]);
    const end = good.length - 22;
    const central = good.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    // [offset of a field, its width in bytes]
    const fields: [number, 2 | 4][] = [
      [end + 12, 4],
      [end + 16, 4],
      [central + 20, 4],
      [central + 24, 4],
      [central + 28, 2],
      [central + 30, 2],
      [central + 32, 2],
      [central + 42, 4],
      [26, 2],
      [28, 2],
    ];
    for (const [at, width] of fields) {
      for (const value of [0, 1, 0x7fff, 0xfffe, 0x7fffffff, 0xfffffffe]) {
        const bad = Buffer.from(good);
        if (width === 2) bad.writeUInt16LE(value & 0xffff, at);
        else bad.writeUInt32LE(value, at);
        // Either a fixed error of the reader, or (the value happened to be harmless) exactly the right bytes.
        let out: string | undefined;
        const reason = reasonOf(() => {
          out = readZipEntry(bad, 'metadata.json', cap).toString();
        });
        if (reason === 'no error') expect(out, `${at}=${value}`).toBe('{"metadata":{}}');
      }
    }
    // Cut anywhere: an error of the reader, never a crash and never a wrong answer.
    for (let length = 0; length < good.length; length += 3) {
      expect(reasonOf(() => readZipEntry(good.subarray(0, length), 'metadata.json', cap))).not.toBe(
        'no error',
      );
    }
  });
});
