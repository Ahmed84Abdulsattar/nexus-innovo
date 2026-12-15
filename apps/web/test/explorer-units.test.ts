import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ExplorerResponse, ExplorerSeries, HistoryPoint } from '@nexus/shared';
import {
  axisTickLabel,
  bucketText,
  buildOption,
  escapeHtml,
  groupByUnit,
  seriesLabels,
  withGaps,
} from '../src/features/explorer/chart/option';
import { bucketRows } from '../src/features/explorer/components/BucketTables';
import { extremes } from '../src/features/explorer/components/WindowSummary';
import { buildTiles } from '../src/features/explorer/components/ParameterTiles';
import { describeExportError, describeQueryError } from '../src/features/explorer/errors';
import { ApiError } from '../src/api/client';
import { fileNameOf } from '../src/api/queries/useExplorer';
import {
  parseSeries,
  queryBody,
  readSelection,
  windowOf,
  writeSelection,
} from '../src/features/explorer/selection';
import { dubaiLocalToUtcMs, dubaiOffsetMs, utcMsToDubaiLocal } from '../src/features/explorer/time';

const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';

const point = (t: string, v: number, over: Partial<HistoryPoint> = {}): HistoryPoint => ({
  t,
  min: v - 1,
  avg: v,
  max: v + 1,
  last: v,
  count: 5,
  packets: 5,
  expectedPackets: 5,
  ...over,
});

const series = (over: Partial<ExplorerSeries> = {}): ExplorerSeries => ({
  assetId: A,
  assetName: 'DG north',
  parameter: 'kw',
  displayName: 'Active power',
  unit: 'kW',
  withheld: false,
  points: [],
  compare: null,
  ...over,
});

describe('chart data', () => {
  const pts = [
    point('2026-11-30T00:00:00.000Z', 10),
    point('2026-11-30T00:05:00.000Z', 11),
    point('2026-11-30T00:20:00.000Z', 12), // 00:10 and 00:15 are missing
  ];

  it('puts a null one bucket after the last bucket before a gap, and nothing else', () => {
    const { data, source } = withGaps(pts, 300, (p) => p.avg, 0);
    expect(data).toEqual([
      [Date.parse('2026-11-30T00:00:00Z'), 10],
      [Date.parse('2026-11-30T00:05:00Z'), 11],
      [Date.parse('2026-11-30T00:10:00Z'), null],
      [Date.parse('2026-11-30T00:20:00Z'), 12],
    ]);
    expect(source[2]).toBeNull();
  });

  it('raw readings (bucketSeconds 0) get no gap points and are drawn as markers', () => {
    expect(withGaps(pts, 0, (p) => p.avg, 0).data.every(([, v]) => v !== null)).toBe(true);
    const response: ExplorerResponse = {
      resolution: 'packet',
      bucketSeconds: 0,
      timezone: 'Asia/Dubai',
      from: '2026-11-30T00:00:00.000Z',
      to: '2026-11-30T01:00:00.000Z',
      series: [series({ points: pts })],
    };
    const option = buildOption({
      response,
      group: { units: ['kW'], members: [0] },
      labels: ['DG'],
      palette: { series: ['c1'], text: 't', muted: 'm', grid: 'g', surface: 's', font: 'f' },
      compare: false,
      offsetMs: 0,
    }) as { series: { type: string; id: string }[] };
    expect(option.series.map((s) => [s.id, s.type])).toEqual([['avg:0', 'scatter']]);
  });

  it('groups units two per chart and leaves withheld series out', () => {
    const groups = groupByUnit([
      series({ unit: 'kW' }),
      series({ unit: 'Hz', parameter: 'hz' }),
      series({ unit: 'kW', assetId: B }),
      series({ unit: null, parameter: 'raw' }),
      series({ unit: 'deg', parameter: 'lat', withheld: true }),
    ]);
    expect(groups).toEqual([
      { units: ['kW', 'Hz'], formats: [null, null], members: [0, 1, 2] },
      { units: [null], formats: [null], members: [3] },
    ]);
  });

  it('labels series by asset and parameter and keeps them unique', () => {
    expect(seriesLabels([series(), series(), series({ displayName: null, unit: null })])).toEqual([
      'DG north · Active power (kW)',
      'DG north · Active power (kW) #2',
      'DG north · kw',
    ]);
  });

  it('escapes API text for the tooltip', () => {
    expect(escapeHtml('<img src=x onerror="a">&')).toBe(
      '&lt;img src=x onerror=&quot;a&quot;&gt;&amp;',
    );
  });

  it('the tooltip shows the stored numbers with coverage, escaped', () => {
    const response: ExplorerResponse = {
      resolution: '5m',
      bucketSeconds: 300,
      timezone: 'Asia/Dubai',
      from: '2026-11-30T00:00:00.000Z',
      to: '2026-11-30T01:00:00.000Z',
      series: [
        series({
          assetName: '<b>DG</b>',
          points: [point('2026-11-30T00:00:00.000Z', 10, { packets: 3 })],
        }),
      ],
    };
    const option = buildOption({
      response,
      group: { units: ['kW'], members: [0] },
      labels: seriesLabels(response.series),
      palette: { series: ['c1'], text: 't', muted: 'm', grid: 'g', surface: 's', font: 'f' },
      compare: false,
      offsetMs: 4 * 3_600_000,
    }) as { tooltip: { formatter: (p: unknown) => string } };
    const html = option.tooltip.formatter([{ seriesId: 'avg:0', dataIndex: 0, marker: '' }]);
    expect(html).toContain('&lt;b&gt;DG&lt;/b&gt;');
    expect(html).toContain('avg 10 kW (min 9, max 11)');
    expect(html).toContain('3 of 5 samples');
    expect(html).toContain('30 Nov 2026, 04:00');
  });

  it('bucket rows mark the gap with its times', () => {
    const rows = bucketRows(pts, 300);
    expect(rows.map((r) => r.gap)).toEqual([false, false, true, false]);
    const gap = rows[2] as { from: number; to: number };
    expect(new Date(gap.from).toISOString()).toBe('2026-11-30T00:10:00.000Z');
    expect(new Date(gap.to).toISOString()).toBe('2026-11-30T00:20:00.000Z');
  });

  it('picks the lowest min and highest max of the returned buckets (no averaging)', () => {
    const e = extremes([
      point('2026-11-30T00:00:00.000Z', 10, { min: 3, max: 20 }),
      point('2026-11-30T00:05:00.000Z', 11, { min: 2, max: 15, packets: 2 }),
    ]);
    expect(e.lowest?.t).toBe('2026-11-30T00:05:00.000Z');
    expect(e.highest?.t).toBe('2026-11-30T00:00:00.000Z');
    expect(e).toMatchObject({ buckets: 2, thin: 1 });
    expect(extremes([])).toMatchObject({ lowest: undefined, highest: undefined, buckets: 0 });
  });
});

describe('tiles', () => {
  it('merges the parameter list and the latest packet, grouped by category with no group last', () => {
    const groups = buildTiles(
      [
        {
          key: 'kw',
          displayName: 'Active power',
          unit: 'kW',
          dataType: 'number',
          category: 'energy',
          lastSeenAt: '2026-11-30T00:00:00.000Z',
        },
        {
          key: 'hz',
          displayName: 'Frequency',
          unit: 'Hz',
          dataType: 'number',
          category: 'electrical',
          lastSeenAt: '2026-11-30T00:00:00.000Z',
        },
        {
          key: 'mode',
          displayName: null,
          unit: null,
          dataType: 'text',
          category: null,
          lastSeenAt: '2026-11-30T00:00:00.000Z',
        },
      ],
      [
        {
          key: 'kw',
          displayName: 'Active power',
          unit: 'kW',
          category: 'energy',
          dataType: 'number',
          value: 0,
          ts: '2026-11-30T00:00:00.000Z',
        },
        {
          key: 'new_key',
          displayName: null,
          unit: null,
          category: null,
          dataType: null,
          value: 5,
          ts: '2026-11-30T00:00:00.000Z',
        },
      ],
    );
    expect(groups.map((g) => [g.category, g.tiles.map((t) => t.key)])).toEqual([
      ['electrical', ['hz']],
      ['energy', ['kw']],
      [null, ['mode', 'new_key']],
    ]);
    const kw = groups[1]!.tiles[0]!;
    expect(kw.value?.value).toBe(0);
    expect(groups[0]!.tiles[0]!.value).toBeUndefined();
    expect(groups[2]!.tiles.map((t) => t.chartable)).toEqual([false, true]);
  });
});

describe('selection in the URL', () => {
  it('round-trips and ignores malformed values', () => {
    const params = new URLSearchParams(
      `project=${A}&asset=${B}&s=${B}:watt&s=${B}:watt&s=bad&s=${A}:a:b&range=7d&res=1h&compare=previous&range2=x`,
    );
    const s = readSelection(params);
    expect(s.series).toEqual([
      { assetId: B, parameter: 'watt' },
      { assetId: A, parameter: 'a:b' },
    ]);
    expect(s).toMatchObject({ project: A, asset: B, range: '7d', resolution: '1h', compare: true });
    expect(readSelection(writeSelection(s))).toEqual(s);
    expect(readSelection(new URLSearchParams('range=1y&res=2m&project=nope'))).toMatchObject({
      range: '24h',
      resolution: 'auto',
      project: undefined,
    });
    expect(parseSeries(`${A}:`)).toBeUndefined();
  });

  it('builds the window and the request body', () => {
    const anchor = Date.parse('2026-11-30T10:00:00.000Z');
    const s = readSelection(new URLSearchParams(`s=${A}:kw&compare=previous`));
    const w = windowOf(s, anchor);
    expect(w).toEqual({ from: '2026-11-29T10:00:00.000Z', to: '2026-11-30T10:00:00.000Z' });
    expect(queryBody(s, w)).toEqual({
      series: [{ assetId: A, parameter: 'kw' }],
      from: '2026-11-29T10:00:00.000Z',
      to: '2026-11-30T10:00:00.000Z',
      compare: 'previous_period',
    });
    const custom = readSelection(
      new URLSearchParams(`s=${A}:kw&range=custom&from=2026-11-30T10:00&to=2026-11-30T09:00`),
    );
    expect(windowOf(custom, anchor)).toEqual({ error: 'The start must be before the end.' });
    const raw = readSelection(
      new URLSearchParams(
        `s=${A}:kw&range=custom&from=2026-11-30T00:00&to=2026-11-30T09:00&res=packet`,
      ),
    );
    expect(windowOf(raw, anchor)).toEqual({
      error: 'Raw readings can be shown for at most 6 hours.',
    });
  });
});

describe('Dubai time', () => {
  it('converts Dubai wall-clock time to UTC and back', () => {
    expect(dubaiOffsetMs(Date.parse('2026-11-30T00:00:00Z'))).toBe(4 * 3_600_000);
    expect(new Date(dubaiLocalToUtcMs('2026-11-30T08:00')!).toISOString()).toBe(
      '2026-11-30T04:00:00.000Z',
    );
    expect(utcMsToDubaiLocal(Date.parse('2026-11-30T22:30:00Z'))).toBe('2026-12-01T02:30');
    expect(dubaiLocalToUtcMs('2026-02-30T08:00')).toBeNull();
    expect(dubaiLocalToUtcMs('nope')).toBeNull();
  });
});

describe('chart series tokens', () => {
  const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const block = (selector: string) => {
    const start = css.indexOf(selector);
    const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
    return Object.fromEntries(
      [...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1]!, m[2]!]),
    );
  };
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  const light = block(':root');
  const dark = { ...light, ...block("[data-theme='dark']") };

  it.each([
    ['light', light],
    ['dark', dark],
  ])('%s: the 8 series colours are at least 3:1 on the card and the page', (_name, theme) => {
    for (let n = 1; n <= 8; n += 1) {
      const colour = theme[`chart-${n}`]!;
      expect(colour, `--chart-${n}`).toBeDefined();
      expect(contrast(colour, theme['surface-raised']!)).toBeGreaterThanOrEqual(3);
      expect(contrast(colour, theme['bg']!)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('numbers (hard rule 1, shared lib/format-reported)', () => {
  it.each([
    [0.004, '0.004'],
    [-0.004, '-0.004'],
    [0.0005, '0.0005'],
    [-0, '0'],
    [0, '0'],
    [0.25, '0.25'],
    [1500, '1,500'],
    [2e15, '2E15'],
  ])('the y-axis tick %s reads %s (a non-zero tick is never "0")', (value, text) => {
    expect(axisTickLabel(value)).toBe(text);
  });

  it('the tooltip shows small and huge stored values without rounding them away', () => {
    const p = point('2026-11-30T00:00:00.000Z', 0.004, { min: -0.003, max: 1.2345e16 });
    expect(bucketText(p, 'kW', false)).toBe(
      'avg 0.004 kW (min -0.003, max 1.23E16) · 5 readings · 5 of 5 samples',
    );
    expect(bucketText(point('2026-11-30T00:00:00.000Z', -0), null, true)).toBe('0');
  });
});

describe('CSV file name from Content-Disposition', () => {
  it.each([
    ['attachment; filename="nexus-explorer-2026-11-30.csv"', 'nexus-explorer-2026-11-30.csv'],
    ['attachment; filename=export_1.CSV', 'export_1.CSV'],
  ])('accepts %s', (header, name) => {
    expect(fileNameOf(header)).toBe(name);
  });

  it.each([
    null,
    '',
    'attachment',
    'attachment; filename="report.exe"',
    'attachment; filename="nexus.csv.exe"',
    'attachment; filename=".csv"',
    'attachment; filename=".hidden.csv"',
    'attachment; filename="../x.csv"',
    'attachment; filename="a b.csv"',
    'attachment; filename="résumé.csv"',
    `attachment; filename="${'a'.repeat(102)}.csv"`,
  ])('rejects %s (the caller falls back to its own name)', (header) => {
    expect(fileNameOf(header)).toBeUndefined();
  });
});

describe('tooltip', () => {
  it('is HTML on purpose, with API text escaped', () => {
    const response: ExplorerResponse = {
      resolution: '1h',
      bucketSeconds: 3600,
      timezone: 'Asia/Dubai',
      from: '2026-11-30T00:00:00.000Z',
      to: '2026-11-30T03:00:00.000Z',
      series: [series({ unit: '<i>kW</i>', points: [point('2026-11-30T00:00:00.000Z', 1)] })],
    };
    const option = buildOption({
      response,
      group: { units: ['<i>kW</i>'], members: [0] },
      labels: seriesLabels(response.series),
      palette: { series: ['c1'], text: 't', muted: 'm', grid: 'g', surface: 's', font: 'f' },
      compare: false,
      offsetMs: 0,
    }) as { tooltip: { renderMode: string; formatter: (p: unknown) => string } };
    expect(option.tooltip.renderMode).toBe('html');
    // Wraps inside a bounded box, so long names cannot push it off a phone screen.
    const css = (option.tooltip as unknown as { extraCssText: string }).extraCssText;
    expect(css).toContain('max-width:min(90vw,28rem)');
    expect(css).toContain('white-space:normal');
    expect(css).toContain('overflow-wrap:anywhere');
    const html = option.tooltip.formatter([{ seriesId: 'avg:0', dataIndex: 0, marker: '' }]);
    expect(html).not.toContain('<i>');
    expect(html).toContain('&lt;i&gt;kW&lt;/i&gt;');
  });
});

describe('error messages', () => {
  const err = (status: number, extra: object = {}, retry?: number) =>
    new ApiError(
      status,
      { type: 'about:blank', title: 'T', status, detail: 'Unprocessable Entity.', ...extra },
      retry,
    );

  it('uses the problem code and field errors of a 422 and hides the fixed detail', () => {
    const view = describeQueryError(
      err(422, { code: 'range_too_long', errors: [{ path: 'series', message: 'Too big' }] }),
    );
    expect(view.title).toBe('Over an explorer limit');
    expect(view.code).toBe('range_too_long');
    expect(view.fieldErrors).toEqual(['series: Too big']);
    expect(view.problemDetail).toBeUndefined();
  });

  it('shows the field errors of an own check of the API, without its fixed detail (Q114)', () => {
    const limit = err(422, {
      detail: 'The request did not pass validation.',
      errors: [{ path: 'to', message: 'The range is too long for hourly data (at most 90 days).' }],
    });
    for (const view of [describeQueryError(limit), describeExportError(limit)]) {
      expect(view.fieldErrors).toEqual([
        'to: The range is too long for hourly data (at most 90 days).',
      ]);
      expect(view.problemDetail).toBeUndefined();
    }
  });

  it('explains export refusals', () => {
    expect(describeExportError(err(403)).title).toBe('CSV export is turned off');
    expect(describeExportError(err(429, {}, 12)).message).toContain('Try again in 12 s');
    expect(describeExportError(err(503)).title).toBe('The export took too long');
    expect(describeExportError(err(422)).message).toContain('50,000 rows');
  });
});
