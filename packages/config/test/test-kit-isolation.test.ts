import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * P2-04, ADR 0020 decision 15: the connector test kit (`packages/connectors/core/testing`, synthetic connectors and
 * made-up fixtures) can never run in an app. The lint rule is tested in boundaries.test.ts; this file checks the
 * rest: nothing that runs mentions the kit in any form, and the kit is not part of what is shipped.
 */

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SKIP_DIRS = new Set(['node_modules', 'dist', '.turbo', 'coverage', '.cli-build', 'build']);
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|json|ya?ml|bicep|sh|ps1)$/;

function files(dir: string, out: string[] = []): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else out.push(path);
  }
  return out;
}

const rel = (path: string): string => relative(root, path).split(sep).join('/');
const dirs = (parent: string): string[] =>
  readdirSync(join(root, parent))
    .map((name) => join(root, parent, name))
    .filter((path) => statSync(path).isDirectory());

/** Every folder whose files can run outside a test. */
function runTimeFiles(): string[] {
  const packages = [
    ...dirs('apps'),
    ...dirs('packages'),
    ...dirs('packages/connectors'),
    join(root, 'db'),
  ];
  const out: string[] = [];
  for (const pkg of packages) {
    files(join(pkg, 'src'), out);
    files(join(pkg, 'scripts'), out);
  }
  files(join(root, 'scripts'), out);
  files(join(root, 'infra'), out);
  return out.filter((path) => CODE.test(path));
}

/**
 * Any way of naming the kit: the package entry (whole or built from parts, so any sub-path of the core package),
 * a path into its folder, or one of its synthetic connectors.
 */
const KIT_MENTION =
  /connectors-core\/|connectors[\\/]core[\\/]testing|core[\\/]testing[\\/]|Synthetic(DailyFact|Camera|ModelSource)Connector|AUTODESK_SHAPED_FIXTURE/;

describe('the connector test kit cannot reach run time', () => {
  const sources = runTimeFiles();

  it('finds the run-time source files (the scan is not empty)', () => {
    const names = sources.map(rel);
    expect(names.length).toBeGreaterThan(100);
    expect(names).toContain('apps/worker/src/main.ts');
    expect(names).toContain('apps/worker/src/config/env.ts');
    expect(names).toContain('packages/connectors/core/src/index.ts');
    // The kit itself and the tests are not run-time files.
    expect(names.some((name) => name.startsWith('packages/connectors/core/testing/'))).toBe(false);
    expect(names.some((name) => /(^|\/)test\//.test(name) && !name.includes('/src/'))).toBe(false);
  });

  it('no run-time file mentions the kit: no import, no dynamic path, no setting, no environment variable', () => {
    const offenders = sources
      .filter((path) => KIT_MENTION.test(readFileSync(path, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('no Dockerfile, compose file or root script copies or names the kit', () => {
    const others = [
      ...['apps/api/Dockerfile', 'apps/worker/Dockerfile', 'db/Dockerfile', 'docker-compose.yml'],
      ...['package.json', 'turbo.json', '.env.example', '.dockerignore'],
    ];
    const offenders = others.filter((name) => {
      try {
        return KIT_MENTION.test(readFileSync(join(root, name), 'utf8'));
      } catch {
        return false; // the file does not exist
      }
    });
    expect(offenders).toEqual([]);
  });

  it('the core package ships only dist, and the kit is outside it', () => {
    const pkg = JSON.parse(
      readFileSync(join(root, 'packages/connectors/core/package.json'), 'utf8'),
    ) as { files: string[]; exports: Record<string, { default: string }>; dependencies?: object };
    // `pnpm deploy` (the worker image) copies only `files`.
    expect(pkg.files).toEqual(['dist']);
    expect(pkg.exports['./testing']?.default).toBe('./testing/index.ts');
    expect(pkg.exports['.']?.default).toBe('./dist/index.js');
    // The build of the package emits `src` only.
    const build = JSON.parse(
      readFileSync(join(root, 'packages/connectors/core/tsconfig.build.json'), 'utf8'),
    ) as { include: string[]; compilerOptions: { rootDir: string } };
    expect(build.include).toEqual(['src']);
    expect(build.compilerOptions.rootDir).toBe('src');
    // vitest, which the kit imports, is never a run-time dependency.
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('vitest');
  });

  it('the kit says what it is: every file imports only types from the package source', () => {
    const kit = files(join(root, 'packages/connectors/core/testing')).filter((p) =>
      p.endsWith('.ts'),
    );
    expect(kit.length).toBeGreaterThan(5);
    // A value import from ../src would load a second copy of the package beside dist in a consumer's test.
    const valueImports = kit.flatMap((path) =>
      [
        ...readFileSync(path, 'utf8').matchAll(
          /^import (?!type )[^;]*from '(\.\.\/)+src\/[^']*';/gm,
        ),
      ].map((m) => `${rel(path)}: ${m[0].split('\n')[0]}`),
    );
    expect(valueImports).toEqual([]);
  });
});
