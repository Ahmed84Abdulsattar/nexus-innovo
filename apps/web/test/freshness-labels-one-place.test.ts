import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

// Q78 (b) and S7-07 (QA guard): the Nexus 24 h freshness label is written once, in
// components/data/labels.ts, and the old Nexus label "Offline" is gone from the screens. The DATOMS
// status `offline` is data (it comes from the API), so it never appears as a literal in src.
const SRC = resolve(process.cwd(), 'src');
const LABELS = 'components/data/labels.ts';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

/** The source without comments, so a doc comment that names the old label does not count. */
const code = (path: string) =>
  readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

const sources = files(SRC).map((path) => ({
  file: relative(SRC, path).replaceAll('\\', '/'),
  text: code(path),
}));

it('writes "No data for 24 h" only in components/data/labels.ts', () => {
  const copies = sources
    .filter((s) => s.file !== LABELS && /No data for 24/i.test(s.text))
    .map((s) => s.file);
  expect(copies).toEqual([]);
});

it('shows no Nexus "Offline" freshness label anywhere in src', () => {
  const offline = sources
    .filter((s) => !s.file.startsWith('test/'))
    .filter((s) => /['"`>]\s*Offline\b/.test(s.text))
    .map((s) => s.file);
  expect(offline).toEqual([]);
});

it('keeps no local Freshness or StatusTag component outside components/data', () => {
  const local = sources
    .filter((s) => !s.file.startsWith('components/data/'))
    .filter((s) => /function\s+(Freshness|StatusTag|ClockIcon)\b/.test(s.text))
    .map((s) => s.file);
  expect(local).toEqual([]);
});
