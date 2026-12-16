import type { ExplorerResponse, ExplorerSeries, HistoryPoint } from '@nexus/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { buildTrendOption } from '../src/features/energy/charts/trendOption';
import { buildOption, groupByUnit, seriesLabels } from '../src/features/explorer/chart/option';
import { ExplorerChart } from '../src/features/explorer/components/ExplorerChart';

/**
 * S7-03b (Q91, Ahmed 2026-12-07): a chart of a `unix_seconds` parameter draws the last value of each bucket,
 * never an average or a band; a 0 is never drawn as 1970; the tables show what was reported.
 */
vi.mock('../src/features/explorer/chart/EchartsCanvas', () => ({
  default: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));

const T = 1_760_000_000; // 09 Oct 2025, 12:53:20 in Dubai
const FROM = Date.parse('2025-10-09T00:00:00.000Z');
const bucket = (i: number, over: Partial<HistoryPoint>): HistoryPoint => ({
  t: new Date(FROM + i * 300_000).toISOString(),
  min: 0,
  avg: T / 2, // a time in 1997 that nobody reported
  max: T,
  last: T,
  count: 5,
  packets: 5,
  expectedPackets: 5,
  ...over,
});
/** Buckets 0, 1 and 3 (2 is a gap); bucket 1 ends with a reported 0. */
const POINTS = [bucket(0, {}), bucket(1, { last: 0 }), bucket(3, { last: T + 600 })];
const series = (over: Partial<ExplorerSeries> = {}): ExplorerSeries => ({
  assetId: 'a0000000-0000-4000-8000-000000000001',
  assetName: 'DG',
  parameter: 'p_time',
  displayName: 'Fill start',
  unit: 'Sec',
  displayFormat: 'unix_seconds',
  withheld: false,
  points: POINTS,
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
  to: new Date(FROM + 3_600_000).toISOString(),
  series: list,
  ...over,
});
const palette = { series: ['c1', 'c2'], text: 't', muted: 'm', grid: 'g', surface: 's', font: 'f' };

type Built = {
  series: { id: string; data: ({ value: [number, number | null] } | [number, number | null])[] }[];
  yAxis: { min: number; max: number }[];
  tooltip: { formatter: (p: unknown) => string };
};
const built = (data: ExplorerResponse, compare = false) =>
  buildOption({
    response: data,
    group: groupByUnit(data.series)[0]!,
    labels: seriesLabels(data.series),
    palette,
    compare,
    offsetMs: 0,
  }) as unknown as Built;
const valuesOf = (entry: Built['series'][number]) =>
  entry.data.map((d) => ('value' in d ? d.value[1] : d[1]));

describe('explorer chart of a Unix time', () => {
  it('draws the last value per bucket, breaks at a 0 and at a gap, and draws no band', () => {
    const option = built(response([series()]));
    expect(option.series.map((s) => s.id)).toEqual(['avg:0']);
    expect(valuesOf(option.series[0]!)).toEqual([T, null, null, T + 600]);
    // The axis follows what is drawn: 1970 is nowhere near it.
    expect(option.yAxis[0]!.min).toBeGreaterThan(T - 86_400);
    expect(option.yAxis[0]!.max).toBeLessThan(T + 86_400);
  });

  it('says the last value in the tooltip, a 0 as reported, never an average', () => {
    const tip = built(response([series()])).tooltip.formatter;
    const at = (dataIndex: number) => tip([{ seriesId: 'avg:0', dataIndex, marker: '' }]);
    expect(at(0)).toMatch(/last 09 Oct 2025,? 12:53:20/);
    expect(at(1)).toContain('last 0 Sec');
    expect(at(0) + at(1)).not.toMatch(/avg|min|1970/);
  });

  it('does the same for the previous period and for raw readings', () => {
    const compare = { shiftSeconds: 3600, points: [bucket(-12, { last: 0 }), bucket(-11, {})] };
    const both = built(response([series({ compare } as Partial<ExplorerSeries>)]), true);
    expect(valuesOf(both.series.find((s) => s.id === 'cmp:0')!)).toEqual([null, T]);
    const raw = built(
      response([series({ points: [bucket(0, { last: 0, avg: 0 }), bucket(1, { avg: T })] })], {
        resolution: 'packet',
        bucketSeconds: 0,
      }),
    );
    expect(valuesOf(raw.series[0]!)).toEqual([null, T]);
  });

  it('leaves a plain value and a duration as they were: average and band', () => {
    for (const displayFormat of [null, 'duration_seconds'] as const) {
      const option = built(response([series({ displayFormat })]));
      expect(option.series.map((s) => s.id)).toEqual(['avg:0', 'band-lo:0', 'band-hi:0']);
      expect(valuesOf(option.series[0]!)[0]).toBe(T / 2);
    }
  });
});

describe('explorer text and tables of a Unix time', () => {
  const draw = (list: ExplorerSeries[]) =>
    render(<ExplorerChart response={response(list)} compare={false} resolutionChosen={false} />);

  it('says what the line is and how many 0 values are not drawn', () => {
    draw([series()]);
    expect(
      screen.getByText(/Line: the last value per bucket, with no average and no band/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/average per bucket/)).toBeNull();
    expect(screen.getByText(/^1 not drawn \(a value that is not a date and time/)).toBeVisible();
  });

  it('a chart page with both kinds says both', () => {
    draw([series(), series({ parameter: 'p_kw', displayFormat: null, unit: 'kW' })]);
    expect(
      screen.getByText(/Line: average per bucket; band: .* Dates and times: the last value/),
    ).toBeInTheDocument();
  });

  it('the table has no average column and shows the 0 as reported', async () => {
    draw([series()]);
    await userEvent.setup().click(screen.getByText(/^DG · Fill start \(3 buckets\)/));
    const table = await screen.findByRole('region', { name: /table$/ });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.textContent),
    ).toEqual(['Bucket start (Dubai)', 'Min', 'Max', 'Last', 'Readings', 'Samples']);
    const rows = within(table).getAllByRole('row');
    expect(within(rows[2]!).getAllByRole('cell')[3]).toHaveTextContent(/^0$/);
    expect(table).toHaveTextContent('a gap, not a zero');
    expect(table).not.toHaveTextContent(/1970|1997/);
  });
});

it('the energy trend of a Unix time: last values, no band, nothing at 1970', () => {
  const option = buildTrendOption({
    series: [
      {
        name: 'DG',
        parameterName: 'Fill start',
        unit: null,
        displayFormat: 'unix_seconds',
        trend: {
          assetId: 'a0000000-0000-4000-8000-000000000001',
          parameter: 'p_time',
          displayName: 'Fill start',
          unit: null,
          displayFormat: 'unix_seconds',
          range: 'day',
          from: new Date(FROM).toISOString(),
          to: new Date(FROM + 86_400_000).toISOString(),
          resolution: '5m',
          bucketSeconds: 300,
          timezone: 'Asia/Dubai',
          withheld: false,
          points: POINTS,
        },
      },
    ],
    range: 'day',
    from: FROM,
    to: FROM + 86_400_000,
    bucketSeconds: 300,
    colours: { series: ['c1'], text: 't', muted: 'm', grid: 'g', surface: 's' },
  }) as unknown as Built;
  expect(option.series.map((s) => s.id)).toEqual(['avg-0', 'coverage-0']);
  expect(valuesOf(option.series[0]!)).toEqual([T, null, null, T + 600]);
  expect(option.yAxis[0]!.min).toBeGreaterThan(T - 86_400);
  expect(option.tooltip.formatter([{ axisValue: FROM + 300_000 }])).toContain('last 0');
});
