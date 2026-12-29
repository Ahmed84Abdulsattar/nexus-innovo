import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * P2-60, ADR 0025 decision 2: THE BENCH IS A DEVELOPER TOOL AND STAYS ONE.
 *
 * It holds the only code of the repository that may ask Autodesk for a write scope (`src/lib/aps.ts`). So nothing
 * that is deployed may depend on it, import from it or copy it: no app, no package, no image.
 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function files(dir: string, wanted: (name: string) => boolean, found: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.turbo' || name === '.git')
      continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files(full, wanted, found);
    else if (wanted(name)) found.push(full);
  }
  return found;
}

describe('the model bench is never part of the product', () => {
  it('is a private package that nothing else depends on', () => {
    const own = JSON.parse(
      readFileSync(path.join(repo, 'tools/model-bench/package.json'), 'utf8'),
    ) as { private?: boolean };
    expect(own.private).toBe(true);
    const manifests = [
      path.join(repo, 'package.json'),
      ...['apps', 'packages', 'db'].flatMap((dir) =>
        files(path.join(repo, dir), (name) => name === 'package.json'),
      ),
    ];
    expect(manifests.length).toBeGreaterThan(5);
    for (const manifest of manifests) {
      expect(readFileSync(manifest, 'utf8'), manifest).not.toContain('@nexus/model-bench');
    }
  });

  it('is outside the pnpm workspace, with a lockfile of its own', () => {
    // The terms of the repository's no-conversion guard (P2-40b) for its one named exception.
    const workspace = readFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'utf8')
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'));
    expect(workspace.filter((line) => /tools/.test(line))).toEqual([]);
    // No importer of the product's lockfile is under tools/.
    expect(readFileSync(path.join(repo, 'pnpm-lock.yaml'), 'utf8')).not.toMatch(/^ {2}tools\//m);
    expect(readFileSync(path.join(repo, 'tools/model-bench/pnpm-lock.yaml'), 'utf8')).toContain(
      'web-ifc',
    );
  });

  it('is named nowhere in the product, its database, its infrastructure or its other workflows', () => {
    const named = ['apps', 'packages', 'db', 'infra', '.github']
      .flatMap((dir) => files(path.join(repo, dir), () => true))
      .concat(files(repo, (name) => /^Dockerfile/.test(name)))
      .filter((file) => !/\.(png|jpg|jpeg|gif|ico|woff2?|ttf|pdf|xlsx|docx|zip|gz)$/i.test(file))
      .filter((file) => readFileSync(file, 'utf8').includes('model-bench'))
      .map((file) => path.relative(repo, file).replace(/\\/g, '/'));
    // Its own workflow is the one place.
    expect(named).toEqual(['.github/workflows/model-bench.yml']);
  });

  it("never names the product's Autodesk variables and has no Autodesk SDK", () => {
    const own = [
      ...files(path.join(repo, 'tools/model-bench/src'), (name) => name.endsWith('.ts')),
      ...files(path.join(repo, 'tools/model-bench/web'), (name) => /\.(ts|html|css)$/.test(name)),
      path.join(repo, 'tools/model-bench/README.md'),
      path.join(repo, 'tools/model-bench/package.json'),
    ];
    for (const file of own) {
      // Only its own `APS_*` variables. (This test file is not in the list: it has to name the pattern.)
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/AUTODESK_/);
    }
    const manifest = JSON.parse(
      readFileSync(path.join(repo, 'tools/model-bench/package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    // The Autodesk viewer is a script of Autodesk's own site, loaded by the page at run time; nothing is installed.
    expect(names.filter((name) => /autodesk|forge|aps-sdk|@aps_sdk/i.test(name))).toEqual([]);
    expect(names).not.toContain('@nexus/config');
  });

  it('is in no image and no deployment', () => {
    const builds = [
      ...files(repo, (name) => /^Dockerfile/.test(name) || name === 'docker-compose.yml'),
      ...files(path.join(repo, 'infra'), (name) => /\.(bicep|bicepparam|sh)$/.test(name)),
      ...files(path.join(repo, '.github/workflows'), (name) =>
        /^(deploy|release|build-web)/.test(name),
      ),
    ];
    expect(builds.length).toBeGreaterThan(3);
    for (const build of builds) {
      const text = readFileSync(build, 'utf8');
      expect(text, build).not.toMatch(/model-bench/);
      expect(text, build).not.toMatch(/\btools\//);
    }
  });

  it('is kept out of every image by .dockerignore', () => {
    // The Dockerfiles copy the whole build context (`COPY . .`): what is not ignored is in the image.
    const ignored = readFileSync(path.join(repo, '.dockerignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
    expect(ignored).toContain('tools');
    // No later line may bring it back.
    expect(ignored.filter((line) => line.startsWith('!') && /tools/.test(line))).toEqual([]);
  });

  it('is imported by nothing in apps/ or packages/', () => {
    const sources = ['apps', 'packages'].flatMap((dir) =>
      files(path.join(repo, dir), (name) => /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx)$/.test(name)),
    );
    expect(sources.length).toBeGreaterThan(100);
    // An import, a dynamic import or a require whose path names the bench or reaches into tools/.
    const reachesIn =
      /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"`](?:@nexus\/model-bench|[^'"`]*(?:^|\/)tools\/[^'"`]*)['"`]/;
    const offenders = sources.filter((file) => reachesIn.test(readFileSync(file, 'utf8')));
    expect(offenders.map((file) => path.relative(repo, file))).toEqual([]);

    // The check itself is checked: these are the shapes it must catch.
    for (const line of [
      "import { ApsClient } from '@nexus/model-bench';",
      "import x from '../../tools/model-bench/src/lib/aps.js';",
      "const x = await import('../../../tools/model-bench/src/lib/aps');",
      "const x = require('../../tools/model-bench/src/lib/aps');",
      "import '../../tools/model-bench/src/lib/aps.js';",
    ]) {
      expect(reachesIn.test(line), line).toBe(true);
    }
    expect(reachesIn.test("import { tools } from './tools.js';")).toBe(false);
    expect(reachesIn.test("import x from '@nexus/shared';")).toBe(false);
  });

  it('gives the browser of a run no APS variable, and reads them in one place', () => {
    const sources = files(path.join(repo, 'tools/model-bench/src'), (name) => name.endsWith('.ts'));
    const text = (file: string) => readFileSync(file, 'utf8');
    // Every place that starts a browser hands it a cleaned environment.
    const launching = sources.filter((file) => /chromium\.launch\(/.test(text(file)));
    expect(launching.length).toBeGreaterThan(0);
    for (const file of launching) {
      const launches = text(file).match(/chromium\.launch\(\{[^}]*\}/g) ?? [];
      expect(launches.length, file).toBeGreaterThan(0);
      for (const launch of launches) expect(launch, file).toContain('env: withoutApsVariables()');
    }
    // No command reads the credentials straight from the environment: only `takeApsCredentials` does.
    const reading = sources
      .filter((file) =>
        /readApsCredentials\(process\.env\)|process\.env\[?['"`.]*APS_/.test(text(file)),
      )
      .map((file) => path.relative(repo, file).replaceAll('\\', '/'));
    expect(reading).toEqual([]);
  });

  it('keeps the write scopes in one file', () => {
    const sources = [
      ...files(path.join(repo, 'tools/model-bench/src'), (name) => name.endsWith('.ts')),
      ...files(path.join(repo, 'tools/model-bench/web'), (name) => name.endsWith('.ts')),
    ];
    const withWriteScope = sources
      .filter((file) => /data:write|bucket:create|designdata\/job/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(repo, file).replaceAll('\\', '/'));
    expect(withWriteScope).toEqual(['tools/model-bench/src/lib/aps.ts']);
  });
});
