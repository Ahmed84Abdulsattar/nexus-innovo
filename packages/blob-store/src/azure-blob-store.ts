import { Readable } from 'node:stream';
import { ManagedIdentityCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import { assertBlobRef, type BlobContainer, type BlobRef } from './blob-path.js';
import {
  assertBlock,
  assertBlockCount,
  assertContentType,
  assertDeletable,
  type BlobInfo,
  type BlobRead,
  type BlobStore,
  type BlobWriteOptions,
  type ByteRange,
  resolveRange,
} from './blob-store.js';
import { BlobBlockError, BlobNotFoundError, BlobRangeError, BlobStoreError } from './errors.js';

/**
 * The few calls of `@azure/storage-blob` this store makes, as plain interfaces. `BlobServiceClient` fits them
 * (`createAzureBlobStore` below is the compile-time proof), and a test passes a fake, so no test needs a network.
 *
 * Not in here, so the store cannot do it: creating a container, changing who may read one, and making a signed
 * link (SAS).
 */
export interface AzureHeaders {
  blobHTTPHeaders?: { blobContentType?: string };
}
export interface AzureBlobProperties {
  contentLength?: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
}
export interface AzureDownload extends AzureBlobProperties {
  /** `bytes 0-9/100` for a ranged read. */
  contentRange?: string;
  readableStreamBody?: NodeJS.ReadableStream;
}
export interface AzureBlockBlobLike {
  uploadData(data: Buffer, options?: AzureHeaders): Promise<unknown>;
  uploadStream(
    stream: Readable,
    bufferSize?: number,
    maxConcurrency?: number,
    options?: AzureHeaders,
  ): Promise<unknown>;
  stageBlock(blockId: string, body: Buffer, contentLength: number): Promise<unknown>;
  commitBlockList(blockIds: string[], options?: AzureHeaders): Promise<unknown>;
  getProperties(): Promise<AzureBlobProperties>;
  download(offset?: number, count?: number): Promise<AzureDownload>;
  deleteIfExists(): Promise<{ succeeded: boolean }>;
}
export interface AzureContainerLike {
  getBlockBlobClient(blobName: string): AzureBlockBlobLike;
  listBlobsFlat(options?: { prefix?: string }): AsyncIterable<{ name: string }>;
}
export interface AzureServiceLike {
  getContainerClient(containerName: string): AzureContainerLike;
}

/** Buffer size and parallel blocks of a streamed upload: at most 8 MiB of a file in memory at a time. */
const UPLOAD_BUFFER_BYTES = 4 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 2;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * The blob store on Azure Blob Storage. It signs in as the app's own managed identity: there is no account key,
 * no connection string and no SAS anywhere (ADR 0018). The containers exist already (Bicep makes them, private);
 * the identity needs the role "Storage Blob Data Contributor" on them.
 */
export class AzureBlobStore implements BlobStore {
  constructor(private readonly service: AzureServiceLike) {}

  async put(ref: BlobRef, data: Buffer | Readable, options: BlobWriteOptions): Promise<void> {
    assertContentType(options.contentType);
    const blob = this.blob(ref);
    const headers = { blobHTTPHeaders: { blobContentType: options.contentType } };
    await run(() =>
      Buffer.isBuffer(data)
        ? blob.uploadData(data, headers)
        : blob.uploadStream(data, UPLOAD_BUFFER_BYTES, UPLOAD_CONCURRENCY, headers),
    );
  }

  async stageBlock(ref: BlobRef, blockNo: number, data: Buffer): Promise<void> {
    const blob = this.blob(ref);
    assertBlock(blockNo, data);
    await run(() => blob.stageBlock(blockId(blockNo), data, data.length));
  }

  async commitBlocks(ref: BlobRef, blockCount: number, options: BlobWriteOptions): Promise<void> {
    const blob = this.blob(ref);
    assertBlockCount(blockCount);
    assertContentType(options.contentType);
    const ids = Array.from({ length: blockCount }, (_, blockNo) => blockId(blockNo));
    await run(() =>
      blob.commitBlockList(ids, { blobHTTPHeaders: { blobContentType: options.contentType } }),
    );
  }

  async stat(ref: BlobRef): Promise<BlobInfo | null> {
    const blob = this.blob(ref);
    try {
      return toInfo(await run(() => blob.getProperties()));
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  }

  async exists(ref: BlobRef): Promise<boolean> {
    return (await this.stat(ref)) !== null;
  }

  async read(ref: BlobRef, range?: ByteRange): Promise<BlobRead> {
    const blob = this.blob(ref);
    if (range === undefined) {
      const download = await run(() => blob.download());
      const info = toInfo(download);
      return {
        ...info,
        stream: toReadable(download),
        range: resolveRange(undefined, info.sizeBytes),
      };
    }
    // Checks the shape of the range before any call; the size is not known yet, so the end is checked after.
    resolveRange(range, Number.MAX_SAFE_INTEGER);
    const count = range.end === undefined ? undefined : range.end - range.start + 1;
    const download = await run(() => blob.download(range.start, count));
    const total = totalFromContentRange(download.contentRange);
    if (total === null) {
      destroy(download);
      throw new BlobStoreError('Azure Blob error: a ranged read came back without its range.');
    }
    const info = { ...toInfo(download), sizeBytes: total };
    try {
      return { ...info, stream: toReadable(download), range: resolveRange(range, total) };
    } catch (error) {
      destroy(download);
      throw error;
    }
  }

  async copy(from: BlobRef, to: BlobRef): Promise<void> {
    assertBlobRef(from);
    assertBlobRef(to);
    const source = await this.read(from);
    try {
      await this.put(to, source.stream, { contentType: source.contentType });
    } finally {
      source.stream.destroy();
    }
  }

  async delete(ref: BlobRef): Promise<boolean> {
    assertDeletable(ref);
    const blob = this.blob(ref);
    return (await run(() => blob.deleteIfExists())).succeeded;
  }

  async deletePrefix(container: BlobContainer, prefix: string): Promise<number> {
    assertDeletable({ container, path: prefix });
    const client = this.service.getContainerClient(container);
    const folder = `${prefix}/`;
    let deleted = 0;
    await run(async () => {
      for await (const item of client.listBlobsFlat({ prefix: folder })) {
        // The service filters by prefix. Checked again here, so a wrong answer can never widen a purge.
        if (!item.name.startsWith(folder)) continue;
        if ((await client.getBlockBlobClient(item.name).deleteIfExists()).succeeded) deleted += 1;
      }
    });
    return deleted;
  }

  private blob(ref: BlobRef): AzureBlockBlobLike {
    assertBlobRef(ref);
    return this.service.getContainerClient(ref.container).getBlockBlobClient(ref.path);
  }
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

function toReadable(download: AzureDownload): Readable {
  const body = download.readableStreamBody;
  if (body === undefined) return Readable.from([]);
  return body instanceof Readable ? body : Readable.from(body as AsyncIterable<Buffer>);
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

/**
 * Runs one Azure call and turns its failure into a store error. Only the service's error code and the HTTP status
 * are kept: the SDK's own error carries the request, its address and its headers, which must not reach a log.
 */
async function run<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof BlobStoreError) throw error;
    const { statusCode, code } = (error ?? {}) as { statusCode?: unknown; code?: unknown };
    const status = typeof statusCode === 'number' ? statusCode : null;
    const name = typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'unknown';
    if (status === 404 && name !== 'ContainerNotFound') throw new BlobNotFoundError();
    if (status === 416) throw new BlobRangeError(null);
    if (name === 'InvalidBlockList' || name === 'InvalidBlobOrBlock') {
      throw new BlobBlockError('Commit refused: a block of the upload is missing.');
    }
    throw new BlobStoreError(
      `Azure Blob error: ${name}${status === null ? '' : ` (HTTP ${status})`}.`,
    );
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
