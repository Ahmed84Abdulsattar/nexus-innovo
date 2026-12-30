// pnpm docs:links:test (node --test): the rules of scripts/check-doc-links.mjs on a made-up repository, then the
// real docs of this repository (P2-DOCS).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { backtickPaths, checkDocs, linkTargets, stripFences } from './check-doc-links.mjs';

describe('linkTargets', () => {
  it('keeps relative targets and drops web, mail, same-page anchors and links inside inline code', () => {
    const line =
      'See [a](../db/schema.sql), [b](https://x.test/a), [c](mailto:a@b.test), [d](#top), [e](adr/0001-x.md#why) ' +
      'and `[f](not/a/link.md)`.';
    assert.deepEqual(linkTargets(line), ['../db/schema.sql', 'adr/0001-x.md#why']);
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

describe('the docs of this repository', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const allowFile = JSON.parse(readFileSync(join(root, 'scripts', 'check-doc-links.allow.json'), 'utf8'));

  it('have no broken relative link and no backticked path that points at nothing', () => {
    const problems = checkDocs(root, allowFile.entries).map((p) => `${p.file}:${p.line} ${p.kind} ${p.target}`);
    assert.deepEqual(problems, []);
  });

  it('allow only spans that are still missing and still mentioned, each with a reason', () => {
    const withoutAllow = checkDocs(root, []);
    for (const entry of allowFile.entries) {
      assert.ok(entry.why, `${entry.file} ${entry.target}: no reason`);
      const stillMissing = withoutAllow.some(
        (p) => (entry.file === '*' || p.file === entry.file) && p.target === entry.target,
      );
      assert.ok(stillMissing, `${entry.file} ${entry.target}: exists now or is no longer mentioned; remove the entry`);
    }
  });
});
