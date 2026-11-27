import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AppModule, createAppModule, loadDevAuthModule } from '../src/app.module.js';
import type { AppConfig } from '../src/config/env.js';

/** Q50 (S8-01 item 3): the deployed image has no dev code, and AUTH_MODE=dev fails clearly without it. */
const config = (mode: 'entra' | 'dev'): AppConfig => ({ auth: { mode } }) as AppConfig;

const notFound = (): Promise<never> =>
  Promise.reject(
    Object.assign(
      new Error(
        "Cannot find module '/app/dist/dev/dev-auth.module.js' imported from /app/dist/app.module.js",
      ),
      {
        code: 'ERR_MODULE_NOT_FOUND',
      },
    ),
  );

describe('createAppModule without src/dev in the build', () => {
  it('fails with a clear error when AUTH_MODE=dev is set but the dev module is missing', async () => {
    await expect(createAppModule(config('dev'), notFound)).rejects.toThrow(
      /AUTH_MODE=dev is set, but the local sign-in module \(src\/dev\) is not in this build.*Unset AUTH_MODE/s,
    );
  });

  it('fails the same way when the module loads but exports no DevAuthModule', async () => {
    await expect(loadDevAuthModule(() => Promise.resolve({}))).rejects.toThrow(/not in this build/);
  });

  it('does not hide other import errors (a real bug inside the dev module)', async () => {
    const boom = new Error('syntax problem in dev-key.service');
    await expect(loadDevAuthModule(() => Promise.reject(boom))).rejects.toBe(boom);
  });

  it('never touches the dev module when AUTH_MODE is not dev', async () => {
    let touched = false;
    const module = await createAppModule(config('entra'), () => {
      touched = true;
      return notFound();
    });
    expect(module).toBe(AppModule);
    expect(touched).toBe(false);
  });

  it('loads the real dev module from source (this is how dev:local runs)', async () => {
    const module = await createAppModule(config('dev'));
    expect(module).toMatchObject({ module: AppModule });
    expect((module as { imports: unknown[] }).imports).toHaveLength(1);
  });
});

describe('API build configuration', () => {
  it('excludes src/dev from tsconfig.build.json', () => {
    const file = fileURLToPath(new URL('../tsconfig.build.json', import.meta.url));
    const json = JSON.parse(readFileSync(file, 'utf8')) as { exclude: string[] };
    expect(json.exclude).toContain('src/dev');
  });

  it('runs scripts/check-api-dist.mjs in the api build', () => {
    const pkg = JSON.parse(
      readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
    ) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['build']).toContain('check-api-dist.mjs');
  });
});

describe('scripts/check-api-dist.mjs', () => {
  const script = fileURLToPath(new URL('../../../scripts/check-api-dist.mjs', import.meta.url));
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const dist = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'nexus-api-dist-'));
    dirs.push(d);
    writeFileSync(join(d, 'main.js'), '');
    return d;
  };
  const run = (d: string): { status: number | null; out: string } => {
    const r = spawnSync(process.execPath, [script, d], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };

  it('passes a dist without dev code', () => {
    expect(run(dist()).status).toBe(0);
  });

  it('fails when dist/dev exists', () => {
    const d = dist();
    mkdirSync(join(d, 'dev'));
    const r = run(d);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/[\\/]dev exists/);
  });

  it('fails when a dev module file is anywhere in dist', () => {
    const d = dist();
    mkdirSync(join(d, 'common'));
    writeFileSync(join(d, 'common', 'dev-auth.controller.js'), '');
    expect(run(d).status).toBe(1);
  });

  it('fails when there is no dist at all', () => {
    expect(run(join(tmpdir(), 'nexus-no-such-dist')).status).toBe(1);
  });
});
