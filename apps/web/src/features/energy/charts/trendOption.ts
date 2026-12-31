import type { HistoryPoint, TrendRange, TrendResponse } from '@nexus/shared';
import type { EChartsOption, SeriesOption } from 'echarts';
import {
  formatHintedNumber,
  formatReportedNumber,
  hintAxisLabel,
  hintAxisScale,
  type SeriesFormat,
} from '../../../lib/format-reported';
import { bucketLine, drawnRange, drawsLast } from '../../../lib/bucket-line';
import { seriesGlow } from '../../../lib/light-layer';
import { DUBAI } from '../format';

/**
 * The ECharts option of one trend chart, as a pure function (S5-08, docs/11 "Charts"):
 * - per asset a line for `avg` and a band from `min` to `max`, the rollup numbers as stored; for a Unix
 *   time only the stored `last` value, never an average (Q91, `lib/bucket-line`);
 * - **gaps stay gaps**: the API leaves a bucket with no data out, so wherever two buckets are more
 *   than `bucketSeconds` apart a null is put in and the line breaks (`connectNulls: false`). Nothing
 *   is ever drawn as zero for missing data, and nothing is interpolated;
 * - a thin coverage strip under the chart: per bucket `packets / expectedPackets`, so a bucket with
 *   few samples is visibly short (never hidden or filled; ADR 0007);
 * - the time axis is labelled in Asia/Dubai.
 * Assets are drawn over each other, never added up (ADR 0014).
 */

/** One bucket on the chart: a real bucket, or a null that breaks the line at a gap. */
export interface ChartPoint {
  t: number;
  point: HistoryPoint | null;
}

/**
 * The buckets of one series with a null after every bucket whose successor is missing. `bucketSeconds`
 * is the width the API used, so a missing bucket is any step longer than one width. With
 * `bucketSeconds` 0 (raw readings) no null is added.
 */
export function withGaps(points: readonly HistoryPoint[], bucketSeconds: number): ChartPoint[] {
  const width = bucketSeconds * 1000;
  const out: ChartPoint[] = [];
  points.forEach((point, i) => {
    const t = Date.parse(point.t);
    out.push({ t, point });
    const next = points[i + 1];
    if (width > 0 && next && Date.parse(next.t) - t > width) {
      out.push({ t: t + width, point: null });
    }
  });
  return out;
}

/** True when the point at `i` has no neighbour with data, so a line cannot show it. */
export function isolated(points: readonly ChartPoint[], i: number): boolean {
  return !points[i - 1]?.point && !points[i + 1]?.point;
}

/** Coverage of a bucket (0 to 1), or null when the API gave no expected count. */
export function coverage(point: HistoryPoint): number | null {
  if (point.expectedPackets === null || point.expectedPackets <= 0) return null;
  return Math.min(1, point.packets / point.expectedPackets);
}

export interface ChartSeries {
  /** The asset name. */
  name: string;
  /** The asset's own display name of the parameter (ADR 0011). */
  parameterName: string;
  /** The unit to print: none when a display hint gives the values their own (Q84). */
  unit: string | null;
  /**
   * The API's display hint (Q84): values read as a Dubai date-time or hours and minutes. `unix_number` (Q320) when
   * a time in the chart is after the year 9999: plain numbers.
   */
  displayFormat?: SeriesFormat | null;
  trend: TrendResponse;
}

export interface ChartColours {
  series: readonly string[];
  text: string;
  muted: string;
  grid: string;
  surface: string;
}

/** Dash patterns so overlaid series differ by more than colour (docs/11 rule 4). */
export const DASHES: readonly ('solid' | 'dashed' | 'dotted' | number[])[] = [
  'solid',
  'dashed',
  'dotted',
  [10, 4, 2, 4],
];

const compactTicks = new Intl.NumberFormat('en-AE', {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const significantTicks = new Intl.NumberFormat('en-AE', { maximumSignificantDigits: 3 });

/**
 * The y-axis tick labels for values spanning `span` (max minus min of what is drawn). The decimals
 * follow the span, so a small range (0.001 to 0.009) gets enough of them; large values use the compact
 * form (12.3K). A non-zero tick is never shown as "0" or "-0" (hard rule 1): if the rounding would
 * do that, it is shown with 3 significant digits instead. A tick label is an axis mark, not a value.
 */
export function axisTickFormatter(span: number): (value: number) => string {
  const decimals =
    Number.isFinite(span) && span > 0
      ? Math.min(12, Math.max(0, Math.ceil(-Math.log10(span / 5))))
      : 2;
  const fixed = new Intl.NumberFormat('en-AE', { maximumFractionDigits: decimals });
  return (value: number) => {
    if (value === 0) return '0';
    const text = span >= 10_000 ? compactTicks.format(value) : fixed.format(value);
    return /^-?0$/.test(text) ? significantTicks.format(value) : text;
  };
}

/** Smallest and largest value drawn over every bucket. */
function valueRange(series: readonly ChartSeries[]): [number, number] {
  const ranges = series.map((entry) => drawnRange(entry.trend.points, entry.displayFormat));
  return [Math.min(...ranges.map(([low]) => low)), Math.max(...ranges.map(([, high]) => high))];
}

/** The span of what is drawn (for the tick decimals). */
function valueSpan(series: readonly ChartSeries[]) {
  const [low, high] = valueRange(series);
  return high >= low ? high - low : 0;
}
const formats = {
  time: new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: DUBAI,
  }),
  day: new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', timeZone: DUBAI }),
  month: new Intl.DateTimeFormat('en-GB', { month: 'short', year: '2-digit', timeZone: DUBAI }),
  full: new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: DUBAI,
  }),
  date: new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: DUBAI,
  }),
};

/** An x-axis label in Dubai time for the range. */
export function axisLabel(range: TrendRange, t: number): string {
  const when = new Date(t);
  switch (range) {
    case 'day':
      return formats.time.format(when);
    case 'week':
    case 'month':
      return formats.day.format(when);
    case 'year':
      return formats.month.format(when);
  }
}

/** The start of a bucket in Dubai time: with the time for 5-minute and hourly buckets, the day for daily. */
export function bucketLabel(bucketSeconds: number, t: number): string {
  return bucketSeconds >= 86_400
    ? formats.date.format(new Date(t))
    : formats.full.format(new Date(t));
}

/** A window edge with the date and year in Dubai time ("02 Dec 2025, 00:00"). */
export const formatWindow = (iso: string) => formats.full.format(new Date(iso));

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The tooltip of one time: per series the avg, min to max (a Unix time: the last), count and coverage, as text. */
function tooltip(series: readonly ChartSeries[], t: number, bucketSeconds: number): string {
  const lines = series.map((entry) => {
    const point = entry.trend.points.find((p) => Date.parse(p.t) === t);
    const unit = entry.unit ? ` ${entry.unit}` : '';
    if (!point) return `<b>${escapeHtml(entry.name)}</b>: no data in this bucket`;
    const n = (value: number) => formatHintedNumber(value, entry.displayFormat);
    const samples =
      point.expectedPackets === null
        ? `${point.packets} samples`
        : `${point.packets} of ${formatReportedNumber(point.expectedPackets)} samples`;
    return [
      `<b>${escapeHtml(entry.name)}</b>`,
      drawsLast(entry.displayFormat)
        ? `last ${n(point.last)}`
        : `avg ${n(point.avg)}${escapeHtml(unit)} · min ${n(point.min)} · max ${n(point.max)}`,
      `${point.count} readings · ${samples}`,
    ].join('<br>');
  });
  return [`${escapeHtml(bucketLabel(bucketSeconds, t))} (Dubai)`, ...lines].join('<br>');
}

/**
 * Builds the option. `range`, `from`, `to` and `bucketSeconds` come from the first response (every
 * series of a chart is asked for the same range, so they share the window and resolution).
 */
export function buildTrendOption({
  series,
  range,
  from,
  to,
  bucketSeconds,
  colours,
}: {
  series: readonly ChartSeries[];
  range: TrendRange;
  from: number;
  to: number;
  bucketSeconds: number;
  colours: ChartColours;
}): EChartsOption {
  const colour = (i: number) => colours.series[i % colours.series.length] ?? colours.text;
  const echartsSeries: SeriesOption[] = series.flatMap((entry, i): SeriesOption[] => {
    const last = drawsLast(entry.displayFormat);
    const line = (p: ChartPoint) => (p.point ? bucketLine(p.point, entry.displayFormat) : null);
    // A bucket whose value is not drawn (a 0 that is not a time) breaks the line like a gap.
    const points = withGaps(entry.trend.points, bucketSeconds).map((p) =>
      line(p) === null ? { t: p.t, point: null } : p,
    );
    const stack = `band-${i}`;
    const band: SeriesOption[] = [
      {
        id: `min-${i}`,
        type: 'line',
        stack,
        stackStrategy: 'all',
        data: points.map((p) => [p.t, p.point ? p.point.min : null]),
        lineStyle: { opacity: 0 },
        symbol: 'none',
        connectNulls: false,
        silent: true,
        z: 1,
      },
      {
        id: `band-${i}`,
        type: 'line',
        stack,
        stackStrategy: 'all',
        // The band's height: max above min (a drawing aid; the tooltip shows the stored numbers).
        data: points.map((p) => [p.t, p.point ? p.point.max - p.point.min : null]),
        lineStyle: { opacity: 0 },
        areaStyle: { color: colour(i), opacity: 0.16 },
        symbol: 'none',
        connectNulls: false,
        silent: true,
        z: 1,
      },
    ];
    return [
      ...(last ? [] : band),
      {
        id: `avg-${i}`,
        name: entry.name,
        type: 'line',
        // A bucket with a gap on both sides has no line to show it: it alone gets a dot.
        data: points.map((p, j) =>
          p.point && isolated(points, j)
            ? { value: [p.t, line(p)], symbol: 'circle', symbolSize: 6 }
            : [p.t, line(p)],
        ),
        connectNulls: false,
        showSymbol: true,
        symbol: 'none',
        // The series glows in its own colour (light layer); the band and the coverage bars never do.
        ...seriesGlow(colour(i), { color: colour(i), width: 2, type: DASHES[i % DASHES.length] }),
        itemStyle: { color: colour(i) },
        z: 3,
      },
      {
        id: `coverage-${i}`,
        name: `${entry.name} coverage`,
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 1,
        data: entry.trend.points.map((p) => [Date.parse(p.t), coverage(p)]),
        itemStyle: { color: colour(i), opacity: 0.7 },
        barGap: '0%',
        silent: true,
      },
    ];
  });
  const unit = series.find((entry) => entry.unit)?.unit ?? '';
  // A chart shows one parameter, so its series share one display hint (Q84). The axis stays numeric
  // (seconds); its labels read as a Dubai date-time or a duration, on whole minutes, hours or days.
  const format = series.find((entry) => entry.displayFormat)?.displayFormat ?? null;
  const hint = format === 'unix_number' ? null : format;
  const [low, high] = valueRange(series);
  const hintScale = hintAxisScale(low, high, hint);
  // A date-time tick is wider than a number: the plot starts further right so it is not cut.
  const left = hint === 'unix_seconds' ? 132 : hint === 'duration_seconds' ? 96 : 56;
  const axisCommon = {
    type: 'time' as const,
    min: from,
    max: to,
    axisLine: { lineStyle: { color: colours.grid } },
    axisTick: { lineStyle: { color: colours.grid } },
    splitLine: { show: false },
  };
  return {
    animation: false,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: 'Poppins, Calibri, sans-serif', color: colours.muted },
    grid: [
      { left, right: 16, top: 28, bottom: 72 },
      { left, right: 16, height: 22, bottom: 30 },
    ],
    xAxis: [
      {
        ...axisCommon,
        gridIndex: 0,
        axisLabel: { show: false },
      },
      {
        ...axisCommon,
        gridIndex: 1,
        axisLabel: {
          color: colours.muted,
          hideOverlap: true,
          formatter: (value: number) => axisLabel(range, value),
        },
      },
    ],
    yAxis: [
      {
        type: 'value',
        gridIndex: 0,
        scale: true,
        ...(hintScale ?? {}),
        name: unit,
        nameTextStyle: { color: colours.muted, align: 'right' },
        axisLabel: {
          color: colours.muted,
          formatter: hint
            ? (value: number) => hintAxisLabel(value, hint)
            : axisTickFormatter(valueSpan(series)),
        },
        splitLine: { lineStyle: { color: colours.grid, type: 'dashed' } },
      },
      {
        type: 'value',
        gridIndex: 1,
        min: 0,
        max: 1,
        show: false,
      },
    ],
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: {
      trigger: 'axis',
      // The formatter returns HTML: every text in it from the API is escaped (escapeHtml).
      renderMode: 'html',
      confine: true,
      backgroundColor: colours.surface,
      borderColor: colours.grid,
      textStyle: { color: colours.text, fontSize: 12 },
      formatter: (params: unknown) => {
        const first = (Array.isArray(params) ? params : [params])[0] as
          { axisValue?: number } | undefined;
        return first?.axisValue === undefined
          ? ''
          : tooltip(series, Number(first.axisValue), bucketSeconds);
      },
    },
    series: echartsSeries,
  };
}
