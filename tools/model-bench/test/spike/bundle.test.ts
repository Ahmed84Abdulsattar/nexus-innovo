import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withoutApsVariables } from '../../src/lib/aps.js';

/**
 * THE SPIKE'S COMMANDS AS THEY RUN ON THE DAY (P2-41a-PREP): bundled by `vite.spike.config.ts`, each one loads and
 * answers a call without its arguments with its usage (exit 2), before any request. The environment has no
 * credential (or only synthetic ones that are refused before any request), so nothing could reach Autodesk.
 *
 * Built into a folder of its own under `.cli-build/` (git-ignored; under the bench, so the bundle finds the bench's
 * node_modules and its package root), never over the `.cli-build/spike/` a person may be using.
 */
const bench = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const run = promisify(execFile);
let outDir = '';

async function usageOf(
  command: string,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stderr: string }> {
  try {
    await run(process.execPath, [path.join(outDir, `${command}.js`), ...args], {
      cwd: bench,
      env: { ...withoutApsVariables(process.env), ...extraEnv },
      timeout: 60_000,
    });
    return { code: 0, stderr: '' };
  } catch (error) {
    const failed = error as { code?: number; stderr?: string };
    return { code: failed.code ?? -1, stderr: failed.stderr ?? '' };
  }
}

describe('the bundled spike commands', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await mkdir(path.join(bench, '.cli-build'), { recursive: true });
    outDir = await mkdtemp(path.join(bench, '.cli-build', 'spike-test-'));
    await build({
      configFile: path.join(bench, 'vite.spike.config.ts'),
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true },
    });
  }, 180_000);
  afterAll(async () => {
    if (outDir) await rm(outDir, { recursive: true, force: true });
  });

  it.each([
    ['find', [], /No application credentials/],
    ['measure', [], /--label <label> is needed/],
    ['prepare', [], /APS_CLIENT_ID and APS_CLIENT_SECRET/],
    ['page', [], /--label <label> is needed/],
    ['report', [], /--label <label> is needed/],
    ['report', ['--label', 'Not A Label'], /lower case letters/],
  ] as const)(
    '%s %j answers with its usage, and asks Autodesk nothing',
    async (command, args, message) => {
      const { code, stderr } = await usageOf(command, [...args]);
      expect(code).toBe(2);
      expect(stderr).toMatch(message);
      expect(stderr).toContain(`Usage: spike:${command}`);
    },
  );

  it("spike:prepare refuses the product's AUTODESK_* pair before anything else (Q821)", async () => {
    const { code, stderr } = await usageOf(
      'prepare',
      ['C:/no/such/file.rvt', '--label', 'synthetic'],
      {
        AUTODESK_CLIENT_ID: 'synthetic-app-id',
        AUTODESK_CLIENT_SECRET: 'synthetic-app-secret',
      },
    );
    expect(code).toBe(2);
    expect(stderr).toMatch(/takes APS_CLIENT_ID and APS_CLIENT_SECRET/);
    expect(stderr).not.toContain('synthetic-app');
  });
});
