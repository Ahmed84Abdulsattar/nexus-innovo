import { Readable } from 'node:stream';
import type {
  AzureBlockBlobLike,
  AzureContainerLike,
  AzureDownload,
  AzureHeaders,
  AzureServiceLike,
} from '../src/index.js';

/** An error shaped like the SDK's RestError, with the parts a log must never get. */
export function restError(statusCode: number, code: string): Error {
  return Object.assign(
    new Error(`GET https://acct.blob.core.windows.net/c/secret-path?sig=SASTOKEN ${code}`),
    {
      name: 'RestError',
      statusCode,
      code,
      request: {
        url: 'https://acct.blob.core.windows.net/c/secret-path',
        headers: { authorization: 'Bearer TOKEN' },
      },
    },
  );
}

interface Stored {
  data: Buffer;
  contentType: string | undefined;
}

/**
 * An in-memory stand-in for the Azure Blob service: no network. It keeps a log of the calls, so a test can see
 * what the store asked for.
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

  private fail(call: string): void {
    if (this.failNext?.call === call) {
      const { error } = this.failNext;
      this.failNext = null;
      throw error;
    }
  }

  getContainerClient(containerName: string): AzureContainerLike {
    const blobs = this.containers.get(containerName);
    const note = (call: string, detail = ''): void => {
      this.calls.push(`${call} ${containerName}${detail}`);
      this.fail(call);
      if (blobs === undefined) throw restError(404, 'ContainerNotFound');
    };
    return {
      getBlockBlobClient: (blobName: string): AzureBlockBlobLike => {
        const key = `${containerName}/${blobName}`;
        const get = (): Stored => {
          const blob = blobs?.get(blobName);
          if (blob === undefined) throw restError(404, 'BlobNotFound');
          return blob;
        };
        return {
          uploadData: async (data: Buffer, options?: AzureHeaders) => {
            note('uploadData', `/${blobName}`);
            blobs?.set(blobName, {
              data: Buffer.from(data),
              contentType: options?.blobHTTPHeaders?.blobContentType,
            });
          },
          uploadStream: async (
            stream: Readable,
            bufferSize,
            maxConcurrency,
            options?: AzureHeaders,
          ) => {
            note('uploadStream', `/${blobName} ${bufferSize} ${maxConcurrency}`);
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(chunk as Buffer);
            blobs?.set(blobName, {
              data: Buffer.concat(chunks),
              contentType: options?.blobHTTPHeaders?.blobContentType,
            });
          },
          stageBlock: async (blockId: string, body: Buffer, contentLength: number) => {
            note('stageBlock', `/${blobName} ${blockId} ${contentLength}`);
            if (!this.staged.has(key)) this.staged.set(key, new Map());
            this.staged.get(key)?.set(blockId, Buffer.from(body));
          },
          commitBlockList: async (blockIds: string[], options?: AzureHeaders) => {
            note('commitBlockList', `/${blobName} ${blockIds.length}`);
            const staged = this.staged.get(key) ?? new Map<string, Buffer>();
            const parts = blockIds.map((id) => staged.get(id));
            if (parts.some((part) => part === undefined)) throw restError(400, 'InvalidBlockList');
            blobs?.set(blobName, {
              data: Buffer.concat(parts as Buffer[]),
              contentType: options?.blobHTTPHeaders?.blobContentType,
            });
            this.staged.delete(key);
          },
          getProperties: async () => {
            note('getProperties', `/${blobName}`);
            const blob = get();
            return {
              contentLength: blob.data.length,
              contentType: blob.contentType,
              etag: '"0x8DFAKE"',
              lastModified: new Date('2026-12-01T00:00:00Z'),
            };
          },
          download: async (offset?: number, count?: number): Promise<AzureDownload> => {
            note('download', `/${blobName} ${offset ?? '-'} ${count ?? '-'}`);
            const blob = get();
            const total = blob.data.length;
            const base = {
              contentType: blob.contentType,
              etag: '"0x8DFAKE"',
              lastModified: new Date(0),
            };
            if (offset === undefined) {
              return {
                ...base,
                contentLength: total,
                readableStreamBody: Readable.from([blob.data]),
              };
            }
            if (offset >= total) throw restError(416, 'InvalidRange');
            const end = Math.min(count === undefined ? total : offset + count, total);
            const part = blob.data.subarray(offset, end);
            return {
              ...base,
              contentLength: part.length,
              contentRange: `bytes ${offset}-${end - 1}/${total}`,
              readableStreamBody: Readable.from([part]),
            };
          },
          deleteIfExists: async () => {
            note('deleteIfExists', `/${blobName}`);
            return { succeeded: blobs?.delete(blobName) ?? false };
          },
        };
      },
      listBlobsFlat: (options?: { prefix?: string }) => {
        const names = (): string[] => {
          note('listBlobsFlat', ` ${options?.prefix ?? ''}`);
          return [...(blobs?.keys() ?? [])].filter(
            (name) => this.listTooMuch || name.startsWith(options?.prefix ?? ''),
          );
        };
        return (async function* () {
          for (const name of names()) yield { name };
        })();
      },
    };
  }
}
