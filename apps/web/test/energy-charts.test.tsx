import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import type { EChartsOption } from 'echarts';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { EnergyValues, HistoryPoint, TrendResponse } from '@nexus/shared';
import { chartChoices } from '../src/features/energy/charts/choices';
import {
  axisTickFormatter,
  buildTrendOption,
  withGaps,
} from '../src/features/energy/charts/trendOption';
import { server } from '../src/test/server';
import { energyAsset, MIXED, renderEnergy, serveEnergyData, VIEWER } from './energy-helpers';

// ECharts draws on a canvas, which jsdom does not have: the chart module is replaced by a recorder of
// the options it is given, so the tests check exactly what would be drawn.
const charts = vi.hoisted(() => ({ drawn: new Map<Element, EChartsOption>() }));
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: (element: HTMLElement) => ({
    setOption: (option: EChartsOption) => charts.drawn.set(element, option),
    resize: () => {},
    dispose: () => charts.drawn.delete(element),
  }),
}));

/** The option last drawn in the chart of this card. */
const drawnIn = (card: HTMLElement) => {
  const canvas = within(card).getByRole('img');
  return charts.drawn.get(canvas);
};

const HOUR = 3_600_000;
const START = Date.parse('2026-11-30T20:00:00.000Z'); // a Dubai midnight

function point(t: number, avg: number, packets = 60): HistoryPoint {
  return {
    t: new Date(t).toISOString(),
    min: avg - 1,
    avg,
    max: avg + 1,
    last: avg,
    count: packets,
    packets,
    expectedPackets: 60,
  };
}

/** Hourly buckets 0, 1, 3 and 4: bucket 2 is missing (a gap). */
function trend(assetId: string, parameter: string, range: string): TrendResponse {
  const hourly = range !== 'month' && range !== 'year';
  const width = hourly ? HOUR : 24 * HOUR;
  return {
    assetId,
    parameter,
    displayName: null,
    unit: null,
    range: range as TrendResponse['range'],
    from: new Date(START).toISOString(),
    to: new Date(START + 5 * width).toISOString(),
    resolution: hourly ? '1h' : '1d',
    bucketSeconds: width / 1000,
    timezone: 'Asia/Dubai',
    withheld: false,
    points: [0, 1, 3, 4].map((i) => point(START + i * width, 100 + i, i === 4 ? 30 : 60)),
  };
}

/** Serves the trends and records every request (asset, parameter, range). */
function serveTrends() {
  const calls: { assetId: string; parameter: string; range: string }[] = [];
  server.use(
    http.get('*/v1/assets/:assetId/trend', ({ params, request }) => {
      const url = new URL(request.url);
      const call = {
        assetId: String(params['assetId']),
        parameter: url.searchParams.get('parameter') ?? '',
        range: url.searchParams.get('range') ?? '',
      };
      calls.push(call);
      return HttpResponse.json(trend(call.assetId, call.parameter, call.range));
    }),
  );
  return calls;
}

type LineData = [number, number | null][];
const seriesById = (option: EChartsOption, id: string) =>
  (option.series as { id?: string; data?: unknown }[]).find((s) => s.id === id);

describe('withGaps', () => {
  it('puts a null after a bucket whose successor is missing, and nothing else', () => {
    const points = [0, 1, 3, 4].map((i) => point(START + i * HOUR, i));
    const out = withGaps(points, 3_600);
    expect(out.map((p) => [p.t, p.point?.avg ?? null])).toEqual([
      [START, 0],
      [START + HOUR, 1],
      [START + 2 * HOUR, null],
      [START + 3 * HOUR, 3],
      [START + 4 * HOUR, 4],
    ]);
    // A reported 0 stays a 0; it is never confused with a gap.
    expect(out[0]!.point?.avg).toBe(0);
    expect(withGaps([], 3_600)).toEqual([]);
  });

  it('marks only a bucket with gaps on both sides with a dot, so it stays visible', () => {
    const trendWith = trend('e0000000-0000-4000-8000-000000000001', 'watt', 'day');
    trendWith.points = [0, 2, 3].map((i) => point(START + i * HOUR, 100 + i));
    const option = buildTrendOption({
      series: [{ name: 'DG', parameterName: 'Power', unit: 'kW', trend: trendWith }],
      range: 'day',
      from: START,
      to: START + 5 * HOUR,
      bucketSeconds: 3_600,
      colours: { series: ['a'], text: 'b', muted: 'c', grid: 'd', surface: 'e' },
    });
    expect(seriesById(option, 'avg-0')!.data).toEqual([
      { value: [START, 100], symbol: 'circle', symbolSize: 6 },
      [START + HOUR, null],
      [START + 2 * HOUR, 102],
      [START + 3 * HOUR, 103],
    ]);
  });

  it('never labels a non-zero y-axis tick as 0, and fits the decimals to the range', () => {
    const tiny = axisTickFormatter(0.008);
    expect([0.001, 0.002, 0.004, -0.004].map(tiny)).toEqual(['0.001', '0.002', '0.004', '-0.004']);
    expect(tiny(0)).toBe('0');
    // A flat line (span 0) of a small value.
    expect(axisTickFormatter(0)(0.004)).toBe('0.004');
    // Large values use the compact form; a small tick on that axis is still not 0.
    const large = axisTickFormatter(50_000);
    expect(large(120_000)).toBe('120K');
    expect(large(0.04)).toBe('0.04');
    expect(axisTickFormatter(40)(250)).toBe('250');
  });

  it('renders the tooltip as HTML with every API text escaped', () => {
    const hostile = trend('e0000000-0000-4000-8000-000000000001', 'watt', 'day');
    const option = buildTrendOption({
      series: [
        {
          name: '<img src=x onerror=alert(1)>',
          parameterName: 'Power',
          unit: '"><script>',
          trend: hostile,
        },
      ],
      range: 'day',
      from: START,
      to: START + 5 * HOUR,
      bucketSeconds: 3_600,
      colours: { series: ['a'], text: 'b', muted: 'c', grid: 'd', surface: 'e' },
    });
    const tooltip = option.tooltip as {
      renderMode?: string;
      formatter: (params: unknown) => string;
    };
    expect(tooltip.renderMode).toBe('html');
    // A bucket with data (name and unit both shown) and a gap (name only).
    for (const t of [START, START + 2 * HOUR]) {
      const html = tooltip.formatter([{ axisValue: t }]);
      expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<script');
      expect(html).not.toContain('">');
    }
    expect(tooltip.formatter([{ axisValue: START }])).toContain('&#34;&#62;&#60;script&#62;');
  });
});

describe('energy trends (S5-08)', () => {
  it('draws the load of the first generator with an avg line, a min-max band and a gap where a bucket is missing', async () => {
    serveEnergyData(MIXED);
    const calls = serveTrends();
    renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    await within(load).findByRole('img', { name: /Load trend over the last 24 hours/ });
    expect(calls.filter((c) => c.parameter === 'watt')).toEqual([
      { assetId: MIXED[0]!.assetId, parameter: 'watt', range: 'day' },
    ]);
    expect(within(load).getByText(/hourly buckets · Dubai time/)).toBeInTheDocument();
    // 4 of 5 buckets with data, one of them with partial coverage (30 of 60 samples).
    expect(
      within(load).getByText(/4 of 5 buckets with data · 1 with partial coverage/),
    ).toBeVisible();

    await waitFor(() => expect(drawnIn(load)).toBeDefined());
    const option = drawnIn(load)!;
    const avg = seriesById(option, 'avg-0')!.data as LineData;
    expect(avg).toEqual([
      [START, 100],
      [START + HOUR, 101],
      [START + 2 * HOUR, null], // the missing bucket breaks the line
      [START + 3 * HOUR, 103],
      [START + 4 * HOUR, 104],
    ]);
    expect(seriesById(option, 'avg-0')).toMatchObject({ connectNulls: false });
    // Never a zero for missing data.
    expect(avg.some(([, v]) => v === 0)).toBe(false);
    // The band: min, then max above min, with the same gap.
    expect((seriesById(option, 'min-0')!.data as LineData)[2]).toEqual([START + 2 * HOUR, null]);
    expect((seriesById(option, 'band-0')!.data as LineData)[0]).toEqual([START, 2]);
    // Coverage per bucket: 60 of 60 is 1, 30 of 60 is 0.5; the missing bucket has no bar.
    expect(seriesById(option, 'coverage-0')!.data).toEqual([
      [START, 1],
      [START + HOUR, 1],
      [START + 3 * HOUR, 1],
      [START + 4 * HOUR, 0.5],
    ]);
  });

  it('switches the range for every chart and keeps it in the URL', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    const calls = serveTrends();
    renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    await within(load).findByRole('img');
    const range = screen.getByRole('group', { name: 'Trend range' });
    expect(within(range).getByRole('button', { name: 'Day' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await user.click(within(range).getByRole('button', { name: 'Month' }));
    expect(screen.getByTestId('location')).toHaveTextContent('range=month');
    await within(load).findByText(/daily buckets \(Dubai days\)/);
    expect(
      calls
        .filter((c) => c.range === 'month')
        .map((c) => c.parameter)
        .sort(),
    ).toEqual(['inv_power', 'watt']);

    for (const name of ['Week', 'Year'] as const) {
      await user.click(within(range).getByRole('button', { name }));
      await waitFor(() => expect(calls.some((c) => c.range === name.toLowerCase())).toBe(true));
    }
    expect(within(range).getByRole('button', { name: 'Year' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('one asset with a time after the year 9999: every time on the shared axis is a plain number (Q320)', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    const T = 1_760_000_000;
    server.use(
      http.get('*/v1/assets/:assetId/trend', ({ params, request }) => {
        const query = new URL(request.url).searchParams;
        const id = String(params['assetId']);
        const value = id === MIXED[1]!.assetId ? T * 1000 : T;
        return HttpResponse.json({
          ...trend(id, query.get('parameter') ?? '', query.get('range') ?? ''),
          unit: 'Sec',
          displayFormat: 'unix_seconds',
          points: [point(START, value), point(START + HOUR, value + 60)],
        });
      }),
    );
    renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    await within(load).findByRole('img');
    const tick = (value: number) => {
      const axis = (
        drawnIn(load)!.yAxis as { axisLabel: { formatter: (v: number) => string } }[]
      )[0]!;
      return axis.axisLabel.formatter(value);
    };
    expect(tick(T)).toMatch(/Oct 2025/);
    await user.click(within(load).getByRole('checkbox', { name: 'DG-2709' }));
    await waitFor(() => expect(seriesById(drawnIn(load)!, 'avg-1')).toBeDefined());
    expect(tick(T)).not.toMatch(/Oct/);
    expect(drawnIn(load)!.yAxis).toMatchObject([{ name: 'Sec' }, {}]);
    // Still the last values as reported, without a band.
    expect(seriesById(drawnIn(load)!, 'avg-0')!.data).toEqual([
      [START, T],
      [START + HOUR, T + 60],
    ]);
    expect(seriesById(drawnIn(load)!, 'min-0')).toBeUndefined();
    await user.click(within(load).getByRole('button', { name: /as a table/ }));
    expect(within(load).getAllByText('1,760,000,000,000')[0]).toBeVisible();
    expect(load).not.toHaveTextContent(/Oct 2025,? 12:5|57742/);
  });

  it('overlays a second asset as its own series, never a sum', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    const calls = serveTrends();
    renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    await within(load).findByRole('img');
    await user.click(within(load).getByRole('checkbox', { name: 'DG-2709' }));
    await waitFor(() => expect(calls.map((c) => c.assetId)).toContain(MIXED[1]!.assetId));
    await waitFor(() => expect(seriesById(drawnIn(load)!, 'avg-1')).toBeDefined());
    const option = drawnIn(load)!;
    const ids = (option.series as { id: string }[]).map((s) => s.id);
    expect(ids).toEqual([
      'min-0',
      'band-0',
      'avg-0',
      'coverage-0',
      'min-1',
      'band-1',
      'avg-1',
      'coverage-1',
    ]);
    // The legend names each asset; the parameter choice offers only keys the API returned.
    const legend = within(load).getByRole('list', { name: 'Load series' });
    expect(within(legend).getAllByRole('listitem')).toHaveLength(2);
    const value = within(load).getByLabelText('Value');
    expect(
      within(value)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Generator Total Active Power (kW)', 'Total Active Power (kW)']);
  });

  it('shows the numbers as a table on request', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    serveTrends();
    renderEnergy();
    const solar = await screen.findByRole('region', { name: 'Solar generation' });
    await within(solar).findByRole('img');
    await user.click(within(solar).getByRole('button', { name: 'Show the numbers as a table' }));
    const table = within(solar).getByRole('region', { name: 'Solar inverter 1 buckets' });
    // Four buckets, the missing one is simply not there.
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    expect(within(table).getByText('30 of 60')).toBeInTheDocument();
  });

  it('Q72: picks the series by the energyRole the API sends, never by the parameter key', async () => {
    const value = (
      key: string,
      energyRole: 'load' | 'generation' | null,
      v: number | string,
    ): EnergyValues['values'][number] => ({
      key,
      displayName: `Name of ${key}`,
      unit: 'kW',
      energyRole,
      value: v,
    });
    serveEnergyData([
      // A key the old code knew, untagged: not charted. A new key tagged load: charted.
      energyAsset(1, 'Gen A', 'diesel_generator', 'running', [
        value('p_untagged', null, 9),
        value('p_out', 'load', 5),
      ]),
      // The same key tagged on this asset's source type only for the first asset.
      energyAsset(2, 'Gen B', 'diesel_generator', 'running', [value('p_out', null, 7)]),
      // A generation value that is text is not charted, so no generation chart is drawn.
      energyAsset(3, 'PV', 'solar', 'connected', [value('p_pv', 'generation', 'n/a')]),
    ]);
    const calls = serveTrends();
    renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    await within(load).findByRole('img');
    expect(load).toHaveTextContent('Value: Name of p_out (kW)');
    // Only the asset whose own value carries the role is offered.
    expect(
      within(load)
        .getAllByRole('checkbox')
        .map((box) => box.closest('label')?.textContent),
    ).toEqual(['Gen A']);
    expect(screen.queryByRole('region', { name: 'Solar generation' })).toBeNull();
    expect(new Set(calls.map((c) => c.parameter))).toEqual(new Set(['p_out']));
  });

  it('chartChoices keeps the API order of the keys and lists each asset once per key', () => {
    const a = energyAsset(1, 'A', 'mains', null, [
      { key: 'k2', displayName: 'Two', unit: 'kW', energyRole: 'load', value: 1 },
      { key: 'k1', displayName: 'One', unit: 'kW', energyRole: 'load', value: 2 },
    ]);
    const b = energyAsset(2, 'B', 'mains', null, [
      { key: 'k1', displayName: 'One (B)', unit: 'W', energyRole: 'load', value: 3 },
    ]);
    const choices = chartChoices([a, b], 'load');
    expect(choices.map((c) => [c.key, c.label, c.units, c.assets.map((x) => x.name)])).toEqual([
      ['k2', 'Two', ['kW'], ['A']],
      ['k1', 'One / One (B)', ['kW', 'W'], ['A', 'B']],
    ]);
    expect(chartChoices([a, b], 'generation')).toEqual([]);
  });

  it('a role without telemetry.history sees a message and no trend is requested', async () => {
    serveEnergyData(MIXED);
    const calls = serveTrends();
    renderEnergy(undefined, VIEWER);
    expect(await screen.findByText("Your role can't see history")).toBeVisible();
    // The table still works for the viewer.
    expect(await screen.findByRole('region', { name: 'DG Set energy assets' })).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Trend range' })).toBeNull();
    expect(calls).toEqual([]);
  });

  it('removes the charts at once when telemetry.history is taken away, and asks for no more', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    const calls = serveTrends();
    const { setPermissions } = renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    const canvas = await within(load).findByRole('img');
    await waitFor(() => expect(charts.drawn.has(canvas)).toBe(true));

    setPermissions(VIEWER);
    expect(await screen.findByText("Your role can't see history")).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
    // The chart was disposed with its card.
    expect(charts.drawn.has(canvas)).toBe(false);
    // Nothing on the page can ask for a trend any more.
    const before = calls.length;
    expect(screen.queryByRole('group', { name: 'Trend range' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Generator Total Active Power/ }));
    expect(calls).toHaveLength(before);
  });

  it('has no axe violations with the table and the charts drawn', async () => {
    serveEnergyData(MIXED);
    serveTrends();
    const { container } = renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    await within(load).findByRole('img');
    await screen.findByRole('region', { name: 'DG Set energy assets' });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
  });
});
