import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';

/**
 * The only zip reader of this package. An `.xlsx` file is a zip archive of XML, and it is untrusted. There is
 * no second reader behind this one: what `openXlsxArchive` hands out is all the workbook reader ever sees, so
 * no trick can show one archive to a guard and another to a parser.
 *
 * It reads the archive the strict way and refuses everything a lenient reader would have to guess about:
 *
 *  - the end record is the last 22 bytes of the file (no comment), the directory ends exactly where the end
 *    record starts, and the directory holds exactly the number of entries the end record says: no header
 *    after the last one, no gap, no bytes in front that shift the offsets;
 *  - one disk, no zip64, no encryption, stored or deflated entries only;
 *  - no Unicode Path extra field (0x7075), which gives an entry a second name;
 *  - no two entries with one name (case aside), no two entries that share bytes (the overlap trick of a zip
 *    bomb), and the name in front of the data is the name in the directory;
 *  - no macro part;
 *  - no entry that looks like a workbook part but is not named the way a workbook names it
 *    (`XL/Workbook.xml`, `/xl/workbook.xml`, `xl/worksheets/sheet1.xml.bin`).
 *
 * Nothing is unpacked when the archive is opened. `read` unpacks one named part: the size the directory gives
 * is a hard ceiling for zlib, the real size and the CRC-32 must match, and every part read counts against one
 * budget of unpacked bytes. Parts that are never read (images, drawings, other sheets) are never unpacked.
 */

export interface ArchiveCaps {
  maxEntries: number;
  /** Most unpacked bytes, all parts that are read together. */
  maxUnpackedBytes: number;
}

export const ARCHIVE_PROBLEMS = [
  /** Not a zip archive, or one that is damaged, encrypted, zip64, split, or built to be read two ways. */
  'not_readable',
  /** A zip archive that is not a workbook. */
  'not_a_workbook',
  /** Too many entries, or too large once unpacked (written or real). */
  'unpacked_too_large',
  'macros',
] as const;
export type ArchiveProblem = (typeof ARCHIVE_PROBLEMS)[number];

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_BYTES = 22;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const ZIP64_LOCATOR_BYTES = 20;
const METHOD_STORED = 0;
const METHOD_DEFLATED = 8;
const UNICODE_PATH_EXTRA = 0x7075;

interface Entry {
  name: string;
  method: number;
  crc: number;
  packedBytes: number;
  unpackedBytes: number;
  localOffset: number;
  dataStart: number;
}

/** The parts every workbook has, by their exact names. */
export const CONTENT_TYPES_PART = '[Content_Types].xml';
export const ROOT_RELS_PART = '_rels/.rels';
export const WORKBOOK_PART = 'xl/workbook.xml';
export const WORKBOOK_RELS_PART = 'xl/_rels/workbook.xml.rels';

/** `xl/worksheets/sheet12.xml`: the only names a sheet may have. */
export const WORKSHEET_PART = /^xl\/worksheets\/sheet[0-9]{1,5}\.xml$/;
const WORKSHEET_RELS_PART = /^xl\/worksheets\/_rels\/sheet[0-9]{1,5}\.xml\.rels$/;

const CORE_PARTS = new Set([
  CONTENT_TYPES_PART,
  ROOT_RELS_PART,
  WORKBOOK_PART,
  WORKBOOK_RELS_PART,
  'xl/sharedStrings.xml',
  'xl/styles.xml',
]);
const CORE_PARTS_FOLDED = new Set([...CORE_PARTS].map((name) => name.toLowerCase()));

const MACRO_ENTRY = /(^|\/)(vbaproject[^/]*\.bin|vbadata\.xml)$|(^|\/)macrosheets\//;

/** A name the way a lenient reader would see it: no leading slash, forward slashes, lower case. */
const fold = (name: string): string => name.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();

/** True for a name that a reader could take for a workbook part although it is not named like one. */
function isLookAlike(name: string): boolean {
  const folded = fold(name);
  if (CORE_PARTS_FOLDED.has(folded)) return !CORE_PARTS.has(name);
  if (folded.startsWith('xl/worksheets/')) {
    return !WORKSHEET_PART.test(name) && !WORKSHEET_RELS_PART.test(name);
  }
  return false;
}

/** True when the bytes start like a zip archive (`PK\x03\x04`, or the empty-archive mark `PK\x05\x06`). */
export function looksLikeZip(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  return (bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06);
}

/** True when an extra field block holds the Unicode Path field, or is not a well-formed list of fields. */
function hasForbiddenExtra(file: Buffer, from: number, length: number): boolean {
  let at = from;
  const end = from + length;
  while (at + 4 <= end) {
    if (file.readUInt16LE(at) === UNICODE_PATH_EXTRA) return true;
    at += 4 + file.readUInt16LE(at + 2);
  }
  return at !== end;
}

function readDirectory(file: Buffer, caps: ArchiveCaps): Entry[] | ArchiveProblem {
  if (file.length < EOCD_BYTES) return 'not_readable';
  // The end record is the last 22 bytes. A comment after it is where a second end record hides.
  const eocd = file.length - EOCD_BYTES;
  if (file.readUInt32LE(eocd) !== EOCD_SIGNATURE || file.readUInt16LE(eocd + 20) !== 0) {
    return 'not_readable';
  }

  const disk = file.readUInt16LE(eocd + 4);
  const directoryDisk = file.readUInt16LE(eocd + 6);
  const entriesHere = file.readUInt16LE(eocd + 8);
  const entryCount = file.readUInt16LE(eocd + 10);
  const directoryBytes = file.readUInt32LE(eocd + 12);
  const directoryOffset = file.readUInt32LE(eocd + 16);

  if (disk !== 0 || directoryDisk !== 0 || entriesHere !== entryCount) return 'not_readable';
  // zip64: a file of a few MiB never needs it, and it is one more way for two readers to disagree.
  if (entryCount === 0xffff || directoryBytes === 0xffffffff || directoryOffset === 0xffffffff) {
    return 'not_readable';
  }
  if (
    eocd >= ZIP64_LOCATOR_BYTES &&
    file.readUInt32LE(eocd - ZIP64_LOCATOR_BYTES) === ZIP64_LOCATOR_SIGNATURE
  ) {
    return 'not_readable';
  }
  if (entryCount > caps.maxEntries) return 'unpacked_too_large';
  // The directory ends exactly at the end record. A gap is where a lenient reader finds another directory.
  if (directoryOffset + directoryBytes !== eocd) return 'not_readable';

  const entries: Entry[] = [];
  const names = new Set<string>();
  let at = directoryOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (at + CENTRAL_BYTES > eocd || file.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      return 'not_readable';
    }
    const flags = file.readUInt16LE(at + 8);
    const method = file.readUInt16LE(at + 10);
    const crc = file.readUInt32LE(at + 16);
    const packedBytes = file.readUInt32LE(at + 20);
    const unpackedBytes = file.readUInt32LE(at + 24);
    const nameBytes = file.readUInt16LE(at + 28);
    const extraBytes = file.readUInt16LE(at + 30);
    const commentBytes = file.readUInt16LE(at + 32);
    const diskStart = file.readUInt16LE(at + 34);
    const localOffset = file.readUInt32LE(at + 42);
    const nameStart = at + CENTRAL_BYTES;
    const next = nameStart + nameBytes + extraBytes + commentBytes;
    if (next > eocd || diskStart !== 0) return 'not_readable';

    // Bit 0: encrypted. Bit 6: strong encryption. Bit 13: the directory itself is masked.
    if ((flags & 0x2041) !== 0) return 'not_readable';
    if (method !== METHOD_STORED && method !== METHOD_DEFLATED) return 'not_readable';
    if (packedBytes === 0xffffffff || unpackedBytes === 0xffffffff || localOffset === 0xffffffff) {
      return 'not_readable';
    }
    if (hasForbiddenExtra(file, nameStart + nameBytes, extraBytes)) return 'not_readable';

    const name = file.toString('utf8', nameStart, nameStart + nameBytes);
    // Two entries with one name: which one a reader takes is that reader's choice, so neither is trusted.
    const key = fold(name);
    if (names.has(key)) return 'not_readable';
    names.add(key);

    entries.push({ name, method, crc, packedBytes, unpackedBytes, localOffset, dataStart: 0 });
    at = next;
  }
  // Exactly the entries the end record counts: a header after the last one is an entry only some readers see.
  if (at !== eocd) return 'not_readable';

  // Where the packed bytes of each entry are. No two entries may share bytes, and none runs into the directory.
  const ranges: { from: number; to: number }[] = [];
  for (const entry of entries) {
    const local = entry.localOffset;
    if (local + LOCAL_BYTES > directoryOffset || file.readUInt32LE(local) !== LOCAL_SIGNATURE) {
      return 'not_readable';
    }
    const localFlags = file.readUInt16LE(local + 6);
    const nameBytes = file.readUInt16LE(local + 26);
    const extraBytes = file.readUInt16LE(local + 28);
    const nameStart = local + LOCAL_BYTES;
    entry.dataStart = nameStart + nameBytes + extraBytes;
    const end = entry.dataStart + entry.packedBytes;
    if (end > directoryOffset) return 'not_readable';
    if ((localFlags & 0x2041) !== 0 || file.readUInt16LE(local + 8) !== entry.method) {
      return 'not_readable';
    }
    if (file.toString('utf8', nameStart, nameStart + nameBytes) !== entry.name)
      return 'not_readable';
    if (hasForbiddenExtra(file, nameStart + nameBytes, extraBytes)) return 'not_readable';
    ranges.push({ from: local, to: end });
  }
  ranges.sort((a, b) => a.from - b.from);
  for (let i = 1; i < ranges.length; i += 1) {
    const before = ranges[i - 1];
    const here = ranges[i];
    if (before && here && here.from < before.to) return 'not_readable';
  }
  return entries;
}

/** An opened archive. Only `read` unpacks, one named part at a time. */
export class XlsxArchive {
  private unpacked = 0;

  constructor(
    private readonly file: Buffer,
    private readonly entries: Map<string, Entry>,
    private readonly caps: ArchiveCaps,
  ) {}

  /** How many entries the archive has, read or not. */
  get entryCount(): number {
    return this.entries.size;
  }

  /** The unpacked bytes read so far. */
  get unpackedBytes(): number {
    return this.unpacked;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /**
   * The verified bytes of one part, by its exact name: the size the directory gives is the ceiling, and the
   * real size and CRC-32 must match. Returns a problem for a part that is missing, damaged, or over the budget.
   */
  read(name: string): Buffer | ArchiveProblem {
    const entry = this.entries.get(name);
    if (!entry) return 'not_readable';
    if (this.unpacked + entry.unpackedBytes > this.caps.maxUnpackedBytes)
      return 'unpacked_too_large';

    const packed = this.file.subarray(entry.dataStart, entry.dataStart + entry.packedBytes);
    let data: Buffer;
    if (entry.method === METHOD_STORED) {
      if (entry.packedBytes !== entry.unpackedBytes) return 'not_readable';
      data = packed;
    } else {
      try {
        // zlib stops and throws as soon as the stream would give more than the directory says.
        data = inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.unpackedBytes) });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ERR_BUFFER_TOO_LARGE' ? 'unpacked_too_large' : 'not_readable';
      }
      if (data.length !== entry.unpackedBytes) return 'not_readable';
    }
    if (crc32(data) !== entry.crc) return 'not_readable';
    this.unpacked += data.length;
    return data;
  }
}

export type ArchiveOpening =
  { ok: true; archive: XlsxArchive } | { ok: false; problem: ArchiveProblem };

/** Opens the archive of an `.xlsx` file. Never throws for what the bytes hold, and unpacks nothing. */
export function openXlsxArchive(bytes: Uint8Array, caps: ArchiveCaps): ArchiveOpening {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = readDirectory(file, caps);
  if (typeof directory === 'string') return { ok: false, problem: directory };

  if (directory.some((entry) => MACRO_ENTRY.test(fold(entry.name)))) {
    return { ok: false, problem: 'macros' };
  }
  if (directory.some((entry) => isLookAlike(entry.name)))
    return { ok: false, problem: 'not_readable' };

  const entries = new Map(directory.map((entry) => [entry.name, entry]));
  for (const part of [CONTENT_TYPES_PART, ROOT_RELS_PART, WORKBOOK_PART, WORKBOOK_RELS_PART]) {
    if (!entries.has(part)) return { ok: false, problem: 'not_a_workbook' };
  }
  return { ok: true, archive: new XlsxArchive(file, entries, caps) };
}
