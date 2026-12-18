import { lazy, Suspense, useMemo } from 'react';
import type { ExplorerResponse } from '@nexus/shared';
import { LoadingState } from '../../../components/feedback';
import {
  axisName,
  buildOption,
  groupByUnit,
  hintOf,
  seriesLabels,
  type ChartGroup,
} from '../chart/option';
import { readPalette, useThemeName } from '../chart/palette';
import { drawsLast } from '../../../lib/bucket-line';
import { RESOLUTION_LABELS } from '../selection';
import { dubaiOffsetMs, formatDubaiDateTime } from '../time';
import { BucketTables } from './BucketTables';
import { WindowSummary } from './WindowSummary';

const EchartsCanvas = lazy(() => import('../chart/EchartsCanvas'));

/** "kW and Hz": the axis names of a chart (a display hint names what its axis shows, Q84). */
const axesName = (group: ChartGroup) =>
  group.units.map((unit, i) => axisName(unit, group.formats?.[i] ?? null)).join(' and ');

/** "5-minute buckets" etc.: the resolution the API used, always shown (docs/11 Charts). */
export function resolutionText(response: ExplorerResponse): string {
  if (response.resolution === 'packet') return 'Raw readings (one point per reading)';
  return `${RESOLUTION_LABELS[response.resolution]} buckets`;
}

/** What the lines and bands are: the average with its band, or the last value of a date and time (Q91). */
function drawnText(response: ExplorerResponse): string {
  const shown = response.series.filter((s) => !s.withheld);
  const average = 'Line: average per bucket; band: minimum to maximum per bucket.';
  const last = 'the last value per bucket, with no average and no band.';
  if (response.resolution === 'packet' || !shown.some((s) => drawsLast(hintOf(s)))) {
    return average;
  }
  return shown.every((s) => drawsLast(hintOf(s)))
    ? `Line: ${last}`
    : `${average} Dates and times: ${last}`;
}

/**
 * The chart area: one chart per pair of units (left and right axis), the min / max summary of the
 * shown buckets, and the bucket tables. Everything is drawn from the response as returned.
 */
export function ExplorerChart({
  response,
  compare,
  resolutionChosen,
}: {
  response: ExplorerResponse;
  compare: boolean;
  /** True when the user picked the resolution; false when the API chose it. */
  resolutionChosen: boolean;
}) {
  const theme = useThemeName();
  const labels = useMemo(() => seriesLabels(response.series), [response]);
  const groups = useMemo(() => groupByUnit(response.series), [response]);
  const options = useMemo(() => {
    // Re-read the tokens when the theme changes (`theme` is the trigger).
    void theme;
    const palette = readPalette();
    const offsetMs = dubaiOffsetMs(Date.parse(response.from));
    return groups.map((group) =>
      buildOption({ response, group, labels, palette, compare, offsetMs }),
    );
  }, [groups, labels, response, compare, theme]);
  const withheld = response.series.filter((s) => s.withheld);

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-muted">
        <span className="font-medium text-fg">{resolutionText(response)}</span>
        {resolutionChosen ? ' (chosen by you)' : ' (chosen by Nexus for this range)'} ·{' '}
        {formatDubaiDateTime(response.from)} to {formatDubaiDateTime(response.to)} Dubai time.{' '}
        {drawnText(response)} Missing buckets are gaps.
      </p>
      {withheld.length > 0 ? (
        <ul aria-label="Withheld series" className="space-y-1 text-sm">
          {withheld.map((s) => (
            <li key={`${s.assetId}:${s.parameter}`} className="rounded-md bg-surface p-3">
              {s.assetName} · {s.displayName ?? s.parameter}: not shown. The position of this device
              is withheld, so Nexus returns no values for it.
            </li>
          ))}
        </ul>
      ) : null}
      {groups.map((group, i) => {
        const title =
          groups.length > 1
            ? `Chart ${i + 1} of ${groups.length}: ${axesName(group)}`
            : `Chart: ${axesName(group)}`;
        return (
          <figure key={axesName(group)} className="min-w-0">
            <figcaption className="mb-1 text-sm font-medium">{title}</figcaption>
            <Suspense fallback={<LoadingState label="Loading the chart…" />}>
              <EchartsCanvas
                option={options[i]!}
                label={`${title}. ${group.members.map((m) => labels[m]).join('; ')}. The numbers are in the tables below.`}
                className="h-80 w-full md:h-96"
              />
            </Suspense>
          </figure>
        );
      })}
      <WindowSummary response={response} labels={labels} compare={compare} />
      <BucketTables response={response} labels={labels} compare={compare} />
    </div>
  );
}
