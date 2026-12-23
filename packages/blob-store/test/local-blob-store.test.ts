import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BlobBlockError,
  BlobDeleteRefusedError,
  BlobNotFoundError,
  BlobPathError,
  BlobRangeError,
  type BlobRef,
  BlobStoreError,
  LOCAL_BLOB_STORE_ENVS,
  LocalBlobStore,
  LocalBlobStoreRefusedError,
} from '../src/index.js';

const GLB = 'model/gltf-binary';
const incoming = (path: string): BlobRef => ({ container: 'bim-incoming', path });
const served = (path: string): BlobRef => ({ container: 'bim-served', path });

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

let base: string;
let root: string;
let store: LocalBlobStore;
let run = 0;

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

  it('writes a stream, replaces a blob, and leaves no temp file', async () => {
    await store.put(served('a.glb'), Readable.from([Buffer.from('one '), Buffer.from('two')]), {
      contentType: GLB,
    });
    await store.put(served('a.glb'), Buffer.from('new'), { contentType: 'application/pdf' });
    const read = await store.read(served('a.glb'));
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
});

describe('LocalBlobStore: byte ranges', () => {
  beforeEach(async () => {
    await store.put(served('r.glb'), Buffer.from('0123456789'), { contentType: GLB });
  });

  it('reads a range, an open range, and cuts an end past the blob', async () => {
    const middle = await store.read(served('r.glb'), { start: 2, end: 5 });
    expect(middle.range).toEqual({ start: 2, end: 5, length: 4 });
    expect(middle.sizeBytes).toBe(10);
    expect(await text(middle.stream)).toBe('2345');
    expect(await text((await store.read(served('r.glb'), { start: 7 })).stream)).toBe('789');
    const cut = await store.read(served('r.glb'), { start: 8, end: 500 });
    expect(cut.range).toEqual({ start: 8, end: 9, length: 2 });
    expect(await text(cut.stream)).toBe('89');
    expect(await text((await store.read(served('r.glb'), { start: 0, end: 0 })).stream)).toBe('0');
  });

  it('refuses a range outside the blob or out of order', async () => {
    for (const range of [
      { start: 10 },
      { start: 11, end: 12 },
      { start: 5, end: 4 },
      { start: -1 },
      { start: 1.5 },
      { start: 0, end: Number.NaN },
    ]) {
      const attempt = store.read(served('r.glb'), range);
      await expect(attempt).rejects.toThrow(BlobRangeError);
      await expect(attempt).rejects.toMatchObject({ sizeBytes: 10 });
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
    // The staged blocks are gone after the commit.
    await expect(store.commitBlocks(ref, 3, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(await text((await store.read(ref)).stream)).toBe('AABBCC');
  });

  it('refuses a commit with a missing block and writes nothing', async () => {
    const ref = incoming('up/a.glb');
    await store.stageBlock(ref, 0, Buffer.from('AA'));
    await store.stageBlock(ref, 2, Buffer.from('CC'));
    await expect(store.commitBlocks(ref, 3, { contentType: GLB })).rejects.toThrow(BlobBlockError);
    expect(await store.exists(ref)).toBe(false);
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
    expect(await text((await store.read(incoming('up/a'))).stream)).toBe('outer');
    expect(await text((await store.read(incoming('up/a2/000000'))).stream)).toBe('inner');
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
    await store.put(incoming('v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    await store.put(served('v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    expect(await store.delete(incoming('v1/a.glb'))).toBe(true);
    expect(await store.delete(incoming('v1/a.glb'))).toBe(false);
    expect(await store.exists(incoming('v1/a.glb'))).toBe(false);
    await expect(store.delete(served('v1/a.glb'))).rejects.toThrow(BlobDeleteRefusedError);
    await expect(store.deletePrefix('bim-served', 'v1')).rejects.toThrow(BlobDeleteRefusedError);
    expect(await store.exists(served('v1/a.glb'))).toBe(true);
  });

  it('deleting a path that is a folder deletes nothing below it', async () => {
    await store.put(incoming('v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    await store.stageBlock(incoming('v1/b.glb'), 0, Buffer.from('y'));
    expect(await store.delete(incoming('v1'))).toBe(false);
    expect(await store.exists(incoming('v1/a.glb'))).toBe(true);
    await store.commitBlocks(incoming('v1/b.glb'), 1, { contentType: GLB });
  });

  it('purges a folder with its staged blocks and nothing beside it', async () => {
    await store.put(incoming('p/v1/a.glb'), Buffer.from('x'), { contentType: GLB });
    await store.put(incoming('p/v1/levels/b.glb'), Buffer.from('x'), { contentType: GLB });
    await store.stageBlock(incoming('p/v1/half.glb'), 0, Buffer.from('x'));
    await store.put(incoming('p/v10/keep.glb'), Buffer.from('x'), { contentType: GLB });
    await store.put(incoming('p/v1.glb'), Buffer.from('x'), { contentType: GLB });
    expect(await store.deletePrefix('bim-incoming', 'p/v1')).toBe(2);
    expect(await store.exists(incoming('p/v1/a.glb'))).toBe(false);
    expect(await store.exists(incoming('p/v1/levels/b.glb'))).toBe(false);
    expect(await store.exists(incoming('p/v10/keep.glb'))).toBe(true);
    expect(await store.exists(incoming('p/v1.glb'))).toBe(true);
    await expect(
      store.commitBlocks(incoming('p/v1/half.glb'), 1, { contentType: GLB }),
    ).rejects.toThrow(BlobBlockError);
    expect(await store.deletePrefix('bim-incoming', 'p/v1')).toBe(0);
    expect(await store.deletePrefix('bim-incoming', 'never/there')).toBe(0);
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
      await expect(store.deletePrefix(container as 'bim-incoming', 'a')).rejects.toThrow(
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

  it('refuses a link that leads out of the store, for reads and for writes', async (context) => {
    const outside = join(base, `outside-${run}`);
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'outside the store');
    await mkdir(join(root, 'bim-served'), { recursive: true });
    try {
      await symlink(outside, join(root, 'bim-served', 'link'), 'junction');
    } catch {
      context.skip(); // this machine cannot create a link
      return;
    }
    await expect(store.read(served('link/secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(store.exists(served('link/secret.txt'))).rejects.toThrow(BlobPathError);
    await expect(
      store.put(served('link/new.glb'), Buffer.from('x'), { contentType: GLB }),
    ).rejects.toThrow(BlobPathError);
    await expect(
      store.put(served('link/deep/new.glb'), Buffer.from('x'), { contentType: GLB }),
    ).rejects.toThrow(BlobPathError);
    expect(await readdir(outside)).toEqual(['secret.txt']);
  });
});
