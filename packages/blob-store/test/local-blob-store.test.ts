import type * as NodeCrypto from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BlobBlockError,
  BlobChangedError,
  BlobDeleteRefusedError,
  BlobExistsError,
  BlobNotFoundError,
  BlobPathError,
  BlobRangeError,
  type BlobRef,
  BlobStoreError,
  LOCAL_BLOB_STORE_ENVS,
  LocalBlobStore,
  LocalBlobStoreRefusedError,
} from '../src/index.js';

/** When set, the next temp file of the store gets this name instead of a random one. */
const uuid = vi.hoisted(() => ({ next: null as string | null }));
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof NodeCrypto>();
  return {
    ...real,
    randomUUID: () => {
      const forced = uuid.next;
      uuid.next = null;
      return forced ?? real.randomUUID();
    },
  };
});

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

let base: string;
let root: string;
let store: LocalBlobStore;
let run = 0;
const content = async (ref: BlobRef): Promise<string> => text((await store.read(ref)).stream);

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'nexus-blob-test-'));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(() => {
  run += 1;
  root = join(base, `store-${run}`);
  store = new LocalBlobStore({ rootDir: root, appEnv: 'local' });
});

describe('LocalBlobStore: where it may run', () => {
  it('runs only when APP_ENV is local, by name', () => {
    expect([...LOCAL_BLOB_STORE_ENVS]).toEqual(['local']);
    for (const appEnv of [
      'dev',
      'prod',
      'demo',
      'test',
      'production',
      'development',
      'LOCAL',
      '',
      'local ',
    ]) {
      expect(() => new LocalBlobStore({ rootDir: root, appEnv }), appEnv).toThrow(
        LocalBlobStoreRefusedError,
      );
    }
  });

  it('does not look at NODE_ENV', () => {
    const before = process.env['NODE_ENV'];
    try {
      process.env['NODE_ENV'] = 'development';
      expect(() => new LocalBlobStore({ rootDir: root, appEnv: 'prod' })).toThrow(
        LocalBlobStoreRefusedError,
      );
      process.env['NODE_ENV'] = 'production';
      expect(new LocalBlobStore({ rootDir: root, appEnv: 'local' })).toBeInstanceOf(LocalBlobStore);
    } finally {
      if (before === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = before;
    }
  });

  it('needs an absolute folder that is not a drive root, and creates nothing until a write', async () => {
    for (const rootDir of [
      'relative/folder',
      '',
      '.',
      process.platform === 'win32' ? 'C:\\' : '/',
    ]) {
      expect(() => new LocalBlobStore({ rootDir, appEnv: 'local' })).toThrow(
        LocalBlobStoreRefusedError,
      );
    }
    expect(await store.exists(served('a.glb'))).toBe(false);
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('LocalBlobStore: write, read, exists', () => {
  it('writes a buffer and reads it back with its size and content type', async () => {
    await store.put(served('m/shell.glb'), Buffer.from('hello world'), { contentType: GLB });
    expect(await store.exists(served('m/shell.glb'))).toBe(true);
    expect(await store.exists(incoming('m/shell.glb'))).toBe(false);
    const info = await store.stat(served('m/shell.glb'));
    expect(info).toMatchObject({ sizeBytes: 11, contentType: GLB });
    expect(info?.etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
    expect(info?.lastModified).toBeInstanceOf(Date);
    const read = await store.read(served('m/shell.glb'));
    expect(read.range).toEqual({ start: 0, end: 10, length: 11 });
    expect(await text(read.stream)).toBe('hello world');
    expect(await readFile(join(root, 'bim-served', 'm', 'shell.glb'), 'utf8')).toBe('hello world');
  });

  it('writes a stream, replaces a temporary blob, and leaves no temp file', async () => {
    await store.put(incoming('a.glb'), Readable.from([Buffer.from('one '), Buffer.from('two')]), {
      contentType: GLB,
    });
    expect(await content(incoming('a.glb'))).toBe('one two');
    await store.put(incoming('a.glb'), Buffer.from('new'), { contentType: 'application/pdf' });
    const read = await store.read(incoming('a.glb'));
    expect(read.contentType).toBe('application/pdf');
    expect(await text(read.stream)).toBe('new');
    expect(await readdir(join(root, '.tmp'))).toEqual([]);
  });

  it('keeps nothing of a stream that fails half way', async () => {
    const failing = Readable.from(
      (async function* () {
        yield Buffer.from('half');
        throw new Error('source broke');
      })(),
    );
    await expect(store.put(served('a.glb'), failing, { contentType: GLB })).rejects.toThrow(
      'source broke',
    );
    expect(await store.exists(served('a.glb'))).toBe(false);
    expect(await readdir(join(root, '.tmp'))).toEqual([]);
  });

  it('stores an empty blob', async () => {
    await store.put(served('empty.glb'), Buffer.alloc(0), { contentType: GLB });
    const read = await store.read(served('empty.glb'));
    expect(read.sizeBytes).toBe(0);
    expect(read.range.length).toBe(0);
    expect(await text(read.stream)).toBe('');
  });

  it('answers null, false and BlobNotFoundError for a blob that is not there', async () => {
    expect(await store.stat(served('none.glb'))).toBeNull();
    expect(await store.exists(served('none.glb'))).toBe(false);
    await expect(store.read(served('none.glb'))).rejects.toThrow(BlobNotFoundError);
    await store.put(served('dir/file.glb'), Buffer.from('x'), { contentType: GLB });
    // A folder is not a blob.
    expect(await store.exists(served('dir'))).toBe(false);
  });

  it('refuses a content type that is not a plain type/subtype', async () => {
    for (const contentType of [
      '',
      'text',
      'text/html; charset=utf-8',
      'Text/Html',
      'a/b\r\nx: y',
    ]) {
      await expect(store.put(served('a.glb'), Buffer.from('x'), { contentType })).rejects.toThrow(
        BlobStoreError,
      );
    }
    expect(await store.exists(served('a.glb'))).toBe(false);
  });

  it('stops before writing when the call is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const signal = controller.signal;
    const ref = incoming(`${VERSION}/a.glb`);
    for (const attempt of [
      store.put(ref, Buffer.from('x'), { contentType: GLB, signal }),
      store.stageBlock(ref, 0, Buffer.from('x'), { signal }),
      store.commitBlocks(ref, 1, { contentType: GLB, signal }),
      store.stat(ref, { signal }),
      store.read(ref, { signal }),
      store.copy(ref, served('x.glb'), { signal }),
      store.delete(ref, { signal }),
      store.deletePrefix('bim-incoming', VERSION, { signal }),
    ]) {
      expect((await caught(attempt)).name).toBe('AbortError');
    }
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('LocalBlobStore: byte ranges', () => {
  const ref = served('r.glb');
  beforeEach(async () => {
    await store.put(ref, Buffer.from('0123456789'), { contentType: GLB });
  });
  const part = async (range: { start: number; end?: number }): Promise<string> =>
    text((await store.read(ref, { range })).stream);

  it('reads a range, an open range, and cuts an end past the blob', async () => {
    const middle = await store.read(ref, { range: { start: 2, end: 5 } });
    expect(middle.range).toEqual({ start: 2, end: 5, length: 4 });
    expect(middle.sizeBytes).toBe(10);
    expect(await text(middle.stream)).toBe('2345');
    expect(await part({ start: 7 })).toBe('789');
    const cut = await store.read(ref, { range: { start: 8, end: 500 } });
    expect(cut.range).toEqual({ start: 8, end: 9, length: 2 });
    expect(await text(cut.stream)).toBe('89');
    expect(await part({ start: 0, end: 0 })).toBe('0');
  });

  it('reads from 0 with no end, from 0 to the last byte, and the last byte alone', async () => {
    const all = await store.read(ref, { range: { start: 0 } });
    expect(all).toMatchObject({ sizeBytes: 10, range: { start: 0, end: 9, length: 10 } });
    expect(await text(all.stream)).toBe('0123456789');
    expect(await part({ start: 0, end: 9 })).toBe('0123456789');
    const last = await store.read(ref, { range: { start: 9 } });
    expect(last.range).toEqual({ start: 9, end: 9, length: 1 });
    expect(await text(last.stream)).toBe('9');
  });

  it('refuses a range outside the blob or out of order, with the size of the blob', async () => {
    for (const range of [
      { start: 10 },
      { start: 11, end: 12 },
      { start: 5, end: 4 },
      { start: -1 },
      { start: 1.5 },
      { start: 0, end: 2.5 },
      { start: 0, end: Number.NaN },
    ]) {
      const error = await caught(store.read(ref, { range }));
      expect(error, JSON.stringify(range)).toBeInstanceOf(BlobRangeError);
      expect((error as BlobRangeError).sizeBytes).toBe(10);
    }
  });

  it('a ranged read of a zero-byte blob is refused with size 0, whatever the range', async () => {
    await store.put(served('empty.glb'), Buffer.alloc(0), { contentType: GLB });
    for (const range of [{ start: 0 }, { start: 0, end: 0 }, { start: 0, end: 99 }, { start: 3 }]) {
      const error = await caught(store.read(served('empty.glb'), { range }));
      expect(error).toBeInstanceOf(BlobRangeError);
      expect((error as BlobRangeError).sizeBytes).toBe(0);
    }
  });
});

describe('LocalBlobStore: block upload', () => {
  it('builds a blob from blocks staged in any order, and a block can be sent again', async () => {
    const ref = incoming('up/shell.glb');
    await store.stageBlock(ref, 2, Buffer.from('CC'));
    await store.stageBlock(ref, 0, Buffer.from('xx'));
    await store.stageBlock(ref, 1, Buffer.from('BB'));
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    expect(await store.exists(ref)).toBe(false);
    await store.commitBlocks(ref, 3, { contentType: GLB });
    const read = await store.read(ref);
    expect(read.contentType).toBe(GLB);
    expect(await text(read.stream)).toBe('AABBCC');
  });

  it('refuses a commit with a missing block and writes nothing', async () => {
    const ref = incoming('up/a.glb');
    await expect(store.commitBlocks(ref, 1, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await store.stageBlock(ref, 2, Buffer.from('CC'));
    await expect(store.commitBlocks(ref, 3, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(await store.exists(ref)).toBe(false);
  });

  it('a commit over an existing blob needs every block staged again', async () => {
    const ref = incoming('up/a.glb');
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await store.stageBlock(ref, 1, Buffer.from('BB'));
    await store.commitBlocks(ref, 2, { contentType: GLB });
    // Nothing staged again.
    await expect(store.commitBlocks(ref, 2, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    // Only one block staged again: no mix of new and old. The blob is unchanged.
    await store.stageBlock(ref, 0, Buffer.from('XX'));
    await expect(store.commitBlocks(ref, 2, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(await content(ref)).toBe('AABB');
    // Every block staged again: the blob is replaced.
    await store.stageBlock(ref, 1, Buffer.from('YY'));
    await store.commitBlocks(ref, 2, { contentType: GLB });
    expect(await content(ref)).toBe('XXYY');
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
    expect(await content(ref)).toBe('AAABB');
  });

  it('refuses a bad block number, an empty block and a bad block count', async () => {
    const ref = incoming('up/a.glb');
    for (const blockNo of [-1, 50_000, 1.5, Number.NaN]) {
      await expect(store.stageBlock(ref, blockNo, Buffer.from('x'))).rejects.toThrow(
        BlobBlockError,
      );
    }
    await expect(store.stageBlock(ref, 0, Buffer.alloc(0))).rejects.toThrow(BlobBlockError);
    await expect(store.stageBlock(ref, 0, 'text' as unknown as Buffer)).rejects.toThrow(
      BlobBlockError,
    );
    for (const count of [0, -1, 50_001, 2.5]) {
      await expect(store.commitBlocks(ref, count, { contentType: GLB })).rejects.toThrow(
        BlobBlockError,
      );
    }
  });

  it('keeps the blocks of two blobs apart, also when one path is below the other', async () => {
    await store.stageBlock(incoming('up/a'), 0, Buffer.from('outer'));
    await store.stageBlock(incoming('up/a2/000000'), 0, Buffer.from('inner'));
    await store.commitBlocks(incoming('up/a2/000000'), 1, { contentType: GLB });
    await store.commitBlocks(incoming('up/a'), 1, { contentType: GLB });
    expect(await content(incoming('up/a'))).toBe('outer');
    expect(await content(incoming('up/a2/000000'))).toBe('inner');
  });
});

describe('LocalBlobStore: served files are write-once', () => {
  it('refuses a second write to bim-served and keeps the first', async () => {
    await store.put(served('v1/a.glb'), Buffer.from('first'), { contentType: GLB });
    await expect(
      store.put(served('v1/a.glb'), Buffer.from('second'), { contentType: GLB }),
    ).rejects.toThrow(BlobExistsError);
    await expect(
      store.put(served('v1/a.glb'), Readable.from([Buffer.from('third')]), { contentType: GLB }),
    ).rejects.toThrow(BlobExistsError);
    expect(await content(served('v1/a.glb'))).toBe('first');
    expect(await readdir(join(root, '.tmp'))).toEqual([]);
  });

  it('two writers at once: exactly one wins', async () => {
    const results = await Promise.allSettled(
      ['one', 'two', 'three', 'four'].map((value) =>
        store.put(served('v1/race.glb'), Buffer.from(value), { contentType: GLB }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(BlobExistsError);
    }
  });

  it('overwrite: true replaces on purpose', async () => {
    await store.put(served('v1/a.glb'), Buffer.from('first'), { contentType: GLB });
    await store.put(served('v1/a.glb'), Buffer.from('again'), {
      contentType: GLB,
      overwrite: true,
    });
    expect(await content(served('v1/a.glb'))).toBe('again');
  });

  it('holds for a commit and for a copy too', async () => {
    await store.put(incoming('v1/a.glb'), Buffer.from('checked'), { contentType: GLB });
    await store.copy(incoming('v1/a.glb'), served('v1/a.glb'));
    await store.put(incoming('v1/a.glb'), Buffer.from('other'), { contentType: GLB });
    await expect(store.copy(incoming('v1/a.glb'), served('v1/a.glb'))).rejects.toThrow(
      BlobExistsError,
    );
    expect(await content(served('v1/a.glb'))).toBe('checked');
    await store.copy(incoming('v1/a.glb'), served('v1/a.glb'), { overwrite: true });
    expect(await content(served('v1/a.glb'))).toBe('other');

    await store.stageBlock(served('v1/b.glb'), 0, Buffer.from('one'));
    await store.commitBlocks(served('v1/b.glb'), 1, { contentType: GLB });
    await store.stageBlock(served('v1/b.glb'), 0, Buffer.from('two'));
    await expect(store.commitBlocks(served('v1/b.glb'), 1, { contentType: GLB })).rejects.toThrow(
      BlobExistsError,
    );
    expect(await content(served('v1/b.glb'))).toBe('one');
    // The staged block is still there, so the caller can decide to replace.
    await store.commitBlocks(served('v1/b.glb'), 1, { contentType: GLB, overwrite: true });
    expect(await content(served('v1/b.glb'))).toBe('two');
  });
});

describe('LocalBlobStore: read and copy only what was checked (ETag)', () => {
  const ref = incoming('v1/shell.glb');

  it('reads with ifMatch when the blob is still the same', async () => {
    await store.put(ref, Buffer.from('checked'), { contentType: GLB });
    const etag = (await store.stat(ref))?.etag as string;
    const read = await store.read(ref, { ifMatch: etag, range: { start: 0, end: 2 } });
    expect(await text(read.stream)).toBe('che');
  });

  it('refuses with BlobChangedError when the blob was replaced since', async () => {
    await store.put(ref, Buffer.from('checked'), { contentType: GLB });
    const etag = (await store.stat(ref))?.etag as string;
    await store.put(ref, Buffer.from('swapped for a longer one'), { contentType: GLB });
    await expect(store.read(ref, { ifMatch: etag })).rejects.toThrow(BlobChangedError);
    await expect(store.copy(ref, served('v1/shell.glb'), { sourceEtag: etag })).rejects.toThrow(
      BlobChangedError,
    );
    expect(await store.exists(served('v1/shell.glb'))).toBe(false);
  });

  it('copies with sourceEtag when the source is still the one that was checked', async () => {
    await store.put(ref, Buffer.from('checked'), { contentType: GLB });
    const etag = (await store.stat(ref))?.etag as string;
    await store.copy(ref, served('v1/shell.glb'), { sourceEtag: etag });
    const read = await store.read(served('v1/shell.glb'));
    expect(read.contentType).toBe(GLB);
    expect(await text(read.stream)).toBe('checked');
  });

  it('refuses an expected ETag that is not a quoted tag', async () => {
    await store.put(ref, Buffer.from('x'), { contentType: GLB });
    for (const ifMatch of ['abc', '', '*', '"a"\r\nx: 1']) {
      await expect(store.read(ref, { ifMatch })).rejects.toThrow(BlobStoreError);
      await expect(store.copy(ref, served('x.glb'), { sourceEtag: ifMatch })).rejects.toThrow(
        BlobStoreError,
      );
    }
    expect(await store.exists(served('x.glb'))).toBe(false);
  });
});

describe('LocalBlobStore: copy and delete', () => {
  it('copies from incoming to served with the content type', async () => {
    await store.put(incoming('v1/shell.glb'), Buffer.from('model bytes'), { contentType: GLB });
    await store.copy(incoming('v1/shell.glb'), served('v1/shell.glb'));
    const read = await store.read(served('v1/shell.glb'));
    expect(read.contentType).toBe(GLB);
    expect(await text(read.stream)).toBe('model bytes');
    await expect(store.copy(incoming('none.glb'), served('x.glb'))).rejects.toThrow(
      BlobNotFoundError,
    );
  });

  it('deletes a blob of the temporary container only', async () => {
    await store.put(incoming(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
    await store.put(served(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
    expect(await store.delete(incoming(`${VERSION}/a.glb`))).toBe(true);
    expect(await store.delete(incoming(`${VERSION}/a.glb`))).toBe(false);
    expect(await store.exists(incoming(`${VERSION}/a.glb`))).toBe(false);
    await expect(store.delete(served(`${VERSION}/a.glb`))).rejects.toThrow(BlobDeleteRefusedError);
    await expect(store.deletePrefix('bim-served', VERSION)).rejects.toThrow(BlobDeleteRefusedError);
    expect(await store.exists(served(`${VERSION}/a.glb`))).toBe(true);
  });

  it('deleting a path that is a folder deletes nothing below it', async () => {
    await store.put(incoming('v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    await store.stageBlock(incoming('v1/b.glb'), 0, Buffer.from('y'));
    expect(await store.delete(incoming('v1'))).toBe(false);
    expect(await store.exists(incoming('v1/a.glb'))).toBe(true);
    await store.commitBlocks(incoming('v1/b.glb'), 1, { contentType: GLB });
  });

  it('purges a folder with its staged blocks and nothing beside it', async () => {
    const other = 'projects/p1/models/m1';
    await store.put(incoming(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
    await store.put(incoming(`${VERSION}/levels/b.glb`), Buffer.from('x'), { contentType: GLB });
    await store.stageBlock(incoming(`${VERSION}/half.glb`), 0, Buffer.from('x'));
    await store.put(incoming(`${other}/v10/keep.glb`), Buffer.from('x'), { contentType: GLB });
    await store.put(incoming(`${other}/v1.glb`), Buffer.from('x'), { contentType: GLB });
    expect(await store.deletePrefix('bim-incoming', VERSION)).toBe(2);
    expect(await store.exists(incoming(`${VERSION}/a.glb`))).toBe(false);
    expect(await store.exists(incoming(`${VERSION}/levels/b.glb`))).toBe(false);
    expect(await store.exists(incoming(`${other}/v10/keep.glb`))).toBe(true);
    expect(await store.exists(incoming(`${other}/v1.glb`))).toBe(true);
    await expect(
      store.commitBlocks(incoming(`${VERSION}/half.glb`), 1, { contentType: GLB }),
    ).rejects.toThrow(BlobBlockError);
    expect(await store.deletePrefix('bim-incoming', VERSION)).toBe(0);
    expect(await store.deletePrefix('bim-incoming', 'never/there/at/all/v1')).toBe(0);
  });

  it('refuses a purge of a folder shallower than one model version', async () => {
    await store.put(incoming(`${VERSION}/a.glb`), Buffer.from('x'), { contentType: GLB });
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
    expect(await store.exists(incoming(`${VERSION}/a.glb`))).toBe(true);
  });
});

describe('LocalBlobStore: path refusals', () => {
  const bad = [
    '../outside.glb',
    'a/../../outside.glb',
    '/abs.glb',
    'C:\\x.glb',
    'a\\b.glb',
    'a//b',
    '',
    'nul',
  ];

  it('refuses a bad path on every operation, before it touches the disk', async () => {
    for (const path of bad) {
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
    await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a container that is not one of ours', async () => {
    for (const container of ['..', '.meta', '.staging', 'other', '']) {
      const ref = { container, path: 'a.glb' } as unknown as BlobRef;
      await expect(store.put(ref, Buffer.from('x'), { contentType: GLB })).rejects.toThrow(
        BlobPathError,
      );
      await expect(store.read(ref)).rejects.toThrow(BlobPathError);
      await expect(store.deletePrefix(container as 'bim-incoming', VERSION)).rejects.toThrow(
        BlobPathError,
      );
    }
  });

  it('writes nothing outside its folder', async () => {
    await store.put(incoming('a.glb'), Buffer.from('x'), { contentType: GLB });
    await expect(
      store.put(incoming('../../escape.glb'), Buffer.from('x'), { contentType: GLB }),
    ).rejects.toThrow(BlobPathError);
    expect((await readdir(base)).filter((name) => name.includes('escape'))).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(['.meta', '.tmp', 'bim-incoming']);
  });
});

describe('LocalBlobStore: a link that leads out of the store', () => {
  let outside: string;
  /** Everything below `outside`, as sorted relative paths: the proof that nothing there was touched. */
  async function listing(dir: string, prefix = ''): Promise<string[]> {
    const names: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        names.push(...(await listing(join(dir, entry.name), `${prefix}${entry.name}/`)));
      } else names.push(prefix + entry.name);
    }
    return names.sort();
  }
  /** A junction (Windows) or symlink at `<root>/<...at>` to the outside folder. False: this machine cannot. */
  async function plant(...at: string[]): Promise<boolean> {
    const place = join(root, ...at);
    await mkdir(join(place, '..'), { recursive: true });
    try {
      await symlink(outside, place, 'junction');
      return true;
    } catch {
      return false;
    }
  }
  const BEFORE = ['a/b/c/d/x.txt', 'a/b/c/d/~000000', 'secret.txt', 'up.glb/~000000'];

  beforeEach(async () => {
    outside = join(base, `outside-${run}`);
    await mkdir(join(outside, 'a', 'b', 'c', 'd'), { recursive: true });
    await mkdir(join(outside, 'up.glb'), { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'outside the store');
    await writeFile(join(outside, 'a', 'b', 'c', 'd', 'x.txt'), 'outside the store');
    // Files with the names of staged blocks: a commit or a purge through a link would read or remove them.
    await writeFile(join(outside, 'a', 'b', 'c', 'd', '~000000'), 'outside block');
    await writeFile(join(outside, 'up.glb', '~000000'), 'outside block');
  });

  it('in the blob folder: no read, write, delete or purge goes through it', async (context) => {
    if (!(await plant('bim-incoming', 'link')) || !(await plant('bim-served', 'link'))) {
      context.skip();
      return;
    }
    const options = { contentType: GLB };
    await expect(store.read(served('link/secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(store.exists(served('link/secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(store.put(served('link/new.glb'), Buffer.from('x'), options)).rejects.toThrow(
      BlobPathError,
    );
    await expect(store.put(served('link/deep/new.glb'), Buffer.from('x'), options)).rejects.toThrow(
      BlobPathError,
    );
    await expect(store.copy(served('link/secret.txt'), incoming('got.glb'))).rejects.toThrow(
      BlobPathError,
    );
    await expect(store.delete(incoming('link/secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(store.delete(incoming('link'))).rejects.toThrow(BlobPathError);
    await expect(store.deletePrefix('bim-incoming', 'link/a/b/c/d')).rejects.toThrow(BlobPathError);
    expect(await listing(outside)).toEqual(BEFORE);
  });

  it('in the staging folder: no stage, commit, delete or purge goes through it', async (context) => {
    if (!(await plant('.staging', 'bim-incoming', 'link'))) {
      context.skip();
      return;
    }
    const options = { contentType: GLB };
    await expect(store.stageBlock(incoming('link/up.glb'), 0, Buffer.from('x'))).rejects.toThrow(
      BlobPathError,
    );
    await expect(store.stageBlock(incoming('link/new.glb'), 0, Buffer.from('x'))).rejects.toThrow(
      BlobPathError,
    );
    await expect(store.commitBlocks(incoming('link/up.glb'), 1, options)).rejects.toThrow(
      BlobPathError,
    );
    await expect(store.delete(incoming('link/up.glb'))).rejects.toThrow(BlobPathError);
    await expect(store.deletePrefix('bim-incoming', 'link/a/b/c/d')).rejects.toThrow(BlobPathError);
    expect(await store.exists(incoming('link/up.glb'))).toBe(false);
    expect(await listing(outside)).toEqual(BEFORE);
  });

  it('in the side-file folder: no write, delete or purge goes through it', async (context) => {
    if (!(await plant('.meta', 'bim-incoming', 'link'))) {
      context.skip();
      return;
    }
    await expect(
      store.put(incoming('link/new.glb'), Buffer.from('x'), { contentType: GLB }),
    ).rejects.toThrow(BlobPathError);
    await expect(store.deletePrefix('bim-incoming', 'link/a/b/c/d')).rejects.toThrow(BlobPathError);
    await expect(store.delete(incoming('link/secret.txt'))).rejects.toThrow(BlobPathError);
    expect(await listing(outside)).toEqual(BEFORE);
  });

  it('a whole container that is a link is refused too', async (context) => {
    if (!(await plant('bim-incoming'))) {
      context.skip();
      return;
    }
    await expect(
      store.put(incoming('new.glb'), Buffer.from('x'), { contentType: GLB }),
    ).rejects.toThrow(BlobPathError);
    await expect(store.read(incoming('secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(store.delete(incoming('secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(store.deletePrefix('bim-incoming', 'a/b/c/d/e')).rejects.toThrow(BlobPathError);
    await expect(store.deletePrefix('bim-incoming', 'a/b/c/d')).rejects.toThrow(
      BlobDeleteRefusedError,
    );
    expect(await listing(outside)).toEqual(BEFORE);
  });
});

describe("LocalBlobStore: a write from the caller's stream", () => {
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

  it('an abort in the middle of a copy stops it, destroys the source and keeps nothing', async () => {
    await store.put(incoming('big.glb'), Buffer.from('0123456789'), { contentType: GLB });
    // The source gives one chunk and then waits: the copy is in the middle for as long as we like.
    const body = endless();
    const info = await store.read(incoming('big.glb'));
    info.stream.destroy();
    const read = vi.spyOn(store, 'read').mockResolvedValue({ ...info, stream: body });
    const controller = new AbortController();
    const attempt = caught(
      store.copy(incoming('big.glb'), served('big.glb'), { signal: controller.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(body.destroyed).toBe(false);
    controller.abort();
    const error = await attempt;
    read.mockRestore();
    expect(error.name).toBe('AbortError');
    expect(error).not.toBeInstanceOf(BlobStoreError);
    expect(body.destroyed).toBe(true);
    expect(await store.exists(served('big.glb'))).toBe(false);
    expect(await readdir(join(root, '.tmp'))).toEqual([]);
  });

  it('a stream that fails while the store is still asking storage fails the write, with a listener there', async () => {
    const boom = new Error('failed early');
    const body = endless();
    const attempt = caught(store.put(served('v1/early.glb'), body, { contentType: GLB }));
    body.destroy(boom);
    expect(await attempt).toBe(boom);
    expect(await store.exists(served('v1/early.glb'))).toBe(false);
  });

  it('a stream that closes with no error during that time, or before the call, is refused', async () => {
    const closing = endless();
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
    const attempt = caught(store.put(incoming('a.glb'), body, { contentType: GLB }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    body.destroy();
    const error = await attempt;
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe('The source stream closed before its end.');
    expect(await store.exists(incoming('a.glb'))).toBe(false);
  });

  it('a file error of the store during a streamed write is cut down: no path of this machine', async () => {
    for (const data of [Readable.from([Buffer.from('bytes')]), endless(), Buffer.from('bytes')]) {
      // The temp file gets a name in a folder that is not there, so opening it fails with ENOENT.
      uuid.next = 'not-there/x';
      const error = await caught(store.put(incoming('a.glb'), data, { contentType: GLB }));
      expect(error).toBeInstanceOf(BlobStoreError);
      expect(error.message).toBe('Local store error: ENOENT.');
      expect((error as { path?: unknown }).path).toBeUndefined();
      expect(JSON.stringify({ ...error, m: error.message, s: error.stack })).not.toContain(
        'not-there',
      );
      if (!Buffer.isBuffer(data)) data.destroy();
    }
    expect(await store.exists(incoming('a.glb'))).toBe(false);
  });

  it('the same for a copy', async () => {
    await store.put(incoming('a.glb'), Buffer.from('bytes'), { contentType: GLB });
    uuid.next = 'not-there/x';
    const error = await caught(store.copy(incoming('a.glb'), served('a.glb')));
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe('Local store error: ENOENT.');
    expect((error as { path?: unknown }).path).toBeUndefined();
    expect(await store.exists(served('a.glb'))).toBe(false);
    // The store works again with the next call.
    await store.copy(incoming('a.glb'), served('a.glb'));
    expect(await content(served('a.glb'))).toBe('bytes');
  });

  it('an aborted signal with a reason of its own still gives an AbortError', async () => {
    const controller = new AbortController();
    controller.abort(new Error('the request went away'));
    const { signal } = controller;
    for (const attempt of [
      store.put(incoming('a.glb'), Buffer.from('x'), { contentType: GLB, signal }),
      store.stat(incoming('a.glb'), { signal }),
      store.delete(incoming('a.glb'), { signal }),
    ]) {
      const error = await caught(attempt);
      expect(error.name).toBe('AbortError');
      expect(error.message).toBe('The operation was aborted.');
    }
  });
});
