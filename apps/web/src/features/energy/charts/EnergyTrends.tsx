import {
  TREND_RANGES,
  type EnergyValues,
  type TrendRange,
  type TrendResponse,
} from '@nexus/shared';
import { useId, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useAssetTrends } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { Button } from '../../../components/ui';
import { drawsLast, notDrawnText, seriesFormat } from '../../../lib/bucket-line';
import { formatReportedNumber, unitForHint, type SeriesFormat } from '../../../lib/format-reported';
import { cn } from '../../../components/ui/cn';
import { formatCount } from '../format';
import {
  chartChoices,
  MAX_SERIES,
  seriesMeta,
  TREND_CHARTS,
  type ParameterChoice,
  type TrendChartDef,
} from './choices';
import { TrendChart, useChartColours } from './TrendChart';
import {
  bucketLabel,
  buildTrendOption,
  coverage,
  DASHES,
  formatWindow,
  type ChartSeries,
} from './trendOption';

const RANGE_LABELS: Record<TrendRange, string> = {
  day: 'Day',
  week: 'Week',
  month: 'Month',
  year: 'Year',
};
const RANGE_TEXT: Record<TrendRange, string> = {
  day: 'the last 24 hours',
  week: 'the last 7 days',
  month: 'the last 30 days',
  year: 'the last 365 days',
};
const RESOLUTION_TEXT: Record<TrendResponse['resolution'], string> = {
  packet: 'raw readings',
  '5m': '5-minute buckets',
  '1h': 'hourly buckets',
  '1d': 'daily buckets (Dubai days)',
};

/** The range in the URL (`?range=`); anything else is the default, day. */
export function readRange(search: URLSearchParams): TrendRange {
  const value = search.get('range');
  return (TREND_RANGES as readonly string[]).includes(value ?? '') ? (value as TrendRange) : 'day';
}

function RangePicker({
  range,
  onChange,
}: {
  range: TrendRange;
  onChange: (r: TrendRange) => void;
}) {
  return (
    <div role="group" aria-label="Trend range" className="inline-flex flex-wrap gap-1">
      {TREND_RANGES.map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={range === value}
          onClick={() => onChange(value)}
          className="inline-flex min-h-11 min-w-16 items-center justify-center rounded-md border border-border-strong bg-surface-raised px-4 text-sm font-medium text-fg hover:bg-surface aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-fg"
        >
          {RANGE_LABELS[value]}
        </button>
      ))}
    </div>
  );
}

/** A small line sample in the series' colour and dash pattern, so the legend is not colour alone. */
function Swatch({ index }: { index: number }) {
  const dash = DASHES[index % DASHES.length];
  const pattern =
    dash === 'dashed'
      ? '6 4'
      : dash === 'dotted'
        ? '2 3'
        : Array.isArray(dash)
          ? dash.join(' ')
          : undefined;
  return (
    <svg aria-hidden="true" viewBox="0 0 28 8" className="h-2 w-7 shrink-0">
      <line
        x1="1"
        y1="4"
        x2="27"
        y2="4"
        stroke={`var(--chart-${(index % 4) + 1})`}
        strokeWidth="2.5"
        strokeDasharray={pattern}
      />
    </svg>
  );
}

/** The number of buckets a window holds, for "n of m buckets with data". */
function bucketCount(trend: TrendResponse): number | null {
  if (trend.bucketSeconds <= 0) return null;
  return Math.round((Date.parse(trend.to) - Date.parse(trend.from)) / (trend.bucketSeconds * 1000));
}

function DataTable({ series }: { series: readonly ChartSeries[] }) {
  return (
    <div className="flex flex-col gap-4">
      {series.map((entry) => (
        <div
          key={entry.trend.assetId}
          role="region"
          aria-label={`${entry.name} buckets`}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must be reachable by keyboard
          tabIndex={0}
          className="max-h-72 overflow-auto rounded-md border border-border"
        >
          <table className="w-full border-collapse text-left text-xs whitespace-nowrap">
            <caption className="bg-surface px-3 py-2 text-left font-medium">
              {entry.name}: {entry.parameterName}
              {entry.unit ? ` (${entry.unit})` : ''}
            </caption>
            <thead className="bg-surface text-fg-muted">
              <tr>
                <th scope="col" className="px-3 py-1">
                  Bucket start (Dubai)
                </th>
                {/* No average of times: nobody reported it (Q91). */}
                {[
                  'Min',
                  ...(drawsLast(entry.displayFormat) ? [] : ['Avg']),
                  'Max',
                  'Last',
                  'Readings',
                  'Samples',
                ].map((name) => (
                  <th key={name} scope="col" className="px-3 py-1 text-right">
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entry.trend.points.map((point) => (
                <tr key={point.t} className="border-t border-border">
                  <td className="px-3 py-1">
                    {bucketLabel(entry.trend.bucketSeconds, Date.parse(point.t))}
                  </td>
                  {[
                    point.min,
                    ...(drawsLast(entry.displayFormat) ? [] : [point.avg]),
                    point.max,
                    point.last,
                  ].map((value, i) => (
                    <td key={i} className="px-3 py-1 text-right tabular-nums">
                      <ReportedValue value={value} displayFormat={entry.displayFormat} />
                    </td>
                  ))}
                  <td className="px-3 py-1 text-right tabular-nums">{point.count}</td>
                  <td className="px-3 py-1 text-right tabular-nums">
                    {point.expectedPackets === null
                      ? point.packets
                      : `${point.packets} of ${formatReportedNumber(point.expectedPackets)}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

function TrendCard({
  chart,
  choices,
  range,
}: {
  chart: TrendChartDef;
  choices: ParameterChoice[];
  range: TrendRange;
}) {
  const ids = useId();
  const colours = useChartColours();
  const [key, setKey] = useState(choices[0]!.key);
  const choice = choices.find((entry) => entry.key === key) ?? choices[0]!;
  const [picked, setPicked] = useState<string[]>([]);
  const [showTable, setShowTable] = useState(false);
  // The assets drawn: the ones picked that still report this key, else the first one that does.
  const selected = useMemo(() => {
    const available = new Set(choice.assets.map((asset) => asset.assetId));
    const kept = picked.filter((id) => available.has(id)).slice(0, MAX_SERIES);
    return kept.length > 0 ? kept : [choice.assets[0]!.assetId];
  }, [picked, choice]);
  const assets = selected
    .map((id) => choice.assets.find((asset) => asset.assetId === id))
    .filter((asset): asset is EnergyValues => asset !== undefined);
  const trends = useAssetTrends(
    assets.map((asset) => ({ assetId: asset.assetId, parameter: choice.key })),
    range,
  );

  const toggle = (id: string, on: boolean) =>
    setPicked(() => {
      const base = selected.filter((entry) => entry !== id);
      return on ? [...base, id].slice(0, MAX_SERIES) : base;
    });

  // Name and unit per series: the trend response's (the asset's own source type, ADR 0011), else the
  // ones its latest values carried, else the raw key.
  const series = useMemo<ChartSeries[]>(
    () => {
      const read = (trends.data ?? []).map((trend, i) => {
        const asset = assets[i]!;
        const meta = seriesMeta(asset, trend.parameter);
        const hint: SeriesFormat | null = trend.displayFormat ?? meta.displayFormat;
        return { trend, asset, meta, hint };
      });
      // The assets share one axis, so one time after the year 9999 makes every time a plain number (Q320).
      const plain = read.some((r) => seriesFormat(r.trend.points, r.hint) === 'unix_number');
      return read.map(({ trend, asset, meta, hint }) => {
        const displayFormat = plain && hint === 'unix_seconds' ? 'unix_number' : hint;
        return {
          name: asset.name,
          parameterName: trend.displayName ?? meta.name,
          // A hinted value (Q84) reads as a time or a duration and carries its own unit.
          unit: unitForHint(trend.unit ?? meta.unit, displayFormat),
          displayFormat,
          trend,
        };
      });
    },
    // `assets` follows `trends.data`: both come from the same selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [trends.data],
  );
  const first = series[0]?.trend;
  const option = useMemo(
    () =>
      first
        ? buildTrendOption({
            series,
            range: first.range,
            from: Date.parse(first.from),
            to: Date.parse(first.to),
            bucketSeconds: first.bucketSeconds,
            colours,
          })
        : undefined,
    [first, series, colours],
  );
  const withData = series.filter((entry) => entry.trend.points.length > 0);
  const label = `${chart.title} trend over ${RANGE_TEXT[range]}: ${series
    .map((entry) => `${entry.name} ${entry.parameterName}`)
    .join(', ')}. ${
    series.some((entry) => drawsLast(entry.displayFormat))
      ? 'Last value per bucket'
      : 'Average with the minimum to maximum band'
  }; gaps where no data was stored.`;

  return (
    <section
      aria-labelledby={`${ids}-title`}
      className="min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card"
    >
      <h3 id={`${ids}-title`} className="text-base font-semibold">
        {chart.title}
      </h3>
      <div className="mt-3 flex flex-col gap-3 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-col gap-3 lg:w-72 lg:shrink-0">
          {choices.length > 1 ? (
            <div>
              <label
                htmlFor={`${ids}-key`}
                className="mb-1 block text-xs font-medium text-fg-muted"
              >
                Value
              </label>
              <select
                id={`${ids}-key`}
                value={choice.key}
                onChange={(event) => setKey(event.target.value)}
                className="block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg"
              >
                {choices.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.label}
                    {entry.units.length > 0 ? ` (${entry.units.join(', ')})` : ''}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <p className="text-sm">
              <span className="text-fg-muted">Value: </span>
              {choice.label}
              {choice.units.length > 0 ? ` (${choice.units.join(', ')})` : ''}
            </p>
          )}
          <fieldset className="min-w-0">
            <legend className="mb-1 text-xs font-medium text-fg-muted">
              Assets (up to {MAX_SERIES}, drawn over each other, never added up)
            </legend>
            <div
              // A long list scrolls; its checkboxes keep it reachable by keyboard.
              className={cn(
                'flex flex-col',
                choice.assets.length > 6 && 'max-h-64 overflow-y-auto',
              )}
            >
              {choice.assets.map((asset) => {
                const checked = selected.includes(asset.assetId);
                const index = selected.indexOf(asset.assetId);
                return (
                  <label
                    key={asset.assetId}
                    className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-1 text-sm hover:bg-surface"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && selected.length >= MAX_SERIES}
                      onChange={(event) => toggle(asset.assetId, event.target.checked)}
                      className="size-5 shrink-0 accent-[var(--primary)]"
                    />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{asset.name}</span>
                    {checked ? <Swatch index={index} /> : null}
                  </label>
                );
              })}
            </div>
          </fieldset>
        </div>
        <div className="min-w-0 flex-1">
          {trends.error ? (
            <ErrorState error={trends.error} retrying={trends.fetching} onRetry={trends.retry} />
          ) : !first || !option ? (
            <LoadingState label={`Loading the ${chart.title.toLowerCase()} trend`} />
          ) : (
            <>
              <p className="text-xs text-fg-muted">
                {RESOLUTION_TEXT[first.resolution]} · Dubai time · {formatWindow(first.from)} to{' '}
                {formatWindow(first.to)} · the strip under the chart is the data coverage per bucket
                (samples stored of samples expected)
              </p>
              {withData.length === 0 ? (
                <div className="mt-3">
                  <EmptyState
                    title="No history stored for this range"
                    message="Nexus has no stored values of this parameter for these assets in this range. Nothing is drawn as zero."
                  />
                </div>
              ) : (
                <TrendChart option={option} label={label} />
              )}
              <ul aria-label={`${chart.title} series`} className="mt-2 flex flex-col gap-1 text-sm">
                {series.map((entry, i) => {
                  const expected = bucketCount(entry.trend);
                  const notDrawn = notDrawnText(entry.trend.points, entry.displayFormat);
                  const covered = entry.trend.points.filter((p) => {
                    const share = coverage(p);
                    return share !== null && share < 1;
                  }).length;
                  return (
                    <li key={entry.trend.assetId} className="flex flex-wrap items-center gap-x-2">
                      <Swatch index={i} />
                      <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                        {entry.name}
                      </span>
                      <span className="text-fg-muted">
                        {entry.parameterName}
                        {entry.unit ? ` (${entry.unit})` : ''}
                      </span>
                      <span className="text-xs text-fg-muted">
                        {entry.trend.withheld
                          ? 'withheld (location privacy)'
                          : `${formatCount(entry.trend.points.length)}${
                              expected === null ? '' : ` of ${formatCount(expected)}`
                            } buckets with data${
                              covered > 0 ? ` · ${formatCount(covered)} with partial coverage` : ''
                            }${notDrawn ? ` · ${notDrawn}` : ''}`}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {withData.length > 0 ? (
                <div className="mt-2">
                  <Button
                    variant="ghost"
                    aria-expanded={showTable}
                    onClick={() => setShowTable((value) => !value)}
                  >
                    {showTable ? 'Hide the numbers' : 'Show the numbers as a table'}
                  </Button>
                  {showTable ? <DataTable series={withData} /> : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * Energy trends (S5-08, R-31, R-32): per-asset load and solar generation from the Nexus rollups
 * (GET /assets/{id}/trend), with Day / Week / Month / Year in the URL. Each chart overlays up to four
 * assets and never adds them up; a missing bucket is a gap, never a zero. A role without
 * `telemetry.history` sees a message and no trend request is made.
 */
export function EnergyTrends({
  assets,
  unavailable = false,
}: {
  /** The project's energy assets; undefined while they load. */
  assets: readonly EnergyValues[] | undefined;
  /** The energy asset list failed (the table above shows the error and the retry). */
  unavailable?: boolean;
}) {
  const access = useAccess();
  const [search, setSearch] = useSearchParams();
  const range = readRange(search);
  const charts = useMemo(
    () =>
      TREND_CHARTS.map((chart) => ({
        chart,
        choices: chartChoices(assets ?? [], chart.role),
      })).filter((entry) => entry.choices.length > 0),
    [assets],
  );

  if (!hasPermission(access, 'telemetry.history')) {
    return (
      <EmptyState
        title="Your role can't see history"
        message="Trends need the history permission (telemetry.history). Ask an administrator if you need them."
      />
    );
  }
  if (assets === undefined) {
    return unavailable ? (
      <p className="text-sm text-fg-muted">
        Trends need the energy asset list, which could not be loaded (see above).
      </p>
    ) : (
      <LoadingState label="Loading energy assets" />
    );
  }
  if (charts.length === 0) {
    return (
      <EmptyState
        title="No trend to show"
        message="No energy asset of this project reports a load or solar generation value yet."
      />
    );
  }
  return (
    <div className="flex flex-col gap-4">
      <RangePicker
        range={range}
        onChange={(next) =>
          setSearch(
            (previous) => {
              const out = new URLSearchParams(previous);
              if (next === 'day') out.delete('range');
              else out.set('range', next);
              return out;
            },
            { replace: true },
          )
        }
      />
      {charts.map(({ chart, choices }) => (
        <TrendCard key={chart.id} chart={chart} choices={choices} range={range} />
      ))}
    </div>
  );
}
