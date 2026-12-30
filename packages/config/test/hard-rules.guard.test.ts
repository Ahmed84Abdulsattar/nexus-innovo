import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { deletableTables, deleteGrants } from '../hard-rules/roles-grants.js';

/**
 * P2-26, the phase 2 QA pass: hard rules 2, 3 and 8 of CLAUDE.md, read from the text of every code file git knows (or
 * would add), so a new app, package or script is covered the day it is added. THIS FILE CATCHES ACCIDENTS; the real
 * barriers are elsewhere and are not repeated here:
 * - the import bans of `eslint/boundaries.js` (tested in `boundaries.test.ts`): `@arcgis/*` only in
 *   apps/web/src/components/map/arcgis/ (rule 7), `@nexus/datoms-client` only in packages/connectors/datoms and the
 *   DATOMS connector only in apps/worker (rule 2), no HTTP client in the API or the worker source;
 * - the grants of `db/roles.sql`, checked on the migrated database (`db/test/hardening.test.ts` "P2-26: hard rules 8
 *   and 9 on the whole catalogue", plus the table by table tests of `bim.test.ts` and `bim-source.test.ts`).
 *
 * What this file adds:
 * 1. rule 2: the DATOMS host (`datoms.io`, `.com` or `.in`) is named in packages/datoms-client/src only. Every other
 *    file gets the address from the environment (Key Vault in Azure), so the scan covers all code git knows: the
 *    worker, the Bicep, the CI files and `.env.example` included. The variables that hold the DATOMS address and
 *    credentials (`…DATOMS_TOKEN`, `…DATOMS_ORG_ID`, `…DATOMS_BASE_URL`, `…DATOMS_HOST`, with any prefix, so
 *    `VITE_DATOMS_TOKEN` too) are named nowhere in the API, the web app or the shared package. DOCKERFILES ARE
 *    SCANNED as code: an `ENV` or `ARG` line would bake the value into the image, and `apps/api/Dockerfile` and
 *    `apps/web/Dockerfile` count as the API and the web app;
 * 2. rule 3: no site or project name of the fixtures (the DATOMS site lists and the synthetic Autodesk hubs and
 *    projects) is written in the source of an app or a package, in a migration or in a script;
 * 3. rule 8: no source file of an app or a package removes rows (`DELETE FROM`, `TRUNCATE`, `MERGE … DELETE`,
 *    Kysely's `.deleteFrom(` and `.thenDelete(`) of a table other than those `db/roles.sql` lets a role delete
 *    (read from the file by `../hard-rules/roles-grants.js`, Q743), apart from partition retention
 *    (`core.drop_partitions_before`, docs/06 section 14a), which drops whole old partitions inside the database.
 */

const root = fileURLToPath(new URL('../../../', import.meta.url));

function repositoryFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(out.split('\0').filter((name) => name !== ''))].filter((name) =>
    existsSync(join(root, name)),
  );
}

/** Not code: the docs and tool folders of the checkout. */
const ROOT_SKIP = /^(docs|\.husky|\.claude)\//;
const CODE =
  /(\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|ya?ml|bicep|bicepparam|sh|ps1|py|sql|toml|html|css)|(^|\/)Dockerfile[^/]*|(^|\/)\.env\.example)$/;
/** Tests and fixtures name DATOMS's host to fake it, and delete their own rows. */
const isTest = (name: string): boolean =>
  /(^|\/)(test|tests|e2e[^/]*|fixtures)\//.test(name) ||
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
  name.startsWith('packages/connectors/core/testing/');
const GENERATED = new Set(['pnpm-lock.yaml']);

const files = repositoryFiles()
  .filter(
    (name) => !ROOT_SKIP.test(name) && CODE.test(name) && !isTest(name) && !GENERATED.has(name),
  )
  .map((name) => ({ name, text: readFileSync(join(root, name), 'utf8') }));

// ---- Rule 2 ----

const DATOMS_HOST = /\bdatoms\.(io|com|in)\b/i;
const DATOMS_HOST_ALLOWED = (name: string): boolean =>
  name.startsWith('packages/datoms-client/src/');
/** The variables that name where DATOMS is and how to sign in there. Only the worker's side reads them. */
/** No left boundary: `_` is a word character, so `\\b` would miss `VITE_DATOMS_TOKEN` (review M1). */
const DATOMS_ACCESS_VARIABLE = /DATOMS_(TOKEN|ORG_ID|BASE_URL|HOST)\b/;
/** The parts of Nexus that never call DATOMS: the API, the browser and the code both share. */
const NEVER_CALLS_DATOMS = /^(apps\/api|apps\/web|packages\/shared)\//;

function rule2Problems(name: string, text: string): string[] {
  const found: string[] = [];
  if (DATOMS_HOST.test(text) && !DATOMS_HOST_ALLOWED(name)) found.push('the DATOMS host');
  if (NEVER_CALLS_DATOMS.test(name) && DATOMS_ACCESS_VARIABLE.test(text)) {
    found.push('a DATOMS address or credential variable');
  }
  return found;
}

// ---- Rule 3 ----

/**
 * The site and project names the fixtures hold: the `name` of every DATOMS site list and the `site_name` of the
 * DATOMS asset lists (packages/datoms-client/fixtures), and the hub and project names of the synthetic Autodesk
 * fixtures (packages/connectors/core/testing/fixtures). Read from the files, never copied here.
 */
function fixtureSiteAndProjectNames(): string[] {
  const names = new Set<string>();
  const datoms = join(root, 'packages/datoms-client/fixtures');
  for (const file of readdirSync(datoms).filter((f) => f.endsWith('.json'))) {
    const text = readFileSync(join(datoms, file), 'utf8');
    for (const m of text.matchAll(/"site_name"\s*:\s*"([^"]+)"/g)) names.add(m[1] as string);
    if (file.startsWith('sites-list')) {
      const rows =
        (JSON.parse(text) as { body?: { data?: { name?: unknown }[] } }).body?.data ?? [];
      for (const row of rows) if (typeof row.name === 'string') names.add(row.name);
    }
  }
  for (const file of ['autodesk.ts', 'autodesk-tree.ts']) {
    const text = readFileSync(
      join(root, 'packages/connectors/core/testing/fixtures', file),
      'utf8',
    );
    for (const m of text.matchAll(/type: '(?:hubs|projects)',[\s\S]{0,300}?\bname: '([^']+)'/g)) {
      names.add(m[1] as string);
    }
  }
  return [...names];
}

/**
 * Names too short to mean a site (under 4 characters), or made only of generic words, are not searched: they would
 * match ordinary code. None of today's fixture names is one; the list is here so a new fixture cannot make the test
 * useless by accident.
 */
const GENERIC_WORDS = new Set([
  'site',
  'project',
  'sample',
  'test',
  'main',
  'office',
  'plant',
  'yard',
  'depot',
]);
const isSearchable = (name: string): boolean =>
  name.trim().length >= 4 &&
  !name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .every((word) => GENERIC_WORDS.has(word) || /^\d+$/.test(word));

/**
 * Where a name must never be written: the source of the apps and packages, the database package's own source
 * (`db/src`), the migrations and the scripts.
 */
const NAME_FREE =
  /^(apps\/[^/]+\/src|packages\/[^/]+\/src|packages\/connectors\/[^/]+\/src|db\/src|db\/migrations|scripts)\//;

/**
 * The name in any case, and also with its spaces, `_` and `-` left out on both sides (`Ghaf Woods`, `ghaf_woods` and
 * `GHAFWOODS` are one name). The squeezed match can also join the end of one word to the start of the next in the
 * text; that only ever finds more, never less, and a name of at least 4 letters makes a chance match rare (none today).
 */
function namesIn(text: string, names: string[]): string[] {
  const lower = text.toLowerCase();
  const squeezed = lower.replace(/[\s_-]+/g, '');
  return names.filter((name) => {
    const n = name.toLowerCase();
    const s = n.replace(/[\s_-]+/g, '');
    return lower.includes(n) || (s.length >= 4 && squeezed.includes(s));
  });
}

// ---- Rule 8 ----

/** Source files: what runs in an app or a package. */
const isSource = (name: string): boolean =>
  /^(apps\/[^/]+|packages\/[^/]+|packages\/connectors\/[^/]+|db)\/src\//.test(name) &&
  /\.[cm]?[jt]sx?$/.test(name);

/** The tables a role may remove rows of, read from `db/roles.sql`: none holds synced rows (Q743). */
const DELETABLE = deletableTables(readFileSync(join(root, 'db/roles.sql'), 'utf8'));

/** A table name: `name`, `schema.name`, quoted parts, or a `${…}` placeholder (unknown, `?`). */
const TARGET = String.raw`(?:\$\{[^}]*\}|\$\d+|(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"[^"]+"|[A-Za-z_][\w$]*))?)`;
const clean = (target: string): string =>
  target.startsWith('$') ? '?' : target.replace(/"/g, '').replace(/\s+/g, '');
/** Upper-case SQL is a delete whatever follows; lower case only with a target that is SQL: dotted, quoted or a placeholder. */
const isSql = (keyword: string, target: string | undefined): boolean =>
  keyword === keyword.toUpperCase() ||
  (target !== undefined &&
    (target.includes('.') || target.startsWith('"') || target.startsWith('$')));

/**
 * Every table a source text removes rows of (`?` when the target is not a plain name). SQL in upper case is a delete
 * whatever follows; in lower case only with a target that is SQL (`schema.table`, `"quoted"`, `${…}`), so English
 * prose in a comment ("we never delete from the source") is not one. `TRUNCATE a, b` is two; `MERGE INTO t … THEN
 * DELETE` is a delete of `t`.
 */
function deletesOf(text: string): string[] {
  const targets: string[] = [];
  const del = new RegExp(String.raw`\b(DELETE\s+FROM)\s+(?:ONLY\s+)?(${TARGET})?`, 'gi');
  for (const m of text.matchAll(del)) {
    if (!isSql(m[1] as string, m[2])) continue;
    targets.push(m[2] === undefined ? '?' : clean(m[2]));
  }
  const truncate = new RegExp(
    String.raw`\b(TRUNCATE)\s+(?:TABLE\s+)?((?:ONLY\s+)?${TARGET}(?:\s*,\s*(?:ONLY\s+)?${TARGET})*)?`,
    'gi',
  );
  for (const m of text.matchAll(truncate)) {
    const list = m[2];
    if (!isSql(m[1] as string, list)) continue;
    if (list === undefined) targets.push('?');
    else
      for (const one of list.split(',')) targets.push(clean(one.trim().replace(/^ONLY\s+/i, '')));
  }
  const merge = new RegExp(
    String.raw`\b(MERGE\s+INTO)\s+(?:ONLY\s+)?(${TARGET})?[^;]*?\bTHEN\s+DELETE\b`,
    'gi',
  );
  for (const m of text.matchAll(merge)) {
    if (!isSql(m[1] as string, m[2])) continue;
    targets.push(m[2] === undefined ? '?' : clean(m[2]));
  }
  for (const m of text.matchAll(/\.deleteFrom\(\s*(?:'([^']+)'|"([^"]+)"|`([^`$]+)`)?/g)) {
    targets.push((m[1] ?? m[2] ?? m[3] ?? '?').replace(/\s+as\s+\w+$/, ''));
  }
  for (const m of text.matchAll(
    /\.mergeInto\(\s*(?:'([^']+)'|"([^"]+)"|`([^`$]+)`)?[\s\S]*?(?=\.mergeInto\(|$)/g,
  )) {
    if (m[0].includes('.thenDelete('))
      targets.push((m[1] ?? m[2] ?? m[3] ?? '?').replace(/\s+as\s+\w+$/, ''));
  }
  return targets;
}

function rule8Problems(name: string, text: string): string[] {
  if (!isSource(name)) return [];
  return deletesOf(text)
    .filter((table) => !DELETABLE.has(table))
    .map((table) => `deletes from ${table}`);
}

describe('hard rules 2, 3 and 8 in the text of the repository (P2-26)', { timeout: 60_000 }, () => {
  it('reads the whole repository, the source of the apps and of the packages included', () => {
    expect(files.length).toBeGreaterThan(300);
    const names = files.map((f) => f.name);
    for (const name of [
      'apps/api/src/main.ts',
      'apps/web/src/main.tsx',
      'apps/worker/src/main.ts',
      'packages/datoms-client/src/config.ts',
      'packages/shared/src/index.ts',
      'apps/worker/src/maintenance/run-maintenance.ts',
    ]) {
      expect(names, name).toContain(name);
    }
    expect(names.filter(isSource).length).toBeGreaterThan(200);
  });

  it('the patterns see what they are for', () => {
    const api = 'apps/api/src/x.ts';
    expect(rule2Problems(api, "const u = 'https://api.datoms.io/v4';")).toEqual([
      'the DATOMS host',
    ]);
    expect(rule2Problems(api, "process.env['DATOMS_TOKEN']")).toEqual([
      'a DATOMS address or credential variable',
    ]);
    // With a prefix too: `_` is a word character, so a left `\b` would miss these (review M1).
    expect(rule2Problems('apps/web/src/x.ts', 'import.meta.env.VITE_DATOMS_TOKEN')).toEqual([
      'a DATOMS address or credential variable',
    ]);
    expect(rule2Problems(api, "process.env['NEXUS_DATOMS_TOKEN']")).toEqual([
      'a DATOMS address or credential variable',
    ]);
    expect(rule2Problems('apps/api/Dockerfile', 'ENV DATOMS_BASE_URL=x')).toEqual([
      'a DATOMS address or credential variable',
    ]);
    expect(rule2Problems('apps/web/src/x.tsx', 'import.meta.env.DATOMS_BASE_URL')).toEqual([
      'a DATOMS address or credential variable',
    ]);
    // The client names its own host and its variables; the worker reads the variables.
    expect(
      rule2Problems(
        'packages/datoms-client/src/config.ts',
        "'https://api.datoms.io/v4' DATOMS_TOKEN",
      ),
    ).toEqual([]);
    expect(rule2Problems('apps/worker/src/config/env.ts', 'DATOMS_TOKEN DATOMS_ORG_ID')).toEqual(
      [],
    );
    // A phrase about DATOMS is no host, and a setting the web app explains is no credential.
    expect(rule2Problems(api, 'The DATOMS events, DATOMS_EVENTS_NONPROD')).toEqual([]);

    const src = 'apps/worker/src/x.ts';
    expect(rule8Problems(src, 'DELETE FROM core.asset WHERE id = $1')).toEqual([
      'deletes from core.asset',
    ]);
    expect(rule8Problems(src, "db.deleteFrom('bim.model').where('id', '=', id)")).toEqual([
      'deletes from bim.model',
    ]);
    expect(rule8Problems(src, "db.deleteFrom('core.zone as z')")).toEqual([
      'deletes from core.zone',
    ]);
    expect(rule8Problems(src, 'db.deleteFrom(table)')).toEqual(['deletes from ?']);
    expect(rule8Problems(src, 'TRUNCATE TABLE core.level')).toEqual(['deletes from core.level']);
    expect(rule8Problems(src, 'delete from bim.floor_plan')).toEqual([
      'deletes from bim.floor_plan',
    ]);
    expect(
      rule8Problems(src, '// we never delete from the source, and truncate a long name'),
    ).toEqual([]);
    expect(rule8Problems(src, 'DELETE FROM integration.sync_run WHERE started_at < $1')).toEqual(
      [],
    );
    expect(rule8Problems(src, "db.deleteFrom('access.user_role')")).toEqual([]);
    // Lower case with a quoted or a placeholder target, lists, MERGE (review nits).
    expect(rule8Problems(src, 'delete from "core"."asset" where id = $1')).toEqual([
      'deletes from core.asset',
    ]);
    expect(rule8Problems(src, 'sql`delete from ${table} where id = 1`')).toEqual([
      'deletes from ?',
    ]);
    expect(rule8Problems(src, 'TRUNCATE integration.sync_run, core.level')).toEqual([
      'deletes from core.level',
    ]);
    expect(rule8Problems(src, 'truncate only core.zone, bim.model')).toEqual([
      'deletes from core.zone',
      'deletes from bim.model',
    ]);
    expect(
      rule8Problems(src, 'MERGE INTO core.asset a USING x ON a.id = x.id WHEN MATCHED THEN DELETE'),
    ).toEqual(['deletes from core.asset']);
    expect(
      rule8Problems(
        src,
        "db.mergeInto('core.zone').using('x', 'x.id', 'core.zone.id').whenMatched().thenDelete()",
      ),
    ).toEqual(['deletes from core.zone']);
    expect(
      rule8Problems(
        src,
        'MERGE INTO core.asset a USING x ON true WHEN MATCHED THEN UPDATE SET name = x.name',
      ),
    ).toEqual([]);
    // The list is the file's: what roles.sql grants, nothing else.
    expect([...DELETABLE]).toEqual(
      expect.arrayContaining(['integration.sync_run', 'access.user_role']),
    );
    expect(DELETABLE.has('core.asset')).toBe(false);
    // A test may delete its own rows; it is not source.
    expect(rule8Problems('apps/worker/test/x.test.ts', 'DELETE FROM core.asset')).toEqual([]);
  });

  it('the reader of db/roles.sql fails closed (review M2, re-check nit)', () => {
    expect(
      deleteGrants('GRANT SELECT, DELETE ON a.b, c.d TO nexus_api, nexus_worker;'),
    ).toHaveLength(4);
    expect(deleteGrants('GRANT UPDATE (x, y) ON a.b TO nexus_api;')).toEqual([]);
    for (const sql of [
      "DO $$ BEGIN EXECUTE 'GRANT DELETE ON core.asset TO nexus_api'; END $$;",
      "DO $x$ BEGIN EXECUTE 'GRANT DELETE ON core.asset TO nexus_api'; END $x$;",
      'GRANT ALL ON core.asset TO nexus_api;',
      'GRANT DELETE ON ALL TABLES IN SCHEMA core TO nexus_api;',
    ]) {
      expect(() => deleteGrants(sql), sql).toThrow(/db\/roles\.sql/);
    }
  });

  it('rule 2: the DATOMS host is named in the DATOMS client only, and the API, web and shared code name no DATOMS access variable', () => {
    // The client does name it: the scan sees the real thing.
    expect(files.some((f) => DATOMS_HOST_ALLOWED(f.name) && DATOMS_HOST.test(f.text))).toBe(true);
    const found = files.flatMap((f) =>
      rule2Problems(f.name, f.text).map((what) => `${f.name}: ${what}`),
    );
    expect(found).toEqual([]);
  });

  it('rule 3: no site or project name of the fixtures is written in source, a migration or a script', () => {
    const names = fixtureSiteAndProjectNames();
    // The names are read: the recorded site and the synthetic Autodesk project are among them.
    expect(names).toEqual(
      expect.arrayContaining(['GHAFWOODS', 'Synthetic project one', 'Synthetic tree hub']),
    );
    const searched = names.filter(isSearchable);
    expect(searched.length).toBeGreaterThanOrEqual(8);
    expect(isSearchable('TC')).toBe(false);
    expect(isSearchable('Main Office')).toBe(false);
    expect(namesIn('const s = "Ghaf Woods";', ['GHAFWOODS'])).toEqual(['GHAFWOODS']);
    const inScope = files.filter((f) => NAME_FREE.test(f.name));
    expect(inScope.some((f) => f.name.startsWith('db/migrations/'))).toBe(true);
    expect(inScope.some((f) => f.name.startsWith('db/src/'))).toBe(true);
    expect(inScope.some((f) => f.name.startsWith('scripts/'))).toBe(true);
    const found = inScope.flatMap((f) => namesIn(f.text, searched).map((n) => `${f.name}: ${n}`));
    expect(found).toEqual([]);
  });

  it('rule 8: no source deletes a synced row: every delete is of a table on the list of db/roles.sql', () => {
    // The deletes that exist are seen: the scan is not empty.
    const seen = files.filter((f) => isSource(f.name)).flatMap((f) => deletesOf(f.text));
    expect(seen).toEqual(expect.arrayContaining(['integration.sync_run', 'access.user_role']));
    const found = files.flatMap((f) =>
      rule8Problems(f.name, f.text).map((what) => `${f.name}: ${what}`),
    );
    expect(found).toEqual([]);
  });
});
