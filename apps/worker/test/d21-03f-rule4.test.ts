import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * D21-03f, CLAUDE.md rule 4 (users never add DATOMS calls): the events calls come only from the worker's events job,
 * on its own schedule. The API (bell, lists, device card) cannot reach DATOMS at all, so API traffic can never add an
 * `events.list` row to `integration.api_call`. (The ESLint import rules cover `@nexus/datoms-client`; this also covers
 * the connector package and the worker's own call sites.)
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(root, p).replaceAll('\\', '/');
/** A static import or export, a dynamic `import(...)` or a `require(...)` of a DATOMS package. */
const DATOMS_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)['"`]@nexus\/(?:datoms-client|connectors-datoms)/;

// These tests read source files across the repo; under a full parallel run that can pass the 5 s default.
const WALK_TIMEOUT_MS = 30_000;

describe(
  'rule 4: only the worker events job reads DATOMS events',
  { timeout: WALK_TIMEOUT_MS },
  () => {
    it('the API has no runtime DATOMS dependency and its source imports none (so its traffic makes no DATOMS call)', () => {
      const pkg = JSON.parse(readFileSync(join(root, 'apps/api/package.json'), 'utf8')) as Record<
        string,
        Record<string, string> | undefined
      >;
      // Runtime dependencies only: the API's tests may seed with the fixture connector (a dev dependency).
      // The one connector the API runs with is Autodesk's (P2-38): it only makes the viewer token, through
      // `@nexus/connectors-autodesk-forma/sign-in` (the lint rule in packages/config keeps it to that), and one
      // token is shared by all users, so user count does not change the calls to Autodesk either.
      expect(
        Object.keys(pkg['dependencies'] ?? {}).filter((d) => /datoms|connectors-/.test(d)),
      ).toEqual(['@nexus/connectors-autodesk-forma']);
      const offenders = files(join(root, 'apps/api/src')).filter((f) =>
        DATOMS_IMPORT.test(readFileSync(f, 'utf8')),
      );
      expect(offenders.map(rel)).toEqual([]);
    });

    it('in the worker, only the events runner reads events (through the one connector handle)', () => {
      const callers = files(join(root, 'apps/worker/src')).filter((f) =>
        /\.readEvents\b/.test(readFileSync(f, 'utf8')),
      );
      expect(callers.map(rel).sort()).toEqual([
        'apps/worker/src/events/events-runner.ts',
        'apps/worker/src/jobs/worker-connector.ts',
      ]);
    });

    it('the worker events module never imports the DATOMS client or connector package', () => {
      const offenders = files(join(root, 'apps/worker/src/events')).filter((f) =>
        DATOMS_IMPORT.test(readFileSync(f, 'utf8')),
      );
      expect(offenders.map(rel)).toEqual([]);
    });
  },
);
