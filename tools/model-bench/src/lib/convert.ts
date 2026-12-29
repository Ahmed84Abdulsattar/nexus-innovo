import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as FRAGS from '@thatopen/fragments';
import {
  readModelIndex,
  storeyHeightMismatches,
  webIfcWasmDir,
  type ModelIndex,
  type StoreyHeightMismatch,
} from './ifc-index.js';
import { MODELS_OUT_DIR } from './paths.js';

/**
 * ROUTE B, THE ONE-TIME STEP: an IFC file becomes a Fragments file with That Open's `IfcImporter`.
 *
 * It runs in Node (the importer supports it: web-ifc's Node build reads the file), not in a browser.
 *
 * IN THE PRODUCT THIS IS A JOB PROCESS OF ITS OWN, started once for each model version, and NEVER code inside
 * the poll worker: a conversion holds the whole file and several times its size in memory for seconds to
 * minutes (the peak is in `convert.json`), and the worker's 60 second DATOMS poll and its leader lock must not
 * wait for that or die with it. The bench does the same: one `convert` command, one process, one file.
 *
 * THE SAME FILE GIVES THE SAME BYTES. The importer would give every conversion a random model id; here the id
 * is made from the SHA-256 of the IFC file, so converting a file twice gives two identical Fragments files
 * (a test checks it). The SHA-256 of the result is the model's version: the address of the file in the browser
 * carries it, so a cached copy can be kept for good and is never an older conversion.
 *
 * What is written for a model id, under `out/models/<id>/`:
 * - `model.frag`: the Fragments file the browser loads (compressed by the importer);
 * - `storeys.json`: the floor list (name, elevation in metres from the file's units, elements per storey);
 * - `convert.json`: what the conversion cost (time, peak memory, sizes) and with which versions.
 */

export interface ConvertRecord {
  modelId: string;
  sourceFile: string;
  sourceBytes: number;
  /** SHA-256 of the IFC file. */
  sourceSha256: string;
  fragBytes: number;
  /** SHA-256 of `model.frag`: the same for every conversion of the same file with the same versions. */
  fragSha256: string;
  /** Storeys whose `Elevation` and placement disagree (see `storeyHeightMismatches`). Empty in a sound file. */
  storeyHeightMismatches: StoreyHeightMismatch[];
  storeysBytes: number;
  /** The IfcImporter call alone: IFC bytes in, Fragments bytes out. */
  convertMs: number;
  /** Reading the floor list with web-ifc (a second, separate read of the file). */
  indexMs: number;
  /** The highest resident memory of this Node process, in bytes. Meaningful when one process converts one file. */
  peakRssBytes: number;
  where: 'node';
  nodeVersion: string;
  versions: { fragments: string; webIfc: string };
  convertedAt: string;
}

export interface ConvertResult {
  record: ConvertRecord;
  index: ModelIndex;
  outDir: string;
}

export function modelOutDir(modelId: string): string {
  return path.join(MODELS_OUT_DIR, modelId);
}

export async function convertIfc(
  ifcPath: string,
  modelId: string,
  onProgress?: (fraction: number) => void,
  outRoot: string = MODELS_OUT_DIR,
): Promise<ConvertResult> {
  const sourceBytes = (await stat(ifcPath)).size;
  const bytes = new Uint8Array(await readFile(ifcPath));

  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');

  const importer = new FRAGS.IfcImporter();
  importer.wasm = { path: webIfcWasmDir(), absolute: true };

  const convertStart = performance.now();
  const frag = await importer.process({
    id: modelGuid(sourceSha256),
    bytes,
    progressCallback: (fraction) => onProgress?.(fraction),
  });
  const convertMs = Math.round(performance.now() - convertStart);

  const indexStart = performance.now();
  const index = await readModelIndex(bytes);
  const indexMs = Math.round(performance.now() - indexStart);

  const outDir = path.join(outRoot, modelId);
  await mkdir(outDir, { recursive: true });
  const storeysJson = JSON.stringify({ modelId, ...index });
  await writeFile(path.join(outDir, 'model.frag'), frag);
  await writeFile(path.join(outDir, 'storeys.json'), storeysJson);

  const record: ConvertRecord = {
    modelId,
    sourceFile: path.basename(ifcPath),
    sourceBytes,
    sourceSha256,
    fragBytes: frag.byteLength,
    fragSha256: createHash('sha256').update(frag).digest('hex'),
    storeyHeightMismatches: storeyHeightMismatches(index),
    storeysBytes: Buffer.byteLength(storeysJson),
    convertMs,
    indexMs,
    // `maxRSS` is in kilobytes on every platform Node supports.
    peakRssBytes: process.resourceUsage().maxRSS * 1024,
    where: 'node',
    nodeVersion: process.version,
    versions: {
      fragments: await installedVersion('@thatopen/fragments'),
      webIfc: await installedVersion('web-ifc'),
    },
    convertedAt: new Date().toISOString(),
  };
  await writeFile(path.join(outDir, 'convert.json'), JSON.stringify(record, null, 2));
  return { record, index, outDir };
}

/** A model id in the shape of a UUID, made from the file's hash: the same file, the same id. */
export function modelGuid(sourceSha256: string): string {
  const hex = sourceSha256.slice(0, 32);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

async function installedVersion(packageName: string): Promise<string> {
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    let dir = path.dirname(require.resolve(packageName));
    for (let i = 0; i < 5; i++) {
      try {
        const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (manifest.name === packageName && manifest.version) return manifest.version;
      } catch {
        // No package.json at this level: look one folder up.
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Fall through.
  }
  return 'unknown';
}
