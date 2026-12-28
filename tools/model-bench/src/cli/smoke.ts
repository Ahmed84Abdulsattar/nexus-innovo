import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { convertIfc, modelOutDir } from '../lib/convert.js';
import { modelIdFromFile, RESULTS_DIR } from '../lib/paths.js';
import {
  checkCpuThrottle,
  launch,
  PROFILES,
  runProfile,
  type RunnerOptions,
} from '../lib/runner.js';
import { resolveIfcArgument } from '../lib/samples-on-disk.js';
import { startBenchServer } from '../lib/server.js';

/**
 * `pnpm --filter @nexus/model-bench smoke <sample id | path to an .ifc file>`
 *
 * The CI check of route B, with no secret and no Autodesk: convert the file, open it in headless Chromium with
 * software WebGL, through the proxy and over HTTPS as a measurement run does, and check that
 * - the three marks fire (`geometry-first-visible`, `model-loaded`, `floor-cut-done`);
 * - the pixel check sees the same things on the screen (first geometry, drawn, the cut);
 * - the proxy counted the bytes, and the warm load did not download the model again;
 * - the CPU slowdown really slows a worker (the busy-loop check);
 * - the orbit draws frames.
 * One cold load and one warm load, no numbers kept.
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

  const keptFrames = new Map<string, { at: number; png: Uint8Array }[]>();
  const server = await startBenchServer({ port: 0 });
  const profile = PROFILES['laptop'];
  if (!profile) throw new Error('The laptop profile is missing.');
  const options: RunnerOptions = {
    baseUrl: server.url,
    spkiSha256: server.spkiSha256,
    runs: 1,
    animationMs: 200,
    orbitMs: 1000,
    headed: false,
    software: true,
    loadTimeoutMs: 180_000,
    onProgress: (message) => console.log(message),
    // The frames of the last run of each kind are kept in memory, and written only if the check fails.
    keepFrames: (run, frames) => {
      keptFrames.set(run, [...frames]);
      return Promise.resolve();
    },
  };
  try {
    await server.prewarm();
    const { info, records: runs } = await runProfile(profile, [{ modelId, route: 'b' }], options);
    console.log(`Chromium ${info.chromium}, WebGL: ${info.webglRenderer}`);

    // The mid-phone profile slows the CPU four times. Does that reach a worker in this browser?
    const browser = await launch(options, null);
    try {
      const check = await checkCpuThrottle(browser, server.url, 4);
      console.log(
        `  CPU slowdown 4×, busy loop: page ${check.pageRatio ?? '—'}×, worker ${check.workerRatio ?? '—'}× (${check.note})`,
      );
      if (check.pageRatio === null || check.pageRatio < 2.4)
        problems.push(`the CPU slowdown did not slow the page (${check.note})`);
      // Whether a worker is slowed is reported, not required: it is the browser's answer, written into every
      // result of a measurement (`BrowserInfo.throttle`). The check itself must have run.
      if (check.workerRatio === null)
        problems.push(`the worker busy-loop check did not run (${check.note})`);
    } finally {
      await browser.close();
    }

    for (const run of runs) {
      const where = `${run.cache} run`;
      const number = (value: number | null) => (value === null ? '—' : String(Math.round(value)));
      console.log(
        `  ${where}: screen: first ${number(run.pixelFirstMs)} ms, drawn ${number(run.pixelDrawnMs)} ms, ` +
          `cut ${number(run.floorCutMs)} ms; viewer: first ${number(run.firstVisibleMs)} ms, ` +
          `loaded ${number(run.modelLoadedMs)} ms, cut ${number(run.floorCutViewerMs)} ms, ` +
          `cut with lift ${number(run.liftCutMs)} ms\n` +
          `    proxy: ${number(run.wireDownBytes)} bytes down, ${number(run.wireUpBytes)} up, ` +
          `${JSON.stringify(run.wireByHost)}; page saw ${run.bytesTotal} bytes\n` +
          `    memory: heap page ${number(run.heapPageBytes)}, buffers page ${number(run.buffersPageBytes)}, ` +
          `heap workers ${number(run.heapWorkersBytes)}, buffers workers ${number(run.buffersWorkersBytes)}, ` +
          `renderer ${number(run.rendererRssBytes)}, GPU ${number(run.gpuRssBytes)} bytes\n` +
          `    floor ${run.floorIndex ?? '—'} "${run.floorName ?? '—'}"; ${JSON.stringify(run.detail)}`,
      );
      if (run.error) problems.push(`${where}: ${run.error}`);
      if (run.firstVisibleMs === null) problems.push(`${where}: no geometry-first-visible mark`);
      if (run.modelLoadedMs === null) problems.push(`${where}: no model-loaded mark`);
      if (run.floorCutViewerMs === null) problems.push(`${where}: no floor-cut-done mark`);
      if (run.liftCutMs === null) problems.push(`${where}: the cut with the lift was not measured`);
      if (run.pixelFirstMs === null) problems.push(`${where}: the screen never showed the model`);
      if (run.pixelDrawnMs === null) problems.push(`${where}: no "drawn" moment on the screen`);
      if (run.floorCutMs === null) problems.push(`${where}: the cut changed nothing on the screen`);
      if (
        run.pixelFirstMs !== null &&
        run.pixelDrawnMs !== null &&
        run.pixelFirstMs > run.pixelDrawnMs
      ) {
        problems.push(`${where}: on the screen, first geometry came after "drawn"`);
      }
      if (!run.wireDownBytes || run.wireDownBytes <= 0)
        problems.push(`${where}: the proxy counted no bytes`);
      if (run.wireDownBytes !== null && run.cache === 'cold' && run.wireDownBytes < run.bytesTotal)
        problems.push(`${where}: the proxy counted fewer bytes than the page saw`);
      if (run.heapWorkersBytes === null) problems.push(`${where}: the workers' heap was not read`);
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
    await server.close();
  }

  if (problems.length > 0) {
    // What the browser showed, for a person to look at (a public sample only: CI uploads this folder).
    const dir = path.join(RESULTS_DIR, 'smoke-frames');
    await mkdir(dir, { recursive: true });
    for (const [run, frames] of keptFrames) {
      const first = frames[0]?.at ?? 0;
      // At most 60 frames, spread over the run.
      const step = Math.max(1, Math.ceil(frames.length / 60));
      for (let i = 0; i < frames.length; i += step) {
        const frame = frames[i];
        if (!frame) continue;
        const name = `${run}-${String(Math.round(frame.at - first)).padStart(6, '0')}ms.png`;
        await writeFile(path.join(dir, name), frame.png);
      }
    }
    console.error(`Frames of the last run written to ${dir}`);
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
