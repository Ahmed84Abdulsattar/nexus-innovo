import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ConvertRecord } from './convert.js';
import { isModelId, MODELS_OUT_DIR } from './paths.js';

/** What the bench knows about one model: which routes can show it. Read from `out/models/<id>/`. */
export interface ModelEntry {
  id: string;
  /** Route B: `model.frag` and `storeys.json` exist. */
  hasFragments: boolean;
  /** Route A: `aps.json` exists (written by `aps:prepare` or `aps:use-urn`). */
  hasUrn: boolean;
  /** Changes when the model is converted again, so a cached file of an older conversion is never shown. */
  version: string;
}

export interface ApsEntry {
  urn: string;
  region: 'US' | 'EMEA';
  format: 'svf2' | 'svf';
}

export async function listModels(root: string = MODELS_OUT_DIR): Promise<ModelEntry[]> {
  if (!existsSync(root)) return [];
  const entries: ModelEntry[] = [];
  for (const dirent of await readdir(root, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !isModelId(dirent.name)) continue;
    const dir = path.join(root, dirent.name);
    const frag = path.join(dir, 'model.frag');
    const hasFragments = existsSync(frag) && existsSync(path.join(dir, 'storeys.json'));
    const hasUrn = existsSync(path.join(dir, 'aps.json'));
    if (!hasFragments && !hasUrn) continue;
    const version = hasFragments ? Math.round((await stat(frag)).mtimeMs).toString(36) : '0';
    entries.push({ id: dirent.name, hasFragments, hasUrn, version });
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}

export async function readApsEntry(
  modelId: string,
  root: string = MODELS_OUT_DIR,
): Promise<ApsEntry | null> {
  if (!isModelId(modelId)) return null;
  try {
    const raw = JSON.parse(
      await readFile(path.join(root, modelId, 'aps.json'), 'utf8'),
    ) as Partial<ApsEntry>;
    if (typeof raw.urn !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw.urn)) return null;
    return {
      urn: raw.urn,
      region: raw.region === 'EMEA' ? 'EMEA' : 'US',
      format: raw.format === 'svf' ? 'svf' : 'svf2',
    };
  } catch {
    return null;
  }
}

export async function readConvertRecord(
  modelId: string,
  root: string = MODELS_OUT_DIR,
): Promise<ConvertRecord | null> {
  try {
    return JSON.parse(
      await readFile(path.join(root, modelId, 'convert.json'), 'utf8'),
    ) as ConvertRecord;
  } catch {
    return null;
  }
}
