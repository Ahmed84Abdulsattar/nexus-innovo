import { Readable } from 'node:stream';
import type {
  AzureBlockBlobLike,
  AzureBlockList,
  AzureCallOptions,
  AzureContainerLike,
  AzureDownload,
  AzureReadOptions,
  AzureServiceLike,
  AzureWriteOptions,
} from '../src/index.js';

const SECRETS = {
  request: {
    url: 'https://acct.blob.core.windows.net/c/secret-path',
    headers: { authorization: 'Bearer TOKEN' },
  },
};

/** An error shaped like the SDK's RestError, with the parts a log must never get. */
export function restError(statusCode: number, code: string): Error {
  return Object.assign(
    new Error(`GET https://acct.blob.core.windows.net/c/secret-path?sig=SASTOKEN ${code}`),
    { name: 'RestError', statusCode, code, ...SECRETS },
  );
}

/**
 * The SDK's error for a request whose answer has no body (HEAD, so `getProperties`): there is no `code`, and the
 * service's code is only in `details.errorCode`, taken from the `x-ms-error-code` header.
 */
export function headError(statusCode: number, errorCode: string): Error {
  return Object.assign(new Error('HEAD https://acct.blob.core.windows.net/c/secret-path'), {
    name: 'RestError',
    statusCode,
    details: { errorCode },
    ...SECRETS,
  });
}

interface Stored {
  data: Buffer;
  contentType: string | undefined;
  etag: string;
  /** The blocks of the last commit: what "latest" falls back to when an id was not staged again. */
  committed: Map<string, Buffer>;
}

/**
 * An in-memory stand-in for the Azure Blob service: no network. It copies the behaviour the store depends on:
 * - `download(0)` with no count sends no range, so the answer has no `contentRange` (as the SDK does);
 * - a range that starts at or after the end is a 416, also on an empty blob;
 * - `commitBlockList` takes each id as "latest": the uncommitted block, else the committed one;
 * - `If-None-Match: *` on an existing blob is 409 BlobAlreadyExists, a failed `If-Match` is 412;
 * - `getProperties` fails with the SDK's HEAD error shape.
 * It keeps a log of the calls, so a test can see what the store asked for.
 */
export class FakeAzureService implements AzureServiceLike {
  readonly containers = new Map<string, Map<string, Stored>>([
    ['bim-incoming', new Map()],
    ['bim-served', new Map()],
  ]);
  readonly staged = new Map<string, Map<string, Buffer>>();
  readonly calls: string[] = [];
  /** When set, the next call of that name throws it. */
  failNext: { call: string; error: Error } | null = null;
  /** When true, a prefix listing also gives a blob outside the prefix (a wrong service answer). */
  listTooMuch = false;
  /** Extra names a listing gives that are not stored (a wrong service answer). */
  listExtra: string[] = [];
  /** When set, the body of the next download fails with it after its first bytes. */
  breakNextBody: Error | null = null;
  /** When true, the body of the next download gives its first byte and then waits for ever. */
  holdNextBody = false;
  /** The body of the last download, as the service made it. */
  lastBody: Readable | null = null;
  /** When set, the next call of that name answers only after this many milliseconds. */
  delayNext: { call: string; ms: number } | null = null;
  /** When true, the next streamed upload never answers (the SDK waiting on a stream that gives no end). */
  hangNextUpload = false;
  private version = 0;

  private nextEtag(): string {
    this.version += 1;
    return `"0x8DFAKE${this.version}"`;
  }

  private begin(call: string, options?: AzureCallOptions): void {
    if (options?.abortSignal?.aborted) {
      throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    }
    if (this.failNext?.call === call) {
      const { error } = this.failNext;
      this.failNext = null;
      throw error;
    }
  }

  private async pause(call: string): Promise<void> {
    if (this.delayNext?.call !== call) return;
    const { ms } = this.delayNext;
    this.delayNext = null;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  getContainerClient(containerName: string): AzureContainerLike {
    const blobs = this.containers.get(containerName);
    const note = (call: string, detail: string, options?: AzureCallOptions): void => {
      this.calls.push(`${call} ${containerName}${detail}`);
      this.begin(call, options);
      if (blobs === undefined) {
        throw call === 'getProperties'
          ? headError(404, 'ContainerNotFound')
          : restError(404, 'ContainerNotFound');
      }
    };
    return {
      getBlockBlobClient: (blobName: string): AzureBlockBlobLike => {
        const key = `${containerName}/${blobName}`;
        const get = (): Stored => {
          const blob = blobs?.get(blobName);
          if (blob === undefined) throw restError(404, 'BlobNotFound');
          return blob;
        };
        const flags = (options?: AzureWriteOptions | AzureReadOptions): string =>
          (options?.conditions?.ifNoneMatch === '*' ? ' once' : '') +
          (options?.conditions?.ifMatch === undefined ? '' : ' ifMatch');
        const checkWrite = (options?: AzureWriteOptions): void => {
          if (options?.conditions?.ifNoneMatch === '*' && blobs?.has(blobName)) {
            throw restError(409, 'BlobAlreadyExists');
          }
        };
        const store = (
          data: Buffer,
          options: AzureWriteOptions | undefined,
          committed = new Map<string, Buffer>(),
        ): void => {
          blobs?.set(blobName, {
            data,
            contentType: options?.blobHTTPHeaders?.blobContentType,
            etag: this.nextEtag(),
            committed,
          });
          this.staged.delete(key);
        };
        return {
          uploadData: async (data: Buffer, options?: AzureWriteOptions) => {
            note('uploadData', `/${blobName}${flags(options)}`, options);
            checkWrite(options);
            store(Buffer.from(data), options);
          },
          uploadStream: async (
            stream: Readable,
            bufferSize?: number,
            maxConcurrency?: number,
            options?: AzureWriteOptions,
          ) => {
            note(
              'uploadStream',
              `/${blobName} ${bufferSize} ${maxConcurrency}${flags(options)}`,
              options,
            );
            if (this.hangNextUpload) {
              this.hangNextUpload = false;
              await new Promise(() => undefined);
            }
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(chunk as Buffer);
            // As in Azure: the condition is checked when the blocks are committed, after the upload.
            checkWrite(options);
            store(Buffer.concat(chunks), options);
          },
          stageBlock: async (
            blockId: string,
            body: Buffer,
            contentLength: number,
            options?: AzureCallOptions,
          ) => {
            note('stageBlock', `/${blobName} ${blockId} ${contentLength}`, options);
            if (!this.staged.has(key)) this.staged.set(key, new Map());
            this.staged.get(key)?.set(blockId, Buffer.from(body));
          },
          getBlockList: async (
            listType: 'uncommitted',
            options?: AzureCallOptions,
          ): Promise<AzureBlockList> => {
            note('getBlockList', `/${blobName} ${listType}`, options);
            const staged = this.staged.get(key);
            if (staged === undefined && !blobs?.has(blobName)) throw restError(404, 'BlobNotFound');
            return {
              uncommittedBlocks: [...(staged ?? [])].map(([name, data]) => ({
                name,
                size: data.length,
              })),
            };
          },
          commitBlockList: async (blockIds: string[], options?: AzureWriteOptions) => {
            note('commitBlockList', `/${blobName} ${blockIds.length}${flags(options)}`, options);
            checkWrite(options);
            const staged = this.staged.get(key) ?? new Map<string, Buffer>();
            const before = blobs?.get(blobName)?.committed ?? new Map<string, Buffer>();
            const used = new Map<string, Buffer>();
            for (const id of blockIds) {
              const block = staged.get(id) ?? before.get(id); // "latest"
              if (block === undefined) throw restError(400, 'InvalidBlockList');
              used.set(id, block);
            }
            store(Buffer.concat([...used.values()]), options, used);
          },
          getProperties: async (options?: AzureCallOptions) => {
            note('getProperties', `/${blobName}`, options);
            await this.pause('getProperties');
            const blob = blobs?.get(blobName);
            if (blob === undefined) throw headError(404, 'BlobNotFound');
            return {
              contentLength: blob.data.length,
              contentType: blob.contentType,
              etag: blob.etag,
              lastModified: new Date('2026-12-01T00:00:00Z'),
            };
          },
          download: async (
            offset?: number,
            count?: number,
            options?: AzureReadOptions,
          ): Promise<AzureDownload> => {
            note(
              'download',
              `/${blobName} ${offset ?? '-'} ${count ?? '-'}${flags(options)}`,
              options,
            );
            const blob = get();
            const ifMatch = options?.conditions?.ifMatch;
            if (ifMatch !== undefined && ifMatch !== blob.etag) {
              throw restError(412, 'ConditionNotMet');
            }
            const total = blob.data.length;
            const base = {
              contentType: blob.contentType,
              etag: blob.etag,
              lastModified: new Date(0),
            };
            const make = (data: Buffer): Readable => {
              if (this.holdNextBody) {
                this.holdNextBody = false;
                let sent = false;
                return new Readable({
                  read() {
                    if (sent) return;
                    sent = true;
                    this.push(data.subarray(0, 1));
                  },
                });
              }
              const error = this.breakNextBody;
              if (error === null) return Readable.from([data]);
              this.breakNextBody = null;
              return Readable.from(
                (async function* () {
                  yield data.subarray(0, 1);
                  throw error;
                })(),
              );
            };
            const body = (data: Buffer): Readable => {
              this.lastBody = make(data);
              return this.lastBody;
            };
            // The SDK sends no Range header for "from 0, no count": a plain 200 with no Content-Range.
            if (offset === undefined || (offset === 0 && count === undefined)) {
              return { ...base, contentLength: total, readableStreamBody: body(blob.data) };
            }
            if (offset >= total) throw restError(416, 'InvalidRange');
            const end = Math.min(count === undefined ? total : offset + count, total);
            const part = blob.data.subarray(offset, end);
            return {
              ...base,
              contentLength: part.length,
              contentRange: `bytes ${offset}-${end - 1}/${total}`,
              readableStreamBody: body(part),
            };
          },
          deleteIfExists: async (options?: AzureCallOptions) => {
            note('deleteIfExists', `/${blobName}`, options);
            return { succeeded: blobs?.delete(blobName) ?? false };
          },
        };
      },
      listBlobsFlat: (options?: { prefix?: string; abortSignal?: AbortSignal }) => {
        const names = (): string[] => {
          note('listBlobsFlat', ` ${options?.prefix ?? ''}`, options);
          return [
            ...[...(blobs?.keys() ?? [])].filter(
              (name) => this.listTooMuch || name.startsWith(options?.prefix ?? ''),
            ),
            ...this.listExtra,
          ];
        };
        return (async function* () {
          for (const name of names()) yield { name };
        })();
      },
    };
  }
}
