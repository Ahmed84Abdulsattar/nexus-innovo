import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FIXTURES, createFixtureFetch, fixturePath, fixturesDir } from '../src/index.js';

// Security review L4 of Q67: the fixture file names are caller-chosen (connector option `fixtures`), so only a
// plain *.json name inside the fixtures folder is ever read.
describe('fixture file names (L4)', () => {
  const dir = fixturesDir();

  it('accepts the recorded files and resolves them inside the folder', () => {
    for (const name of [
      'assets-list-page1.json',
      'assets-list-legacy-22.json',
      'bulk-fleet-page1-run1.json',
    ]) {
      expect(fixturePath(dir, name)).toBe(resolve(dir, name));
    }
    // A folder given without the trailing separator works too.
    expect(fixturePath(dir.replace(/[\\/]$/, ''), 'assets-list-page1.json')).toBe(
      resolve(dir, 'assets-list-page1.json'),
    );
    expect(() =>
      createFixtureFetch(undefined, { ...DEFAULT_FIXTURES, assetList: 'assets-list-page1.json' }),
    ).not.toThrow();
  });

  it.each([
    '../package.json',
    '..\\package.json',
    '..json',
    'a..json',
    'sub/file.json',
    'sub\\file.json',
    '/etc/passwd.json',
    'C:\\temp\\x.json',
    '%2e%2e/x.json',
    'file.txt',
    'file.json ',
    'file.json\u0000',
    '.json',
    '',
  ])('rejects %j', (name) => {
    expect(() => fixturePath(dir, name)).toThrow(/fixture/);
    expect(() => createFixtureFetch(undefined, { ...DEFAULT_FIXTURES, assetList: name })).toThrow(
      /fixture/,
    );
    expect(() => createFixtureFetch(undefined, { ...DEFAULT_FIXTURES, fleet: name })).toThrow(
      /fixture/,
    );
  });

  it('a valid name that does not exist fails to read, it is never looked up elsewhere', () => {
    expect(() => createFixtureFetch(join(dir, 'no-such-folder'), { ...DEFAULT_FIXTURES })).toThrow(
      /ENOENT/,
    );
  });
});
