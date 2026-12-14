import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PERMISSION_KEYS } from '@nexus/shared';
import { describe, expect, it } from 'vitest';

/**
 * QA for DI-02: the three data_issue.* keys joined PERMISSION_KEYS, which is the enum of `permissions` in the
 * GET /v1/me response. The committed apps/api/openapi.json and apps/web/src/api/schema.d.ts were not regenerated, so
 * CI's "OpenAPI and generated client are up to date" step (pnpm openapi:generate, then git diff --exit-code) fails.
 * Fix: run `pnpm openapi:generate` on the DI-02 branch and commit both files.
 */
// Read the COMMITTED files (git show HEAD:...): `pnpm build` regenerates openapi.json in the working tree, so the
// working copy says nothing about what was committed (and what CI diffs against).
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const committed = (path: string): string =>
  execFileSync('git', ['show', `HEAD:${path}`], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
const openapi = committed('apps/api/openapi.json');
const webSchema = committed('apps/web/src/api/schema.d.ts');

describe('QA DI-02: generated API contract lists every permission key', () => {
  it.fails(
    'apps/api/openapi.json names data_issue.report, data_issue.read and data_issue.resolve',
    () => {
      for (const key of PERMISSION_KEYS) expect(openapi, key).toContain(`"${key}"`);
    },
  );

  it.fails('apps/web/src/api/schema.d.ts names them too', () => {
    for (const key of PERMISSION_KEYS) expect(webSchema, key).toContain(`"${key}"`);
  });

  it('every key from before DI-02 is already in both files (the gap is only the new keys)', () => {
    for (const key of PERMISSION_KEYS.filter((k) => !k.startsWith('data_issue.'))) {
      expect(openapi, key).toContain(`"${key}"`);
      expect(webSchema, key).toContain(`"${key}"`);
    }
  });
});
