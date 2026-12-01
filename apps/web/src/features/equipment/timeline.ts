import type { Timeline, TimelineSegment } from '@nexus/shared';

/**
 * One piece of the drawn band of a day:
 * - `segment`: a status in force, as the API returned it (`segment` keeps the unclipped times);
 * - `gap`: a stretch of the day with no observed status (no data, or a period outside the caller's
 *   projects; the API does not say which, docs/10), drawn as a gap and never filled;
 * - `later`: the rest of today after now, which has not happened yet.
 */
export type TimelinePiece =
  | { kind: 'segment'; start: number; end: number; segment: TimelineSegment }
  | { kind: 'gap'; start: number; end: number }
  | { kind: 'later'; start: number; end: number };

/**
 * Lays the API's segments on the day `from`..`to` (UTC instants of the Dubai day). Nothing is merged,
 * summed or worked out: a segment is cut to the day (it may have started the day before, or still be
 * in force), and what no segment covers is a gap. `now` stops a segment that is still in force.
 */
export function timelinePieces(timeline: Timeline, now: number): TimelinePiece[] {
  const from = Date.parse(timeline.from);
  const to = Date.parse(timeline.to);
  const limit = Math.min(to, Math.max(from, now));
  const pieces: TimelinePiece[] = [];
  let cursor = from;
  const sorted = [...timeline.segments].sort(
    (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt),
  );
  for (const segment of sorted) {
    const start = Math.max(Date.parse(segment.startedAt), cursor);
    const end = Math.min(segment.endedAt === null ? limit : Date.parse(segment.endedAt), to);
    if (end <= start) continue;
    if (start > cursor) pieces.push({ kind: 'gap', start: cursor, end: start });
    pieces.push({ kind: 'segment', start, end, segment });
    cursor = end;
  }
  if (cursor < limit) pieces.push({ kind: 'gap', start: cursor, end: limit });
  if (Math.max(cursor, limit) < to)
    pieces.push({ kind: 'later', start: Math.max(cursor, limit), end: to });
  return pieces;
}

/** Position of an instant on the day, in percent. */
export function percentOf(timeline: Timeline, at: number): number {
  const from = Date.parse(timeline.from);
  const to = Date.parse(timeline.to);
  return ((at - from) / (to - from)) * 100;
}
