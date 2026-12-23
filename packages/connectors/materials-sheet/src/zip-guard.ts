import { Buffer } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';

/**
 * The guard in front of the workbook library. An `.xlsx` file is a zip archive of XML, and it is untrusted:
 * the library would unpack every entry in memory with no ceiling. So this reader walks the archive itself
 * first, with hard caps, and the library only ever sees a file that passed.
 *
 * What is checked, in order:
 *  - the archive is a plain zip: one disk, no zip64, no encryption, stored or deflated entries only, no two
 *    entries with one name, no two entries that share bytes (the overlap trick of a zip bomb);
 *  - the entry count and the unpacked size written in the directory are under the caps, before any unpacking;
 *  - every entry is then unpacked with the size the directory gives as a hard ceiling, and its real size and
 *    CRC-32 must match. A directory that lies about a size is refused, not trusted;
 *  - no macro part (`vbaProject.bin`, macro sheets, a macro content type);
 *  - no XML with a DOCTYPE or an entity declaration (entity expansion), and no UTF-16 XML (it would slip past
 *    the checks below);
 *  - the number of sheet rows, sheet cells and shared strings, counted over every XML part, is under the caps.
 *
 * One entry is unpacked at a time and dropped again, so the guard itself holds at most one entry in memory.
 */

export interface ArchiveCaps {
  maxEntries: number;
  maxUnpackedBytes: number;
  /** Most `<row>` elements, all sheets together. */
  maxSheetRows: number;
  /** Most `<c>` elements, all sheets together, and most `<si>` shared strings. */
  maxSheetCells: number;
}

export const ARCHIVE_PROBLEMS = [
  /** Not a zip archive, or a zip that is damaged, encrypted, zip64 or split. */
  'not_readable',
  /** A zip archive that is not a workbook. */
  'not_a_workbook',
  /** Too many entries, or too large once unpacked (written or real). */
  'unpacked_too_large',
  'macros',
  /** XML with a DOCTYPE, an entity declaration or a UTF-16 encoding. */
  'unsafe_xml',
  'too_many_rows',
  'too_many_cells',
] as const;
export type ArchiveProblem = (typeof ARCHIVE_PROBLEMS)[number];

export interface ArchiveReport {
  entries: number;
  unpackedBytes: number;
  sheetRows: number;
  sheetCells: number;
  sharedStrings: number;
}

export type ArchiveInspection =
  { ok: true; report: ArchiveReport } | { ok: false; problem: ArchiveProblem };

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

interface Entry {
  name: string;
  method: number;
  crc: number;
  packedBytes: number;
  unpackedBytes: number;
  localOffset: number;
}

const refuse = (problem: ArchiveProblem): ArchiveInspection => ({ ok: false, problem });

/** True when the bytes start like a zip archive (`PK\x03\x04`, or the empty-archive mark `PK\x05\x06`). */
export function looksLikeZip(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  return (bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06);
}

function findEndOfDirectory(file: Buffer): number {
  const lowest = Math.max(0, file.length - EOCD_BYTES - 0xffff);
  for (let at = file.length - EOCD_BYTES; at >= lowest; at -= 1) {
    if (file.readUInt32LE(at) === EOCD_SIGNATURE) {
      // The comment must end exactly at the end of the file, or this is a signature inside other bytes.
      if (at + EOCD_BYTES + file.readUInt16LE(at + 20) === file.length) return at;
    }
  }
  return -1;
}

function readDirectory(file: Buffer, caps: ArchiveCaps): Entry[] | ArchiveProblem {
  if (file.length < EOCD_BYTES) return 'not_readable';
  const eocd = findEndOfDirectory(file);
  if (eocd < 0) return 'not_readable';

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
  if (directoryOffset + directoryBytes > eocd) return 'not_readable';

  const entries: Entry[] = [];
  const names = new Set<string>();
  let declared = 0;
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
    const localOffset = file.readUInt32LE(at + 42);
    const next = at + CENTRAL_BYTES + nameBytes + extraBytes + commentBytes;
    if (next > eocd) return 'not_readable';

    // Bit 0: encrypted. Bit 6: strong encryption. Bit 13: the directory itself is masked.
    if ((flags & 0x2041) !== 0) return 'not_readable';
    if (method !== METHOD_STORED && method !== METHOD_DEFLATED) return 'not_readable';
    if (packedBytes === 0xffffffff || unpackedBytes === 0xffffffff || localOffset === 0xffffffff) {
      return 'not_readable';
    }

    const name = file.toString('utf8', at + CENTRAL_BYTES, at + CENTRAL_BYTES + nameBytes);
    // Two entries with one name: which one a reader takes is that reader's choice, so neither is trusted.
    const key = name.replace(/^\/+/, '').toLowerCase();
    if (names.has(key)) return 'not_readable';
    names.add(key);

    declared += unpackedBytes;
    if (declared > caps.maxUnpackedBytes) return 'unpacked_too_large';

    entries.push({ name, method, crc, packedBytes, unpackedBytes, localOffset });
    at = next;
  }
  return entries;
}

/** Where the packed bytes of each entry are. Refuses entries that share bytes or run into the directory. */
function locateData(
  file: Buffer,
  entries: Entry[],
  directoryStart: number,
): Map<Entry, number> | ArchiveProblem {
  const dataStart = new Map<Entry, number>();
  const ranges: { from: number; to: number }[] = [];
  for (const entry of entries) {
    const at = entry.localOffset;
    if (at + LOCAL_BYTES > directoryStart || file.readUInt32LE(at) !== LOCAL_SIGNATURE) {
      return 'not_readable';
    }
    const nameBytes = file.readUInt16LE(at + 26);
    const extraBytes = file.readUInt16LE(at + 28);
    const start = at + LOCAL_BYTES + nameBytes + extraBytes;
    const end = start + entry.packedBytes;
    if (end > directoryStart) return 'not_readable';
    const localName = file.toString('utf8', at + LOCAL_BYTES, at + LOCAL_BYTES + nameBytes);
    if (localName !== entry.name) return 'not_readable';
    dataStart.set(entry, start);
    ranges.push({ from: at, to: end });
  }
  ranges.sort((a, b) => a.from - b.from);
  for (let i = 1; i < ranges.length; i += 1) {
    const before = ranges[i - 1];
    const here = ranges[i];
    if (before && here && here.from < before.to) return 'not_readable';
  }
  return dataStart;
}

function unpack(file: Buffer, entry: Entry, start: number): Buffer | ArchiveProblem {
  const packed = file.subarray(start, start + entry.packedBytes);
  let data: Buffer;
  if (entry.method === METHOD_STORED) {
    if (entry.packedBytes !== entry.unpackedBytes) return 'not_readable';
    data = packed;
  } else {
    try {
      // The written size is the ceiling. zlib stops and throws as soon as the stream would give more.
      data = inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.unpackedBytes) });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ERR_BUFFER_TOO_LARGE' ? 'unpacked_too_large' : 'not_readable';
    }
    if (data.length !== entry.unpackedBytes) return 'not_readable';
  }
  if (crc32(data) !== entry.crc) return 'not_readable';
  return data;
}

const isBoundary = (byte: number | undefined): boolean =>
  byte === 0x20 ||
  byte === 0x3e ||
  byte === 0x2f ||
  byte === 0x09 ||
  byte === 0x0a ||
  byte === 0x0d;

/** Counts the start tags `<tag …`, `<tag>` and `<tag/>` in XML bytes. `<col` is not `<c`. */
function countStartTags(xml: Buffer, tag: string): number {
  const needle = Buffer.from(`<${tag}`, 'latin1');
  let count = 0;
  for (let at = xml.indexOf(needle); at >= 0; at = xml.indexOf(needle, at + needle.length)) {
    if (isBoundary(xml[at + needle.length])) count += 1;
  }
  return count;
}

const MACRO_ENTRY = /(^|\/)(vbaproject[^/]*\.bin|vbadata\.xml)$|(^|\/)macrosheets\//;
const MACRO_CONTENT = ['macroenabled', 'vbaproject', 'macrosheet'];
const XML_ENTRY = /\.(xml|rels|vml)$/;
const CONTENT_TYPES = '[content_types].xml';
const WORKBOOK = 'xl/workbook.xml';

function isUtf16(xml: Buffer): boolean {
  if (xml.length < 2) return false;
  if ((xml[0] === 0xff && xml[1] === 0xfe) || (xml[0] === 0xfe && xml[1] === 0xff)) return true;
  return xml.subarray(0, 4).includes(0);
}

/**
 * Inspects the archive of an `.xlsx` file. Only a file that returns `ok` may be given to the workbook library.
 * Never throws for what the bytes hold.
 */
export function inspectXlsxArchive(bytes: Uint8Array, caps: ArchiveCaps): ArchiveInspection {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = readDirectory(file, caps);
  if (typeof directory === 'string') return refuse(directory);

  const names = directory.map((entry) => entry.name.replace(/^\/+/, '').toLowerCase());
  if (names.some((name) => MACRO_ENTRY.test(name))) return refuse('macros');
  if (!names.includes(CONTENT_TYPES) || !names.includes(WORKBOOK)) return refuse('not_a_workbook');

  const eocd = findEndOfDirectory(file);
  const located = locateData(file, directory, file.readUInt32LE(eocd + 16));
  if (typeof located === 'string') return refuse(located);

  const report: ArchiveReport = {
    entries: directory.length,
    unpackedBytes: 0,
    sheetRows: 0,
    sheetCells: 0,
    sharedStrings: 0,
  };
  for (const [index, entry] of directory.entries()) {
    const data = unpack(file, entry, located.get(entry) ?? 0);
    if (typeof data === 'string') return refuse(data);
    report.unpackedBytes += data.length;

    const name = names[index] ?? '';
    if (!XML_ENTRY.test(name)) continue;
    if (isUtf16(data)) return refuse('unsafe_xml');
    if (data.includes('<!DOCTYPE') || data.includes('<!ENTITY')) return refuse('unsafe_xml');
    if (name === CONTENT_TYPES) {
      const types = data.toString('latin1').toLowerCase();
      if (MACRO_CONTENT.some((mark) => types.includes(mark))) return refuse('macros');
    }

    report.sheetRows += countStartTags(data, 'row');
    if (report.sheetRows > caps.maxSheetRows) return refuse('too_many_rows');
    report.sheetCells += countStartTags(data, 'c');
    if (report.sheetCells > caps.maxSheetCells) return refuse('too_many_cells');
    report.sharedStrings += countStartTags(data, 'si');
    if (report.sharedStrings > caps.maxSheetCells) return refuse('too_many_cells');
  }
  return { ok: true, report };
}
