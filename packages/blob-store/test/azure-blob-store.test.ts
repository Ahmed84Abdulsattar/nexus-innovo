import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AzureBlobStore,
  type AzureServiceLike,
  BLOB_MAX_BLOCK_BYTES,
  BlobBlockError,
  BlobChangedError,
  BlobDeleteRefusedError,
  BlobExistsError,
  BlobNotFoundError,
  BlobPathError,
  BlobRangeError,
  type BlobRef,
  BlobStoreError,
  blobAccountUrlProblem,
  createAzureBlobStore,
} from '../src/index.js';
import { FakeAzureService, headError, restError } from './fake-azure.js';

const GLB = 'model/gltf-binary';
const incoming = (path: string): BlobRef => ({ container: 'bim-incoming', path });
const served = (path: string): BlobRef => ({ container: 'bim-served', path });
/** A folder deep enough to be purged: the shape of one model version. */
const VERSION = 'projects/p1/models/m1/v1';

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
const caught = async (attempt: Promise<unknown>): Promise<Error> =>
  attempt.then(
    () => {
      throw new Error('did not fail');
    },
    (error: unknown) => error as Error,
  );
const data = (service: FakeAzureService, ref: BlobRef): string | undefined =>
  service.containers.get(ref.container)?.get(ref.path)?.data.toString();

let service: FakeAzureService;
let store: AzureBlobStore;
beforeEach(() => {
  service = new FakeAzureService();
  store = new AzureBlobStore(service);
});

describe('AzureBlobStore against a fake service (no network): write and read', () => {
  it('uploads a buffer with its content type and reads it back', async () => {
    await store.put(incoming('m/shell.glb'), Buffer.from('hello world'), { contentType: GLB });
    expect(service.calls).toEqual(['uploadData bim-incoming/m/shell.glb']);
    expect(service.containers.get('bim-incoming')?.get('m/shell.glb')?.contentType).toBe(GLB);
    expect(await store.exists(incoming('m/shell.glb'))).toBe(true);
    expect(await store.stat(incoming('m/shell.glb'))).toEqual({
      sizeBytes: 11,
      contentType: GLB,
      etag: '"0x8DFAKE1"',
      lastModified: new Date('2026-12-01T00:00:00Z'),
    });
    const read = await store.read(incoming('m/shell.glb'));
    expect(read).toMatchObject({
      sizeBytes: 11,
      contentType: GLB,
      range: { start: 0, end: 10, length: 11 },
    });
    expect(await text(read.stream)).toBe('hello world');
  });

  it('uploads a stream in bounded pieces', async () => {
    await store.put(incoming('a.glb'), Readable.from([Buffer.from('one '), Buffer.from('two')]), {
      contentType: GLB,
    });
    expect(service.calls).toEqual([`uploadStream bim-incoming/a.glb ${4 * 1024 * 1024} 2`]);
    expect(data(service, incoming('a.glb'))).toBe('one two');
  });

  it('answers null, false and BlobNotFoundError for a blob that is not there', async () => {
    expect(await store.stat(served('none.glb'))).toBeNull();
    expect(await store.exists(served('none.glb'))).toBe(false);
    await expect(store.read(served('none.glb'))).rejects.toThrow(BlobNotFoundError);
    await expect(store.read(served('none.glb'), { range: { start: 0, end: 1 } })).rejects.toThrow(
      BlobNotFoundError,
    );
  });

  it('reads an empty blob', async () => {
    await store.put(incoming('empty.glb'), Buffer.alloc(0), { contentType: GLB });
    const read = await store.read(incoming('empty.glb'));
    expect(read.sizeBytes).toBe(0);
    expect(read.range.length).toBe(0);
    expect(await text(read.stream)).toBe('');
  });
});

describe('AzureBlobStore: byte ranges', () => {
  const ref = incoming('r.glb');
  beforeEach(async () => {
    await store.put(ref, Buffer.from('0123456789'), { contentType: GLB });
    service.calls.length = 0;
  });

  it('offset and count go to the service, the total size comes back', async () => {
    const middle = await store.read(ref, { range: { start: 2, end: 5 } });
    expect(service.calls).toEqual(['download bim-incoming/r.glb 2 4']);
    expect(middle).toMatchObject({ sizeBytes: 10, range: { start: 2, end: 5, length: 4 } });
    expect(await text(middle.stream)).toBe('2345');
    const open = await store.read(ref, { range: { start: 7 } });
    expect(service.calls.at(-1)).toBe('download bim-incoming/r.glb 7 -');
    expect(await text(open.stream)).toBe('789');
    const cut = await store.read(ref, { range: { start: 8, end: 500 } });
    expect(cut.range).toEqual({ start: 8, end: 9, length: 2 });
    expect(await text(cut.stream)).toBe('89');
  });

  it('an open range from 0 is the whole blob: the SDK sends no range and none comes back', async () => {
    const all = await store.read(ref, { range: { start: 0 } });
    expect(service.calls).toEqual(['download bim-incoming/r.glb 0 -']);
    expect(all).toMatchObject({ sizeBytes: 10, range: { start: 0, end: 9, length: 10 } });
    expect(await text(all.stream)).toBe('0123456789');
  });

  it('reads from 0 to the last byte, and the last byte alone', async () => {
    const whole = await store.read(ref, { range: { start: 0, end: 9 } });
    expect(whole).toMatchObject({ sizeBytes: 10, range: { start: 0, end: 9, length: 10 } });
    expect(await text(whole.stream)).toBe('0123456789');
    const last = await store.read(ref, { range: { start: 9 } });
    expect(last).toMatchObject({ sizeBytes: 10, range: { start: 9, end: 9, length: 1 } });
    expect(await text(last.stream)).toBe('9');
  });

  it('a range past the end is refused with the size of the blob, asked from the service', async () => {
    const error = await caught(store.read(ref, { range: { start: 10 } }));
    expect(error).toBeInstanceOf(BlobRangeError);
    expect((error as BlobRangeError).sizeBytes).toBe(10);
    expect(service.calls).toEqual([
      'download bim-incoming/r.glb 10 -',
      'getProperties bim-incoming/r.glb',
    ]);
  });

  it('a ranged read of a zero-byte blob is refused with size 0, whatever the range', async () => {
    const empty = incoming('empty.glb');
    await store.put(empty, Buffer.alloc(0), { contentType: GLB });
    for (const range of [{ start: 0 }, { start: 0, end: 0 }, { start: 0, end: 99 }, { start: 3 }]) {
      const error = await caught(store.read(empty, { range }));
      expect(error, JSON.stringify(range)).toBeInstanceOf(BlobRangeError);
      expect((error as BlobRangeError).sizeBytes).toBe(0);
    }
  });

  it('a badly shaped range is refused before any call', async () => {
    for (const range of [
      { start: 5, end: 4 },
      { start: -1 },
      { start: 1.5 },
      { start: 0, end: 2.5 },
      { start: 0, end: Number.NaN },
      { start: 0, end: Number.POSITIVE_INFINITY },
    ]) {
      await expect(store.read(ref, { range })).rejects.toThrow(BlobRangeError);
    }
    expect(service.calls).toEqual([]);
  });

  it('keeps the error when any other ranged answer has no range', async () => {
    const broken: AzureServiceLike = {
      getContainerClient: (name) => {
        const real = service.getContainerClient(name);
        return {
          ...real,
          getBlockBlobClient: (blobName) => ({
            ...real.getBlockBlobClient(blobName),
            download: async () => ({
              contentLength: 3,
              readableStreamBody: Readable.from(['abc']),
            }),
          }),
        };
      },
    };
    const odd = new AzureBlobStore(broken);
    await expect(odd.read(ref, { range: { start: 2 } })).rejects.toThrow(
      'Azure Blob error: a ranged read came back without its range.',
    );
    await expect(odd.read(ref, { range: { start: 0, end: 4 } })).rejects.toThrow(BlobStoreError);
  });
});

describe('AzureBlobStore: block upload', () => {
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
    service.calls.length = 0;
    await store.commitBlocks(ref, 2, { contentType: GLB });
    expect(service.calls).toEqual([
      'getBlockList bim-incoming/up/shell.glb uncommitted',
      'commitBlockList bim-incoming/up/shell.glb 2',
    ]);
    const read = await store.read(ref);
    expect(read.contentType).toBe(GLB);
    expect(await text(read.stream)).toBe('AABB');
  });

  it('refuses a commit with a block that was never staged, before the commit call', async () => {
    const ref = incoming('up/a.glb');
    await expect(store.commitBlocks(ref, 1, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await expect(store.commitBlocks(ref, 2, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(await store.exists(ref)).toBe(false);
    expect(service.calls.filter((call) => call.startsWith('commitBlockList'))).toEqual([]);
  });

  it('a commit over an existing blob needs every block staged again', async () => {
    const ref = incoming('up/a.glb');
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await store.stageBlock(ref, 1, Buffer.from('BB'));
    await store.commitBlocks(ref, 2, { contentType: GLB });
    // Nothing staged again: Azure's "latest" would quietly rebuild the old blob. The store refuses.
    await expect(store.commitBlocks(ref, 2, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    // Only one block staged again: "latest" would mix new and old. Refused, and the blob is unchanged.
    await store.stageBlock(ref, 0, Buffer.from('XX'));
    await expect(store.commitBlocks(ref, 2, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(data(service, ref)).toBe('AABB');
    // Every block staged again: the blob is replaced.
    await store.stageBlock(ref, 1, Buffer.from('YY'));
    await store.commitBlocks(ref, 2, { contentType: GLB });
    expect(data(service, ref)).toBe('XXYY');
  });

  it('checks the declared size against the staged blocks', async () => {
    const ref = incoming('up/a.glb');
    await store.stageBlock(ref, 0, Buffer.from('AAA'));
    await store.stageBlock(ref, 1, Buffer.from('BB'));
    const options = { contentType: GLB };
    await expect(store.commitBlocks(ref, 2, { ...options, expectedSizeBytes: 6 })).rejects.toThrow(
      'Commit refused: the blocks do not add up to the declared size.',
    );
    for (const expectedSizeBytes of [0, -1, 1.5]) {
      await expect(store.commitBlocks(ref, 2, { ...options, expectedSizeBytes })).rejects.toThrow(
        BlobBlockError,
      );
    }
    expect(await store.exists(ref)).toBe(false);
    await store.commitBlocks(ref, 2, { ...options, expectedSizeBytes: 5 });
    expect(data(service, ref)).toBe('AAABB');
  });

  it('says clearly when Azure cannot keep a block (InvalidBlobOrBlock on stageBlock)', async () => {
    service.failNext = { call: 'stageBlock', error: restError(400, 'InvalidBlobOrBlock') };
    const error = await caught(store.stageBlock(incoming('up/a.glb'), 0, Buffer.from('AA')));
    expect(error).toBeInstanceOf(BlobBlockError);
    expect(error.message).toBe(
      'Block refused by Azure (InvalidBlobOrBlock): the blob has uncommitted blocks of another kind, ' +
        'or the block is not valid.',
    );
    // On a commit the same code still means a missing block.
    await store.stageBlock(incoming('up/a.glb'), 0, Buffer.from('AA'));
    service.failNext = { call: 'commitBlockList', error: restError(400, 'InvalidBlobOrBlock') };
    const onCommit = await caught(
      store.commitBlocks(incoming('up/a.glb'), 1, { contentType: GLB }),
    );
    expect(onCommit).toBeInstanceOf(BlobBlockError);
    expect(onCommit.message).not.toBe(error.message);
  });

  it('turns a missing block reported by the service into BlobBlockError', async () => {
    const ref = incoming('up/a.glb');
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    service.failNext = { call: 'commitBlockList', error: restError(400, 'InvalidBlockList') };
    await expect(store.commitBlocks(ref, 1, { contentType: GLB })).rejects.toThrow(BlobBlockError);
  });

  it('accepts the largest block count and refuses one more', async () => {
    const ref = incoming('up/big.glb');
    for (let blockNo = 0; blockNo < 50_000; blockNo += 1) {
      const id = Buffer.from(`block-${String(blockNo).padStart(6, '0')}`).toString('base64');
      if (!service.staged.has('bim-incoming/up/big.glb')) {
        service.staged.set('bim-incoming/up/big.glb', new Map());
      }
      service.staged.get('bim-incoming/up/big.glb')?.set(id, Buffer.from('x'));
    }
    await store.commitBlocks(ref, 50_000, { contentType: GLB, expectedSizeBytes: 50_000 });
    expect(service.calls.at(-1)).toBe('commitBlockList bim-incoming/up/big.glb 50000');
    expect((await store.stat(ref))?.sizeBytes).toBe(50_000);
    await expect(store.commitBlocks(ref, 50_001, { contentType: GLB })).rejects.toThrow(
      BlobBlockError,
    );
  });

  it('refuses bad blocks, counts and content types before any call', async () => {
    const ref = incoming('up/a.glb');
    await expect(store.stageBlock(ref, -1, Buffer.from('x'))).rejects.toThrow(BlobBlockError);
    await expect(store.stageBlock(ref, 50_000, Buffer.from('x'))).rejects.toThrow(BlobBlockError);
    await expect(store.stageBlock(ref, 0, Buffer.alloc(0))).rejects.toThrow(BlobBlockError);
    // One byte over the largest block. Not filled, so the pages are never touched.
    const tooBig = Buffer.allocUnsafeSlow(BLOB_MAX_BLOCK_BYTES + 1);
    await expect(store.stageBlock(ref, 0, tooBig)).rejects.toThrow(BlobBlockError);
    await expect(store.commitBlocks(ref, 0, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    await expect(store.commitBlocks(ref, 1, { contentType: 'text/html; x' })).rejects.toThrow(
      BlobStoreError,
    );
    await expect(store.put(ref, Buffer.from('x'), { contentType: 'bad' })).rejects.toThrow(
      BlobStoreError,
    );
    expect(service.calls).toEqual([]);
  });
});

describe('AzureBlobStore: served files are write-once', () => {
  it('a write to bim-served carries "only if nothing is there", and a second one is refused', async () => {
    await store.put(served('v1/a.glb'), Buffer.from('first'), { contentType: GLB });
    expect(service.calls).toEqual(['uploadData bim-served/v1/a.glb once']);
    await expect(
      store.put(served('v1/a.glb'), Buffer.from('second'), { contentType: GLB }),
    ).rejects.toThrow(BlobExistsError);
    await expect(
      store.put(served('v1/a.glb'), Readable.from([Buffer.from('third')]), { contentType: GLB }),
    ).rejects.toThrow(BlobExistsError);
    expect(data(service, served('v1/a.glb'))).toBe('first');
  });

  it('a stream for a served blob that is there is refused before any byte is sent', async () => {
    await store.put(served('v1/a.glb'), Buffer.from('first'), { contentType: GLB });
    service.calls.length = 0;
    const source = Readable.from([Buffer.from('second')]);
    await expect(store.put(served('v1/a.glb'), source, { contentType: GLB })).rejects.toThrow(
      BlobExistsError,
    );
    expect(service.calls).toEqual(['getProperties bim-served/v1/a.glb']);
    // Nothing was read from the caller's stream.
    expect(source.readableDidRead).toBe(false);
  });

  it('a stream that loses the race is still refused by the condition on the upload', async () => {
    service.failNext = { call: 'uploadStream', error: restError(409, 'BlobAlreadyExists') };
    await expect(
      store.put(served('v1/a.glb'), Readable.from([Buffer.from('late')]), { contentType: GLB }),
    ).rejects.toThrow(BlobExistsError);
    expect(service.calls.map((call) => call.split(' ')[0])).toEqual([
      'getProperties',
      'uploadStream',
    ]);
    expect(service.calls[1]).toMatch(/ once$/);
  });

  it('a stream for the temporary container is not asked about first', async () => {
    await store.put(incoming('a.glb'), Readable.from([Buffer.from('x')]), { contentType: GLB });
    expect(service.calls.map((call) => call.split(' ')[0])).toEqual(['uploadStream']);
  });

  it('overwrite: true replaces on purpose', async () => {
    await store.put(served('v1/a.glb'), Buffer.from('first'), { contentType: GLB });
    service.calls.length = 0;
    await store.put(served('v1/a.glb'), Buffer.from('again'), {
      contentType: GLB,
      overwrite: true,
    });
    expect(service.calls).toEqual(['uploadData bim-served/v1/a.glb']);
    expect(data(service, served('v1/a.glb'))).toBe('again');
  });

  it('holds for a commit and for a copy too', async () => {
    await store.put(incoming('v1/a.glb'), Buffer.from('checked'), { contentType: GLB });
    await store.copy(incoming('v1/a.glb'), served('v1/a.glb'));
    expect(service.calls.at(-1)).toMatch(/^uploadStream bim-served\/v1\/a\.glb .* once$/);
    await expect(store.copy(incoming('v1/a.glb'), served('v1/a.glb'))).rejects.toThrow(
      BlobExistsError,
    );
    await store.copy(incoming('v1/a.glb'), served('v1/a.glb'), { overwrite: true });

    await store.stageBlock(served('v1/b.glb'), 0, Buffer.from('one'));
    await store.commitBlocks(served('v1/b.glb'), 1, { contentType: GLB });
    expect(service.calls.at(-1)).toBe('commitBlockList bim-served/v1/b.glb 1 once');
    await store.stageBlock(served('v1/b.glb'), 0, Buffer.from('two'));
    await expect(store.commitBlocks(served('v1/b.glb'), 1, { contentType: GLB })).rejects.toThrow(
      BlobExistsError,
    );
    expect(data(service, served('v1/b.glb'))).toBe('one');
    await store.commitBlocks(served('v1/b.glb'), 1, { contentType: GLB, overwrite: true });
    expect(data(service, served('v1/b.glb'))).toBe('two');
  });

  it('a failed condition on such a write (412) also means "already there"', async () => {
    service.failNext = { call: 'uploadData', error: restError(412, 'ConditionNotMet') };
    await expect(
      store.put(served('v1/a.glb'), Buffer.from('x'), { contentType: GLB }),
    ).rejects.toThrow(BlobExistsError);
  });

  it('the temporary container always replaces', async () => {
    await store.put(incoming('v1/a.glb'), Buffer.from('first'), { contentType: GLB });
    await store.put(incoming('v1/a.glb'), Buffer.from('second'), { contentType: GLB });
    expect(service.calls.every((call) => !call.endsWith(' once'))).toBe(true);
    expect(data(service, incoming('v1/a.glb'))).toBe('second');
  });
});

describe('AzureBlobStore: read and copy only what was checked (ETag)', () => {
  const ref = incoming('v1/shell.glb');

  it('reads with ifMatch when the blob is still the same', async () => {
    await store.put(ref, Buffer.from('checked'), { contentType: GLB });
    const etag = (await store.stat(ref))?.etag as string;
    service.calls.length = 0;
    const read = await store.read(ref, { ifMatch: etag, range: { start: 0, end: 2 } });
    expect(service.calls).toEqual(['download bim-incoming/v1/shell.glb 0 3 ifMatch']);
    expect(await text(read.stream)).toBe('che');
  });

  it('refuses with BlobChangedError when the blob was replaced since', async () => {
    await store.put(ref, Buffer.from('checked'), { contentType: GLB });
    const etag = (await store.stat(ref))?.etag as string;
    await store.put(ref, Buffer.from('swapped'), { contentType: GLB });
    await expect(store.read(ref, { ifMatch: etag })).rejects.toThrow(BlobChangedError);
    service.calls.length = 0;
    await expect(store.copy(ref, served('v1/shell.glb'), { sourceEtag: etag })).rejects.toThrow(
      BlobChangedError,
    );
    expect(service.calls).toEqual(['download bim-incoming/v1/shell.glb - - ifMatch']);
    expect(await store.exists(served('v1/shell.glb'))).toBe(false);
  });

  it('copies with sourceEtag when the source is still the one that was checked', async () => {
    await store.put(ref, Buffer.from('checked'), { contentType: GLB });
    const etag = (await store.stat(ref))?.etag as string;
    await store.copy(ref, served('v1/shell.glb'), { sourceEtag: etag });
    expect(data(service, served('v1/shell.glb'))).toBe('checked');
    expect(service.containers.get('bim-served')?.get('v1/shell.glb')?.contentType).toBe(GLB);
  });

  it('refuses an expected ETag that is not a quoted tag, before any call', async () => {
    await store.put(ref, Buffer.from('x'), { contentType: GLB });
    service.calls.length = 0;
    for (const ifMatch of ['abc', '', '*', '"a"\r\nx-ms-x: 1', `"${'e'.repeat(300)}"`]) {
      await expect(store.read(ref, { ifMatch })).rejects.toThrow(BlobStoreError);
      await expect(store.copy(ref, served('x.glb'), { sourceEtag: ifMatch })).rejects.toThrow(
        BlobStoreError,
      );
    }
    expect(service.calls).toEqual([]);
  });
});

describe('AzureBlobStore: copy and delete', () => {
  it('copies from incoming to served through a stream, with the content type', async () => {
    await store.put(incoming('v1/shell.glb'), Buffer.from('model bytes'), { contentType: GLB });
    service.calls.length = 0;
    await store.copy(incoming('v1/shell.glb'), served('v1/shell.glb'));
    expect(service.calls.map((call) => call.split(' ')[0])).toEqual([
      'download',
      'getProperties',
      'uploadStream',
    ]);
    expect(service.containers.get('bim-served')?.get('v1/shell.glb')).toMatchObject({
      data: Buffer.from('model bytes'),
      contentType: GLB,
    });
    await expect(store.copy(incoming('none.glb'), served('x.glb'))).rejects.toThrow(
      BlobNotFoundError,
    );
  });

  it('deletes in the temporary container only', async () => {
    await store.put(incoming(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
    await store.put(served(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
    service.calls.length = 0;
    await expect(store.delete(served(`${VERSION}/a.glb`))).rejects.toThrow(BlobDeleteRefusedError);
    await expect(store.deletePrefix('bim-served', VERSION)).rejects.toThrow(BlobDeleteRefusedError);
    expect(service.calls).toEqual([]);
    expect(await store.delete(incoming(`${VERSION}/a.glb`))).toBe(true);
    expect(await store.delete(incoming(`${VERSION}/a.glb`))).toBe(false);
    expect(service.containers.get('bim-served')?.has(`${VERSION}/a.glb`)).toBe(true);
  });

  it('purges a folder: the prefix ends with a slash, and a wrong listing cannot widen it', async () => {
    const other = 'projects/p1/models/m1';
    for (const path of [
      `${VERSION}/a.glb`,
      `${VERSION}/levels/b.glb`,
      `${other}/v10/keep.glb`,
      `${other}/v1.glb`,
    ]) {
      await store.put(incoming(path), Buffer.from('x'), { contentType: GLB });
    }
    service.calls.length = 0;
    service.listTooMuch = true;
    expect(await store.deletePrefix('bim-incoming', VERSION)).toBe(2);
    expect(service.calls[0]).toBe(`listBlobsFlat bim-incoming ${VERSION}/`);
    expect([...(service.containers.get('bim-incoming')?.keys() ?? [])].sort()).toEqual([
      `${other}/v1.glb`,
      `${other}/v10/keep.glb`,
    ]);
  });

  it('refuses a purge of a folder shallower than one model version, before any call', async () => {
    for (const prefix of [
      'projects',
      'projects/p1',
      'projects/p1/models',
      'projects/p1/models/m1',
    ]) {
      await expect(store.deletePrefix('bim-incoming', prefix), prefix).rejects.toThrow(
        BlobDeleteRefusedError,
      );
    }
    expect(service.calls).toEqual([]);
  });

  it('stops a purge when the listing gives a name that is not a Nexus path', async () => {
    await store.put(incoming(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
    service.listExtra = [`${VERSION}/../../../../../other/x.glb`];
    await expect(store.deletePrefix('bim-incoming', VERSION)).rejects.toThrow(BlobPathError);
    expect(service.calls.filter((call) => call.includes('other'))).toEqual([]);
  });
});

describe('AzureBlobStore: refusals and errors', () => {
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

  it('keeps only the error code, the error class and the status of a service error', async () => {
    service.failNext = {
      call: 'uploadData',
      error: restError(403, 'AuthorizationPermissionMismatch'),
    };
    const error = (await caught(
      store.put(incoming('a.glb'), Buffer.from('x'), { contentType: GLB }),
    )) as Error & { cause?: unknown; request?: unknown };
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe(
      'Azure Blob error: AuthorizationPermissionMismatch (RestError, HTTP 403).',
    );
    expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toMatch(
      /SASTOKEN|TOKEN|secret-path|windows\.net/,
    );
    expect(error.cause).toBeUndefined();
    expect(error.request).toBeUndefined();
  });

  it('reads the code of an answer with no body (HEAD) from details.errorCode', async () => {
    // stat on a missing blob: the SDK's HEAD error has no `code`.
    expect(await store.stat(incoming('none.glb'))).toBeNull();
    service.failNext = {
      call: 'getProperties',
      error: headError(403, 'AuthorizationPermissionMismatch'),
    };
    await expect(store.stat(incoming('a.glb'))).rejects.toThrow(
      'Azure Blob error: AuthorizationPermissionMismatch (RestError, HTTP 403).',
    );
    service.failNext = { call: 'getProperties', error: headError(412, 'ConditionNotMet') };
    await expect(store.stat(incoming('a.glb'))).rejects.toThrow(BlobChangedError);
  });

  it('does not call a missing container "blob not found", for GET and for HEAD', async () => {
    service.containers.delete('bim-served');
    const stat = await caught(store.stat(served('a.glb')));
    expect(stat.message).toBe('Azure Blob error: ContainerNotFound (RestError, HTTP 404).');
    expect(stat).not.toBeInstanceOf(BlobNotFoundError);
    const read = await caught(store.read(served('a.glb')));
    expect(read.message).toBe('Azure Blob error: ContainerNotFound (RestError, HTTP 404).');
  });

  it('names the error class, so a sign-in failure can be told from a storage one', async () => {
    const signIn = Object.assign(new Error('token for https://x/ secret=abc'), {
      name: 'CredentialUnavailableError',
    });
    service.failNext = { call: 'getProperties', error: signIn };
    await expect(store.stat(incoming('a.glb'))).rejects.toThrow(
      'Azure Blob error: unknown (CredentialUnavailableError).',
    );
    for (const name of ['two words', 'x\ny', '', 42, 'n'.repeat(65)]) {
      service.failNext = {
        call: 'getProperties',
        error: Object.assign(new Error('x'), { name, code: 'bad code!' }),
      };
      await expect(store.stat(incoming('a.glb'))).rejects.toThrow(
        'Azure Blob error: unknown (Error).',
      );
    }
    service.failNext = { call: 'getProperties', error: null as unknown as Error };
    await expect(store.stat(incoming('a.glb'))).rejects.toThrow(BlobStoreError);
  });

  it('an error in the middle of a read stream is cut down too', async () => {
    await store.put(incoming('a.glb'), Buffer.from('0123456789'), { contentType: GLB });
    for (const range of [undefined, { start: 2, end: 8 }]) {
      service.breakNextBody = restError(500, 'InternalError');
      const read = await store.read(incoming('a.glb'), range ? { range } : {});
      const error = await caught(text(read.stream));
      expect(error).toBeInstanceOf(BlobStoreError);
      expect(error.message).toBe('Azure Blob error: InternalError (RestError, HTTP 500).');
      expect(JSON.stringify({ ...error, stack: error.stack })).not.toMatch(/SASTOKEN|windows\.net/);
    }
  });

  it('passes the abort signal to every call, and an abort comes back as it is', async () => {
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;
    const ref = incoming(`${VERSION}/a.glb`);
    const options = { contentType: GLB, signal };
    for (const attempt of [
      store.put(ref, Buffer.from('x'), options),
      store.put(ref, Readable.from([Buffer.from('x')]), options),
      store.stageBlock(ref, 0, Buffer.from('x'), { signal }),
      store.commitBlocks(ref, 1, options),
      store.stat(ref, { signal }),
      store.exists(ref, { signal }),
      store.read(ref, { signal }),
      store.read(ref, { signal, range: { start: 1 } }),
      store.copy(ref, served('x.glb'), { signal }),
      store.delete(ref, { signal }),
      store.deletePrefix('bim-incoming', VERSION, { signal }),
    ]) {
      const error = await caught(attempt);
      expect(error.name).toBe('AbortError');
      expect(error).not.toBeInstanceOf(BlobStoreError);
    }
    expect(service.containers.get('bim-incoming')?.size).toBe(0);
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

describe("AzureBlobStore: a write from the caller's stream", () => {
  /** Gives one chunk, then waits for ever: a large upload in the middle. */
  const endless = (): Readable => {
    let sent = false;
    return new Readable({
      read() {
        if (sent) return;
        sent = true;
        this.push(Buffer.from('half'));
      },
    });
  };

  it('fails with the very error of the stream, and keeps nothing', async () => {
    const boom = new Error('source broke');
    const failing = Readable.from(
      (async function* () {
        yield Buffer.from('half');
        throw boom;
      })(),
    );
    const error = await caught(store.put(incoming('a.glb'), failing, { contentType: GLB }));
    expect(error).toBe(boom);
    expect(await store.exists(incoming('a.glb'))).toBe(false);
  });

  it('an abort in the middle stops the write, destroys the stream and keeps nothing', async () => {
    const controller = new AbortController();
    const source = endless();
    const attempt = caught(
      store.put(incoming('a.glb'), source, { contentType: GLB, signal: controller.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(source.destroyed).toBe(false);
    controller.abort();
    const error = await attempt;
    expect(error.name).toBe('AbortError');
    expect(error).not.toBeInstanceOf(BlobStoreError);
    expect(source.destroyed).toBe(true);
    expect(await store.exists(incoming('a.glb'))).toBe(false);
  });

  it('an abort after the write is done does nothing to the stream of the next call', async () => {
    const controller = new AbortController();
    const options = { contentType: GLB, signal: controller.signal };
    await store.put(incoming('a.glb'), Readable.from([Buffer.from('done')]), options);
    const later = endless();
    const attempt = caught(store.put(incoming('b.glb'), later, { contentType: GLB }));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second call has no signal: the abort of the first one must not reach it.
    expect(later.destroyed).toBe(false);
    later.destroy(new Error('stop the test'));
    expect((await attempt).message).toBe('stop the test');
  });

  it('an abort in the middle of a copy stops it, destroys the download and keeps nothing', async () => {
    await store.put(incoming('big.glb'), Buffer.from('0123456789'), { contentType: GLB });
    // The download gives one byte and then waits: the copy is in the middle for as long as we like.
    service.holdNextBody = true;
    const controller = new AbortController();
    const attempt = caught(
      store.copy(incoming('big.glb'), served('big.glb'), { signal: controller.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const body = service.lastBody as Readable;
    expect(body.destroyed).toBe(false);
    controller.abort();
    const error = await attempt;
    expect(error.name).toBe('AbortError');
    expect(error).not.toBeInstanceOf(BlobStoreError);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(body.destroyed).toBe(true);
    expect(await store.exists(served('big.glb'))).toBe(false);
  });

  it('a stream that fails while the store is still asking storage fails the write, with a listener there', async () => {
    const boom = new Error('failed early');
    const body = endless();
    service.delayNext = { call: 'getProperties', ms: 30 };
    const attempt = caught(store.put(served('v1/early.glb'), body, { contentType: GLB }));
    body.destroy(boom);
    expect(await attempt).toBe(boom);
    expect(await store.exists(served('v1/early.glb'))).toBe(false);
  });

  it('a stream that closes with no error during that time, or before the call, is refused', async () => {
    const closing = endless();
    service.delayNext = { call: 'getProperties', ms: 30 };
    const attempt = caught(store.put(served('v1/early.glb'), closing, { contentType: GLB }));
    closing.destroy();
    const error = await attempt;
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe('The source stream closed before its end.');

    const gone = endless();
    gone.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const late = await caught(store.put(served('v1/early.glb'), gone, { contentType: GLB }));
    expect(late).toBeInstanceOf(BlobStoreError);
    expect(late.message).toBe('The source stream closed before its end.');
    expect(await store.exists(served('v1/early.glb'))).toBe(false);
  });

  it('a stream that closes in the middle with no error and no end cannot make the write wait for ever', async () => {
    const body = endless();
    service.hangNextUpload = true;
    const attempt = caught(store.put(incoming('a.glb'), body, { contentType: GLB }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    body.destroy();
    const error = await attempt;
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe('The source stream closed before its end.');
    expect(await store.exists(incoming('a.glb'))).toBe(false);
  });
});
