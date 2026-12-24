import { Readable } from 'node:stream';
import { ManagedIdentityCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import {
  assertBlobRef,
  assertSafeBlobPath,
  type BlobContainer,
  type BlobRef,
} from './blob-path.js';
import {
  assertBlock,
  assertBlockCount,
  assertContentType,
  assertDeletable,
  assertEtag,
  assertExpectedSize,
  assertPurgePrefix,
  type BlobCallOptions,
  type BlobCommitOptions,
  type BlobCopyOptions,
  type BlobInfo,
  type BlobRead,
  type BlobReadOptions,
  type BlobStore,
  type BlobWriteOptions,
  isAbortError,
  isWriteOnce,
  MISSING_BLOCK,
  resolveRange,
  WRONG_TOTAL,
} from './blob-store.js';
import {
  BlobBlockError,
  BlobChangedError,
  BlobExistsError,
  BlobNotFoundError,
  BlobRangeError,
  BlobStoreError,
} from './errors.js';
import { abortError, guardStream, watchSource } from './stream.js';

/**
 * The few calls of `@azure/storage-blob` this store makes, as plain interfaces. `BlobServiceClient` fits them
 * (`createAzureBlobStore` below is the compile-time proof), and a test passes a fake, so no test needs a network.
 *
 * Not in here, so the store cannot do it: creating a container, changing who may read one, and making a signed
 * link (SAS).
 */
export interface AzureCallOptions {
  abortSignal?: AbortSignal;
}
export interface AzureConditions {
  /** Only if the blob has this ETag. */
  ifMatch?: string;
  /** `*`: only if no blob is there. */
  ifNoneMatch?: string;
}
export interface AzureReadOptions extends AzureCallOptions {
  conditions?: AzureConditions;
}
export interface AzureWriteOptions extends AzureCallOptions {
  blobHTTPHeaders?: { blobContentType?: string };
  conditions?: AzureConditions;
}
export interface AzureBlobProperties {
  contentLength?: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
}
export interface AzureDownload extends AzureBlobProperties {
  /** `bytes 0-9/100` when the request carried a range. */
  contentRange?: string;
  readableStreamBody?: NodeJS.ReadableStream;
}
export interface AzureBlockList {
  uncommittedBlocks?: { name: string; size: number }[];
}
export interface AzureBlockBlobLike {
  uploadData(data: Buffer, options?: AzureWriteOptions): Promise<unknown>;
  uploadStream(
    stream: Readable,
    bufferSize?: number,
    maxConcurrency?: number,
    options?: AzureWriteOptions,
  ): Promise<unknown>;
  stageBlock(
    blockId: string,
    body: Buffer,
    contentLength: number,
    options?: AzureCallOptions,
  ): Promise<unknown>;
  getBlockList(listType: 'uncommitted', options?: AzureCallOptions): Promise<AzureBlockList>;
  commitBlockList(blockIds: string[], options?: AzureWriteOptions): Promise<unknown>;
  getProperties(options?: AzureCallOptions): Promise<AzureBlobProperties>;
  download(offset?: number, count?: number, options?: AzureReadOptions): Promise<AzureDownload>;
  deleteIfExists(options?: AzureCallOptions): Promise<{ succeeded: boolean }>;
}
export interface AzureContainerLike {
  getBlockBlobClient(blobName: string): AzureBlockBlobLike;
  listBlobsFlat(options?: { prefix?: string; abortSignal?: AbortSignal }): AsyncIterable<{
    name: string;
  }>;
}
export interface AzureServiceLike {
  getContainerClient(containerName: string): AzureContainerLike;
}

/** Buffer size and parallel blocks of a streamed upload: at most 8 MiB of a file in memory at a time. */
const UPLOAD_BUFFER_BYTES = 4 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 2;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

const signalOf = (options: BlobCallOptions | undefined): AzureCallOptions =>
  options?.signal ? { abortSignal: options.signal } : {};

/**
 * The blob store on Azure Blob Storage. It signs in as the app's own managed identity: there is no account key,
 * no connection string and no SAS anywhere (ADR 0018). The containers exist already (Bicep makes them, private).
 * Roles: see the P2-06b section of docs/sprints/P2.md.
 */
export class AzureBlobStore implements BlobStore {
  constructor(private readonly service: AzureServiceLike) {}

  async put(ref: BlobRef, data: Buffer | Readable, options: BlobWriteOptions): Promise<void> {
    assertContentType(options.contentType);
    const blob = this.blob(ref);
    const once = isWriteOnce(ref, options.overwrite);
    const write = writeOptions(options, once);
    if (Buffer.isBuffer(data)) {
      await run(() => blob.uploadData(data, write), once ? 'write-once' : undefined);
      return;
    }
    const { signal } = options;
    // Before the first await: from here on an error of the caller's stream always has a listener.
    const watch = watchSource(data, signal);
    try {
      // Azure checks "only if nothing is there" at the end of a streamed upload, after every byte was sent.
      // Asked first, a write that cannot succeed costs one small call. The condition stays on the upload for
      // the race.
      if (once && (await this.stat(ref, options)) !== null) throw new BlobExistsError();
      // The stream may have failed or closed during that call. The SDK would then wait for ever on a stream
      // that never gives its end; the race below covers the same case during the upload.
      watch.check();
      await watch.race(blob.uploadStream(data, UPLOAD_BUFFER_BYTES, UPLOAD_CONCURRENCY, write));
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      // The caller's own stream failed: its error, as it is (the same in the local store).
      throw watch.failure() ?? toStoreError(error, once ? 'write-once' : undefined);
    } finally {
      watch.done();
    }
  }

  async stageBlock(
    ref: BlobRef,
    blockNo: number,
    data: Buffer,
    options?: BlobCallOptions,
  ): Promise<void> {
    const blob = this.blob(ref);
    assertBlock(blockNo, data);
    await run(
      () => blob.stageBlock(blockId(blockNo), data, data.length, signalOf(options)),
      'stage',
    );
  }

  async commitBlocks(ref: BlobRef, blockCount: number, options: BlobCommitOptions): Promise<void> {
    const blob = this.blob(ref);
    assertBlockCount(blockCount);
    assertContentType(options.contentType);
    assertExpectedSize(options.expectedSizeBytes);
    const ids = Array.from({ length: blockCount }, (_, blockNo) => blockId(blockNo));
    // The SDK commits each id as "latest": a block that was not staged again would silently be taken from the
    // blob's earlier commit. So every block must be among the uncommitted ones first.
    let list: AzureBlockList;
    try {
      list = await run(() => blob.getBlockList('uncommitted', signalOf(options)));
    } catch (error) {
      if (error instanceof BlobNotFoundError) throw new BlobBlockError(MISSING_BLOCK);
      throw error;
    }
    const staged = new Map((list.uncommittedBlocks ?? []).map((b) => [b.name, b.size]));
    let total = 0;
    for (const id of ids) {
      const size = staged.get(id);
      if (size === undefined || !Number.isSafeInteger(size) || size < 1) {
        throw new BlobBlockError(MISSING_BLOCK);
      }
      total += size;
    }
    if (options.expectedSizeBytes !== undefined && total !== options.expectedSizeBytes) {
      throw new BlobBlockError(WRONG_TOTAL);
    }
    const once = isWriteOnce(ref, options.overwrite);
    await run(
      () => blob.commitBlockList(ids, writeOptions(options, once)),
      once ? 'write-once' : undefined,
    );
  }

  async stat(ref: BlobRef, options?: BlobCallOptions): Promise<BlobInfo | null> {
    const blob = this.blob(ref);
    try {
      return toInfo(await run(() => blob.getProperties(signalOf(options))));
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  }

  async exists(ref: BlobRef, options?: BlobCallOptions): Promise<boolean> {
    return (await this.stat(ref, options)) !== null;
  }

  async read(ref: BlobRef, options: BlobReadOptions = {}): Promise<BlobRead> {
    const blob = this.blob(ref);
    const { range, ifMatch } = options;
    if (ifMatch !== undefined) assertEtag(ifMatch);
    const call: AzureReadOptions = {
      ...signalOf(options),
      ...(ifMatch === undefined ? {} : { conditions: { ifMatch } }),
    };
    if (range === undefined) {
      const download = await run(() => blob.download(undefined, undefined, call));
      const info = toInfo(download);
      const whole = resolveRange(undefined, info.sizeBytes);
      // The stream is made last: once it exists, it is the caller's to read or to close.
      return { ...info, stream: toReadable(download), range: whole };
    }
    // Checks the shape of the range before any call; the size is not known yet, so the end is checked after.
    resolveRange(range, Number.MAX_SAFE_INTEGER);
    const count = range.end === undefined ? undefined : range.end - range.start + 1;
    let download: AzureDownload;
    try {
      download = await run(() => blob.download(range.start, count, call));
    } catch (error) {
      if (!(error instanceof BlobRangeError)) throw error;
      // A 416 does not say how long the blob is. A content route needs the size for its own 416 answer.
      const info = await this.stat(ref, options);
      if (info === null) throw new BlobNotFoundError();
      throw new BlobRangeError(info.sizeBytes);
    }
    let total = totalFromContentRange(download.contentRange);
    // "From byte 0 to the end" is the whole blob: the SDK then sends no Range header, and Azure answers 200
    // with no Content-Range. The length of that answer is the size.
    if (total === null && range.start === 0 && range.end === undefined) {
      total = typeof download.contentLength === 'number' ? download.contentLength : null;
    }
    if (total === null) {
      destroy(download);
      throw new BlobStoreError('Azure Blob error: a ranged read came back without its range.');
    }
    const info = { ...toInfo(download), sizeBytes: total };
    let resolved;
    try {
      resolved = resolveRange(range, total);
    } catch (error) {
      destroy(download);
      throw error;
    }
    // The stream is made last: once it exists, it is the caller's to read or to close.
    return { ...info, stream: toReadable(download), range: resolved };
  }

  async copy(from: BlobRef, to: BlobRef, options: BlobCopyOptions = {}): Promise<void> {
    assertBlobRef(from);
    assertBlobRef(to);
    const signal = options.signal ? { signal: options.signal } : {};
    const source = await this.read(from, {
      ...signal,
      ...(options.sourceEtag === undefined ? {} : { ifMatch: options.sourceEtag }),
    });
    try {
      await this.put(to, source.stream, {
        ...signal,
        contentType: source.contentType,
        ...(options.overwrite === undefined ? {} : { overwrite: options.overwrite }),
      });
    } finally {
      source.stream.destroy();
    }
  }

  async delete(ref: BlobRef, options?: BlobCallOptions): Promise<boolean> {
    assertDeletable(ref);
    const blob = this.blob(ref);
    return (await run(() => blob.deleteIfExists(signalOf(options)))).succeeded;
  }

  async deletePrefix(
    container: BlobContainer,
    prefix: string,
    options?: BlobCallOptions,
  ): Promise<number> {
    assertPurgePrefix(container, prefix);
    const client = this.service.getContainerClient(container);
    const folder = `${prefix}/`;
    let deleted = 0;
    await run(async () => {
      for await (const item of client.listBlobsFlat({ prefix: folder, ...signalOf(options) })) {
        // The service filters by prefix. Checked again here, so a wrong answer can never widen a purge, and a
        // name that is not a Nexus path stops it.
        if (!item.name.startsWith(folder)) continue;
        assertSafeBlobPath(item.name);
        const blob = client.getBlockBlobClient(item.name);
        if ((await blob.deleteIfExists(signalOf(options))).succeeded) deleted += 1;
      }
    });
    return deleted;
  }

  private blob(ref: BlobRef): AzureBlockBlobLike {
    assertBlobRef(ref);
    return this.service.getContainerClient(ref.container).getBlockBlobClient(ref.path);
  }
}

function writeOptions(options: BlobWriteOptions, once: boolean): AzureWriteOptions {
  return {
    blobHTTPHeaders: { blobContentType: options.contentType },
    ...signalOf(options),
    ...(once ? { conditions: { ifNoneMatch: '*' } } : {}),
  };
}

/** Block ids of one blob must be base64 and all of one length. */
function blockId(blockNo: number): string {
  return Buffer.from(`block-${String(blockNo).padStart(6, '0')}`, 'ascii').toString('base64');
}

function toInfo(properties: AzureBlobProperties): BlobInfo {
  return {
    sizeBytes: properties.contentLength ?? 0,
    contentType: properties.contentType ?? DEFAULT_CONTENT_TYPE,
    etag: properties.etag ?? null,
    lastModified: properties.lastModified ?? null,
  };
}

/** The body as a stream whose errors are already cut down to what may be logged. */
function toReadable(download: AzureDownload): Readable {
  // No body at all: a zero-byte blob.
  const body = download.readableStreamBody ?? Readable.from([]);
  return guardStream(body, (error) => toStoreError(error));
}

function destroy(download: AzureDownload): void {
  const body = download.readableStreamBody as { destroy?: () => void } | undefined;
  body?.destroy?.();
}

function totalFromContentRange(contentRange: string | undefined): number | null {
  const match = /^bytes \d+-\d+\/(\d+)$/.exec(contentRange ?? '');
  if (match === null) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) ? total : null;
}

const SAFE_WORD = /^[A-Za-z0-9_]{1,64}$/;
const safeWord = (value: unknown): string | null =>
  typeof value === 'string' && SAFE_WORD.test(value) ? value : null;

type AzureCallKind = 'write-once' | 'stage';
const STAGE_REFUSED =
  'Block refused by Azure (InvalidBlobOrBlock): the blob has uncommitted blocks of another kind, ' +
  'or the block is not valid.';

/**
 * An Azure failure as a store error. Only three things are kept, each checked to be a plain word or a number: the
 * service's error code, the name of the error class (so a sign-in failure can be told from a storage one) and the
 * HTTP status. The SDK's own error carries the request, its address and its headers, which must not reach a log.
 *
 * The code is read from `code`, and from `details.errorCode` when `code` is missing: an answer with no body (a
 * HEAD request, so every `stat`) carries the code only in the `x-ms-error-code` header, which the SDK puts there.
 *
 * `during`:
 * - `write-once`: the call carried `If-None-Match: *`, so "the condition failed" means a blob is already there;
 * - `stage`: the call staged one block. `InvalidBlobOrBlock` then is not "a block is missing" but "this block
 *   cannot be kept" (Azure refuses block ids of another length than the uncommitted ones the blob already has).
 */
function toStoreError(error: unknown, during?: AzureCallKind): Error {
  const writeOnce = during === 'write-once';
  if (error instanceof BlobStoreError) return error;
  if (isAbortError(error)) return error as Error;
  const raw = (error ?? {}) as {
    statusCode?: unknown;
    code?: unknown;
    name?: unknown;
    details?: { errorCode?: unknown } | null;
  };
  const status = typeof raw.statusCode === 'number' ? raw.statusCode : null;
  const code = safeWord(raw.code) ?? safeWord(raw.details?.errorCode);
  const failed = status === 412 || code === 'ConditionNotMet';
  if (writeOnce && (failed || code === 'BlobAlreadyExists')) return new BlobExistsError();
  if (failed) return new BlobChangedError();
  if (status === 404 && code !== 'ContainerNotFound') return new BlobNotFoundError();
  if (status === 416) return new BlobRangeError(null);
  if (during === 'stage' && code === 'InvalidBlobOrBlock') return new BlobBlockError(STAGE_REFUSED);
  if (code === 'InvalidBlockList' || code === 'InvalidBlobOrBlock') {
    return new BlobBlockError(MISSING_BLOCK);
  }
  const parts = [safeWord(raw.name) ?? 'Error', ...(status === null ? [] : [`HTTP ${status}`])];
  return new BlobStoreError(`Azure Blob error: ${code ?? 'unknown'} (${parts.join(', ')}).`);
}

/** Runs one Azure call and turns its failure into a store error (`toStoreError`). */
async function run<T>(call: () => Promise<T>, during?: AzureCallKind): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw toStoreError(error, during);
  }
}

const ACCOUNT_URL = /^https:\/\/[a-z0-9]{3,24}\.blob\.core\.windows\.net\/?$/;

/**
 * Why an account address is refused, or null. It must be exactly `https://<account>.blob.core.windows.net`:
 * https, the Azure Blob host, and no path, query or user part. So a SAS (which lives in the query) or a key can
 * never be given through it, and a token is never sent to another host.
 */
export function blobAccountUrlProblem(value: unknown): string | null {
  if (typeof value !== 'string' || !ACCOUNT_URL.test(value)) {
    return 'must be exactly https://<account>.blob.core.windows.net (no path, no query, no SAS, no key)';
  }
  return null;
}

export interface AzureBlobStoreOptions {
  /** `https://<account>.blob.core.windows.net`. */
  accountUrl: string;
  /** Client id of the app's user-assigned managed identity. Undefined: the system-assigned identity. */
  managedIdentityClientId?: string | undefined;
}

/**
 * The store with the real Azure client, signed in as the managed identity. It makes no call until the first
 * operation. There is no other way to sign in: no key, no connection string, no SAS, no developer login.
 */
export function createAzureBlobStore(options: AzureBlobStoreOptions): AzureBlobStore {
  const problem = blobAccountUrlProblem(options.accountUrl);
  if (problem !== null) throw new BlobStoreError(`The Azure Blob account address ${problem}.`);
  const credential =
    options.managedIdentityClientId === undefined
      ? new ManagedIdentityCredential()
      : new ManagedIdentityCredential({ clientId: options.managedIdentityClientId });
  return new AzureBlobStore(new BlobServiceClient(options.accountUrl, credential));
}
