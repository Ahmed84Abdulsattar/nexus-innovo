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
  /** Changes when the content changes. A strong, quoted tag. Null when the store has none. */
  etag: string | null;
  lastModified: Date | null;
}

/** Bytes `start` to `end`, both included, counted from 0. Without `end`: to the end of the blob. */
export interface ByteRange {
  start: number;
  end?: number;
}

/** An open read. The caller must consume or destroy `stream`. An error of the stream is safe to log. */
export interface BlobRead extends BlobInfo {
  stream: Readable;
  /** The bytes this stream gives: the whole blob, or the asked range cut to the blob's size. */
  range: { start: number; end: number; length: number };
}

/** For every call that reaches storage. An aborted call rejects with the `AbortError` of the signal. */
export interface BlobCallOptions {
  signal?: AbortSignal;
}

export interface BlobWriteOptions extends BlobCallOptions {
  contentType: string;
  /**
   * Only for a write-once container (`WRITE_ONCE_BLOB_CONTAINERS`): replace a blob that is there. For resuming
   * after a crash, when the caller knows the blob is its own half-finished work. Without it such a write throws
   * `BlobExistsError`. A temporary container always replaces.
   */
  overwrite?: boolean;
}

export interface BlobCommitOptions extends BlobWriteOptions {
  /** The declared size of the file. When given, the blocks must add up to exactly this. */
  expectedSizeBytes?: number;
}

export interface BlobReadOptions extends BlobCallOptions {
  range?: ByteRange;
  /** Read only if the blob still has this ETag (from an earlier `stat`). Otherwise `BlobChangedError`. */
  ifMatch?: string;
}

export interface BlobCopyOptions extends BlobCallOptions {
  /** Copy only if the source still has this ETag (the one that was checked). Otherwise `BlobChangedError`. */
  sourceEtag?: string;
  /** As `BlobWriteOptions.overwrite`, for the target. */
  overwrite?: boolean;
}

/**
 * Private file storage (05-architecture.md sections 4 and 5, ADR 0018). The same interface on a laptop
 * (`LocalBlobStore`) and in Azure (`AzureBlobStore`).
 *
 * What it does not have, on purpose:
 * - no public address, no signed link (SAS) and no way to change who may read a container: a browser gets file
 *   content only through an API content route, after the API's own checks;
 * - no way to create a container, and no listing for a caller (a purge lists one folder inside the store);
 * - no delete outside the temporary containers (`TEMPORARY_BLOB_CONTAINERS`).
 *
 * What a caller must know:
 * - **Served files are write-once.** A write to a `WRITE_ONCE_BLOB_CONTAINERS` container fails with
 *   `BlobExistsError` when a blob is there, unless the caller passes `overwrite: true`. So a served file can be
 *   replaced, but only on purpose; it can never be deleted through the store.
 * - **A delete may not be final.** In Azure the storage account keeps deleted blobs for its soft-delete period
 *   (7 days in `infra/modules/storage.bicep`). "Purged" means gone for Nexus, not erased at once.
 * - Uncommitted blocks that are never committed are dropped by Azure after 7 days; the local store keeps them
 *   until `delete` or `deletePrefix`.
 *
 * Every method checks the container and the path first (`assertBlobRef`) and throws `BlobPathError` before it
 * touches storage.
 */
export interface BlobStore {
  /**
   * Writes a whole blob. Replaces one that is there, except in a write-once container (see `overwrite`).
   *
   * With a stream as `data`:
   * - The caller must destroy its stream when this call rejects, whatever the reason. The store destroys it only
   *   on an abort; after a refusal (`BlobExistsError`, a storage error) it may be unread or half read.
   * - When the stream itself fails, the call rejects with that very error, not cut down. It is the caller's own
   *   error and may not be safe to log (an HTTP client's error can hold a signed address). A stream from `read`
   *   is safe: its errors are cut down already.
   * - A stream that closes before its end with no error rejects the call with a store error.
   */
  put(ref: BlobRef, data: Buffer | Readable, options: BlobWriteOptions): Promise<void>;
  /**
   * Keeps one block of a blob that is being uploaded in parts. Blocks may arrive in any order and may be sent
   * again. Nothing is readable until `commitBlocks`.
   */
  stageBlock(ref: BlobRef, blockNo: number, data: Buffer, options?: BlobCallOptions): Promise<void>;
  /**
   * Makes the blob from blocks 0 to `blockCount - 1`, in order. Every one of them must have been staged since the
   * last commit: a block of an earlier commit is never reused. Throws `BlobBlockError` when a block is missing or
   * the sizes do not add up to `expectedSizeBytes`. Replaces as `put` does.
   */
  commitBlocks(ref: BlobRef, blockCount: number, options: BlobCommitOptions): Promise<void>;
  /** Null when the blob does not exist. */
  stat(ref: BlobRef, options?: BlobCallOptions): Promise<BlobInfo | null>;
  exists(ref: BlobRef, options?: BlobCallOptions): Promise<boolean>;
  /**
   * Opens the blob or a byte range of it. Throws `BlobNotFoundError` when it does not exist, `BlobRangeError`
   * (with the blob's size) when the range starts at or after its end, and `BlobChangedError` when `ifMatch` is
   * given and is not the blob's ETag.
   */
  read(ref: BlobRef, options?: BlobReadOptions): Promise<BlobRead>;
  /**
   * Copies a blob, content type included. The bytes pass through this process. Replaces as `put` does. With
   * `sourceEtag`, copies only the content that was checked.
   */
  copy(from: BlobRef, to: BlobRef, options?: BlobCopyOptions): Promise<void>;
  /** Deletes one blob of a temporary container, and its staged blocks. False when it was not there. */
  delete(ref: BlobRef, options?: BlobCallOptions): Promise<boolean>;
  /**
   * Deletes every blob below a folder of a temporary container (`prefix` is a path with no trailing slash, at
   * least `BLOB_PURGE_MIN_SEGMENTS` deep: the folder of one model version) and, in the local store, the staged
   * blocks below it. Returns how many blobs it deleted.
   */
  deletePrefix(
    container: BlobContainer,
    prefix: string,
    options?: BlobCallOptions,
  ): Promise<number>;
}

/** The containers where a write does not replace a blob unless the caller says `overwrite: true`. */
export const WRITE_ONCE_BLOB_CONTAINERS: readonly BlobContainer[] = ['bim-served'];

/** True when this write must fail if a blob is already there. */
export function isWriteOnce(ref: BlobRef, overwrite: boolean | undefined): boolean {
  return WRITE_ONCE_BLOB_CONTAINERS.includes(ref.container) && overwrite !== true;
}

/** Block numbers run from 0 to this (Azure allows 50,000 blocks in a blob). */
export const BLOB_MAX_BLOCK_NO = 49_999;
/** The largest block a store accepts. The upload block size is a setting far below this (8 MiB by default). */
export const BLOB_MAX_BLOCK_BYTES = 100 * 1024 * 1024;
/**
 * The shallowest folder a purge may name: `projects/<id>/models/<id>/v<no>` has five segments. So a purge can
 * never take a whole project, or every project, by a short prefix.
 */
export const BLOB_PURGE_MIN_SEGMENTS = 5;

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

export function assertExpectedSize(expectedSizeBytes: number | undefined): void {
  if (
    expectedSizeBytes !== undefined &&
    (!Number.isSafeInteger(expectedSizeBytes) || expectedSizeBytes < 1)
  ) {
    throw new BlobBlockError('Commit refused: the declared size must be a whole number from 1.');
  }
}

/** The one text for a block that was not staged since the last commit. */
export const MISSING_BLOCK = 'Commit refused: a block of the upload is missing.';
export const WRONG_TOTAL = 'Commit refused: the blocks do not add up to the declared size.';

/** Refuses a delete outside the temporary containers, after the usual reference check. */
export function assertDeletable(ref: BlobRef): void {
  assertBlobRef(ref);
  if (!TEMPORARY_BLOB_CONTAINERS.includes(ref.container)) throw new BlobDeleteRefusedError();
}

/** Refuses a purge outside the temporary containers or of a folder shallower than one model version. */
export function assertPurgePrefix(container: BlobContainer, prefix: string): void {
  assertDeletable({ container, path: prefix });
  if (prefix.split('/').length < BLOB_PURGE_MIN_SEGMENTS) {
    throw new BlobDeleteRefusedError(
      `Delete refused: a purge needs a folder at least ${BLOB_PURGE_MIN_SEGMENTS} segments deep.`,
    );
  }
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

const ETAG = /^(W\/)?"[\x21\x23-\x7e]{1,200}"$/;

/** An ETag a caller gives back must look like one: it becomes a request header in Azure. */
export function assertEtag(etag: unknown): asserts etag is string {
  if (typeof etag !== 'string' || !ETAG.test(etag)) {
    throw new BlobStoreError('Refused: the expected ETag is not a quoted tag.');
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

/** True for the error of an aborted call. It is passed on as it is. */
export function isAbortError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'AbortError';
}
