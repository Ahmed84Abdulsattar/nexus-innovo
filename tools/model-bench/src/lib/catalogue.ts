import { createHash } from 'node:crypto';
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
  /**
   * The first 16 hex digits of the SHA-256 of `model.frag`: what the file IS, not when it was written. The same
   * conversion has the same version on every machine; a different file never shares one.
   */
  version: string;
}

export interface ApsEntry {
  urn: string;
  region: 'US' | 'EMEA';
  format: 'svf2' | 'svf';
  /**
   * The IFC loader Autodesk converted with, when the bench started the conversion. `null` for a URN that was
   * only recorded (a Forma model): the bench does not know how that one was made and does not guess.
   */
  conversionMethod: string | null;
}

/** Hashes already worked out, by file, size and modification time: a file is hashed once, not on every list. */
const hashes = new Map<string, string>();

async function contentVersion(file: string): Promise<string> {
  const info = await stat(file);
  const key = `${file}|${info.size}|${info.mtimeMs}`;
  let version = hashes.get(key);
  if (!version) {
    version = createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
      .slice(0, 16);
    hashes.set(key, version);
  }
  return version;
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
    const version = hasFragments ? await contentVersion(frag) : '0';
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
      conversionMethod:
        typeof raw.conversionMethod === 'string' && /^[a-z0-9]{1,16}$/.test(raw.conversionMethod)
          ? raw.conversionMethod
          : null,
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
