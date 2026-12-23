import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AzureBlobStore,
  BlobBlockError,
  BlobDeleteRefusedError,
  BlobNotFoundError,
  BlobPathError,
  BlobRangeError,
  type BlobRef,
  BlobStoreError,
  blobAccountUrlProblem,
  createAzureBlobStore,
} from '../src/index.js';
import { FakeAzureService, restError } from './fake-azure.js';

const GLB = 'model/gltf-binary';
const incoming = (path: string): BlobRef => ({ container: 'bim-incoming', path });
const served = (path: string): BlobRef => ({ container: 'bim-served', path });

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

let service: FakeAzureService;
let store: AzureBlobStore;
beforeEach(() => {
  service = new FakeAzureService();
  store = new AzureBlobStore(service);
});

describe('AzureBlobStore against a fake service (no network)', () => {
  it('uploads a buffer with its content type and reads it back', async () => {
    await store.put(served('m/shell.glb'), Buffer.from('hello world'), { contentType: GLB });
    expect(service.calls).toEqual(['uploadData bim-served/m/shell.glb']);
    expect(service.containers.get('bim-served')?.get('m/shell.glb')?.contentType).toBe(GLB);
    expect(await store.exists(served('m/shell.glb'))).toBe(true);
    expect(await store.stat(served('m/shell.glb'))).toEqual({
      sizeBytes: 11,
      contentType: GLB,
      etag: '"0x8DFAKE"',
      lastModified: new Date('2026-12-01T00:00:00Z'),
    });
    const read = await store.read(served('m/shell.glb'));
    expect(read).toMatchObject({
      sizeBytes: 11,
      contentType: GLB,
      range: { start: 0, end: 10, length: 11 },
    });
    expect(await text(read.stream)).toBe('hello world');
  });

  it('uploads a stream in bounded pieces', async () => {
    await store.put(served('a.glb'), Readable.from([Buffer.from('one '), Buffer.from('two')]), {
      contentType: GLB,
    });
    expect(service.calls).toEqual([`uploadStream bim-served/a.glb ${4 * 1024 * 1024} 2`]);
    expect(service.containers.get('bim-served')?.get('a.glb')?.data.toString()).toBe('one two');
  });

  it('answers null, false and BlobNotFoundError for a blob that is not there', async () => {
    expect(await store.stat(served('none.glb'))).toBeNull();
    expect(await store.exists(served('none.glb'))).toBe(false);
    await expect(store.read(served('none.glb'))).rejects.toThrow(BlobNotFoundError);
    await expect(store.read(served('none.glb'), { start: 0, end: 1 })).rejects.toThrow(
      BlobNotFoundError,
    );
  });

  it('reads a range: offset and count go to the service, the total size comes back', async () => {
    await store.put(served('r.glb'), Buffer.from('0123456789'), { contentType: GLB });
    service.calls.length = 0;
    const middle = await store.read(served('r.glb'), { start: 2, end: 5 });
    expect(service.calls).toEqual(['download bim-served/r.glb 2 4']);
    expect(middle).toMatchObject({ sizeBytes: 10, range: { start: 2, end: 5, length: 4 } });
    expect(await text(middle.stream)).toBe('2345');
    const open = await store.read(served('r.glb'), { start: 7 });
    expect(service.calls.at(-1)).toBe('download bim-served/r.glb 7 -');
    expect(await text(open.stream)).toBe('789');
    const cut = await store.read(served('r.glb'), { start: 8, end: 500 });
    expect(cut.range).toEqual({ start: 8, end: 9, length: 2 });
    expect(await text(cut.stream)).toBe('89');
  });

  it('refuses a range outside the blob, and a badly shaped one before any call', async () => {
    await store.put(served('r.glb'), Buffer.from('0123456789'), { contentType: GLB });
    await expect(store.read(served('r.glb'), { start: 10 })).rejects.toThrow(BlobRangeError);
    service.calls.length = 0;
    for (const range of [{ start: 5, end: 4 }, { start: -1 }, { start: 1.5 }]) {
      await expect(store.read(served('r.glb'), range)).rejects.toThrow(BlobRangeError);
    }
    expect(service.calls).toEqual([]);
  });

  it('stages blocks with ids of one length and commits them in order', async () => {
    const ref = incoming('up/shell.glb');
    await store.stageBlock(ref, 1, Buffer.from('BB'));
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await store.stageBlock(ref, 49_999, Buffer.from('ZZ'));
    const ids = service.calls.map((call) => call.split(' ')[2] as string);
    expect(ids.map((id) => Buffer.from(id, 'base64').toString())).toEqual([
      'block-000001',
      'block-000000',
      'block-049999',
    ]);
    expect(new Set(ids.map((id) => id.length)).size).toBe(1);
    expect(service.calls[0]).toMatch(/ 2$/);
    expect(await store.exists(ref)).toBe(false);
    await store.commitBlocks(ref, 2, { contentType: GLB });
    const read = await store.read(ref);
    expect(read.contentType).toBe(GLB);
    expect(await text(read.stream)).toBe('AABB');
  });

  it('turns a missing block into BlobBlockError', async () => {
    const ref = incoming('up/a.glb');
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await expect(store.commitBlocks(ref, 2, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(await store.exists(ref)).toBe(false);
  });

  it('refuses bad blocks, counts and content types before any call', async () => {
    const ref = incoming('up/a.glb');
    await expect(store.stageBlock(ref, -1, Buffer.from('x'))).rejects.toThrow(BlobBlockError);
    await expect(store.stageBlock(ref, 50_000, Buffer.from('x'))).rejects.toThrow(BlobBlockError);
    await expect(store.stageBlock(ref, 0, Buffer.alloc(0))).rejects.toThrow(BlobBlockError);
    await expect(store.commitBlocks(ref, 0, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    await expect(store.commitBlocks(ref, 1, { contentType: 'text/html; x' })).rejects.toThrow(
      BlobStoreError,
    );
    await expect(store.put(ref, Buffer.from('x'), { contentType: 'bad' })).rejects.toThrow(
      BlobStoreError,
    );
    expect(service.calls).toEqual([]);
  });

  it('copies from incoming to served through a stream, with the content type', async () => {
    await store.put(incoming('v1/shell.glb'), Buffer.from('model bytes'), { contentType: GLB });
    service.calls.length = 0;
    await store.copy(incoming('v1/shell.glb'), served('v1/shell.glb'));
    expect(service.calls.map((call) => call.split(' ')[0])).toEqual(['download', 'uploadStream']);
    expect(service.containers.get('bim-served')?.get('v1/shell.glb')).toEqual({
      data: Buffer.from('model bytes'),
      contentType: GLB,
    });
    await expect(store.copy(incoming('none.glb'), served('x.glb'))).rejects.toThrow(
      BlobNotFoundError,
    );
  });

  it('deletes in the temporary container only', async () => {
    await store.put(incoming('v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    await store.put(served('v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    service.calls.length = 0;
    await expect(store.delete(served('v1/a.glb'))).rejects.toThrow(BlobDeleteRefusedError);
    await expect(store.deletePrefix('bim-served', 'v1')).rejects.toThrow(BlobDeleteRefusedError);
    expect(service.calls).toEqual([]);
    expect(await store.delete(incoming('v1/a.glb'))).toBe(true);
    expect(await store.delete(incoming('v1/a.glb'))).toBe(false);
    expect(service.containers.get('bim-served')?.has('v1/a.glb')).toBe(true);
  });

  it('purges a folder: the prefix ends with a slash, and a wrong listing cannot widen it', async () => {
    for (const path of ['p/v1/a.glb', 'p/v1/levels/b.glb', 'p/v10/keep.glb', 'p/v1.glb']) {
      await store.put(incoming(path), Buffer.from('x'), { contentType: GLB });
    }
    service.calls.length = 0;
    service.listTooMuch = true;
    expect(await store.deletePrefix('bim-incoming', 'p/v1')).toBe(2);
    expect(service.calls[0]).toBe('listBlobsFlat bim-incoming p/v1/');
    expect([...(service.containers.get('bim-incoming')?.keys() ?? [])].sort()).toEqual([
      'p/v1.glb',
      'p/v10/keep.glb',
    ]);
  });

  it('refuses a bad path or container on every operation, before any call', async () => {
    for (const path of ['../x.glb', '/abs.glb', 'a\\b', 'a//b', '', 'a/../b', 'a?sig=1']) {
      const ref = incoming(path);
      const options = { contentType: GLB };
      await expect(store.put(ref, Buffer.from('x'), options), path).rejects.toThrow(BlobPathError);
      await expect(store.stageBlock(ref, 0, Buffer.from('x'))).rejects.toThrow(BlobPathError);
      await expect(store.commitBlocks(ref, 1, options)).rejects.toThrow(BlobPathError);
      await expect(store.stat(ref)).rejects.toThrow(BlobPathError);
      await expect(store.exists(ref)).rejects.toThrow(BlobPathError);
      await expect(store.read(ref)).rejects.toThrow(BlobPathError);
      await expect(store.copy(ref, served('ok.glb'))).rejects.toThrow(BlobPathError);
      await expect(store.copy(incoming('ok.glb'), served(path))).rejects.toThrow(BlobPathError);
      await expect(store.delete(ref)).rejects.toThrow(BlobPathError);
      await expect(store.deletePrefix('bim-incoming', path)).rejects.toThrow(BlobPathError);
    }
    for (const container of ['$root', '$web', 'other', '']) {
      const ref = { container, path: 'a.glb' } as unknown as BlobRef;
      await expect(store.read(ref)).rejects.toThrow(BlobPathError);
      await expect(store.put(ref, Buffer.from('x'), { contentType: GLB })).rejects.toThrow(
        BlobPathError,
      );
    }
    expect(service.calls).toEqual([]);
  });

  it('keeps only the error code and the status of a service error', async () => {
    service.failNext = {
      call: 'uploadData',
      error: restError(403, 'AuthorizationPermissionMismatch'),
    };
    const attempt = store.put(served('a.glb'), Buffer.from('x'), { contentType: GLB });
    await expect(attempt).rejects.toThrow(BlobStoreError);
    const error = (await attempt.catch((e: unknown) => e)) as Error & {
      cause?: unknown;
      request?: unknown;
    };
    expect(error.message).toBe('Azure Blob error: AuthorizationPermissionMismatch (HTTP 403).');
    expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toMatch(
      /SASTOKEN|TOKEN|secret-path|windows\.net/,
    );
    expect(error.cause).toBeUndefined();
    expect(error.request).toBeUndefined();
  });

  it('does not call a missing container "blob not found"', async () => {
    service.containers.delete('bim-served');
    const attempt = store.stat(served('a.glb'));
    await expect(attempt).rejects.toThrow('Azure Blob error: ContainerNotFound (HTTP 404).');
    await expect(attempt).rejects.not.toBeInstanceOf(BlobNotFoundError);
  });

  it('has no way to make a link, a container or a public blob', () => {
    const methods = Object.getOwnPropertyNames(AzureBlobStore.prototype).sort();
    expect(methods).toEqual(
      [
        'blob',
        'commitBlocks',
        'constructor',
        'copy',
        'delete',
        'deletePrefix',
        'exists',
        'put',
        'read',
        'stageBlock',
        'stat',
      ].sort(),
    );
  });
});

describe('the Azure account address', () => {
  it('accepts only https://<account>.blob.core.windows.net', () => {
    expect(blobAccountUrlProblem('https://stnexusprod.blob.core.windows.net')).toBeNull();
    expect(blobAccountUrlProblem('https://stnexusprod.blob.core.windows.net/')).toBeNull();
    for (const url of [
      'http://stnexusprod.blob.core.windows.net',
      'https://stnexusprod.blob.core.windows.net/bim-served',
      'https://stnexusprod.blob.core.windows.net?sv=2024&sig=abc',
      'https://stnexusprod.blob.core.windows.net/?sig=abc',
      'https://user:key@stnexusprod.blob.core.windows.net',
      'https://stnexusprod.blob.core.windows.net.evil.example',
      'https://evil.example/stnexusprod.blob.core.windows.net',
      'https://stnexusprod.blob.core.windows.net:8443',
      'https://ST.blob.core.windows.net',
      'http://127.0.0.1:10000/devstoreaccount1',
      'DefaultEndpointsProtocol=https;AccountName=x;AccountKey=abc',
      'UseDevelopmentStorage=true',
      '',
      undefined,
    ]) {
      expect(blobAccountUrlProblem(url), String(url)).not.toBeNull();
    }
  });

  it('builds the real client with a managed identity and makes no call', () => {
    expect(
      createAzureBlobStore({ accountUrl: 'https://stnexusprod.blob.core.windows.net' }),
    ).toBeInstanceOf(AzureBlobStore);
    expect(
      createAzureBlobStore({
        accountUrl: 'https://stnexusprod.blob.core.windows.net',
        managedIdentityClientId: '11111111-2222-4333-8444-555555555555',
      }),
    ).toBeInstanceOf(AzureBlobStore);
    const attempt = (): unknown =>
      createAzureBlobStore({
        accountUrl: 'https://stnexusprod.blob.core.windows.net?sig=SASVALUE',
      });
    expect(attempt).toThrow(BlobStoreError);
    expect(attempt).not.toThrow(/SASVALUE/);
  });
});
