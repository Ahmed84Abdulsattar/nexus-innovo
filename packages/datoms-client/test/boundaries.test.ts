import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Acceptance checks for S2-02:
// 1. Nothing outside packages/datoms-client/scripts/ calls GET /assets/{id}/data/latest (ADR 0010).
// 2. DATOMS JSON field names live only in src/mapping.ts.

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..');
const repo = join(pkg, '..', '..');

const SKIP = new Set([
  'node_modules',
  'dist',
  '.cli-build',
  'build',
  '.turbo',
  'coverage',
  'fixtures',
  '.git',
  '.claude',
]);

function* tsFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* tsFiles(p);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) yield p;
  }
}

const rel = (p: string) => relative(repo, p).split(sep).join('/');

// These tests read source files across the repo; under a full parallel run that can pass the 5 s default.
const WALK_TIMEOUT_MS = 30_000;

describe('data/latest is CLI-only', { timeout: WALK_TIMEOUT_MS }, () => {
  it('no file outside packages/datoms-client/scripts/ mentions the endpoint or a getLatest call', () => {
    const offenders: string[] = [];
    for (const dir of ['apps', 'packages']) {
      for (const file of tsFiles(join(repo, dir))) {
        const r = rel(file);
        if (r.startsWith('packages/datoms-client/scripts/')) continue;
        if (r === 'packages/datoms-client/test/boundaries.test.ts') continue;
        const text = readFileSync(file, 'utf8');
        if (/data\/latest|getLatestForAsset/.test(text)) offenders.push(r);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the scripts do use it (so this check is not vacuous)', () => {
    const text = readFileSync(join(pkg, 'scripts', 'live.ts'), 'utf8');
    expect(text).toMatch(/data\/latest/);
  });
});

/**
 * DATOMS Customer Events paths other than the organisation-wide list: `/assets/<id>/events`, `/sites/<id>/events`
 * and `/events/<id>`, with the id as a literal, a `${...}` template part, a `{name}` or a `:name` (ADR 0015 section 1,
 * gap analysis P21). Escaped here so this file does not match itself. Nexus's own routes always start with `/v1`
 * (`/v1/assets/{assetId}/events`, described in `@nexus/shared`), DATOMS paths never do, so a `/v1` prefix is skipped.
 */
const CLI_ONLY_EVENTS_PATH = [
  /(?<!\/v1)\/(?:assets|sites)\/(?:\$\{[^}\n]*\}|\{[A-Za-z]+\}|:[A-Za-z]+|[A-Za-z0-9_-]+)\/events\b/,
  /(?<!\/v1)\/events\/(?:\$\{|\{[A-Za-z]+\}|:[A-Za-z]|[0-9]+\b)/,
];

describe(
  'per-asset, per-site and single-event events paths are CLI-only (ADR 0015, P21)',
  { timeout: WALK_TIMEOUT_MS },
  () => {
    // apps/api and apps/web are not scanned: they serve Nexus's own `/v1/events` routes (one of them is
    // `/v1/assets/{assetId}/events`, same shape) and cannot reach DATOMS at all (they may not import the client or
    // the connectors: packages/config/eslint/boundaries.js). Everything that can reach DATOMS is scanned.
    it('no file in apps/worker or packages/ outside packages/datoms-client/scripts/ mentions them', () => {
      const offenders: string[] = [];
      const roots = [join(repo, 'apps', 'worker'), join(repo, 'packages')];
      for (const root of roots) {
        for (const file of tsFiles(root)) {
          const r = rel(file);
          if (r.startsWith('packages/datoms-client/scripts/')) continue;
          if (r === 'packages/datoms-client/test/boundaries.test.ts') continue;
          const text = readFileSync(file, 'utf8');
          if (CLI_ONLY_EVENTS_PATH.some((re) => re.test(text))) offenders.push(r);
        }
      }
      expect(offenders).toEqual([]);
    });

    it('the scripts do use them (so this check is not vacuous)', () => {
      const text = readFileSync(join(pkg, 'scripts', 'guards.ts'), 'utf8');
      for (const re of CLI_ONLY_EVENTS_PATH) expect(text).toMatch(re);
    });
  },
);

describe('DATOMS field names live only in src/mapping.ts', { timeout: WALK_TIMEOUT_MS }, () => {
  const FIELD_NAMES = [
    'category_name',
    'category_id',
    'lifecycle_status',
    'asset_info',
    'created_at',
    'total_pages',
    'asset_ids',
    'asset_id',
    // Customer Events (D21-03b)
    'trigger_type',
    'entity_type',
    'entity_id',
    'generated_at',
    'recorded_at',
    'rule_template_name',
    'rule_params',
    'total_capped',
    // List Sites (D21-06) and the asset site and position fields
    'latitude',
    'longitude',
    'site_id',
    'site_name',
  ];
  it('no other file under src/ uses them', () => {
    const offenders: string[] = [];
    for (const file of tsFiles(join(pkg, 'src'))) {
      if (file.endsWith(`${sep}mapping.ts`)) continue;
      const text = readFileSync(file, 'utf8');
      for (const f of FIELD_NAMES) {
        if (new RegExp(`\\b${f}\\b`).test(text)) offenders.push(`${rel(file)}: ${f}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
