import type { ExplorerResponse, ExplorerSeries, HistoryPoint } from '@nexus/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as echarts from 'echarts';
import { describe, expect, it, vi } from 'vitest';
import { buildTrendOption, type ChartSeries } from '../src/features/energy/charts/trendOption';
import { buildOption, groupByUnit, seriesLabels } from '../src/features/explorer/chart/option';
import { ExplorerChart } from '../src/features/explorer/components/ExplorerChart';
import { bucketLine, drawnRange, notDrawnText } from '../src/lib/bucket-line';

/**
 * QA of S7-03b (WEB-GAPS-1216, Q91): Unix-time charts with odd values, drawn by the real ECharts (as SVG), so the
 * text on the axes is what a person reads.
 */
vi.mock('../src/features/explorer/chart/EchartsCanvas', () => ({
  default: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));

// jsdom has no canvas; ECharts then measures text by its own table.
vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);

const T = 1_760_000_000; // 09 Oct 2025, 12:53:20 in Dubai
const FROM = Date.parse('2025-10-09T00:00:00.000Z');
const DAY = 86_400_000;
const bucket = (i: number, last: number, over: Partial<HistoryPoint> = {}): HistoryPoint => ({
  t: new Date(FROM + i * 300_000).toISOString(),
  min: Math.min(0, last),
  avg: last / 2 + 1,
  max: Math.max(T + 5_000_000, last),
  last,
  count: 5,
  packets: 5,
  expectedPackets: 5,
  ...over,
});
const series = (points: HistoryPoint[], over: Partial<ExplorerSeries> = {}): ExplorerSeries => ({
  assetId: 'a0000000-0000-4000-8000-000000000001',
  assetName: 'DG',
  parameter: 'p_time',
  displayName: 'Fill start',
  unit: 'Sec',
  displayFormat: 'unix_seconds',
  withheld: false,
  points,
  compare: null,
  ...over,
});
const response = (
  list: ExplorerSeries[],
  over: Partial<ExplorerResponse> = {},
): ExplorerResponse => ({
  resolution: '5m',
  bucketSeconds: 300,
  timezone: 'Asia/Dubai',
  from: new Date(FROM).toISOString(),
  to: new Date(FROM + DAY).toISOString(),
  series: list,
  ...over,
});

/** The words ECharts writes on the chart. */
function drawnText(option: echarts.EChartsCoreOption): string[] {
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 900, height: 400 });
  chart.setOption(option);
  const svg = new DOMParser().parseFromString(chart.renderToSVGString(), 'image/svg+xml');
  chart.dispose();
  return [...svg.querySelectorAll('text')].map((t) => t.textContent ?? '');
}
const explorer = (data: ExplorerResponse, group = 0) =>
  buildOption({
    response: data,
    group: groupByUnit(data.series)[group]!,
    labels: seriesLabels(data.series),
    palette: {
      series: ['#111', '#222', '#333'],
      text: '#000',
      muted: '#444',
      grid: '#ccc',
      surface: '#fff',
      font: 'sans-serif',
    },
    compare: true,
    offsetMs: 4 * 3_600_000,
  });
const trendSeries = (
  points: HistoryPoint[],
  displayFormat: ExplorerSeries['displayFormat'] = 'unix_seconds',
  name = 'DG',
): ChartSeries => ({
  name,
  parameterName: 'Fill start',
  unit: null,
  displayFormat: displayFormat ?? null,
  trend: {
    assetId: 'a0000000-0000-4000-8000-000000000001',
    parameter: 'p_time',
    displayName: 'Fill start',
    unit: null,
    displayFormat: displayFormat ?? null,
    range: 'day',
    from: new Date(FROM).toISOString(),
    to: new Date(FROM + DAY).toISOString(),
    resolution: '5m',
    bucketSeconds: 300,
    timezone: 'Asia/Dubai',
    withheld: false,
    points,
  },
});
const trend = (list: ChartSeries[]) =>
  buildTrendOption({
    series: list,
    range: 'day',
    from: FROM,
    to: FROM + DAY,
    bucketSeconds: 300,
    colours: {
      series: ['#111', '#222'],
      text: '#000',
      muted: '#444',
      grid: '#ccc',
      surface: '#fff',
    },
  }) as echarts.EChartsCoreOption;
type Data = { id: string; data: (number | null)[][] | { value: (number | null)[] }[] }[];
const ys = (option: echarts.EChartsCoreOption, id: string) =>
  (option['series'] as Data)
    .find((s) => s.id === id)!
    .data.map((d) => (Array.isArray(d) ? d[1] : d.value[1]));

describe('what one bucket draws', () => {
  it.each([
    ['a time', T, T],
    ['a fraction of a second', T + 0.5, T + 0.5],
    ['0', 0, null],
    ['-0', -0, null],
    ['-1', -1, null],
    ['a negative time', -T, null],
    ['larger than any date', 8.64e12 + 1, null],
    ['1e21', 1e21, null],
  ])('%s', (_what, last, expected) => {
    expect(bucketLine(bucket(0, last), 'unix_seconds')).toBe(expected);
  });

  it('never the average, also when the last is not a time', () => {
    const p = bucket(0, 0, { avg: T, min: T, max: T });
    expect(bucketLine(p, 'unix_seconds')).toBeNull();
    expect(drawnRange([p], 'unix_seconds')).toEqual([Infinity, -Infinity]);
    expect(bucketLine(p, null)).toBe(T);
    expect(bucketLine(p, 'duration_seconds')).toBe(T);
  });

  it('counts only buckets the API sent, not the gaps', () => {
    expect(notDrawnText([bucket(0, T), bucket(9, 0), bucket(20, -5)], 'unix_seconds')).toMatch(
      /^2 not drawn .* shows them as reported$/,
    );
    expect(notDrawnText([bucket(0, 0)], null)).toBeNull();
    expect(notDrawnText([], 'unix_seconds')).toBeNull();
  });
});

describe('the axes as drawn by ECharts', () => {
  const cases: [string, HistoryPoint[]][] = [
    ['times with a 0 between', [bucket(0, T), bucket(1, 0), bucket(2, T + 900)]],
    ['one time only', [bucket(0, T)]],
    ['only zeros', [bucket(0, 0), bucket(1, 0)]],
    ['only negative values', [bucket(0, -5), bucket(1, -T)]],
    ['nothing', []],
  ];
  it.each(cases)('explorer, %s: no 1970 or 1969 anywhere', (_what, points) => {
    const words = drawnText(explorer(response([series(points)]))).join(' | ');
    expect(words).not.toMatch(/19[67]\d/);
  });
  it.each(cases)('energy trend, %s: no 1970 or 1969 anywhere', (_what, points) => {
    const words = drawnText(trend([trendSeries(points)])).join(' | ');
    expect(words).not.toMatch(/19[67]\d/);
  });

  it('the ticks are dates around the reported time, in Dubai time', () => {
    for (const option of [
      explorer(response([series([bucket(0, T), bucket(1, T + 900)])])),
      trend([trendSeries([bucket(0, T), bucket(1, T + 900)])]),
    ]) {
      const dates = drawnText(option).filter((t) => /Oct 2025/.test(t));
      expect(dates.length).toBeGreaterThan(1);
      expect(dates.join()).toMatch(/09 Oct 2025,? 1[23]:/);
    }
  });

  it('a time in milliseconds is a plain number, never changed to seconds (nothing is guessed)', () => {
    const ms = T * 1000;
    const option = explorer(response([series([bucket(0, ms), bucket(1, T)])]));
    // The whole series reads as numbers, still the last values (Q91, Q320).
    expect(ys(option, 'avg:0')).toEqual([ms, T]);
    const words = drawnText(option).join(' | ');
    expect(words).not.toMatch(/Oct|Dubai|57742/);
    expect(words).toMatch(/Sec/);
    expect(words).toMatch(/1,?[5-9]\d\d,\d{3},\d{3},\d{3}/);
  });

  it('a time in milliseconds in the previous period, or beside a date series: never one mixed axis', () => {
    const shifted = series([bucket(0, T)], {
      compare: { shiftSeconds: 86_400, points: [bucket(0, T * 1000)] } as ExplorerSeries['compare'],
    });
    const dates = series([bucket(0, T)], { parameter: 'p_other' });
    const groups = groupByUnit([shifted, dates]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.formats).toEqual(['unix_number', 'unix_seconds']);
  });
});

describe('mixed series', () => {
  const plain = series([bucket(0, 40, { min: 10, avg: 25, max: 40 })], {
    parameter: 'p_kw',
    displayName: 'Load',
    unit: 'kW',
    displayFormat: null,
  });

  it('explorer: a time and a plain value keep their own axis, line and band', () => {
    const data = response([series([bucket(0, T), bucket(1, 0)]), plain]);
    const option = explorer(data);
    expect(ys(option, 'avg:0')).toEqual([T, null]);
    expect(ys(option, 'avg:1')).toEqual([25]);
    const ids = (option['series'] as Data).map((s) => s.id);
    expect(ids).toEqual(['avg:0', 'avg:1', 'band-lo:1', 'band-hi:1']);
    expect(drawnText(option).join(' | ')).not.toMatch(/19[67]\d/);
  });

  it('explorer: the same unit with and without the hint never shares an axis', () => {
    const seconds = { ...plain, unit: 'Sec' };
    const groups = groupByUnit([series([bucket(0, T)]), seconds]);
    expect(groups[0]!.units).toEqual(['Sec', 'Sec']);
    expect(groups[0]!.formats).toEqual(['unix_seconds', null]);
  });

  // ADR 0011: the same key can have another meaning (so another hint) per source type.
  it('energy trend: one asset with the hint, one without: each by its own rule', () => {
    const option = trend([
      trendSeries([bucket(0, T), bucket(1, 0)], 'unix_seconds', 'DG A'),
      trendSeries([bucket(0, 40, { min: 10, avg: 25, max: 40 })], null, 'DG B'),
    ]);
    expect(ys(option, 'avg-0')).toEqual([T, null]);
    expect(ys(option, 'avg-1')).toEqual([25]);
  });
});

describe('tables and summary beside the chart', () => {
  const draw = (list: ExplorerSeries[]) =>
    render(<ExplorerChart response={response(list)} compare={false} resolutionChosen={false} />);

  it('shows 0 and negative values as reported, and gaps as gaps', async () => {
    draw([series([bucket(0, 0), bucket(1, -5), bucket(9, T)])]);
    await userEvent.setup().click(screen.getByText(/^DG · Fill start \(3 buckets\)/));
    const table = await screen.findByRole('region', { name: /table$/ });
    const last = within(table)
      .getAllByRole('row')
      .flatMap((r) => within(r).queryAllByRole('cell').slice(3, 4))
      .map((c) => c.textContent);
    expect(last).toEqual(['0', '-5', expect.stringMatching(/09 Oct 2025/)]);
    expect(table).toHaveTextContent('a gap, not a zero');
    expect(screen.getByText(/^2 not drawn/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/19[67]\d/);
  });

  it('one value after the year 9999: the whole series is plain numbers with its unit, still no average', async () => {
    draw([series([bucket(0, 0), bucket(2, 1e14), bucket(9, T)])]);
    await userEvent.setup().click(screen.getByText(/^DG · Fill start \(Sec\) \(3 buckets\)/));
    const table = await screen.findByRole('region', { name: /table$/ });
    const last = within(table)
      .getAllByRole('row')
      .flatMap((r) => within(r).queryAllByRole('cell').slice(3, 4))
      .map((c) => c.textContent);
    expect(last).toEqual(['0', '100,000,000,000,000', '1,760,000,000']);
    expect(within(table).queryByRole('columnheader', { name: 'Avg' })).toBeNull();
    expect(screen.queryByText(/not drawn/)).toBeNull();
    expect(table).not.toHaveTextContent(/Oct 2025 *,? *12:53/);
  });

  it('a series with no data says so, with no count of values not drawn', () => {
    draw([series([])]);
    expect(screen.queryByText(/not drawn/)).toBeNull();
    expect(document.body).not.toHaveTextContent(/Infinity|NaN|19[67]\d/);
  });
});
