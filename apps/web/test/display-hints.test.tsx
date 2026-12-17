import { render, screen } from '@testing-library/react';
import type { ExplorerResponse, ExplorerSeries, HistoryPoint, TrendResponse } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { ReportedValue } from '../src/components/data/ReportedValue';
import { buildTrendOption } from '../src/features/energy/charts/trendOption';
import {
  bucketText,
  buildOption,
  groupByUnit,
  seriesLabels,
} from '../src/features/explorer/chart/option';
import {
  formatByHint,
  hintAxisLabel,
  hintAxisScale,
  unitForHint,
} from '../src/lib/format-reported';

// Q84 (Ahmed 2026-12-04): a parameter's `displayFormat` from the API makes a Unix time read as a Dubai
// date-time and a duration in seconds read as hours and minutes. Only a positive number changes; a
// reported 0 (and anything else) is shown exactly as without a hint. The value itself never changes.

/** 2025-10-09T08:53:20Z, 12:53:20 in Dubai. */
const UNIX = 1_760_000_000;
/** ICU versions differ on the comma after the year; accept both. */
const DUBAI_TIME = /^09 Oct 2025,? 12:53:20$/;

describe('formatByHint: the one rule', () => {
  it('shows a positive Unix time in seconds as an Asia/Dubai date-time', () => {
    expect(formatByHint(UNIX, 'unix_seconds')).toMatch(DUBAI_TIME);
  });

  it.each([
    [45, '45 s'],
    [0.5, '0.5 s'],
    [59.99, '59.99 s'],
    [60, '1 min'],
    [119, '1 min'],
    [1500, '25 min'],
    [3600, '1 h 0 min'],
    [12_300, '3 h 25 min'],
    [12_345, '3 h 25 min'],
    [3_600_000, '1,000 h 0 min'],
  ])('shows the duration %s s as "%s"', (seconds, text) => {
    expect(formatByHint(seconds, 'duration_seconds')).toBe(text);
  });

  it.each([
    ['a reported 0 time (never 1970-01-01)', 0, 'unix_seconds'],
    ['a reported 0 duration (never "0 min")', 0, 'duration_seconds'],
    ['-0', -0, 'duration_seconds'],
    ['a negative time', -5, 'unix_seconds'],
    ['a negative duration', -5, 'duration_seconds'],
    ['a time after the year 9999 (Q320)', 253_402_300_800, 'unix_seconds'],
    ['a time in milliseconds (never divided)', UNIX * 1000, 'unix_seconds'],
    ['an infinite duration', Infinity, 'duration_seconds'],
    ['text', '1760000000', 'unix_seconds'],
    ['a boolean', true, 'duration_seconds'],
  ] as const)('leaves %s as reported', (_, value, format) => {
    expect(formatByHint(value, format)).toBeNull();
  });

  it('a time in milliseconds is the reported number with its unit, in the card and the tables (Q320)', () => {
    render(<ReportedValue value={1_760_000_000_000} unit="Sec" displayFormat="unix_seconds" />);
    expect(screen.getByText('1,760,000,000,000 Sec').tagName).toBe('SPAN');
    // The last second the hint covers: the last one of 9999 in UTC.
    expect(formatByHint(253_402_300_799, 'unix_seconds')).not.toBeNull();
  });

  it('changes nothing without a hint', () => {
    expect(formatByHint(UNIX, null)).toBeNull();
    expect(formatByHint(UNIX, undefined)).toBeNull();
  });

  it('drops the unit only where a hint gives the value its own', () => {
    expect(unitForHint('Sec', 'duration_seconds')).toBeNull();
    expect(unitForHint('Sec', null)).toBe('Sec');
    expect(unitForHint(null, undefined)).toBeNull();
  });
});

describe('ReportedValue with a display hint', () => {
  it('shows a Unix time as a Dubai date-time in a <time>, with the reported value in the title', () => {
    render(<ReportedValue value={UNIX} unit={null} displayFormat="unix_seconds" />);
    const shown = screen.getByText(DUBAI_TIME);
    expect(shown.tagName).toBe('TIME');
    expect(shown).toHaveAttribute('dateTime', '2025-10-09T08:53:20.000Z');
    expect(shown).toHaveAttribute('title', 'Reported value: 1760000000');
  });

  it('shows a duration as hours and minutes without the unit "Sec" after it', () => {
    const { container } = render(
      <ReportedValue value={12_300} unit="Sec" displayFormat="duration_seconds" />,
    );
    expect(container.textContent).toBe('3 h 25 min');
    expect(screen.getByText('3 h 25 min')).toHaveAttribute('title', 'Reported value: 12300 Sec');
  });

  it('keeps a reported 0 as 0 with the API unit', () => {
    const time = render(<ReportedValue value={0} unit={null} displayFormat="unix_seconds" />);
    expect(time.container.textContent).toBe('0');
    time.unmount();
    const duration = render(
      <ReportedValue value={0} unit="Sec" displayFormat="duration_seconds" />,
    );
    expect(duration.container.textContent).toBe('0 Sec');
    expect(duration.container.querySelector('time')).toBeNull();
  });
});

describe('chart axes of hinted values (the axis stays numeric, its labels read as time)', () => {
  it('labels ticks as a Dubai date-time or a duration; 0 stays 0', () => {
    expect(hintAxisLabel(UNIX - 20, 'unix_seconds')).toMatch(/^09 Oct 2025,? 12:53$/);
    expect(hintAxisLabel(UNIX, 'unix_seconds')).toMatch(DUBAI_TIME);
    expect(hintAxisLabel(0, 'unix_seconds')).toBe('0');
    expect(hintAxisLabel(7200, 'duration_seconds')).toBe('2 h 0 min');
    // A tick between whole minutes keeps its seconds, so it never names a time it is not.
    expect(hintAxisLabel(5000, 'duration_seconds')).toBe('1 h 23 min 20 s');
    expect(hintAxisLabel(1500, null)).toBe('1,500');
  });

  it('puts the ticks on whole minutes, hours or Dubai days', () => {
    expect(hintAxisScale(0, 12_300, 'duration_seconds')).toEqual({
      interval: 3600,
      min: 0,
      max: 14_400,
    });
    // Six days of times: 2-day ticks on Dubai midnight (20:00 UTC), at or before the first value.
    const scale = hintAxisScale(UNIX, UNIX + 6 * 86_400, 'unix_seconds')!;
    expect(scale.interval).toBe(172_800);
    expect(new Date(scale.min * 1000).toISOString()).toMatch(/T20:00:00\.000Z$/);
    expect(scale.min).toBeLessThanOrEqual(UNIX);
    expect(scale.max).toBeGreaterThanOrEqual(UNIX + 6 * 86_400);
    expect(hintAxisScale(0, 100, null)).toBeNull();
    expect(hintAxisScale(Infinity, -Infinity, 'duration_seconds')).toBeNull();
  });
});

const point = (t: string, v: number): HistoryPoint => ({
  t,
  min: v,
  avg: v,
  max: v,
  last: v,
  count: 1,
  packets: 1,
  expectedPackets: 1,
});

const series = (over: Partial<ExplorerSeries> = {}): ExplorerSeries => ({
  assetId: '00000000-0000-4000-8000-000000000001',
  assetName: 'DG north',
  parameter: 'p1',
  displayName: 'Idle Run Hour',
  unit: 'Sec',
  displayFormat: 'duration_seconds',
  withheld: false,
  points: [point('2026-11-30T00:00:00.000Z', 12_300)],
  compare: null,
  ...over,
});

const palette = { series: ['c1', 'c2'], text: 't', muted: 'm', grid: 'g', surface: 's', font: 'f' };

describe('explorer with hinted series', () => {
  it('never puts a hinted and a plain series on one axis, even with the same unit', () => {
    const groups = groupByUnit([
      series(),
      series({ parameter: 'p2', displayFormat: null }),
      series({ parameter: 'p3', unit: null, displayFormat: 'unix_seconds' }),
    ]);
    expect(groups).toEqual([
      {
        units: ['Sec', 'Sec'],
        formats: ['duration_seconds', null],
        members: [0, 1],
      },
      { units: [null], formats: ['unix_seconds'], members: [2] },
    ]);
  });

  it('labels the series without the unit and the tooltip as hours and minutes', () => {
    expect(seriesLabels([series()])).toEqual(['DG north · Idle Run Hour']);
    expect(
      bucketText(point('2026-11-30T00:00:00.000Z', 12_300), 'Sec', true, 'duration_seconds'),
    ).toBe('3 h 25 min');
    expect(bucketText(point('2026-11-30T00:00:00.000Z', 0), 'Sec', true, 'duration_seconds')).toBe(
      '0 Sec',
    );
  });

  it('keeps the y-axis numeric with readable labels on whole hours', () => {
    const response: ExplorerResponse = {
      resolution: 'packet',
      bucketSeconds: 0,
      timezone: 'Asia/Dubai',
      from: '2026-11-30T00:00:00.000Z',
      to: '2026-11-30T01:00:00.000Z',
      series: [
        series({
          points: [point('2026-11-30T00:00:00.000Z', 0), point('2026-11-30T00:01:00.000Z', 12_300)],
        }),
      ],
    };
    const [group] = groupByUnit(response.series);
    const option = buildOption({
      response,
      group: group!,
      labels: seriesLabels(response.series),
      palette,
      compare: false,
      offsetMs: 0,
    }) as {
      yAxis: {
        type: string;
        name: string;
        interval: number;
        axisLabel: { formatter: (v: number) => string };
      }[];
      tooltip: { formatter: (p: unknown) => string };
    };
    const axis = option.yAxis[0]!;
    expect(axis.type).toBe('value');
    expect(axis.name).toBe('duration (h, min)');
    expect(axis.interval).toBe(3600);
    expect(axis.axisLabel.formatter(7200)).toBe('2 h 0 min');
    expect(option.tooltip.formatter([{ seriesId: 'avg:0', dataIndex: 1, marker: '' }])).toContain(
      '3 h 25 min',
    );
  });
});

describe('energy trend with a hinted series', () => {
  it('formats the tooltip and the y-axis labels, and keeps the axis numeric', () => {
    const trend: TrendResponse = {
      assetId: '00000000-0000-4000-8000-000000000001',
      parameter: 'p1',
      displayName: 'Event time',
      unit: null,
      displayFormat: 'unix_seconds',
      range: 'day',
      from: '2025-10-09T00:00:00.000Z',
      to: '2025-10-10T00:00:00.000Z',
      resolution: '5m',
      bucketSeconds: 300,
      timezone: 'Asia/Dubai',
      withheld: false,
      points: [point('2025-10-09T08:50:00.000Z', UNIX)],
    };
    const option = buildTrendOption({
      series: [
        {
          name: 'DG',
          parameterName: 'Event time',
          unit: null,
          displayFormat: 'unix_seconds',
          trend,
        },
      ],
      range: 'day',
      from: Date.parse(trend.from),
      to: Date.parse(trend.to),
      bucketSeconds: 300,
      colours: { series: ['c1'], text: 't', muted: 'm', grid: 'g', surface: 's' },
    }) as unknown as {
      yAxis: { type: string; axisLabel: { formatter: (v: number) => string } }[];
      tooltip: { formatter: (p: unknown) => string };
    };
    expect(option.yAxis[0]!.type).toBe('value');
    expect(option.yAxis[0]!.axisLabel.formatter(UNIX - 20)).toMatch(/^09 Oct 2025,? 12:53$/);
    const tip = option.tooltip.formatter([{ axisValue: Date.parse('2025-10-09T08:50:00.000Z') }]);
    // Q91: the last value of the bucket, never an average of times (test/unix-charts.test.tsx).
    expect(tip).toMatch(/last 09 Oct 2025,? 12:53:20/);
    expect(tip).not.toContain('avg');
  });
});
