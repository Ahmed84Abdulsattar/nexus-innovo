import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { takeBenchSecrets } from '../../lib/aps.js';
import { UsageError, flag, has } from '../../lib/args.js';
import { DEFAULT_PORT, SPIKE_DIR, WEB_DIST_DIR } from '../../lib/paths.js';
import { SPIKE_BASEMAP_HOST, startThrottlingProxy } from '../../lib/proxy.js';
import { launch } from '../../lib/runner.js';
import { startBenchServer } from '../../lib/server.js';
import { CHOICE_ORDER, NetworkLog, defaultChoice, pageToken } from '../page-run.js';
import { VIEWER_VERSIONS, spikeRoutes } from '../page-server.js';
import { createRecorder } from '../recorder.js';
import type { SpikeMeasure, SpikePageResult, TokenCheck, ViewerKey } from '../shared/types.js';
import { spikeAccess } from '../tokens.js';
import { labelFlag, readJsonFile, run, spikeFile } from './common.js';

const USAGE = `Usage: spike:page --label <label> [--viewer pinned|preview|both] [--choice <token choice>]
                  [--token-seconds <n>] [--pinned <version>] [--preview <version>] [--wait-minutes <n>]

Opens the spike page in a visible Chromium for one model (out/spike/<label>.json from spike:measure), first with
the pinned viewer (${VIEWER_VERSIONS.pinned}) and then the preview (${VIEWER_VERSIONS.preview}). On each: isolate the floors and
judge them, open the sheets, judge the satellite outline, press "Save results". The browser has no credential;
the token route of the page gives read tokens of the one --choice (default: the tightest that passed the measure:
${CHOICE_ORDER.join(', ')}). --token-seconds (default 180) is the life the viewer is told, so its own
refresh shows within minutes.`;

const FAST = { downloadBps: 10e9, uploadBps: 10e9, rttMs: 0 };

async function main(): Promise<void> {
  const secrets = takeBenchSecrets();
  const label = labelFlag() as string;
  const measure = await readJsonFile<SpikeMeasure>(spikeFile(label, '.json'));
  if (!measure)
    throw new UsageError(`No measure for "${label}": run spike:measure --label ${label} first.`);
  if (!existsSync(path.join(WEB_DIST_DIR, 'spike.html'))) {
    throw new UsageError('The spike page is not built: run "pnpm --dir tools/model-bench build".');
  }
  const which = flag('viewer') ?? 'both';
  if (!['pinned', 'preview', 'both'].includes(which))
    throw new UsageError('--viewer is pinned, preview or both.');
  const viewers: ViewerKey[] = which === 'both' ? ['pinned', 'preview'] : [which as ViewerKey];
  const choice = (flag('choice') ?? defaultChoice(measure)) as TokenCheck['choice'];
  if (!CHOICE_ORDER.includes(choice))
    throw new UsageError(`--choice is one of ${CHOICE_ORDER.join(', ')}.`);
  const tokenSeconds = Number(flag('token-seconds') ?? '180');
  const waitMs = Number(flag('wait-minutes') ?? '30') * 60_000;
  if (
    !Number.isFinite(tokenSeconds) ||
    tokenSeconds < 60 ||
    !Number.isFinite(waitMs) ||
    waitMs <= 0
  ) {
    throw new UsageError('--token-seconds is 60 or more; --wait-minutes is more than 0.');
  }
  const versions: Record<ViewerKey, string> = {
    pinned: flag('pinned') ?? VIEWER_VERSIONS.pinned,
    preview: flag('preview') ?? VIEWER_VERSIONS.preview,
  };
  for (const v of Object.values(versions)) {
    if (!/^\d+(\.(\d+|\*)){0,2}$/.test(v))
      throw new UsageError('A viewer version is like 7.*, 7.110 or 8.*.');
  }

  const recorder = createRecorder();
  const access = spikeAccess(secrets, recorder.fetch);
  if (!(await pageToken(access, choice, measure.target.objectId).catch(() => null))) {
    throw new UsageError(`No token of the choice ${choice} can be had with the credentials set.`);
  }
  let resolveSaved: (result: SpikePageResult) => void = () => undefined;
  const routes = spikeRoutes({
    measure,
    dir: SPIKE_DIR,
    run: {
      viewerKey: viewers[0] as ViewerKey,
      viewerVersion: versions[viewers[0] as ViewerKey],
      tokenChoice: choice,
      tokenSeconds,
    },
    token: (c) => pageToken(access, c, measure.target.objectId),
    onResults: (result) => resolveSaved(result),
  });
  const proxy = await startThrottlingProxy(FAST, {
    originRttMs: 0,
    extraHosts: [SPIKE_BASEMAP_HOST],
  });
  const server = await startBenchServer({
    port: Number(flag('port') ?? DEFAULT_PORT + 1),
    extra: routes,
  });
  const browser = await launch(
    { spkiSha256: server.spkiSha256, headed: !has('headless'), software: has('software') },
    proxy,
  );
  try {
    for (const viewerKey of viewers) {
      routes.set({
        viewerKey,
        viewerVersion: versions[viewerKey],
        tokenChoice: choice,
        tokenSeconds,
      });
      proxy.resetUsage();
      const log = new NetworkLog();
      const context = await browser.newContext({
        viewport: { width: 1600, height: 1000 },
        ignoreHTTPSErrors: true,
      });
      context.on('request', (request) => {
        let fromWorker = false;
        try {
          request.frame();
        } catch {
          fromWorker = true;
        }
        log.request(request.url(), fromWorker);
      });
      const page = await context.newPage();
      page.on('websocket', (socket) => log.webSocket(socket.url()));
      const saved = new Promise<SpikePageResult | null>((resolve) => {
        resolveSaved = (result) => {
          if (result.viewerKey === viewerKey) resolve(result);
        };
        page.once('close', () => resolve(null));
        setTimeout(() => resolve(null), waitMs);
      });
      console.error(`\n${viewerKey} viewer ${versions[viewerKey]}: ${server.url}/spike.html`);
      console.error(
        '  Isolate the floors, open the sheets, judge the map, then press "Save results".',
      );
      await page.goto(`${server.url}/spike.html`);
      const result = await saved;
      console.error(
        result
          ? `  Saved (${result.viewerLoaded ?? '?'}).`
          : '  Not saved (closed or timed out): nothing written for it.',
      );
      await writeFile(
        spikeFile(label, `.network-${viewerKey}.json`),
        `${JSON.stringify(log.record(label, viewerKey, proxy.usage(), proxy.refused()), null, 2)}\n`,
      );
      await context.close().catch(() => undefined);
    }
  } finally {
    await writeFile(spikeFile(label, '.csp.json'), `${JSON.stringify(routes.csp(), null, 2)}\n`);
    await browser.close().catch(() => undefined);
    await server.close();
    await proxy.close();
  }
  console.error(`\nNext: spike:report --label ${label}`);
}

run(main, USAGE);
