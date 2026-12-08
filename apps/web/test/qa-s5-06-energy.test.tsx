import { act, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveValue, TrendResponse } from '@nexus/shared';
import { buildTrendOption } from '../src/features/energy/charts/trendOption';
import {
  exactReportedNumber,
  formatReported,
  formatReportedNumber,
} from '../src/lib/format-reported';
import { server } from '../src/test/server';
import { energyAsset, energyPath, renderEnergy, serveEnergyData, setWidth } from './energy-helpers';

// QA S5-06 (2026-12-01): edge cases the branch's own tests do not cover.
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));

afterEach(() => vi.unstubAllGlobals());

const watt = (value: number): LiveValue => ({
  key: 'watt',
  displayName: 'Generator Total Active Power',
  unit: 'kW',
  energyRole: 'load',
  value,
});

describe('QA: values are never rounded to zero (hard rule 1)', () => {
  it('formatReported keeps a small non-zero value non-zero', () => {
    expect(formatReported(0.004)).not.toBe('0');
    expect(formatReported(-0.004)).not.toBe('-0');
    expect(formatReported(0.0049)).not.toBe('0');
  });

  it('the trend tooltip (and data table) keep a small non-zero value non-zero', () => {
    // Adjusted to the shared helper (lib/format-reported), which both use.
    expect(formatReportedNumber(0.004)).toBe('0.004');
    const t = Date.parse('2026-11-30T20:00:00.000Z');
    const trend: TrendResponse = {
      assetId: 'e0000000-0000-4000-8000-000000000001',
      parameter: 'watt',
      displayName: null,
      unit: 'kW',
      range: 'day',
      from: new Date(t).toISOString(),
      to: new Date(t + 600_000).toISOString(),
      resolution: '5m',
      bucketSeconds: 300,
      timezone: 'Asia/Dubai',
      withheld: false,
      points: [
        {
          t: new Date(t).toISOString(),
          min: 0.001,
          avg: 0.004,
          max: 0.009,
          last: 0.004,
          count: 5,
          packets: 5,
          expectedPackets: 5,
        },
      ],
    };
    const option = buildTrendOption({
      series: [{ name: 'Tiny DG', parameterName: 'Power', unit: 'kW', trend }],
      range: 'day',
      from: t,
      to: t + 600_000,
      bucketSeconds: 300,
      colours: { series: ['a'], text: 'b', muted: 'c', grid: 'd', surface: 'e' },
    });
    const formatter = (option.tooltip as { formatter: (p: unknown) => string }).formatter;
    const html = formatter([{ axisValue: t }]);
    // The shared helper keeps 2 decimals unless that would read as 0: 0.009 is "0.01", 0.004 stays.
    expect(html).toContain('avg 0.004 kW · min 0.001 · max 0.01');
  });

  it('formatReported shows a large value in full; from 1e15 the exact value comes alongside', () => {
    expect(formatReported(123456789012)).toBe('123,456,789,012');
    // Adjusted to the shared helper: scientific from 1e15, with the full value for title and readers.
    expect(formatReported(1e21)).toBe('1E21');
    expect(exactReportedNumber(1e21)).toBe('1,000,000,000,000,000,000,000');
  });

  it('the table cell of a reported 0.004 kW is not "0 kW"', async () => {
    serveEnergyData([
      energyAsset(1, 'Tiny DG', 'diesel_generator', 'running', [watt(0.004)]),
      energyAsset(2, 'Huge DG', 'diesel_generator', 'running', [watt(987654321.5)]),
    ]);
    renderEnergy();
    const region = await screen.findByRole('region', { name: 'DG Set energy assets' });
    const tiny = within(region)
      .getAllByRole('row')
      .find((row) => within(row).queryByText('Tiny DG'))!;
    expect(within(tiny).queryByText('0 kW')).toBeNull();
    expect(within(tiny).getByText(/0\.004 kW/)).toBeInTheDocument();
    const huge = within(region)
      .getAllByRole('row')
      .find((row) => within(row).queryByText('Huge DG'))!;
    expect(within(huge).getByText('987,654,321.5 kW')).toBeInTheDocument();
  });
});

describe('QA: a bad URL falls back to the defaults', () => {
  it('ignores a malformed sort, page and range', async () => {
    setWidth(1440);
    serveEnergyData([
      energyAsset(1, 'B DG', 'diesel_generator', 'running', [watt(2)]),
      energyAsset(2, 'A DG', 'diesel_generator', 'running', [watt(1)]),
    ]);
    renderEnergy(`${energyPath}?sort=--bogus&page=-3&range=decade`);
    const region = await screen.findByRole('region', { name: 'DG Set energy assets' });
    const names = within(region)
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('link')[0]!.textContent);
    expect(names).toEqual(['A DG', 'B DG']);
    const day = await screen.findByRole('button', { name: 'Day' });
    expect(day).toHaveAttribute('aria-pressed', 'true');
  });

  it('an unknown type or status in the URL falls back to all rows', async () => {
    serveEnergyData([energyAsset(1, 'A DG', 'diesel_generator', 'running', [watt(1)])]);
    renderEnergy(`${energyPath}?type=not-a-type&status=not-a-status`);
    await screen.findByLabelText('Type');
    // The selects show "All types" / "All statuses" (no option matches the URL value)...
    expect((screen.getByLabelText('Type') as HTMLSelectElement).selectedOptions[0]?.text).toBe(
      'All types',
    );
    // ...so the rows must be all rows, not an empty "No energy assets match".
    expect(screen.queryByText('No energy assets match')).toBeNull();
    expect(await screen.findByRole('region', { name: 'DG Set energy assets' })).toBeVisible();
  });
});

describe('QA: access lost mid-session', () => {
  // Observation, not an acceptance item: summary is `project.read`, energy/assets is `asset.read`.
  it('a 403 on the summary poll alone leaves no table rows on screen (observation)', async () => {
    serveEnergyData([energyAsset(1, 'A DG', 'diesel_generator', 'running', [watt(1)])]);
    const { client } = renderEnergy();
    await screen.findByRole('region', { name: 'DG Set energy assets' });
    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', () =>
        HttpResponse.json({ title: 'Forbidden', status: 403 }, { status: 403 }),
      ),
    );
    await act(() => client.refetchQueries({ predicate: (q) => q.queryKey.includes('energy') }));
    await screen.findByText('No access');
    expect(screen.queryByRole('region', { name: 'DG Set energy assets' })).toBeNull();
  });
});

describe('QA: the tooltip escapes HTML in every API text', () => {
  it('escapes asset name and unit', () => {
    const t = Date.parse('2026-11-30T20:00:00.000Z');
    const trend: TrendResponse = {
      assetId: 'e0000000-0000-4000-8000-000000000001',
      parameter: 'watt',
      displayName: null,
      unit: '<img src=x onerror=alert(1)>',
      range: 'day',
      from: new Date(t).toISOString(),
      to: new Date(t + 600_000).toISOString(),
      resolution: '5m',
      bucketSeconds: 300,
      timezone: 'Asia/Dubai',
      withheld: false,
      points: [
        {
          t: new Date(t).toISOString(),
          min: 1,
          avg: 2,
          max: 3,
          last: 2,
          count: 5,
          packets: 5,
          expectedPackets: 5,
        },
      ],
    };
    const option = buildTrendOption({
      series: [
        {
          name: '<script>alert(1)</script>',
          parameterName: 'x',
          unit: '<img src=x onerror=alert(1)>',
          trend,
        },
      ],
      range: 'day',
      from: t,
      to: t + 600_000,
      bucketSeconds: 300,
      colours: { series: ['#000'], text: '#000', muted: '#000', grid: '#000', surface: '#fff' },
    });
    const formatter = (option.tooltip as { formatter: (p: unknown) => string }).formatter;
    const html = formatter([{ axisValue: t }]);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain('&#60;script&#62;');
  });
});
