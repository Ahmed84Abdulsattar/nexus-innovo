import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as FRAGS from '@thatopen/fragments';
import { readModelIndex, webIfcWasmDir, type ModelIndex } from './ifc-index.js';
import { MODELS_OUT_DIR } from './paths.js';

/**
 * ROUTE B, THE ONE-TIME STEP: an IFC file becomes a Fragments file with That Open's `IfcImporter`.
 *
 * It runs in Node (the importer supports it: web-ifc's Node build reads the file), not in a browser. In the
 * product this would be a worker job that runs once for each model version.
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
  fragBytes: number;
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
): Promise<ConvertResult> {
  const sourceBytes = (await stat(ifcPath)).size;
  const bytes = new Uint8Array(await readFile(ifcPath));

  const importer = new FRAGS.IfcImporter();
  importer.wasm = { path: webIfcWasmDir(), absolute: true };

  const convertStart = performance.now();
  const frag = await importer.process({
    bytes,
    progressCallback: (fraction) => onProgress?.(fraction),
  });
  const convertMs = Math.round(performance.now() - convertStart);

  const indexStart = performance.now();
  const index = await readModelIndex(bytes);
  const indexMs = Math.round(performance.now() - indexStart);

  const outDir = modelOutDir(modelId);
  await mkdir(outDir, { recursive: true });
  const storeysJson = JSON.stringify({ modelId, ...index });
  await writeFile(path.join(outDir, 'model.frag'), frag);
  await writeFile(path.join(outDir, 'storeys.json'), storeysJson);

  const record: ConvertRecord = {
    modelId,
    sourceFile: path.basename(ifcPath),
    sourceBytes,
    fragBytes: frag.byteLength,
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
