import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { takeApsClient } from '../lib/aps.js';
import { listModels, readApsEntry, readConvertRecord } from '../lib/catalogue.js';
import { measureAutodeskLink } from '../lib/link.js';
import { RESULTS_DIR } from '../lib/paths.js';
import { DEFAULT_ORIGIN_RTT_MS } from '../lib/proxy.js';
import { resultsToMarkdown, type BenchResults } from '../lib/report.js';
import {
  PROFILES,
  runProfile,
  type BenchCase,
  type RouteId,
  type RunnerOptions,
} from '../lib/runner.js';
import { startBenchServer } from '../lib/server.js';

/**
 * `pnpm --dir tools/model-bench bench [options]`
 *
 *   --models a,b        model ids (default: every converted model)
 *   --routes a,b        default: both; route A is skipped for a model without a URN or without credentials
 *   --profiles x,y      laptop, mid-phone (default: both)
 *   --runs N            cold runs and warm runs per case (default 10)
 *   --floor NAME|N      the storey to cut, by name or by number (0 is the lowest), the same on both routes.
 *                       Give it whenever both routes are measured: without it each route cuts its own default
 *   --anim MS           the lift animation of the second, secondary cut (default 600; 0 leaves it out).
 *                       The main cut number never has an animation
 *   --headed            a visible browser window: needed for the real GPU on most machines
 *   --software          force software WebGL (CI)
 *   --label NAME        the name of the result files (default: the date and time)
 *   --urn URN           with one model and route a: use this URN (a real Forma model)
 *   --origin-rtt MS     the extra round trip of route B's origin (this machine) at the proxy, standing in for
 *                       Nexus in Azure UAE North (default 20: an estimate until it is measured from a site, Q550)
 *
 * Writes `out/results/<label>.json` and `.md`, and prints the markdown.
 */
const MIN_FREE_BYTES = 3 * 1024 ** 3;

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const has = (name: string) => process.argv.includes(`--${name}`);
const list = (value: string | undefined) =>
  value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);

async function main(): Promise<void> {
  // A machine short of memory swaps, and the times stop meaning anything.
  if (os.freemem() < MIN_FREE_BYTES && process.env['BENCH_ALLOW_LOW_MEMORY'] !== '1') {
    console.error(
      `Only ${(os.freemem() / 1024 ** 3).toFixed(1)} GB of memory is free; the bench wants 3 GB. ` +
        'Close something, or set BENCH_ALLOW_LOW_MEMORY=1 to run anyway (the numbers will be worse).',
    );
    process.exit(2);
  }

  const catalogue = await listModels();
  const wantedModels = list(flag('models')) ?? catalogue.map((model) => model.id);
  const wantedRoutes = (list(flag('routes')) ?? ['a', 'b']).filter(
    (r): r is RouteId => r === 'a' || r === 'b',
  );
  const profileIds = list(flag('profiles')) ?? Object.keys(PROFILES);
  const urn = flag('urn');
  // The credentials are read here, once, and taken out of the environment: nothing started from here has them.
  const aps = takeApsClient();
  const floor = flag('floor');
  if (floor !== undefined && !/^[\w .,()+\-/]{1,80}$/u.test(floor))
    throw new Error('--floor is a storey name or a number.');
  const originRtt = flag('origin-rtt');
  if (originRtt !== undefined && !/^\d{1,4}$/.test(originRtt))
    throw new Error('--origin-rtt is a whole number of milliseconds.');
  const originRttMs = originRtt === undefined ? DEFAULT_ORIGIN_RTT_MS : Number(originRtt);
  const label = flag('label') ?? new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  if (!/^[A-Za-z0-9._-]+$/.test(label))
    throw new Error('--label may hold letters, digits, dots and dashes only.');

  const skipped: string[] = [];
  const cases: BenchCase[] = [];
  for (const modelId of wantedModels) {
    const entry = catalogue.find((model) => model.id === modelId);
    for (const route of wantedRoutes) {
      if (route === 'b' && !entry?.hasFragments) {
        skipped.push(`${modelId}, route B: not converted (run "convert ${modelId}").`);
      } else if (route === 'a' && !aps) {
        skipped.push(`${modelId}, route A: APS_CLIENT_ID and APS_CLIENT_SECRET are not set.`);
      } else if (route === 'a' && !entry?.hasUrn && !urn) {
        skipped.push(`${modelId}, route A: no URN (run "aps:prepare ${modelId}").`);
      } else {
        cases.push({ modelId, route, ...(route === 'a' && urn ? { urn } : {}) });
      }
    }
  }
  for (const reason of skipped) console.error(`Skipped: ${reason}`);
  if (cases.length === 0) {
    console.error('Nothing to measure.');
    process.exit(2);
  }

  if (floor === undefined && new Set(cases.map((one) => one.route)).size > 1) {
    console.error(
      'No --floor was given: each route cuts its own default storey. The report says so if they differ.',
    );
  }

  const server = await startBenchServer({ port: Number(process.env['BENCH_PORT'] ?? 0), aps });
  // Nothing of the first measured run is paid for here: the text files are compressed, the token is asked for.
  await server.prewarm();
  if (aps && cases.some((one) => one.route === 'a')) {
    await aps.viewerToken().catch(() => {
      console.error('Autodesk gave no viewer token: route A will fail. Check the APS application.');
    });
  }
  const options: RunnerOptions = {
    baseUrl: server.url,
    spkiSha256: server.spkiSha256,
    runs: Math.max(1, Number(flag('runs') ?? 10) || 10),
    animationMs: Math.max(0, Number(flag('anim') ?? 600) || 0),
    ...(floor === undefined ? {} : { floor }),
    originRttMs,
    orbitMs: 5000,
    headed: has('headed'),
    software: has('software'),
    loadTimeoutMs: 10 * 60_000,
    onProgress: (message) => console.error(message),
  };

  const results: BenchResults = {
    label,
    startedAt: new Date().toISOString(),
    machine: {
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model.trim() ?? 'unknown',
      cores: os.cpus().length,
      memoryGb: Math.round(os.totalmem() / 1024 ** 3),
      node: process.version,
    },
    browsers: {},
    profiles: {},
    settings: {
      runs: options.runs,
      animationMs: options.animationMs,
      orbitMs: options.orbitMs,
      software: options.software,
      floor: floor ?? null,
      originRttMs,
    },
    conversions: [],
    routeA: {},
    skipped,
    runs: [],
  };
  for (const modelId of new Set(cases.map((one) => one.modelId))) {
    const conversion = await readConvertRecord(modelId);
    if (conversion) results.conversions.push(conversion);
  }
  for (const benchCase of cases) {
    if (benchCase.route !== 'a' || benchCase.urn) continue;
    const entry = await readApsEntry(benchCase.modelId);
    if (entry) {
      results.routeA[benchCase.modelId] = {
        region: entry.region,
        format: entry.format,
        conversionMethod: entry.conversionMethod,
      };
    }
  }

  try {
    for (const profileId of profileIds) {
      const profile = PROFILES[profileId];
      if (!profile)
        throw new Error(
          `Unknown profile "${profileId}". Known: ${Object.keys(PROFILES).join(', ')}.`,
        );
      console.error(`Profile: ${profile.label}`);
      results.profiles[profile.id] = profile;
      const done = await runProfile(profile, cases, options);
      results.browsers[profile.id] = done.info;
      results.runs.push(...done.records);
    }
    // The real, unshaped link to the Autodesk hosts route A used, in this session (review M1). Route B's
    // origin is this machine and gets `originRttMs` at the proxy instead.
    const routeARuns = results.runs.filter((run) => run.route === 'a');
    if (routeARuns.length > 0) {
      console.error('Measuring the real link to Autodesk (unshaped)…');
      results.autodeskLink = await measureAutodeskLink(
        routeARuns.flatMap((run) => Object.keys(run.wireByHost)),
      );
    }
  } finally {
    await server.close();
  }

  await mkdir(RESULTS_DIR, { recursive: true });
  const markdown = resultsToMarkdown(results);
  await writeFile(path.join(RESULTS_DIR, `${label}.json`), JSON.stringify(results, null, 2));
  await writeFile(path.join(RESULTS_DIR, `${label}.md`), markdown);
  console.log(markdown);
  console.error(`Written to ${path.join(RESULTS_DIR, label)}.json and .md`);
  if (results.runs.some((run) => run.error !== null)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
