import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ApsClient,
  ApsError,
  CONVERSION_METHODS,
  DEFAULT_CONVERSION_METHOD,
  prepareModel,
  takeApsCredentials,
  type ApsRegion,
  type ConversionMethod,
} from '../lib/aps.js';
import { modelOutDir } from '../lib/convert.js';
import { isModelId, modelIdFromFile } from '../lib/paths.js';
import { resolveIfcArgument } from '../lib/samples-on-disk.js';

/**
 * `pnpm --filter @nexus/model-bench aps:prepare <sample id | path to an .ifc file> [--region US|EMEA] [--id <model id>] [--conversion-method legacy|modern|v3|v4]`
 * `pnpm --filter @nexus/model-bench aps:prepare --urn <urn> --id <model id> [--region US|EMEA] [--format svf2|svf]`
 *
 * Route A's one-time step. The first form uploads the file to a transient bucket of the APS application and
 * starts ONE SVF2 conversion (this costs Autodesk tokens once the free tier is over). The second form records
 * a URN that already exists (a Forma file version): nothing is uploaded and nothing is converted.
 *
 * The IFC loader of the conversion is always named (default `v4`, the one Autodesk recommends; Autodesk's own
 * default would be `legacy`) and written into `aps.json`, so a result says how its model was made.
 *
 * Needs APS_CLIENT_ID and APS_CLIENT_SECRET in the environment of the command. Prints only the URN on standard
 * output; the steps go to standard error. No credential and no token is printed or written anywhere.
 */
function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function record(
  modelId: string,
  urn: string,
  region: ApsRegion,
  format: string,
  conversionMethod: ConversionMethod | null,
): Promise<void> {
  const dir = modelOutDir(modelId);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'aps.json'),
    JSON.stringify({ urn, region, format, conversionMethod }, null, 2),
  );
}

async function main(): Promise<void> {
  const region: ApsRegion = flag('region')?.toUpperCase() === 'EMEA' ? 'EMEA' : 'US';
  const explicitId = flag('id');
  const existingUrn = flag('urn');

  if (existingUrn) {
    const urn = existingUrn.replace(/^urn:/, '');
    if (!explicitId || !isModelId(explicitId) || !/^[A-Za-z0-9_-]+$/.test(urn)) {
      console.error(
        'Usage: aps:prepare --urn <base64 urn> --id <model id> [--region US|EMEA] [--format svf2|svf]',
      );
      process.exit(2);
    }
    // How a URN that already exists was converted is not known here: it is recorded as not known.
    await record(explicitId, urn, region, flag('format') === 'svf' ? 'svf' : 'svf2', null);
    console.log(urn);
    return;
  }

  const valueFlags = new Set(['--region', '--id', '--format', '--conversion-method']);
  const method = (flag('conversion-method') ?? DEFAULT_CONVERSION_METHOD) as ConversionMethod;
  if (!CONVERSION_METHODS.includes(method)) {
    console.error(`--conversion-method is one of: ${CONVERSION_METHODS.join(', ')}.`);
    process.exit(2);
  }
  const target = process.argv
    .slice(2)
    .find((arg, i, all) => !arg.startsWith('--') && !valueFlags.has(all[i - 1] ?? ''));
  if (!target) {
    console.error(
      'Usage: aps:prepare <sample id | path to an .ifc file> [--region US|EMEA] [--id <model id>]',
    );
    process.exit(2);
  }
  const { ifcPath, modelId: sampleId } = resolveIfcArgument(target);
  if (!existsSync(ifcPath)) {
    console.error(`No such file: ${ifcPath}. For a sample, run "models:fetch" first.`);
    process.exit(2);
  }
  const modelId = explicitId ?? sampleId ?? modelIdFromFile(ifcPath);
  if (!isModelId(modelId)) {
    console.error(`"${modelId}" is not a model id (lower-case letters, digits and dashes).`);
    process.exit(2);
  }

  // Read once and taken out of the environment.
  const client = new ApsClient(takeApsCredentials());
  const result = await prepareModel(client, {
    filePath: ifcPath,
    modelId,
    region,
    method,
    onStep: (message) => process.stderr.write(`  ${message}\n`),
  });
  await record(modelId, result.urn, result.region, result.format, result.conversionMethod);
  if (!result.reused) {
    process.stderr.write(
      `  uploaded in ${Math.round(result.uploadMs / 1000)} s; Autodesk converted it in about ` +
        `${Math.round(result.conversionMs / 1000)} s (as seen by polling)\n`,
    );
  }
  console.log(result.urn);
}

main().catch((error: unknown) => {
  // An ApsError's message holds the step and the status only. Anything else is reduced to its message.
  console.error(
    error instanceof ApsError ? error.message : error instanceof Error ? error.message : 'failed',
  );
  process.exit(1);
});
