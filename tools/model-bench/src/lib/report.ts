import type { ApsEntry } from './catalogue.js';
import type { ConvertRecord } from './convert.js';
import type { AutodeskLink } from './link.js';
import { leftOutReason, type BrowserInfo, type DeviceProfile, type RunRecord } from './runner.js';
import { formatSummary, formatValue, markdownTable, summarise } from './stats.js';

/** What one measurement run writes: `out/results/<label>.json`, and a markdown table made from it. */
export interface BenchResults {
  label: string;
  startedAt: string;
  machine: {
    platform: string;
    cpu: string;
    cores: number;
    memoryGb: number;
    node: string;
  };
  /** One entry per profile: the browser and the WebGL renderer it got. */
  browsers: Record<string, BrowserInfo>;
  /** The profiles as they were run: the CPU slowdown and the link. */
  profiles: Record<string, DeviceProfile>;
  settings: {
    runs: number;
    animationMs: number;
    orbitMs: number;
    software: boolean;
    /** The storey that was asked for with `--floor`. `null`: each route cut its own default storey. */
    floor: string | null;
    /** The extra round trip of the local origin (route B) at the proxy: an estimate of Azure UAE North (Q550). */
    originRttMs: number;
  };
  /**
   * The real link to Autodesk's hosts on the day, unshaped (straight from Node): measured in every session that
   * ran route A. Route A pays it on top of the profile; route B pays `settings.originRttMs` instead.
   */
  autodeskLink?: AutodeskLink;
  conversions: ConvertRecord[];
  /** Route A, by model: the URN's region and format, and the IFC loader when the bench started the conversion. */
  routeA: Record<string, Omit<ApsEntry, 'urn'>>;
  /** Cases that were asked for and not run, with the reason. */
  skipped: string[];
  runs: RunRecord[];
}

const METRICS: readonly {
  title: string;
  unit: 'ms' | 'bytes' | 'fps';
  value: (run: RunRecord) => number | null;
}[] = [
  { title: '**First geometry** (screen)', unit: 'ms', value: (run) => run.pixelFirstMs },
  { title: '**Model drawn** (screen)', unit: 'ms', value: (run) => run.pixelDrawnMs },
  { title: '**Floor cut** (screen, no animation)', unit: 'ms', value: (run) => run.floorCutMs },
  { title: '**Bytes down** (proxy, all hosts)', unit: 'bytes', value: (run) => run.wireDownBytes },
  { title: 'Bytes up (proxy)', unit: 'bytes', value: (run) => run.wireUpBytes },
  { title: 'Renderer processes, memory', unit: 'bytes', value: (run) => run.rendererRssBytes },
  { title: 'GPU process, memory', unit: 'bytes', value: (run) => run.gpuRssBytes },
  { title: 'JS heap, page', unit: 'bytes', value: (run) => run.heapPageBytes },
  { title: 'Buffers, page', unit: 'bytes', value: (run) => run.buffersPageBytes },
  { title: 'JS heap, workers', unit: 'bytes', value: (run) => run.heapWorkersBytes },
  { title: 'Buffers, workers', unit: 'bytes', value: (run) => run.buffersWorkersBytes },
  { title: 'Orbit FPS', unit: 'fps', value: (run) => run.orbitFps },
  {
    title: 'Frames recorded per second (the cost of the recording)',
    unit: 'fps',
    value: (run) => run.recordedFps,
  },
  {
    title: 'Second opinion: first geometry (viewer)',
    unit: 'ms',
    value: (run) => run.firstVisibleMs,
  },
  { title: 'Second opinion: model loaded (viewer)', unit: 'ms', value: (run) => run.modelLoadedMs },
  { title: 'Second opinion: floor cut (viewer)', unit: 'ms', value: (run) => run.floorCutViewerMs },
  { title: 'Floor cut with the lift animation', unit: 'ms', value: (run) => run.liftCutMs },
  { title: 'Floor cut with the lift, viewer work', unit: 'ms', value: (run) => run.liftCutWorkMs },
  { title: 'Bytes as the page saw them, all', unit: 'bytes', value: (run) => run.bytesTotal },
  { title: 'Bytes as the page saw them, model', unit: 'bytes', value: (run) => run.bytesModel },
  {
    title: 'Bytes as the page saw them, viewer code',
    unit: 'bytes',
    value: (run) => run.bytesViewer,
  },
];

/** How much longer than the profile's the real round trip may be before it is said to limit route A. */
export const REAL_RTT_LIMIT = 1.5;

/**
 * A bold line for each profile that the real link to Autodesk could not give (re-check 2 of PR #25, L2): the
 * measured download rate is below the profile's download speed, or the real round trip is more than 1.5 times
 * the profile's. Route A's bytes cross the real link before the proxy shapes them, so then route A was limited
 * by the real link, not by the profile, and its times are pessimistic for that profile.
 */
export function realLinkWarnings(
  link: AutodeskLink,
  profiles: Readonly<Record<string, DeviceProfile>>,
): string[] {
  const rate = link.throughput.mbitPerSecond;
  const rtts = link.hosts.map((one) => one.rttMs).filter((ms): ms is number => ms !== null);
  const worstRtt = rtts.length > 0 ? Math.max(...rtts) : null;
  const warnings: string[] = [];
  for (const [id, profile] of Object.entries(profiles)) {
    const profileMbit = profile.network.downloadBps / 1e6;
    const why: string[] = [];
    if (rate !== null && rate < profileMbit)
      why.push(`a download rate of at least ${rate} Mbit/s against the profile's ${profileMbit}`);
    if (worstRtt !== null && worstRtt > REAL_RTT_LIMIT * profile.network.rttMs)
      why.push(`a round trip of ${worstRtt} ms against the profile's ${profile.network.rttMs} ms`);
    if (why.length > 0) {
      warnings.push(
        `- **${id}: route A was limited by the real link; its times are pessimistic for this profile** ` +
          `(${why.join('; ')}).`,
      );
    }
  }
  return warnings;
}

export function resultsToMarkdown(results: BenchResults): string {
  const lines: string[] = [];
  lines.push(`# Model route bake-off: ${results.label}`, '');
  lines.push(
    `Run on ${results.startedAt.slice(0, 16).replace('T', ' ')} UTC. ` +
      `${results.machine.cpu}, ${results.machine.cores} cores, ${results.machine.memoryGb} GB, ` +
      `${results.machine.platform}, Node ${results.machine.node}.`,
    '',
  );
  for (const [profile, browser] of Object.entries(results.browsers)) {
    const link = results.profiles[profile]?.network;
    lines.push(
      `- **${profile}:** Chromium ${browser.chromium}, ${browser.headed ? 'headed' : 'headless'}, ` +
        `WebGL renderer \`${browser.webglRenderer}\`` +
        (link
          ? `; link ${link.downloadBps / 1e6} Mbit/s down, ${link.uploadBps / 1e6} up, ${link.rttMs} ms round trip`
          : ''),
    );
    const check = browser.throttle;
    if (check) {
      lines.push(
        `  - CPU slowdown ${check.rate}×, checked with a busy loop: the page ran ${check.pageRatio ?? '—'}× slower, ` +
          `a worker ${check.workerRatio ?? '—'}× slower (${check.note}).` +
          (check.workerEffective
            ? ''
            : ' **THE WORKERS WERE NOT SLOWED: the times of this profile flatter the viewer that works more in workers.**'),
      );
    }
  }
  lines.push(
    `- **Distance to the origin:** route B's files come from this machine; the proxy gives them ` +
      `${results.settings.originRttMs} ms of round trip more than the profile, an estimate standing in for Nexus ` +
      'in Azure UAE North until a round trip from a site is measured (Q550). Route A comes from Autodesk over ' +
      'the real internet and pays that distance on top of the profile (below).',
  );
  const link = results.autodeskLink;
  if (link) {
    const hosts = link.hosts
      .map(
        (one) =>
          `${one.host} ${one.rttMs === null ? `— (${one.error ?? 'no answer'})` : `${one.rttMs} ms`}`,
      )
      .join(', ');
    const rate = link.throughput;
    lines.push(
      `- **The real link to Autodesk** (unshaped, straight from this machine, ${link.measuredAt.slice(0, 16).replace('T', ' ')} UTC): ` +
        `TCP round trip (median of 5) ${hosts}; download rate ` +
        (rate.mbitPerSecond === null
          ? `— (${rate.error ?? 'not measured'})`
          : `at least ${rate.mbitPerSecond} Mbit/s (${formatValue(rate.bytes, 'bytes')} of the viewer script; ` +
            'a lower bound: one download, held back by TCP slow start)') +
        '.',
    );
    for (const warning of realLinkWarnings(link, results.profiles)) lines.push(warning);
  }
  lines.push(
    '',
    `Each cell is **median / 95th percentile** over ${results.settings.runs} runs; the routes took turns. ` +
      'The bold rows are the measured ones: they are read from the screen and at the proxy, by the same code ' +
      "for both routes. The rows under them are second opinions (each viewer's own signals, the page's own " +
      'byte count). The main floor cut has no animation' +
      (results.settings.animationMs > 0
        ? `; the cut with the lift has an animation of ${results.settings.animationMs} ms, and "viewer work" is that cut without it. `
        : '. ') +
      (results.settings.floor === null
        ? 'No floor was pinned: each route cut its own default storey (named under each table). '
        : `The floor "${results.settings.floor}" was pinned on both routes. `) +
      'A dash means not measured.',
    '',
  );
  const routeA = Object.entries(results.routeA);
  if (routeA.length > 0) {
    lines.push('## Route A, how Autodesk made the model', '');
    for (const [modelId, entry] of routeA) {
      lines.push(
        `- **${modelId}:** ${entry.format.toUpperCase()}, region ${entry.region}, IFC loader ` +
          (entry.conversionMethod
            ? `\`${entry.conversionMethod}\` (set by the bench)`
            : '— (a URN the bench did not convert: not known)'),
      );
    }
    lines.push('');
  }

  if (results.conversions.length > 0) {
    lines.push('## Route B, the one-time conversion (IFC to Fragments, in Node)', '');
    lines.push(
      markdownTable(
        ['Model', 'IFC', 'Fragments', 'Conversion', 'Peak memory', 'Version (SHA-256)'],
        results.conversions.map((c) => [
          c.modelId,
          formatValue(c.sourceBytes, 'bytes'),
          formatValue(c.fragBytes, 'bytes'),
          formatValue(c.convertMs, 'ms'),
          formatValue(c.peakRssBytes, 'bytes'),
          c.fragSha256 ? `\`${c.fragSha256.slice(0, 16)}\`` : '—',
        ]),
      ),
      '',
    );
  }

  const cases = new Map<string, RunRecord[]>();
  for (const run of results.runs) {
    const key = `${run.modelId}|${run.profile}|${run.cache}|${run.route}`;
    cases.set(key, [...(cases.get(key) ?? []), run]);
  }
  const groups = new Map<string, string[]>();
  for (const key of cases.keys()) {
    const group = key.split('|').slice(0, 3).join('|');
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }

  for (const [group, keys] of groups) {
    const [modelId, profile, cache] = group.split('|');
    lines.push(`## ${modelId} · ${profile} · ${cache}`, '');
    const columns = keys.sort().map((key) => {
      const runs = cases.get(key) ?? [];
      // A run whose viewer area moved after the runner read it (H1), or whose camera was framed again after the
      // load (re-check 2, L1), is left out, and counted below.
      const good = runs.filter((run) => run.error === null && leftOutReason(run) === null);
      const moved = runs.filter((run) => run.error === null && leftOutReason(run) !== null);
      return { route: key.split('|')[3] ?? '', runs, good, moved };
    });
    lines.push(
      markdownTable(
        ['Metric', ...columns.map((c) => `Route ${c.route.toUpperCase()} (n=${c.good.length})`)],
        METRICS.map((metric) => [
          metric.title,
          ...columns.map((c) => formatSummary(summarise(c.good.map(metric.value)), metric.unit)),
        ]),
      ),
      '',
    );
    for (const column of columns) {
      const failed = column.runs.find((run) => run.error !== null);
      if (failed) lines.push(`- Route ${column.route.toUpperCase()} failed: ${failed.error}`);
      if (column.moved.length > 0) {
        lines.push(
          `- **Route ${column.route.toUpperCase()}: ${column.moved.length} run(s) left out of the medians: the viewer ` +
            'area changed size or place after the runner read it, or the camera was framed again after the load** ' +
            `(first: ${column.moved[0] ? leftOutReason(column.moved[0]) : '—'}).`,
        );
      }
      const first = column.good[0];
      if (!first) continue;
      const name = `Route ${column.route.toUpperCase()}`;
      if (first.engine) lines.push(`- ${name}: ${first.engine}`);
      if (first.detail['settings']) lines.push(`- ${name} settings: ${first.detail['settings']}`);
      lines.push(
        `- ${name} cut floor: ` +
          (first.floorIndex === null
            ? '—'
            : `"${first.floorName ?? '—'}" (number ${first.floorIndex})`),
      );
      const hosts = Object.entries(first.wireByHost)
        .sort((a, b) => b[1].down - a[1].down)
        .map(([host, bytes]) => `${host} ${formatValue(bytes.down, 'bytes')}`);
      if (hosts.length > 0)
        lines.push(`- ${name} bytes down by host (first run): ${hosts.join(', ')}`);
      const notes = new Set(
        column.good.flatMap((run) =>
          ['pixels', 'cut-pixels', 'workers', 'camera']
            .map((key) => run.detail[key])
            .filter((note): note is string => Boolean(note))
            // The frame count differs in every run and is not a warning.
            .map((note) => note.replace(/^\d+ frames(; )?/, ''))
            .filter(Boolean),
        ),
      );
      for (const note of notes) lines.push(`- ${name} note: ${note}`);
    }
    const floors = new Set(columns.map((c) => c.good[0]?.floorName).filter((n) => n !== undefined));
    if (floors.size > 1) {
      lines.push(
        '- **The routes cut different floors: the floor cut rows do not compare. Run again with `--floor <name>`.**',
      );
    }
    lines.push('');
  }

  if (results.skipped.length > 0) {
    lines.push('## Not run', '', ...results.skipped.map((reason) => `- ${reason}`), '');
  }
  return lines.join('\n');
}
