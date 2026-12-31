import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * P2-60, ADR 0025 decision 2: THE BENCH IS A DEVELOPER TOOL AND STAYS ONE.
 *
 * It holds the only code of the repository that may ask Autodesk for a write scope (`src/lib/aps.ts`). So nothing
 * that is deployed may depend on it, import from it or copy it: no app, no package, no image.
 *
 * The repository's own guard (`packages/config/test/no-conversion.guard.test.ts`, P2-40) checks the same from the
 * product's side, on every pull request: the bench's name is nowhere in what ships, nothing imports from tools/,
 * tools/ is not in the workspace. This file checks the bench's side, and runs in the bench's workflow.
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

  it("names only the product's Autodesk variables it may, and has no Autodesk SDK", () => {
    const own = [
      ...files(path.join(repo, 'tools/model-bench/src'), (name) => name.endsWith('.ts')),
      ...files(path.join(repo, 'tools/model-bench/web'), (name) => /\.(ts|html|css)$/.test(name)),
      path.join(repo, 'tools/model-bench/README.md'),
      path.join(repo, 'tools/model-bench/package.json'),
    ];
    // P2-41a-PREP (Q820): the application's pair is read in `src/lib/aps.ts` only, and the shape reader's switch is
    // named by the spike's report only; the README explains them. The connector's addresses are not variables. Any
    // other name (the service account's, above all) stays with the connector's own sign-in client.
    const allowed: Record<string, readonly string[]> = {
      AUTODESK_CLIENT_ID: ['src/lib/aps.ts', 'README.md'],
      AUTODESK_CLIENT_SECRET: ['src/lib/aps.ts', 'README.md'],
      AUTODESK_SHAPE_READER_ENABLED: ['src/spike/report.ts', 'README.md'],
      // The connector's constant naming its variables: the service account is copied by it, in tokens.ts only.
      AUTODESK_ENV: ['src/spike/tokens.ts'],
    };
    const ADDRESSES = new Set(['AUTODESK_API_ORIGIN', 'AUTODESK_TOKEN_URL']);
    const misplaced: string[] = [];
    for (const file of own) {
      const relative = path
        .relative(path.join(repo, 'tools/model-bench'), file)
        .replaceAll('\\', '/');
      for (const name of new Set(
        readFileSync(file, 'utf8').match(/\bAUTODESK_[A-Z0-9_]+/g) ?? [],
      )) {
        if (ADDRESSES.has(name)) continue;
        if (!(allowed[name] ?? []).includes(relative)) misplaced.push(`${relative}: ${name}`);
      }
    }
    expect(misplaced).toEqual([]);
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

  it('reaches the service account only where nothing is ordered (P2-41a-PREP)', () => {
    const sources = files(path.join(repo, 'tools/model-bench/src'), (name) => name.endsWith('.ts'));
    const text = (file: string) => readFileSync(file, 'utf8');
    const reaching = sources.filter((file) =>
      /autodesk-forma\/src\/sign-in|createAutodeskSignInClient/.test(text(file)),
    );
    expect(reaching.map((file) => path.basename(file))).toEqual(['tokens.ts']);
    for (const file of reaching) {
      expect(text(file), file).not.toMatch(
        /\.(ensureBucket|upload|startModelTranslation|startConversion|startIfcExport)\(|data:write|bucket:create/,
      );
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
    // The write file holds the pair only: no copy of the AUTODESK_* variables by their prefix, no service account.
    const writeFile = readFileSync(path.join(repo, 'tools/model-bench/src/lib/aps.ts'), 'utf8');
    expect(writeFile).not.toMatch(
      /startsWith\(\s*(?:['"`]AUTODESK_|SECRET_PREFIXES\s*\[\s*1\s*\])/,
    );
    expect(writeFile).not.toMatch(
      /SERVICE_ACCOUNT|createAutodeskSignInClient|autodesk-forma\/src\/sign-in/,
    );
  });
});
