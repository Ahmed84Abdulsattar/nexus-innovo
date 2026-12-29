import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ApsClient, ApsError, exportIfc, takeApsCredentials, type ApsRegion } from '../lib/aps.js';
import { readModelIndex, storeyHeightMismatches } from '../lib/ifc-index.js';
import { DOWNLOADS_DIR, isModelId, RESULTS_DIR } from '../lib/paths.js';

/**
 * `pnpm --dir tools/model-bench aps:ifc-export --urn <rvt version urn> --id <model id> --confirm [--region US|EMEA] [--export-setting <name>]`
 *
 * THE RVT TO IFC SPIKE (Q558, option b). Route B needs an IFC file, and Innovo's models live in Forma as Revit
 * files. This asks Autodesk's Model Derivative service for ONE IFC derivative of a Revit file version it already
 * holds, waits for it, downloads it and reads its floor list. It answers three questions with real numbers:
 * how long the export takes, how big the IFC is, and whether the storeys are in it.
 *
 * DO NOT RUN IT YET. It needs the APS application's credentials AND a real building's URN, and it starts a paid
 * job at Autodesk (one Model Derivative job; `--confirm` says you know). It is here so the spike is one command
 * on the day both exist. Until then it has only ever talked to the fake Autodesk of the tests.
 *
 * - The job is never forced: forcing would delete the derivatives the model has, the SVF2 that Forma made among
 *   them. The IFC is added beside them.
 * - It needs a write scope (`EXPORT_SCOPES` in `lib/aps.ts`), and the APS application must be allowed into the Autodesk account that holds
 *   the model (a custom integration in the account's admin). The product's connector has neither: see the
 *   report, "Decision inputs beside the timings".
 * - The IFC file goes to `models/downloads/<id>/` and the numbers to `out/results/ifc-export-<id>.json`. Both
 *   folders are git-ignored: a real building's file and its numbers are never committed.
 * - Prints the result on standard output; the steps go to standard error. No credential, token or cookie is
 *   printed or written.
 */
/**
 * The value after `--name`. A value that starts with `--` is the next flag, not a value: `--id --confirm` must
 * not take "--confirm" as the model id and then start the paid job without the confirmation (review N3).
 */
function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`--${name} needs a value.`);
    process.exit(2);
  }
  return value;
}

async function main(): Promise<void> {
  const urn = flag('urn')?.replace(/^urn:/, '');
  const modelId = flag('id');
  const region: ApsRegion = flag('region')?.toUpperCase() === 'EMEA' ? 'EMEA' : 'US';
  const exportSettingName = flag('export-setting');
  if (
    !urn ||
    !/^[A-Za-z0-9_-]+$/.test(urn) ||
    !modelId ||
    !isModelId(modelId) ||
    (exportSettingName !== undefined && !/^[\w .()+-]{1,80}$/.test(exportSettingName))
  ) {
    console.error(
      'Usage: aps:ifc-export --urn <base64 urn of a Revit file version> --id <model id> --confirm ' +
        '[--region US|EMEA] [--export-setting <name of an IFC export setting saved in the Revit file>]',
    );
    process.exit(2);
  }
  if (!process.argv.includes('--confirm')) {
    console.error(
      'This starts one paid Model Derivative job at Autodesk on a real model. Add --confirm when that is meant.',
    );
    process.exit(2);
  }

  // Read once and taken out of the environment.
  const client = new ApsClient(takeApsCredentials());
  const dir = path.join(DOWNLOADS_DIR, modelId);
  await mkdir(dir, { recursive: true });
  const destination = path.join(dir, `${modelId}.ifc`);

  const result = await exportIfc(client, {
    urn,
    region,
    destination,
    ...(exportSettingName ? { exportSettingName } : {}),
    onStep: (message) => process.stderr.write(`  ${message}\n`),
  });

  // The file came from outside: it is only read as bytes, by the same reader as every other IFC.
  const index = await readModelIndex(new Uint8Array(await readFile(destination)));
  const summary = {
    modelId,
    region,
    exportSettingName: exportSettingName ?? null,
    reused: result.reused,
    exportMs: result.exportMs,
    downloadMs: result.downloadMs,
    ifcBytes: result.ifcBytes,
    schema: index.schema,
    storeys: index.storeys.map((storey) => ({
      name: storey.name,
      elevationM: storey.elevationM,
      placementZM: storey.placementZM,
      elementCount: storey.elementCount,
    })),
    elementsOutsideStoreys: index.elementsOutsideStoreys,
    storeyHeightMismatches: storeyHeightMismatches(index),
    exportedAt: new Date().toISOString(),
  };
  await mkdir(RESULTS_DIR, { recursive: true });
  await writeFile(
    path.join(RESULTS_DIR, `ifc-export-${modelId}.json`),
    JSON.stringify(summary, null, 2),
  );

  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  console.log(
    [
      `IFC export of ${modelId}`,
      result.reused
        ? '  export:   — (Autodesk already had an IFC of this version; no job was started)'
        : `  export:   ${seconds(result.exportMs)} (as seen by polling)`,
      `  download: ${seconds(result.downloadMs)}, ${(result.ifcBytes / 1024 / 1024).toFixed(2)} MB`,
      `  schema:   ${index.schema}`,
      `  storeys:  ${index.storeys.length}` +
        (index.storeys.length === 0 ? '  (NONE: route B would have no floor list)' : ''),
      ...index.storeys.map(
        (storey) =>
          `    ${storey.name ?? '—'}: ${storey.placementZM ?? storey.elevationM ?? '—'} m, ${storey.elementCount} elements`,
      ),
      `  elements outside storeys: ${index.elementsOutsideStoreys}`,
      `  storeys whose elevation and placement disagree: ${summary.storeyHeightMismatches.length}`,
      `Next: pnpm --dir tools/model-bench convert ${destination} --id ${modelId}`,
    ].join('\n'),
  );
}

main().catch((error: unknown) => {
  // An ApsError's message holds the step and the status only. Anything else is reduced to its message.
  console.error(
    error instanceof ApsError ? error.message : error instanceof Error ? error.message : 'failed',
  );
  process.exit(1);
});
