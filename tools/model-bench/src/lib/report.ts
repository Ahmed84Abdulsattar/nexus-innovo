import type { ConvertRecord } from './convert.js';
import type { BrowserInfo, RunRecord } from './runner.js';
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
  settings: { runs: number; animationMs: number; orbitMs: number; software: boolean };
  conversions: ConvertRecord[];
  /** Cases that were asked for and not run, with the reason. */
  skipped: string[];
  runs: RunRecord[];
}

const METRICS: readonly {
  title: string;
  unit: 'ms' | 'bytes' | 'fps';
  value: (run: RunRecord) => number | null;
}[] = [
  { title: 'First geometry', unit: 'ms', value: (run) => run.firstVisibleMs },
  { title: 'Model loaded', unit: 'ms', value: (run) => run.modelLoadedMs },
  { title: 'Floor cut', unit: 'ms', value: (run) => run.floorCutMs },
  { title: 'Floor cut, viewer work', unit: 'ms', value: (run) => run.floorCutWorkMs },
  { title: 'Bytes, all', unit: 'bytes', value: (run) => run.bytesTotal },
  { title: 'Bytes, model', unit: 'bytes', value: (run) => run.bytesModel },
  { title: 'Bytes, viewer code', unit: 'bytes', value: (run) => run.bytesViewer },
  { title: 'JS heap, page', unit: 'bytes', value: (run) => run.heapPageBytes },
  { title: 'JS heap, workers', unit: 'bytes', value: (run) => run.heapWorkersBytes },
  { title: 'Orbit FPS', unit: 'fps', value: (run) => run.orbitFps },
];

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
    lines.push(
      `- **${profile}:** Chromium ${browser.chromium}, ${browser.headed ? 'headed' : 'headless'}, ` +
        `WebGL renderer \`${browser.webglRenderer}\``,
    );
  }
  lines.push(
    '',
    `Each cell is **median / 95th percentile** over ${results.settings.runs} runs. ` +
      `The floor cut includes a lift animation of ${results.settings.animationMs} ms; ` +
      '"viewer work" is the cut without it. A dash means not measured.',
    '',
  );

  if (results.conversions.length > 0) {
    lines.push('## Route B, the one-time conversion (IFC to Fragments, in Node)', '');
    lines.push(
      markdownTable(
        ['Model', 'IFC', 'Fragments', 'Conversion', 'Peak memory'],
        results.conversions.map((c) => [
          c.modelId,
          formatValue(c.sourceBytes, 'bytes'),
          formatValue(c.fragBytes, 'bytes'),
          formatValue(c.convertMs, 'ms'),
          formatValue(c.peakRssBytes, 'bytes'),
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
      const good = runs.filter((run) => run.error === null);
      return { route: key.split('|')[3] ?? '', runs, good };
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
      const first = column.good[0];
      if (first?.engine) lines.push(`- Route ${column.route.toUpperCase()}: ${first.engine}`);
    }
    lines.push('');
  }

  if (results.skipped.length > 0) {
    lines.push('## Not run', '', ...results.skipped.map((reason) => `- ${reason}`), '');
  }
  return lines.join('\n');
}
