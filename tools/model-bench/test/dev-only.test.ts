import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * P2-60, ADR 0025 decision 2: THE BENCH IS A DEVELOPER TOOL AND STAYS ONE.
 *
 * It holds the only code of the repository that may ask Autodesk for a write scope (`src/lib/aps.ts`). So nothing
 * that is deployed may depend on it or copy it: no app, no package, no image.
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
