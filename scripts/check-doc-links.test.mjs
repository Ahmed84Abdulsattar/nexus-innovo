// pnpm docs:links:test (node --test): the rules of scripts/check-doc-links.mjs on a made-up repository, then the
// real docs of this repository (P2-DOCS).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { backtickPaths, checkDocs, linkTargets, staleAllowEntries, stripFences } from './check-doc-links.mjs';

describe('linkTargets', () => {
  it('keeps relative targets and drops web, mail, same-page anchors and links inside inline code', () => {
    const line =
      'See [a](../db/schema.sql), [b](https://x.test/a), [c](mailto:a@b.test), [d](#top), [e](adr/0001-x.md#why) ' +
      'and `[f](not/a/link.md)`.';
    assert.deepEqual(linkTargets(line), ['../db/schema.sql', 'adr/0001-x.md#why']);
  });

  it('reads a reference definition, and not one that is a web address', () => {
    assert.deepEqual(linkTargets('[spec]: ../db/schema.sql "the schema"'), ['../db/schema.sql']);
    assert.deepEqual(linkTargets('  [web]: https://x.test/a'), []);
  });

  it('does not read a footnote as a link definition', () => {
    assert.deepEqual(linkTargets('[^1]: see the note on page 3'), []);
    assert.deepEqual(linkTargets('[^q]: ../missing.md'), []);
  });
});

describe('backtickPaths', () => {
  it('reads top-level folders, ./ and ../ paths and .md names; skips patterns, packages and web addresses', () => {
    const line =
      '`apps/api/src/main.ts:12` `../db/schema.sql` `S2.md` `docs/sprints/S#.md` `apps/*/src` `@nexus/shared` ' +
      '`https://x.test/a.md` `pnpm test` `0001_init.sql` `db/migrations/<n>_x.sql` `docs/06`, `GET /v1/me`';
    assert.deepEqual(backtickPaths(line), ['apps/api/src/main.ts', '../db/schema.sql', 'S2.md', 'docs/06']);
  });
});

describe('stripFences', () => {
  it('blanks fenced code and keeps the line numbers', () => {
    assert.deepEqual(stripFences('a\n```\n`apps/x`\n```\nb'), ['a', '', '', '', 'b']);
  });
});

describe('checkDocs on a made-up repository', () => {
  const root = mkdtempSync(join(tmpdir(), 'doc-links-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('db/schema.sql', '');
  write('docs/06-database.md', '');
  write('docs/adr/0005-budget.md', '');
  write('docs/source/brief.md', '`apps/gone.ts` [x](gone.md)');
  write(
    'docs/runbooks/a.md',
    [
      '[ok](../06-database.md) [bad](../07-missing.md)',
      '`db/schema.sql` `docs/06` `docs/adr/0005` `../06-database.md` `apps/gone.ts` `allowed/here.md`',
    ].join('\n'),
  );
  write('docs/sprints/S9.md', '`apps/planned/` [bad](nowhere.md)');
  write('README.md', '`docs/06-database.md` `tools/none`');
  const allow = [{ file: 'docs/runbooks/a.md', target: 'allowed/here.md', why: 'test' }];

  it('finds broken links and paths, skips docs/source, allowed spans and the paths of plans', () => {
    const got = checkDocs(root, allow).map((p) => `${p.file}:${p.line} ${p.kind} ${p.target}`);
    assert.deepEqual(got.sort(), [
      'README.md:1 path tools/none',
      'docs/runbooks/a.md:1 link ../07-missing.md',
      'docs/runbooks/a.md:2 path apps/gone.ts',
      'docs/sprints/S9.md:1 link nowhere.md',
    ]);
  });

  it('lists the paths of plans with includeHistory, marked as history', () => {
    const plans = checkDocs(root, allow, { includeHistory: true }).filter((p) => p.history);
    assert.deepEqual(
      plans.map((p) => p.target),
      ['apps/planned/'],
    );
  });
});

describe('checkDocs edge cases', () => {
  const root = mkdtempSync(join(tmpdir(), 'doc-links-edge-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', '06-database.md'), '');
  writeFileSync(
    join(root, 'docs', 'a.md'),
    ['[bad](%E0%A4%A.md)', '[case](06-DATABASE.md) `docs/06-Database.md`', '[ref]: missing.md'].join('\n'),
  );

  it('reports a link that is not valid percent-encoding, a wrong case and a broken reference definition', () => {
    const got = checkDocs(root, []).map((p) => `${p.line} ${p.kind} ${p.target}`);
    assert.deepEqual(got, [
      '1 link %E0%A4%A.md (not valid percent-encoding)',
      '2 link 06-DATABASE.md',
      '2 path docs/06-Database.md',
      '3 link missing.md',
    ]);
  });
});

describe('staleAllowEntries', () => {
  const root = mkdtempSync(join(tmpdir(), 'doc-links-stale-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });
  writeFileSync(join(root, 'out', 'report.md'), '');
  writeFileSync(join(root, 'docs', 'a.md'), '`out/report.md` `out/missing.md` `apps/planned.ts`');
  const entry = (target, extra = {}) => ({ file: 'docs/a.md', target, why: 'test', ...extra });

  it('keeps an untracked entry whose path exists in this checkout, while a doc mentions it', () => {
    assert.deepEqual(staleAllowEntries(root, [entry('out/report.md', { untracked: true })]), []);
  });

  it('keeps an untracked entry whose path is missing in this checkout', () => {
    assert.deepEqual(staleAllowEntries(root, [entry('out/missing.md', { untracked: true })]), []);
  });

  it('flags a tracked entry whose path exists now, and any entry no doc mentions or with no reason', () => {
    const stale = staleAllowEntries(root, [
      entry('out/report.md'),
      entry('out/gone.md', { untracked: true }),
      entry('apps/planned.ts', { why: '' }),
      entry('apps/planned.ts'),
    ]).map((s) => s.why);
    assert.deepEqual(stale, [
      'docs/a.md out/report.md: exists now or is no longer mentioned; remove the entry',
      'docs/a.md out/gone.md: no longer mentioned; remove the entry',
      'docs/a.md apps/planned.ts: no reason given',
    ]);
  });
});

describe('staleAllowEntries and leftover folders', () => {
  const root = mkdtempSync(join(tmpdir(), 'doc-links-dirs-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'apps', 'gone', 'node_modules', 'x'), { recursive: true });
  mkdirSync(join(root, 'apps', 'gone', 'dist'), { recursive: true });
  mkdirSync(join(root, 'apps', 'real', 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'apps', 'real', 'package.json'), '{}');
  writeFileSync(join(root, 'docs', 'a.md'), '`apps/gone/` `apps/real/`');
  const entry = (target) => ({ file: 'docs/a.md', target, why: 'test' });

  it('keeps a tracked folder entry whose folder holds only node_modules and dist', () => {
    assert.deepEqual(staleAllowEntries(root, [entry('apps/gone/')]), []);
  });

  it('flags a tracked folder entry whose folder holds a real file now', () => {
    assert.deepEqual(
      staleAllowEntries(root, [entry('apps/real/')]).map((s) => s.why),
      ['docs/a.md apps/real/: exists now or is no longer mentioned; remove the entry'],
    );
  });
});

describe('the docs of this repository', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const allowFile = JSON.parse(readFileSync(join(root, 'scripts', 'check-doc-links.allow.json'), 'utf8'));

  it('have no broken relative link and no backticked path that points at nothing', () => {
    const problems = checkDocs(root, allowFile.entries).map((p) => `${p.file}:${p.line} ${p.kind} ${p.target}`);
    assert.deepEqual(problems, []);
  });

  it('allow only spans that are still missing (or git-ignored) and still mentioned, each with a reason', () => {
    assert.deepEqual(
      staleAllowEntries(root, allowFile.entries).map((s) => s.why),
      [],
    );
  });
});
