import { existsSync } from 'node:fs';
import path from 'node:path';
import { convertIfc } from '../lib/convert.js';
import { isModelId, modelIdFromFile } from '../lib/paths.js';
import { resolveIfcArgument } from '../lib/samples-on-disk.js';

/**
 * `pnpm --filter @nexus/model-bench convert <sample id | path to an .ifc file> [--id <model id>]`
 *
 * Route B's one-time step. Prints what it cost. One file per run, so the peak memory is that file's.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const idFlag = args.indexOf('--id');
  const explicitId = idFlag >= 0 ? args[idFlag + 1] : undefined;
  const target = args.find((arg, i) => !arg.startsWith('--') && (idFlag < 0 || i !== idFlag + 1));
  if (!target) {
    console.error('Usage: convert <sample id | path to an .ifc file> [--id <model id>]');
    process.exit(2);
  }
  const { ifcPath, modelId: defaultId } = resolveIfcArgument(target);
  if (!existsSync(ifcPath)) {
    console.error(`No such file: ${ifcPath}. For a sample, run "models:fetch" first.`);
    process.exit(2);
  }
  const modelId = explicitId ?? defaultId ?? modelIdFromFile(ifcPath);
  if (!isModelId(modelId)) {
    console.error(`"${modelId}" is not a model id (lower-case letters, digits and dashes).`);
    process.exit(2);
  }

  let lastShown = -1;
  const { record, index, outDir } = await convertIfc(ifcPath, modelId, (fraction) => {
    const percent = Math.floor(fraction * 10) * 10;
    if (percent > lastShown) {
      lastShown = percent;
      process.stderr.write(`  converting ${percent}%\n`);
    }
  });

  const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  console.log(
    `Model "${modelId}" converted in Node ${record.nodeVersion} (IfcImporter ${record.versions.fragments}).`,
  );
  console.log(`  IFC in:        ${mb(record.sourceBytes)}`);
  console.log(
    `  Fragments out: ${mb(record.fragBytes)}  (storeys.json ${record.storeysBytes} bytes)`,
  );
  console.log(`  conversion:    ${record.convertMs} ms  (floor list ${record.indexMs} ms more)`);
  console.log(`  peak memory:   ${mb(record.peakRssBytes)}`);
  console.log(`  storeys (${index.storeys.length}):`);
  for (const storey of index.storeys) {
    const elevation = storey.elevationM === null ? '—' : `${storey.elevationM} m`;
    console.log(`    ${storey.name ?? '—'}  ${elevation}  ${storey.elementCount} elements`);
  }
  console.log(`  version:       ${record.fragSha256.slice(0, 16)} (SHA-256 of model.frag)`);
  for (const one of record.storeyHeightMismatches) {
    console.error(
      `  CHECK THIS STOREY: "${one.name ?? '—'}" says Elevation ${one.elevationM} m but is placed at ${one.placementZM} m ` +
        `(${one.differenceM} m apart). The floor cut uses the placement.`,
    );
  }
  console.log(`  written to ${path.relative(process.cwd(), outDir)}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
