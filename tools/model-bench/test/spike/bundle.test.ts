import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';
import { withoutApsVariables } from '../../src/lib/aps.js';

/**
 * THE SPIKE'S COMMANDS AS THEY RUN ON THE DAY (P2-41a-PREP): bundled by `vite.spike.config.ts`, each one loads and
 * answers a call without its arguments with its usage (exit 2), before any request. The environment has no
 * credential, so nothing could reach Autodesk even by mistake.
 */
const bench = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const run = promisify(execFile);

async function usageOf(
  command: string,
  args: string[] = [],
): Promise<{ code: number; stderr: string }> {
  try {
    await run(process.execPath, [path.join(bench, '.cli-build/spike', `${command}.js`), ...args], {
      cwd: bench,
      env: withoutApsVariables(process.env),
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
    await build({ configFile: path.join(bench, 'vite.spike.config.ts'), logLevel: 'silent' });
  }, 180_000);

  it.each([
    ['find', [], /No application credentials/],
    ['measure', [], /--label <label> is needed/],
    ['prepare', [], /--label <label> is needed/],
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
});
