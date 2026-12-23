import type { Readable } from 'node:stream';
import {
  assertBlobRef,
  type BlobContainer,
  type BlobRef,
  TEMPORARY_BLOB_CONTAINERS,
} from './blob-path.js';
import {
  BlobBlockError,
  BlobDeleteRefusedError,
  BlobRangeError,
  BlobStoreError,
} from './errors.js';

/** What a store knows about a blob without reading it. */
export interface BlobInfo {
  sizeBytes: number;
  /** As given at write time. A content route maps it through its own allow-list before it answers. */
  contentType: string;
  /** Changes when the content changes. Null when the store has none. */
  etag: string | null;
  lastModified: Date | null;
}

/** Bytes `start` to `end`, both included, counted from 0. Without `end`: to the end of the blob. */
export interface ByteRange {
  start: number;
  end?: number;
}

/** An open read. The caller must consume or destroy `stream`. */
export interface BlobRead extends BlobInfo {
  stream: Readable;
  /** The bytes this stream gives: the whole blob, or the asked range cut to the blob's size. */
  range: { start: number; end: number; length: number };
}

export interface BlobWriteOptions {
  contentType: string;
}

/**
 * Private file storage (05-architecture.md sections 4 and 5, ADR 0018). The same interface on a laptop
 * (`LocalBlobStore`) and in Azure (`AzureBlobStore`).
 *
 * What it does not have, on purpose:
 * - no public address, no signed link (SAS) and no way to change who may read a container: a browser gets file
 *   content only through an API content route, after the API's own checks;
 * - no list of a whole container and no way to create one;
 * - no delete outside the temporary containers (`TEMPORARY_BLOB_CONTAINERS`).
 *
 * Every method checks the container and the path first (`assertBlobRef`) and throws `BlobPathError` before it
 * touches storage.
 */
export interface BlobStore {
  /** Writes a whole blob, replacing one that is there. */
  put(ref: BlobRef, data: Buffer | Readable, options: BlobWriteOptions): Promise<void>;
  /**
   * Keeps one block of a blob that is being uploaded in parts. Blocks may arrive in any order and may be sent
   * again. Nothing is readable until `commitBlocks`.
   */
  stageBlock(ref: BlobRef, blockNo: number, data: Buffer): Promise<void>;
  /**
   * Makes the blob from blocks 0 to `blockCount - 1`, in order, replacing a blob that is there. Throws
   * `BlobBlockError` when one of them was never staged.
   */
  commitBlocks(ref: BlobRef, blockCount: number, options: BlobWriteOptions): Promise<void>;
  /** Null when the blob does not exist. */
  stat(ref: BlobRef): Promise<BlobInfo | null>;
  exists(ref: BlobRef): Promise<boolean>;
  /**
   * Opens the blob or a byte range of it. Throws `BlobNotFoundError` when it does not exist and
   * `BlobRangeError` when the range starts at or after its end.
   */
  read(ref: BlobRef, range?: ByteRange): Promise<BlobRead>;
  /** Copies a blob, content type included, replacing a blob at `to`. The bytes pass through this process. */
  copy(from: BlobRef, to: BlobRef): Promise<void>;
  /** Deletes one blob of a temporary container. False when it was not there. */
  delete(ref: BlobRef): Promise<boolean>;
  /**
   * Deletes every blob below a folder of a temporary container (`prefix` is a path with no trailing slash) and the
   * staged blocks below it. Returns how many blobs it deleted.
   */
  deletePrefix(container: BlobContainer, prefix: string): Promise<number>;
}

/** Block numbers run from 0 to this (Azure allows 50,000 blocks in a blob). */
export const BLOB_MAX_BLOCK_NO = 49_999;
/** The largest block a store accepts. The upload block size is a setting far below this (8 MiB by default). */
export const BLOB_MAX_BLOCK_BYTES = 100 * 1024 * 1024;

export function assertBlockNo(blockNo: number): void {
  if (!Number.isSafeInteger(blockNo) || blockNo < 0 || blockNo > BLOB_MAX_BLOCK_NO) {
    throw new BlobBlockError(
      `Block refused: its number must be a whole number from 0 to ${BLOB_MAX_BLOCK_NO}.`,
    );
  }
}

export function assertBlock(blockNo: number, data: Buffer): void {
  assertBlockNo(blockNo);
  if (!Buffer.isBuffer(data) || data.length === 0 || data.length > BLOB_MAX_BLOCK_BYTES) {
    throw new BlobBlockError(`Block refused: it must hold 1 to ${BLOB_MAX_BLOCK_BYTES} bytes.`);
  }
}

export function assertBlockCount(blockCount: number): void {
  if (!Number.isSafeInteger(blockCount) || blockCount < 1 || blockCount > BLOB_MAX_BLOCK_NO + 1) {
    throw new BlobBlockError(
      `Commit refused: the block count must be a whole number from 1 to ${BLOB_MAX_BLOCK_NO + 1}.`,
    );
  }
}

/** Refuses a delete outside the temporary containers, after the usual reference check. */
export function assertDeletable(ref: BlobRef): void {
  assertBlobRef(ref);
  if (!TEMPORARY_BLOB_CONTAINERS.includes(ref.container)) throw new BlobDeleteRefusedError();
}

const CONTENT_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;

/** A plain `type/subtype` in lower case, with no parameters: it is stored and later sent as a header. */
export function assertContentType(contentType: string): void {
  if (typeof contentType !== 'string' || !CONTENT_TYPE.test(contentType)) {
    throw new BlobStoreError(
      'Write refused: the content type must be a plain lower-case type/subtype.',
    );
  }
}

/**
 * The bytes a read gives for a blob of `sizeBytes`. The end is cut to the blob's size. Throws `BlobRangeError`
 * for a range that is not whole numbers in order, or that starts at or after the end.
 */
export function resolveRange(
  range: ByteRange | undefined,
  sizeBytes: number,
): { start: number; end: number; length: number } {
  if (range === undefined) return { start: 0, end: sizeBytes - 1, length: sizeBytes };
  const { start, end } = range;
  const whole = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
  if (!whole(start) || (end !== undefined && (!whole(end) || end < start)) || start >= sizeBytes) {
    throw new BlobRangeError(sizeBytes);
  }
  const last = end === undefined ? sizeBytes - 1 : Math.min(end, sizeBytes - 1);
  return { start, end: last, length: last - start + 1 };
}
