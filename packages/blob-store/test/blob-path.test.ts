import { describe, expect, it } from 'vitest';
import {
  assertBlobRef,
  assertSafeBlobPath,
  BLOB_CONTAINERS,
  BLOB_PATH_MAX,
  BLOB_PATH_MAX_SEGMENTS,
  BlobPathError,
  type BlobRef,
  blobPathProblem,
  isSafeBlobPath,
  modelFileBlobPath,
  MODEL_RELATIVE_PATH_MAX,
  modelVersionBlobPrefix,
  TEMPORARY_BLOB_CONTAINERS,
  toBlobContainer,
} from '../src/index.js';

const PROJECT = '11111111-2222-4333-8444-555555555555';
const MODEL = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('blob path rules', () => {
  it('accepts the paths of the design', () => {
    for (const path of [
      'shell.glb',
      'levels/L02.glb',
      `projects/${PROJECT}/models/${MODEL}/v3/levels/L02.glb`,
      'a-b_c.d/e',
      'x'.repeat(255),
    ]) {
      expect(blobPathProblem(path), path).toBeNull();
      expect(isSafeBlobPath(path)).toBe(true);
    }
  });

  it('refuses a way out of the folder, an absolute path and anything not normalised', () => {
    for (const path of [
      '..',
      '../x',
      'a/../b',
      'a/..',
      '.',
      './a',
      'a/./b',
      '/a',
      '/etc/passwd',
      '//server/share',
      'a//b',
      'a/',
      'C:/x',
      'C:\\x',
      'a\\..\\b',
      '..\\x',
      'a b',
      'a%2e%2e/b',
      'a\u0000b',
      'a\nb',
      'é.glb',
      'a/b?x=1',
      'a:b',
      'a*',
      '~a',
      '',
    ]) {
      expect(blobPathProblem(path), JSON.stringify(path)).not.toBeNull();
      expect(() => assertSafeBlobPath(path)).toThrow(BlobPathError);
    }
  });

  it('refuses what is not text', () => {
    for (const path of [undefined, null, 1, {}, ['a'], Buffer.from('a')]) {
      expect(blobPathProblem(path)).not.toBeNull();
    }
  });

  it('refuses a segment that ends with a dot and the device names of Windows', () => {
    for (const path of [
      'a./b',
      'a/b.',
      'a...',
      'nul',
      'NUL.glb',
      'a/con/b',
      'COM1',
      'lpt9.txt',
      'aux.x.y',
    ]) {
      expect(blobPathProblem(path), path).not.toBeNull();
    }
    for (const path of ['null.glb', 'console', 'com10', 'a.b.c']) {
      expect(blobPathProblem(path), path).toBeNull();
    }
  });

  it('refuses a path or a segment that is too long', () => {
    expect(blobPathProblem('x'.repeat(256))).not.toBeNull();
    const long = Array.from({ length: 6 }, () => 'x'.repeat(200)).join('/');
    expect(long.length).toBeGreaterThan(BLOB_PATH_MAX);
    expect(blobPathProblem(long)).not.toBeNull();
  });

  it('allows 254 segments, as Azure does, and refuses one more', () => {
    expect(BLOB_PATH_MAX_SEGMENTS).toBe(254);
    const segments = (n: number): string => Array.from({ length: n }, () => 'a').join('/');
    expect(blobPathProblem(segments(254))).toBeNull();
    expect(blobPathProblem(segments(255))).toMatch(/254 segments/);
  });

  it('never repeats the path in its message', () => {
    try {
      assertSafeBlobPath('secret-name/../x');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-name');
    }
  });

  it('knows exactly two containers, and only the incoming one is temporary', () => {
    expect([...BLOB_CONTAINERS]).toEqual(['bim-incoming', 'bim-served']);
    expect([...TEMPORARY_BLOB_CONTAINERS]).toEqual(['bim-incoming']);
    expect(toBlobContainer('bim-served')).toBe('bim-served');
    for (const name of ['$root', '$web', 'other', '', 'BIM-SERVED', '../bim-served', undefined]) {
      expect(() => toBlobContainer(name)).toThrow(BlobPathError);
      expect(() => assertBlobRef({ container: name, path: 'a' } as BlobRef)).toThrow(BlobPathError);
    }
    expect(() => assertBlobRef({ container: 'bim-served', path: '../a' })).toThrow(BlobPathError);
  });
});

describe('model file paths', () => {
  const parts = { projectId: PROJECT, modelId: MODEL, versionNo: 3 };

  it('builds the path of the design', () => {
    expect(modelVersionBlobPrefix(parts)).toBe(`projects/${PROJECT}/models/${MODEL}/v3`);
    expect(modelFileBlobPath({ ...parts, relativePath: 'levels/L02.glb' })).toBe(
      `projects/${PROJECT}/models/${MODEL}/v3/levels/L02.glb`,
    );
  });

  it('refuses ids that are not lower-case uuids and a bad version number', () => {
    for (const bad of [
      { ...parts, projectId: '..' },
      { ...parts, modelId: MODEL.toUpperCase() },
      { ...parts, modelId: `${MODEL}/x` },
      { ...parts, versionNo: 0 },
      { ...parts, versionNo: 1.5 },
      { ...parts, versionNo: Number.NaN },
    ]) {
      expect(() => modelVersionBlobPrefix(bad)).toThrow(BlobPathError);
    }
  });

  it('takes a relative path of at most 300 characters', () => {
    expect(MODEL_RELATIVE_PATH_MAX).toBe(300);
    const long = (n: number): string => `${'d/'.repeat((n - 5) / 2)}a.glb`;
    expect(long(299).length).toBe(299);
    expect(modelFileBlobPath({ ...parts, relativePath: long(299) })).toContain('/v3/d/d/');
    expect(() => modelFileBlobPath({ ...parts, relativePath: long(301) })).toThrow(BlobPathError);
  });

  it('refuses a relative path that would leave the version folder', () => {
    for (const relativePath of ['../v4/shell.glb', '/shell.glb', 'a/../../x', '', 'a\\b']) {
      expect(() => modelFileBlobPath({ ...parts, relativePath })).toThrow(BlobPathError);
    }
  });
});
