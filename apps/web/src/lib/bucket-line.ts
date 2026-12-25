import type { HistoryPoint } from '@nexus/shared';
import { hintInstant, MAX_UNIX_SECONDS, type SeriesFormat } from './format-reported';

/**
 * What a time chart draws for one bucket (Q91, Ahmed 2026-12-07), for the explorer and the energy trends.
 * - A plain value or a duration: the stored average as the line, the stored minimum to maximum as the band.
 * - A `unix_seconds` value: the stored **last** value of the bucket as the line and no band. An average of
 *   two times is a time nobody reported. A value that is not a time (a reported 0) is not drawn, so it
 *   never reads as 1 Jan 1970; the tables show it as reported and the chart says how many there are.
 * - A `unix_seconds` series with a value after the year 9999 (`unix_number`, Q320): every last value, as a plain number.
 */
type Format = SeriesFormat | null | undefined;

/**
 * How a whole series reads (Q320). One `unix_seconds` value after the year 9999 makes every value of the series a plain
 * number, so one axis never mixes dates and numbers.
 */
export function seriesFormat(
  points: readonly HistoryPoint[],
  format: SeriesFormat | null,
): SeriesFormat | null {
  const tooLarge = (p: HistoryPoint) => Math.max(p.last, p.max) > MAX_UNIX_SECONDS;
  return format === 'unix_seconds' && points.some(tooLarge) ? 'unix_number' : format;
}

/** True when the chart draws the last value of each bucket, not its average (an average of times, Q91). */
export const drawsLast = (format: Format): boolean =>
  format === 'unix_seconds' || format === 'unix_number';

/** The line's value of one bucket, or null when nothing is drawn for it. */
export function bucketLine(point: HistoryPoint, format: Format): number | null {
  if (!drawsLast(format)) return point.avg;
  if (format === 'unix_number') return point.last;
  return hintInstant(point.last, format) === null ? null : point.last;
}

/** The lowest and highest value drawn for the buckets; `[Infinity, -Infinity]` when nothing is drawn. */
export function drawnRange(points: readonly HistoryPoint[], format: Format): [number, number] {
  let low = Infinity;
  let high = -Infinity;
  for (const point of points) {
    const line = bucketLine(point, format);
    if (line === null) continue;
    low = Math.min(low, drawsLast(format) ? line : point.min);
    high = Math.max(high, drawsLast(format) ? line : point.max);
  }
  return [low, high];
}

/** How many buckets the chart leaves out because their last value is not a time, in words; null for none. */
export function notDrawnText(points: readonly HistoryPoint[], format: Format): string | null {
  const count = points.filter((point) => bucketLine(point, format) === null).length;
  return count === 0
    ? null
    : `${count} not drawn (a value that is not a date and time, such as 0); the table shows ${count === 1 ? 'it' : 'them'} as reported`;
}
