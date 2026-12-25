/**
 * A SMALL, READ-ONLY ZIP READER, for one job: taking one named entry (`metadata.json`) out of the small pack that a
 * model's `.svf` viewable is (see `mapSvfMetadata`). It is here so the package needs no dependency.
 *
 * It reads untrusted bytes from outside, so it is strict:
 * - nothing is ever written to disk and no entry name is used as a path: an entry is found by its EXACT name only,
 *   so a name such as `../x` can do nothing (path traversal);
 * - the number of entries, the size of the archive and the size of the entry taken out are capped, and the
 *   inflater stops at the cap whatever the archive claims (zip bomb);
 * - the compression method and the name of the entry must be the same in the central directory and in the local
 *   header. The sizes and the CRC-32 are taken from the central directory only (the local header's copies are not
 *   read) and are verified on the bytes that really come out;
 * - the end record's comment must end exactly where the archive ends: no bytes after it;
 * - encrypted entries, ZIP64, multi-disk archives and methods other than "stored" and "deflate" are refused.
 *
 * Format: PKWARE APPNOTE.TXT (the end of central directory record, central file headers, local file headers).
 */

import { inflateRawSync } from 'node:zlib';

/** The archive cannot be read safely, or the entry is not in it. Fixed reasons, never bytes of the archive. */
export class ZipReadError extends Error {
  override readonly name = 'ZipReadError';
  constructor(readonly reason: ZipReadReason) {
    super(`zip: ${reason}`);
  }
}

export type ZipReadReason =
  | 'not_a_zip'
  | 'unsupported'
  | 'too_many_entries'
  | 'entry_not_found'
  | 'entry_too_large'
  | 'corrupt';

export interface ReadZipEntryOptions {
  /** The largest entry that is taken out, in bytes after inflating. */
  maxEntryBytes: number;
  /** More entries than this in the archive: refused. Default 1,000. */
  maxEntries?: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;

const CRC_TABLE = /* @__PURE__ */ (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The bytes of the entry named exactly `name`. Throws `ZipReadError`, and nothing else. */
export function readZipEntry(archive: Buffer, name: string, options: ReadZipEntryOptions): Buffer {
  try {
    return readEntry(archive, name, options);
  } catch (error) {
    if (error instanceof ZipReadError) throw error;
    // Every read is checked against the archive's length first. If one was missed, it is still "corrupt".
    throw new ZipReadError('corrupt');
  }
}

function readEntry(archive: Buffer, name: string, options: ReadZipEntryOptions): Buffer {
  const maxEntries = options.maxEntries ?? 1_000;
  const { maxEntryBytes } = options;

  // The end of central directory record is at the end, before an optional comment.
  let eocd = -1;
  const lowest = Math.max(0, archive.length - EOCD_MIN - MAX_COMMENT);
  for (let at = archive.length - EOCD_MIN; at >= lowest; at--) {
    if (archive.readUInt32LE(at) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new ZipReadError('not_a_zip');
  // The comment is the last thing in an archive: a length that does not reach the end exactly means bytes were
  // added after it, or the signature that was found sits inside something else.
  if (eocd + EOCD_MIN + archive.readUInt16LE(eocd + 20) !== archive.length) {
    throw new ZipReadError('corrupt');
  }
  const disk = archive.readUInt16LE(eocd + 4);
  const startDisk = archive.readUInt16LE(eocd + 6);
  const entriesHere = archive.readUInt16LE(eocd + 8);
  const entries = archive.readUInt16LE(eocd + 10);
  const directorySize = archive.readUInt32LE(eocd + 12);
  const directoryAt = archive.readUInt32LE(eocd + 16);
  if (disk !== 0 || startDisk !== 0 || entriesHere !== entries)
    throw new ZipReadError('unsupported');
  // ZIP64 marks its real values with all ones.
  if (entries === 0xffff || directorySize === 0xffffffff || directoryAt === 0xffffffff) {
    throw new ZipReadError('unsupported');
  }
  if (entries > maxEntries) throw new ZipReadError('too_many_entries');
  if (directoryAt + directorySize > eocd) throw new ZipReadError('corrupt');

  const wanted = Buffer.from(name, 'utf8');
  let found:
    | {
        flags: number;
        compression: number;
        crc: number;
        packed: number;
        size: number;
        localAt: number;
      }
    | undefined;
  let at = directoryAt;
  for (let index = 0; index < entries; index++) {
    if (at + 46 > eocd || archive.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new ZipReadError('corrupt');
    }
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > eocd) throw new ZipReadError('corrupt');
    if (archive.subarray(at + 46, at + 46 + nameLength).equals(wanted)) {
      // The same name twice: which one a reader takes differs between readers. Refused.
      if (found) throw new ZipReadError('corrupt');
      found = {
        flags: archive.readUInt16LE(at + 8),
        compression: archive.readUInt16LE(at + 10),
        crc: archive.readUInt32LE(at + 16),
        packed: archive.readUInt32LE(at + 20),
        size: archive.readUInt32LE(at + 24),
        localAt: archive.readUInt32LE(at + 42),
      };
    }
    at = next;
  }
  if (!found) throw new ZipReadError('entry_not_found');
  // Bit 0: encrypted. Methods: 0 stored, 8 deflate.
  if ((found.flags & 0x1) !== 0 || (found.compression !== 0 && found.compression !== 8)) {
    throw new ZipReadError('unsupported');
  }
  if (found.packed === 0xffffffff || found.size === 0xffffffff || found.localAt === 0xffffffff) {
    throw new ZipReadError('unsupported');
  }
  if (found.size > maxEntryBytes) throw new ZipReadError('entry_too_large');

  const local = found.localAt;
  if (local + 30 > directoryAt || archive.readUInt32LE(local) !== LOCAL_SIGNATURE) {
    throw new ZipReadError('corrupt');
  }
  // The local header must tell the same story as the central directory.
  const localNameLength = archive.readUInt16LE(local + 26);
  const localExtraLength = archive.readUInt16LE(local + 28);
  if (
    archive.readUInt16LE(local + 8) !== found.compression ||
    !archive.subarray(local + 30, local + 30 + localNameLength).equals(wanted)
  ) {
    throw new ZipReadError('corrupt');
  }
  const dataAt = local + 30 + localNameLength + localExtraLength;
  if (dataAt + found.packed > directoryAt) throw new ZipReadError('corrupt');
  const packed = archive.subarray(dataAt, dataAt + found.packed);

  let out: Buffer;
  if (found.compression === 0) {
    if (found.packed !== found.size) throw new ZipReadError('corrupt');
    out = Buffer.from(packed);
  } else {
    try {
      // The inflater stops at the cap, whatever size the archive claims.
      out = inflateRawSync(packed, { maxOutputLength: Math.max(1, maxEntryBytes) });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw new ZipReadError(code === 'ERR_BUFFER_TOO_LARGE' ? 'entry_too_large' : 'corrupt');
    }
  }
  if (out.length !== found.size || crc32(out) !== found.crc) throw new ZipReadError('corrupt');
  return out;
}
