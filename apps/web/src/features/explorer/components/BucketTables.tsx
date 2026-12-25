import { useState } from 'react';
import type { ExplorerResponse, HistoryPoint } from '@nexus/shared';
import type { SeriesFormat } from '../../../lib/format-reported';
import { drawsLast } from '../../../lib/bucket-line';
import { hintOf } from '../chart/option';
import { formatCount } from '../format';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { formatDubaiDateTime, formatDubaiDay } from '../time';

type Row = { gap: false; point: HistoryPoint } | { gap: true; from: number; to: number };

/** The buckets in time order with a "no data" row wherever a bucket is missing (never filled). */
export function bucketRows(points: readonly HistoryPoint[], bucketSeconds: number): Row[] {
  const rows: Row[] = [];
  const width = bucketSeconds * 1000;
  let previous: number | undefined;
  for (const point of points) {
    const t = Date.parse(point.t);
    if (width > 0 && previous !== undefined && t - previous > width) {
      rows.push({ gap: true, from: previous + width, to: t });
    }
    rows.push({ gap: false, point });
    previous = t;
  }
  return rows;
}

const cell = 'px-2 py-1.5 text-right tabular-nums whitespace-nowrap';

function Table({
  points,
  bucketSeconds,
  daily,
  raw,
  caption,
  format,
}: {
  points: readonly HistoryPoint[];
  bucketSeconds: number;
  daily: boolean;
  raw: boolean;
  caption: string;
  /** The series' display hint (Q84): values read as a time or a duration; the reported number is in the title. */
  format: SeriesFormat | null;
}) {
  const when = (t: string | number) => (daily ? formatDubaiDay(t) : formatDubaiDateTime(t));
  const rows = bucketRows(points, bucketSeconds);
  // No average of times: nobody reported it (Q91).
  const average = !drawsLast(format);
  if (rows.length === 0) return <p className="p-2 text-sm text-fg-muted">No data in this range.</p>;
  return (
    <div
      role="region"
      aria-label={`${caption}: table`}
      // A scrolling box must be reachable by keyboard (axe scrollable-region-focusable).
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className="max-h-96 overflow-auto rounded-md border border-border"
    >
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead className="sticky top-0 bg-surface text-xs text-fg-muted">
          <tr>
            <th scope="col" className="px-2 py-1.5 text-left whitespace-nowrap">
              {raw ? 'Reading time (Dubai)' : 'Bucket start (Dubai)'}
            </th>
            {raw ? (
              <th scope="col" className={cell}>
                Value
              </th>
            ) : (
              <>
                {average ? (
                  <th scope="col" className={cell}>
                    Avg
                  </th>
                ) : null}
                <th scope="col" className={cell}>
                  Min
                </th>
                <th scope="col" className={cell}>
                  Max
                </th>
                <th scope="col" className={cell}>
                  Last
                </th>
                <th scope="col" className={cell}>
                  Readings
                </th>
                <th scope="col" className={cell}>
                  Samples
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) =>
            row.gap ? (
              <tr key={`gap-${row.from}`} className="bg-surface" data-gap="true">
                <td
                  colSpan={raw ? 2 : average ? 7 : 6}
                  className="px-2 py-1.5 text-fg-muted italic"
                >
                  No data from {when(row.from)} to {when(row.to)} (a gap, not a zero)
                </td>
              </tr>
            ) : (
              <tr key={row.point.t} className="border-t border-border">
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <time dateTime={row.point.t}>{when(row.point.t)}</time>
                </td>
                {raw ? (
                  <td className={cell}>
                    <ReportedValue value={row.point.avg} displayFormat={format} />
                  </td>
                ) : (
                  <>
                    {average ? (
                      <td className={cell}>
                        <ReportedValue value={row.point.avg} displayFormat={format} />
                      </td>
                    ) : null}
                    <td className={cell}>
                      <ReportedValue value={row.point.min} displayFormat={format} />
                    </td>
                    <td className={cell}>
                      <ReportedValue value={row.point.max} displayFormat={format} />
                    </td>
                    <td className={cell}>
                      <ReportedValue value={row.point.last} displayFormat={format} />
                    </td>
                    <td className={cell}>{formatCount(row.point.count)}</td>
                    <td className={cell}>
                      {row.point.expectedPackets === null
                        ? formatCount(row.point.packets)
                        : `${formatCount(row.point.packets)} of ${formatCount(Math.round(row.point.expectedPackets))}`}
                    </td>
                  </>
                )}
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

/** One disclosure per series with its buckets as a table: the chart's text alternative. */
export function BucketTables({
  response,
  labels,
  compare,
}: {
  response: ExplorerResponse;
  labels: readonly string[];
  compare: boolean;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const daily = response.resolution === '1d';
  const raw = response.resolution === 'packet';
  const entries = response.series.flatMap((s, index) => {
    if (s.withheld) return [];
    const main = {
      key: `${index}`,
      label: labels[index]!,
      format: hintOf(s),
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
  if (entries.length === 0) return null;
  return (
    <section aria-labelledby="explorer-tables" className="space-y-2">
      <h3 id="explorer-tables" className="text-base font-semibold">
        Data tables
      </h3>
      {entries.map((entry) => (
        <details
          key={entry.key}
          className="rounded-md border border-border"
          onToggle={(event) => {
            const isOpen = (event.currentTarget as HTMLDetailsElement).open;
            setOpen((previous) => ({ ...previous, [entry.key]: isOpen }));
          }}
        >
          <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium min-w-0 [overflow-wrap:anywhere]">
            {entry.label} ({formatCount(entry.points.length)} {raw ? 'reading' : 'bucket'}
            {entry.points.length === 1 ? '' : 's'})
          </summary>
          {open[entry.key] ? (
            <div className="p-2">
              <Table
                points={entry.points}
                bucketSeconds={response.bucketSeconds}
                daily={daily}
                raw={raw}
                caption={entry.label}
                format={entry.format}
              />
            </div>
          ) : null}
        </details>
      ))}
    </section>
  );
}
