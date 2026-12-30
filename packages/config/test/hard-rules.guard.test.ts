import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * P2-26, the phase 2 QA pass: hard rules 2 and 8 of CLAUDE.md, read from the text of every code file git knows (or
 * would add), so a new app, package or script is covered the day it is added. THIS FILE CATCHES ACCIDENTS; the real
 * barriers are elsewhere and are not repeated here:
 * - the import bans of `eslint/boundaries.js` (tested in `boundaries.test.ts`): `@arcgis/*` only in
 *   apps/web/src/components/map/arcgis/ (rule 7), `@nexus/datoms-client` only in packages/connectors/datoms and the
 *   DATOMS connector only in apps/worker (rule 2), no HTTP client in the API or the worker source;
 * - the grants of `db/roles.sql`, checked on the migrated database (`db/test/p2-26-hard-rules.test.ts` for every
 *   synced table at once; `hardening.test.ts`, `bim.test.ts`, `bim-source.test.ts` table by table).
 *
 * What this file adds:
 * 1. rule 2: the DATOMS host is named in packages/datoms-client/src only, and the variables that hold the DATOMS
 *    address and credentials are named nowhere in the API, the web app or the shared package;
 * 2. rule 8: no source file of an app or a package deletes rows (`DELETE FROM`, `.deleteFrom(`, `TRUNCATE`) of a
 *    table other than the few whose rows are not synced and that the roles may delete (`db/roles.sql`).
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
const DATOMS_ACCESS_VARIABLE = /\bDATOMS_(TOKEN|ORG_ID|BASE_URL|HOST)\b/;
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

// ---- Rule 8 ----

/** Source files: what runs in an app or a package. */
const isSource = (name: string): boolean =>
  /^(apps\/[^/]+|packages\/[^/]+|packages\/connectors\/[^/]+|db)\/src\//.test(name) &&
  /\.[cm]?[jt]sx?$/.test(name);

/**
 * The tables a role may delete rows of (`db/roles.sql`): none holds synced rows (a source key). Roles, group
 * roles and project grants (admin), the read state of events (each user's own), the status words an admin maps,
 * and the old run history the maintenance prunes.
 */
const DELETABLE = new Set([
  'access.group_role',
  'access.user_role',
  'access.project_access',
  'events.event_read',
  'events.read_marker',
  'telemetry.status_map',
  'integration.sync_run',
]);

/**
 * Every delete of a source text, with its target table (`?` when the target is not a plain name). SQL in upper
 * case is a delete whatever follows; in lower case only with a `schema.table` after it, so English prose in a
 * comment ("we never delete from the source") is not one.
 */
function deletesOf(text: string): string[] {
  const targets: string[] = [];
  const sql = /\b(DELETE\s+FROM|TRUNCATE)\s+(?:TABLE\s+)?(?:ONLY\s+)?([A-Za-z_][\w.]*)?/gi;
  for (const m of text.matchAll(sql)) {
    const keyword = m[1] as string;
    const target = m[2];
    if (keyword !== keyword.toUpperCase() && !target?.includes('.')) continue;
    targets.push(target ?? '?');
  }
  for (const m of text.matchAll(/\.deleteFrom\(\s*(?:'([^']+)'|"([^"]+)"|`([^`$]+)`)?/g)) {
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

describe('hard rules 2 and 8 in the text of the repository (P2-26)', { timeout: 60_000 }, () => {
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
    // A test may delete its own rows; it is not source.
    expect(rule8Problems('apps/worker/test/x.test.ts', 'DELETE FROM core.asset')).toEqual([]);
  });

  it('rule 2: the DATOMS host is named in the DATOMS client only, and the API, web and shared code name no DATOMS access variable', () => {
    // The client does name it: the scan sees the real thing.
    expect(files.some((f) => DATOMS_HOST_ALLOWED(f.name) && DATOMS_HOST.test(f.text))).toBe(true);
    const found = files.flatMap((f) =>
      rule2Problems(f.name, f.text).map((what) => `${f.name}: ${what}`),
    );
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
