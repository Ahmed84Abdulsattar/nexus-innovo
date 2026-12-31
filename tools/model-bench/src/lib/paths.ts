import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where the bench keeps its files. Everything it downloads or makes is under two folders of this package that git
 * ignores: `models/` (IFC files that were downloaded) and `out/` (what was made from a model, and the results).
 */

/**
 * `tools/model-bench`. This file runs from `.cli-build/src/lib/`, from a bundle of the spike in `.cli-build/spike/`
 * (P2-41a-PREP) or, in tests, from `src/lib/`. Built code: the folder that holds `.cli-build`.
 */
export function packageRootOf(here: string, sep: string = path.sep): string {
  // A folder named exactly `.cli-build` (not `.cli-build-old`), the last one on the path.
  const parts = here.split(sep);
  const built = parts.lastIndexOf('.cli-build');
  return built > 0 ? parts.slice(0, built).join(sep) : path.resolve(here, '../..');
}

export const PACKAGE_ROOT = packageRootOf(path.dirname(fileURLToPath(import.meta.url)));

/** Downloaded sample files, one folder each. Their content is untrusted data: it is only read as bytes. */
export const DOWNLOADS_DIR = path.join(PACKAGE_ROOT, 'models', 'downloads');

/** One folder per model id: `model.frag`, `storeys.json`, `convert.json` and, after `aps:prepare`, `aps.json`. */
export const MODELS_OUT_DIR = path.join(PACKAGE_ROOT, 'out', 'models');

/** The results of the measurement runs. */
export const RESULTS_DIR = path.join(PACKAGE_ROOT, 'out', 'results');

/**
 * The spike P2-41a (`src/spike/`): `<label>.target.json` (what is read), `<label>.json` and `.md` (`spike:measure`),
 * `<label>.page-<viewer>.json` (the page), `<label>.network-<viewer>.json` and `<label>.csp.json` (the hosts),
 * `<label>.report.md` (`spike:report`), and `<label>/raw/` (the derivative files as Autodesk gave them). Git-ignored:
 * a real Innovo model's findings never leave this machine.
 */
export const SPIKE_DIR = path.join(PACKAGE_ROOT, 'out', 'spike');

/** The built bench page (`vite build`). */
export const WEB_DIST_DIR = path.join(PACKAGE_ROOT, 'dist', 'web');

/** The bench's own port. Never 3000, 5173 or 5671 to 5673, which belong to the app. */
export const DEFAULT_PORT = 8790;

/**
 * A model id is the file name in lower case, with everything that is not a letter or a digit turned into a dash.
 * It is used as a folder name and in addresses, so nothing else may be in it.
 */
export function modelIdFromFile(file: string): string {
  const id = path
    .basename(file)
    .replace(/\.ifc$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (id === '')
    throw new Error(`Cannot make a model id from the file name "${path.basename(file)}".`);
  return id.slice(0, 60);
}

export function isModelId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,59}$/.test(value);
}
