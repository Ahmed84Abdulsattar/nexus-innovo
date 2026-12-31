import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { UsageError, flag } from '../../lib/args.js';
import { SPIKE_DIR } from '../../lib/paths.js';
import type { SpikeTarget } from '../shared/types.js';

/** A label names the files of one model under `out/spike/`: lower case, digits and dashes. */
export const isLabel = (value: string): boolean => /^[a-z0-9][a-z0-9-]{0,59}$/.test(value);

export function labelFlag(required = true): string | undefined {
  const label = flag('label');
  if (label === undefined) {
    if (required)
      throw new UsageError('--label <label> is needed (lower case, digits and dashes).');
    return undefined;
  }
  if (!isLabel(label))
    throw new UsageError('--label: lower case letters, digits and dashes only, 60 at most.');
  return label;
}

/** Every `--label <label>` given (at least one, each checked, no repeat), in the order given. */
export function labelsFlag(argv: readonly string[] = process.argv): string[] {
  const labels: string[] = [];
  argv.forEach((arg, i) => {
    if (arg !== '--label') return;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--'))
      throw new UsageError('--label needs a value.');
    if (!isLabel(value))
      throw new UsageError('--label: lower case letters, digits and dashes only, 60 at most.');
    if (!labels.includes(value)) labels.push(value);
  });
  if (labels.length === 0)
    throw new UsageError('--label <label> is needed (lower case, digits and dashes).');
  if (labels.length > 6) throw new UsageError('Six models at most in one report.');
  return labels;
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  if (!existsSync(file)) return null;
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

export const spikeFile = (label: string, suffix: string, dir = SPIKE_DIR): string =>
  path.join(dir, `${label}${suffix}`);

export async function readTarget(label: string): Promise<SpikeTarget> {
  const target = await readJsonFile<SpikeTarget>(spikeFile(label, '.target.json'));
  if (!target) {
    throw new UsageError(
      `No target for "${label}". Run spike:find --label ${label} (or spike:measure --urn <urn> --label ${label}).`,
    );
  }
  return target;
}

/** Runs a command: a usage error exits 2 with its message; any other error exits 1 with its name only. */
export function run(main: () => Promise<void>, usage: string): void {
  main().catch((error: unknown) => {
    if (error instanceof UsageError) {
      console.error(error.message);
      console.error(usage);
      process.exit(2);
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    // Messages of the bench and of the connector name steps and statuses, never a value of Autodesk's.
    console.error(`spike: ${message}`);
    process.exit(1);
  });
}
