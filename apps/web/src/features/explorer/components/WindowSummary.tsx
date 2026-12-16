import type { ExplorerResponse, HistoryPoint } from '@nexus/shared';
import type { DisplayFormat } from '../../../lib/format-reported';
import { drawsLast, notDrawnText } from '../../../lib/bucket-line';
import { formatCount } from '../format';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { Missing } from '../../../components/data/Missing';
import { formatDubaiDateTime, formatDubaiDay } from '../time';
import { seriesColorVar } from '../chart/palette';
import { SERIES_SYMBOLS } from '../chart/option';

export interface Extremes {
  /** The bucket with the lowest stored min, and the bucket with the highest stored max. */
  lowest: HistoryPoint | undefined;
  highest: HistoryPoint | undefined;
  buckets: number;
  /** Buckets with fewer samples than expected (`packets` below `expectedPackets`, both from the API). */
  thin: number;
}

/**
 * Picks the lowest minimum and the highest maximum among the returned buckets. These are stored values
 * of one bucket each, chosen, not calculated. No average over the window is made: it would be a new
 * value that no bucket holds (CLAUDE.md hard rule 1), so the average stays per bucket.
 */
export function extremes(points: readonly HistoryPoint[]): Extremes {
  let lowest: HistoryPoint | undefined;
  let highest: HistoryPoint | undefined;
  let thin = 0;
  for (const p of points) {
    if (!lowest || p.min < lowest.min) lowest = p;
    if (!highest || p.max > highest.max) highest = p;
    if (p.expectedPackets !== null && p.packets < p.expectedPackets) thin += 1;
  }
  return { lowest, highest, buckets: points.length, thin };
}

function Pick({
  point,
  field,
  unit,
  format,
  daily,
}: {
  point: HistoryPoint | undefined;
  field: 'min' | 'max';
  unit: string | null;
  /** The display hint of the series (Q84): the value reads as a time or a duration. */
  format: DisplayFormat | null;
  daily: boolean;
}) {
  if (!point) return <Missing />;
  const when = daily ? formatDubaiDay(point.t) : formatDubaiDateTime(point.t);
  return (
    <span>
      <span className="font-medium">
        <ReportedValue value={point[field]} unit={unit} displayFormat={format} />
      </span>{' '}
      <span className="text-xs text-fg-muted">
        bucket of <time dateTime={point.t}>{when}</time>
      </span>
    </span>
  );
}

/** Per series: the lowest min and highest max of the shown buckets, and how many buckets there are. */
export function WindowSummary({
  response,
  labels,
  compare,
}: {
  response: ExplorerResponse;
  labels: readonly string[];
  compare: boolean;
}) {
  const daily = response.resolution === '1d';
  const raw = response.resolution === 'packet';
  const rows = response.series.flatMap((s, index) => {
    if (s.withheld) return [];
    const main = {
      key: `${index}`,
      index,
      label: labels[index]!,
      unit: s.unit,
      format: s.displayFormat ?? null,
      points: s.points,
    };
    return compare && s.compare
      ? [
          main,
          {
            ...main,
            key: `${index}-previous`,
            label: `${labels[index]} (previous period)`,
            points: s.compare.points,
          },
        ]
      : [main];
  });
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="explorer-summary" className="space-y-2">
      <h3 id="explorer-summary" className="text-base font-semibold">
        Lowest and highest of the shown buckets
      </h3>
      <p className="text-xs text-fg-muted">
        Picked from the stored minimum and maximum of each bucket the chart shows. Nexus shows no
        average for the whole range: it would be a new number that DATOMS never reported.
        {rows.some((row) => !drawsLast(row.format))
          ? ' The average of each bucket is in the chart tooltip and the tables below.'
          : null}
      </p>
      <ul className="grid gap-2 md:grid-cols-2" aria-label="Summary per series">
        {rows.map((row) => {
          const e = extremes(row.points);
          const notDrawn = notDrawnText(row.points, row.format);
          return (
            <li key={row.key} className="rounded-md border border-border p-3 text-sm">
              <p className="flex items-start gap-2 font-medium min-w-0 [overflow-wrap:anywhere]">
                <span
                  aria-hidden="true"
                  className="mt-1.5 inline-block size-2.5 shrink-0 rounded-full"
                  style={{ background: seriesColorVar(row.index) }}
                  data-symbol={SERIES_SYMBOLS[row.index % SERIES_SYMBOLS.length]}
                />
                {row.label}
              </p>
              {e.buckets === 0 ? (
                <p className="mt-1 text-fg-muted">No data in this range.</p>
              ) : (
                <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                  <dt className="text-fg-muted">{raw ? 'Lowest reading' : 'Lowest min'}</dt>
                  <dd>
                    <Pick
                      point={e.lowest}
                      field="min"
                      unit={row.unit}
                      format={row.format}
                      daily={daily}
                    />
                  </dd>
                  <dt className="text-fg-muted">{raw ? 'Highest reading' : 'Highest max'}</dt>
                  <dd>
                    <Pick
                      point={e.highest}
                      field="max"
                      unit={row.unit}
                      format={row.format}
                      daily={daily}
                    />
                  </dd>
                  <dt className="text-fg-muted">{raw ? 'Readings' : 'Buckets'}</dt>
                  <dd>
                    {formatCount(e.buckets)}
                    {e.thin > 0 ? `, ${formatCount(e.thin)} with fewer samples than expected` : ''}
                    {notDrawn ? (
                      <span className="block text-xs text-fg-muted">{notDrawn}</span>
                    ) : null}
                  </dd>
                </dl>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
