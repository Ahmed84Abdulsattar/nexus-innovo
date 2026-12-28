import { existsSync } from 'node:fs';
import path from 'node:path';
import { convertIfc, modelOutDir } from '../lib/convert.js';
import { modelIdFromFile } from '../lib/paths.js';
import { openProfile, PROFILES, runCase, type RunnerOptions } from '../lib/runner.js';
import { resolveIfcArgument } from '../lib/samples-on-disk.js';
import { startBenchServer } from '../lib/server.js';

/**
 * `pnpm --filter @nexus/model-bench smoke <sample id | path to an .ifc file>`
 *
 * The CI check of route B, with no secret and no Autodesk: convert the file, open it in headless Chromium with
 * software WebGL, and check that the three marks fire (`geometry-first-visible`, `model-loaded`,
 * `floor-cut-done`) and that the orbit draws frames. One cold load, no numbers kept.
 */
async function main(): Promise<void> {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: smoke <sample id | path to an .ifc file>');
    process.exit(2);
  }
  const { ifcPath, modelId: sampleId } = resolveIfcArgument(target);
  if (!existsSync(ifcPath)) {
    console.error(`No such file: ${ifcPath}. For a sample, run "models:fetch ${target}" first.`);
    process.exit(2);
  }
  const modelId = sampleId ?? modelIdFromFile(ifcPath);

  const { record, index } = await convertIfc(ifcPath, modelId);
  console.log(
    `converted ${modelId}: ${record.sourceBytes} to ${record.fragBytes} bytes in ${record.convertMs} ms`,
  );
  const problems: string[] = [];
  if (!existsSync(path.join(modelOutDir(modelId), 'model.frag')))
    problems.push('model.frag was not written');
  if (index.storeys.length === 0) problems.push('the floor list is empty');

  const server = await startBenchServer({ port: 0 });
  const profile = PROFILES['laptop'];
  if (!profile) throw new Error('The laptop profile is missing.');
  const options: RunnerOptions = {
    baseUrl: server.url,
    runs: 1,
    animationMs: 200,
    orbitMs: 1000,
    headed: false,
    software: true,
    loadTimeoutMs: 180_000,
    onProgress: (message) => console.log(message),
  };
  const session = await openProfile(profile, options);
  try {
    console.log(`Chromium ${session.info.chromium}, WebGL: ${session.info.webglRenderer}`);
    const runs = await runCase(session, { modelId, route: 'b' }, profile, options);
    for (const run of runs) {
      const where = `${run.cache} run`;
      console.log(
        `  ${where}: heap page ${run.heapPageBytes ?? '—'} bytes, workers ${run.heapWorkersBytes ?? '—'} bytes; ` +
          `marks: ${JSON.stringify(run.detail)}`,
      );
      if (run.error) problems.push(`${where}: ${run.error}`);
      if (run.firstVisibleMs === null) problems.push(`${where}: no geometry-first-visible mark`);
      if (run.modelLoadedMs === null) problems.push(`${where}: no model-loaded mark`);
      if (run.floorCutMs === null) problems.push(`${where}: no floor-cut-done mark`);
      if (
        run.firstVisibleMs !== null &&
        run.modelLoadedMs !== null &&
        run.firstVisibleMs > run.modelLoadedMs + 50
      ) {
        problems.push(`${where}: first geometry came after "loaded"`);
      }
      if (run.bytesModel <= 0 && run.cache === 'cold')
        problems.push(`${where}: no model bytes were counted`);
      if (!run.orbitFps || run.orbitFps <= 0) problems.push(`${where}: the orbit drew no frames`);
    }
    const cold = runs.find((run) => run.cache === 'cold');
    const warm = runs.find((run) => run.cache === 'warm');
    if (cold && warm && warm.bytesModel >= cold.bytesModel) {
      problems.push('the warm run downloaded the model again: the cache headers do not work');
    }
  } finally {
    await session.close();
    await server.close();
  }

  if (problems.length > 0) {
    console.error(`SMOKE FAILED:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log(
    'Smoke passed: converted, opened, the three marks fired, the floor was cut, frames were drawn.',
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
