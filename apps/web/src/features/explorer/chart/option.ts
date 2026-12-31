import type { EChartsCoreOption } from 'echarts/core';
import type { ExplorerResponse, ExplorerSeries, HistoryPoint } from '@nexus/shared';
import {
  formatByHint,
  formatHintedNumber,
  formatReportedNumber,
  hintAxisLabel,
  hintAxisScale,
  unitForHint,
  type SeriesFormat,
} from '../../../lib/format-reported';
import { bucketLine, drawnRange, drawsLast, seriesFormat } from '../../../lib/bucket-line';
import { seriesGlow } from '../../../lib/light-layer';
import { formatCount, unitSuffix } from '../format';
import { formatDubaiDateTime, formatDubaiDay } from '../time';

/**
 * ECharts options of the explorer chart, built from the API response only (CLAUDE.md hard rule 1):
 * per bucket the stored avg as a line and the stored min and max as a band, or only the stored last
 * value for a Unix time (Q91, `lib/bucket-line`). Nothing is summed or
 * combined across series. A bucket the API did not return is a gap: a null is put one bucket width
 * after the last bucket before it, so the line and the band break there (`connectNulls: false`).
 * Pure functions with no ECharts import at run time, so they are unit-tested without a canvas.
 */

/** Marker shape per series position, so a series is never told apart by colour alone. */
export const SERIES_SYMBOLS = [
  'circle',
  'rect',
  'triangle',
  'diamond',
  'roundRect',
  'pin',
  'arrow',
  'emptyCircle',
] as const;

/** The tooltip wraps inside a box at most 90 % of the viewport (and 28 rem) wide. */
export const TOOLTIP_CSS = 'max-width:min(90vw,28rem);white-space:normal;overflow-wrap:anywhere;';

/** Markers per line: enough to show the shape, few enough to keep a dense line readable. */
const MARKERS_PER_LINE = 12;

export interface ChartPalette {
  /** One colour per series position (tokens `--chart-1` ... `--chart-8`). */
  series: string[];
  text: string;
  muted: string;
  grid: string;
  surface: string;
  font: string;
}

/**
 * Series of one chart: at most two axes (left, then right). An axis is one unit and one display hint
 * (`formats[i]` goes with `units[i]`, Q84): a Unix time, a duration in seconds and a plain number
 * never share an axis, even with the same unit.
 */
export interface ChartGroup {
  units: (string | null)[];
  /** Absent = no axis has a hint. */
  formats?: (SeriesFormat | null)[];
  /** Positions in `response.series`. */
  members: number[];
}

/** How a series and its previous period read: the API's display hint, or plain numbers (Q320). */
export function hintOf(s: ExplorerSeries): SeriesFormat | null {
  const format = seriesFormat(s.points, s.displayFormat ?? null);
  return s.compare ? seriesFormat(s.compare.points, format) : format;
}
const axisKey = (unit: string | null, format: SeriesFormat | null) =>
  `${format ?? ''}\u0000${unit ?? ''}`;

/** The position of a series' axis in its chart (0 left, 1 right). */
export function axisIndexOf(group: ChartGroup, s: ExplorerSeries): number {
  const key = axisKey(s.unit, hintOf(s));
  return Math.max(
    0,
    group.units.findIndex((unit, i) => axisKey(unit, group.formats?.[i] ?? null) === key),
  );
}

/** The name of an axis: the unit, or what a display hint shows instead of the unit "Sec". */
export function axisName(unit: string | null, format: SeriesFormat | null): string {
  if (format === 'unix_seconds') return 'date-time (Dubai)';
  if (format === 'duration_seconds') return 'duration (h, min)';
  return unit ?? 'no unit';
}

/**
 * Splits the charted series into charts of at most two axes: the first unit on the left axis, the
 * second on the right. A third and fourth unit go to a second chart, and so on, so values with
 * different units (or display hints) never share an axis. Withheld series are left out (no points).
 */
export function groupByUnit(series: readonly ExplorerSeries[]): ChartGroup[] {
  const axes: { unit: string | null; format: SeriesFormat | null; key: string }[] = [];
  series.forEach((s) => {
    const key = axisKey(s.unit, hintOf(s));
    if (!s.withheld && !axes.some((axis) => axis.key === key)) {
      axes.push({ unit: s.unit, format: hintOf(s), key });
    }
  });
  const groups: ChartGroup[] = [];
  for (let i = 0; i < axes.length; i += 2) {
    const pair = axes.slice(i, i + 2);
    const keys = pair.map((axis) => axis.key);
    groups.push({
      units: pair.map((axis) => axis.unit),
      formats: pair.map((axis) => axis.format),
      members: series.flatMap((s, index) =>
        !s.withheld && keys.includes(axisKey(s.unit, hintOf(s))) ? [index] : [],
      ),
    });
  }
  return groups;
}

/** Legend and tooltip names: asset and parameter as the API names them, made unique. */
export function seriesLabels(series: readonly ExplorerSeries[]): string[] {
  const seen = new Map<string, number>();
  return series.map((s) => {
    // A hinted series reads as a time or a duration, so its unit ("Sec") is not repeated here.
    const unit = unitForHint(s.unit, hintOf(s));
    const base = `${s.assetName} · ${s.displayName ?? s.parameter}${unit ? ` (${unit})` : ''}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} #${n}`;
  });
}

export type GapPoint = [number, number | null];

/**
 * `[x, value]` pairs with a null after every missing bucket. `bucketSeconds` 0 (raw readings) has no
 * bucket width, so nothing is inserted (raw readings are drawn as separate markers instead).
 */
export function withGaps(
  points: readonly HistoryPoint[],
  bucketSeconds: number,
  value: (p: HistoryPoint) => number | null,
  shiftMs: number,
): { data: GapPoint[]; source: (HistoryPoint | null)[] } {
  const data: GapPoint[] = [];
  const source: (HistoryPoint | null)[] = [];
  const width = bucketSeconds * 1000;
  let previous: number | undefined;
  for (const p of points) {
    const x = Date.parse(p.t) + shiftMs;
    if (width > 0 && previous !== undefined && x - previous > width) {
      data.push([previous + width, null]);
      source.push(null);
    }
    data.push([x, value(p)]);
    source.push(p);
    previous = x;
  }
  return { data, source };
}

/** Line data items: a marker every few points and on every isolated bucket, none elsewhere. */
function markedItems(data: GapPoint[]) {
  const real = data.filter(([, v]) => v !== null).length;
  const every = Math.max(1, Math.ceil(real / MARKERS_PER_LINE));
  let n = 0;
  return data.map((pair, i) => {
    if (pair[1] === null) return { value: pair };
    const isolated = (data[i - 1]?.[1] ?? null) === null && (data[i + 1]?.[1] ?? null) === null;
    const marked = isolated || n % every === 0;
    n += 1;
    return marked ? { value: pair } : { value: pair, symbol: 'none' };
  });
}

/**
 * Y-axis tick text, by the shared reported-number rule (`lib/format-reported`): a non-zero tick never
 * reads as "0" (a 0.004 step shows "0.004"), zero is never "-0", huge ticks are scientific.
 */
export function axisTickLabel(value: number): string {
  return formatReportedNumber(value);
}

/** Escapes text from the API before it goes into the tooltip's HTML. */
export function escapeHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}

function coverageText(p: HistoryPoint): string {
  return p.expectedPackets === null
    ? `${formatCount(p.packets)} samples`
    : `${formatCount(p.packets)} of ${formatCount(Math.round(p.expectedPackets))} samples`;
}

/**
 * Tooltip line of one bucket: the stored numbers, never a computed one. With a display hint (Q84) a
 * positive number reads as a Dubai date-time or hours and minutes, with no unit after it; a 0 keeps
 * the API's unit, as everywhere (`lib/format-reported`). A Unix time names the bucket's last value (Q91).
 */
export function bucketText(
  p: HistoryPoint,
  unit: string | null,
  raw: boolean,
  format: SeriesFormat | null = null,
): string {
  const n = (value: number) => formatHintedNumber(value, format);
  const withUnit = (value: number) =>
    formatByHint(value, format) ?? `${formatReportedNumber(value)}${unitSuffix(unit)}`;
  if (raw) return withUnit(p.last);
  const samples = `${formatCount(p.count)} readings · ${coverageText(p)}`;
  if (drawsLast(format)) return `last ${withUnit(p.last)} · ${samples}`;
  return `avg ${withUnit(p.avg)} (min ${n(p.min)}, max ${n(p.max)}) · ${samples}`;
}

/** The lowest and highest drawn value of the given series (and their previous periods). */
function valueRange(series: readonly ExplorerSeries[], compare: boolean): [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (const s of series) {
    const points = compare && s.compare ? [...s.points, ...s.compare.points] : s.points;
    const [from, to] = drawnRange(points, hintOf(s));
    low = Math.min(low, from);
    high = Math.max(high, to);
  }
  return [low, high];
}

interface Meta {
  label: string;
  unit: string | null;
  format: SeriesFormat | null;
  source: (HistoryPoint | null)[];
  previous: boolean;
}

export interface BuildOptionInput {
  response: ExplorerResponse;
  group: ChartGroup;
  labels: readonly string[];
  palette: ChartPalette;
  /** Draw the previous period when the response carries it. */
  compare: boolean;
  /** Dubai's offset from UTC: the x-axis is drawn in UTC mode on shifted times, so ticks fall on Dubai hours and days. */
  offsetMs: number;
}

export function buildOption({
  response,
  group,
  labels,
  palette,
  compare,
  offsetMs,
}: BuildOptionInput): EChartsCoreOption {
  const raw = response.resolution === 'packet';
  const daily = response.resolution === '1d';
  const meta = new Map<string, Meta>();
  const series: Record<string, unknown>[] = [];
  const legend: { name: string; icon: string }[] = [];

  for (const index of group.members) {
    const s = response.series[index]!;
    const label = labels[index]!;
    const color = palette.series[index % palette.series.length] ?? palette.text;
    const symbol = SERIES_SYMBOLS[index % SERIES_SYMBOLS.length]!;
    const yAxisIndex = axisIndexOf(group, s);
    const format = hintOf(s);
    const drawn = (p: HistoryPoint) => bucketLine(p, format);
    const line = withGaps(s.points, response.bucketSeconds, drawn, offsetMs);
    meta.set(`avg:${index}`, { label, unit: s.unit, format, source: line.source, previous: false });
    legend.push({ name: label, icon: symbol });

    if (raw) {
      series.push({
        id: `avg:${index}`,
        name: label,
        type: 'scatter',
        yAxisIndex,
        symbol,
        symbolSize: 6,
        itemStyle: { color },
        data: line.data,
      });
    } else {
      series.push({
        id: `avg:${index}`,
        name: label,
        type: 'line',
        yAxisIndex,
        symbol,
        symbolSize: 7,
        showSymbol: true,
        connectNulls: false,
        // The series glows in its own colour (light layer); the band never does.
        ...seriesGlow(color, { color, width: 2 }),
        itemStyle: { color },
        data: markedItems(line.data),
      });
    }
    if (!raw && !drawsLast(format)) {
      // The band: the stored min, then (max - min) stacked on it and filled. Drawing only; the
      // tooltip and the tables always show the stored min and max.
      const low = withGaps(s.points, response.bucketSeconds, (p) => p.min, offsetMs);
      const span = withGaps(s.points, response.bucketSeconds, (p) => p.max - p.min, offsetMs);
      for (const [part, data] of [
        ['lo', low.data],
        ['hi', span.data],
      ] as const) {
        series.push({
          id: `band-${part}:${index}`,
          name: label,
          type: 'line',
          yAxisIndex,
          stack: `band:${index}`,
          stackStrategy: 'all',
          symbol: 'none',
          silent: true,
          connectNulls: false,
          lineStyle: { opacity: 0 },
          emphasis: { disabled: true },
          tooltip: { show: false },
          ...(part === 'hi' ? { areaStyle: { color, opacity: 0.16 } } : {}),
          data,
        });
      }
    }

    if (compare && s.compare) {
      const shift = s.compare.shiftSeconds * 1000 + offsetMs;
      const prev = withGaps(s.compare.points, response.bucketSeconds, drawn, shift);
      const name = `${label} (previous period)`;
      meta.set(`cmp:${index}`, {
        label: name,
        unit: s.unit,
        format,
        source: prev.source,
        previous: true,
      });
      legend.push({ name, icon: 'emptyCircle' });
      series.push({
        id: `cmp:${index}`,
        name,
        type: raw ? 'scatter' : 'line',
        yAxisIndex,
        symbol: 'emptyCircle',
        symbolSize: 6,
        showSymbol: true,
        connectNulls: false,
        lineStyle: { color, width: 1.5, type: 'dashed', opacity: 0.8 },
        itemStyle: { color, opacity: 0.8 },
        data: raw ? prev.data : markedItems(prev.data),
      });
    }
  }

  const when = (x: number) =>
    daily ? formatDubaiDay(x - offsetMs) : formatDubaiDateTime(x - offsetMs);

  const tooltip = (params: unknown): string => {
    const list = (Array.isArray(params) ? params : [params]) as {
      seriesId?: string;
      dataIndex: number;
      marker?: string;
      axisValue?: number;
    }[];
    const lines: string[] = [];
    let header: string | null = null;
    for (const p of list) {
      const m = p.seriesId ? meta.get(p.seriesId) : undefined;
      const point = m?.source[p.dataIndex];
      if (!m || !point) continue;
      const at = Date.parse(point.t);
      if (!m.previous && header === null) header = when(at + offsetMs);
      const prefix = m.previous ? ` (${escapeHtml(when(at + offsetMs) ?? '')})` : '';
      lines.push(
        `${p.marker ?? ''}${escapeHtml(m.label)}${prefix}: ${escapeHtml(bucketText(point, m.unit, raw, m.format))}`,
      );
    }
    if (lines.length === 0) return '';
    const title = header ?? when(list[0]?.axisValue ?? 0) ?? '';
    return [`<strong>${escapeHtml(title)}</strong> (Dubai)`, ...lines].join('<br/>');
  };

  // A hinted axis (Q84) stays numeric (seconds); its labels read as a Dubai date-time or a duration,
  // on ticks of whole minutes, hours or days (`hintAxisScale`).
  const axisFor = (i: number, position: 'left' | 'right', first: boolean) => {
    const unit = group.units[i] ?? null;
    const format = group.formats?.[i] ?? null;
    const onAxis = group.members
      .map((m) => response.series[m]!)
      .filter((s) => axisIndexOf(group, s) === i);
    const [low, high] = valueRange(onAxis, compare);
    const hinted = hintAxisScale(low, high, format);
    return {
      type: 'value',
      position,
      scale: true,
      ...(hinted ?? {}),
      name: axisName(unit, format),
      nameTextStyle: { color: palette.muted, fontFamily: palette.font },
      axisLine: { show: true, lineStyle: { color: palette.grid } },
      axisLabel: {
        color: palette.muted,
        fontFamily: palette.font,
        formatter: format ? (value: number) => hintAxisLabel(value, format) : axisTickLabel,
      },
      splitLine: { show: first, lineStyle: { color: palette.grid } },
    };
  };

  return {
    animation: false,
    useUTC: true,
    backgroundColor: 'transparent',
    textStyle: { fontFamily: palette.font, color: palette.text },
    color: palette.series,
    legend: {
      type: 'scroll',
      top: 0,
      data: legend,
      textStyle: { color: palette.text, fontFamily: palette.font },
      pageTextStyle: { color: palette.text },
    },
    grid: { left: 8, right: 8, top: 64, bottom: 8, containLabel: true },
    tooltip: {
      // HTML on purpose (line breaks, bold time). Every string from the API in it (asset name,
      // parameter name, unit) goes through escapeHtml in `tooltip` above; `marker` is ECharts' own.
      renderMode: 'html',
      trigger: 'axis',
      confine: true,
      // `confine` only moves the box; a line with long names would still be wider than a phone.
      // A maximum width with wrapping keeps it inside the chart (and the page) at every size.
      extraCssText: TOOLTIP_CSS,
      backgroundColor: palette.surface,
      borderColor: palette.grid,
      textStyle: { color: palette.text, fontFamily: palette.font },
      formatter: tooltip,
    },
    xAxis: {
      type: 'time',
      min: Date.parse(response.from) + offsetMs,
      max: Date.parse(response.to) + offsetMs,
      axisLine: { lineStyle: { color: palette.grid } },
      axisLabel: { color: palette.muted, fontFamily: palette.font, hideOverlap: true },
      splitLine: { show: false },
    },
    yAxis: group.units.map((_, i) => axisFor(i, i === 0 ? 'left' : 'right', i === 0)),
    series,
  };
}
