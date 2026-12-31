import path from 'node:path';
import { DOWNLOADS_DIR } from './paths.js';
import { findSample, type SampleModel } from './samples.js';

/** Where a sample's file is after `models:fetch`: its own folder, so nothing else sits next to untrusted bytes. */
export function samplePath(sample: SampleModel): string {
  return path.join(DOWNLOADS_DIR, sample.id, sample.fileName);
}

/**
 * A command's model argument is a sample id (`duplex-a`) or a path to any IFC file, such as a real Innovo building.
 * A path is resolved against the folder the command was started from (`INIT_CWD` when pnpm changed the folder).
 */
export function resolveIfcArgument(argument: string): { ifcPath: string; modelId?: string } {
  const sample = findSample(argument);
  if (sample) return { ifcPath: samplePath(sample), modelId: sample.id };
  const base = process.env['INIT_CWD'] ?? process.cwd();
  return { ifcPath: path.resolve(base, argument) };
}
