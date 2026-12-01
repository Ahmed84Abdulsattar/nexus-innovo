import type { Timeline } from '@nexus/shared';
import { useMemo, useState, type CSSProperties } from 'react';
import { markerToken } from '../../../components/map';
import { formatDay, formatDubai, formatDubaiTime } from '../format';
import { percentOf, timelinePieces, type TimelinePiece } from '../timeline';

/** The end of the day on the axis (the next midnight). */
const END_OF_DAY = '24:00';

/** A gap is hatched (no colour of its own), so it never reads as a status. */
const GAP_STYLE: CSSProperties = {
  backgroundImage:
    'repeating-linear-gradient(135deg, var(--border-strong) 0 2px, transparent 2px 7px)',
};

function pieceStyle(timeline: Timeline, piece: TimelinePiece): CSSProperties {
  const left = percentOf(timeline, piece.start);
  const width = percentOf(timeline, piece.end) - left;
  const place: CSSProperties = { left: `${left}%`, width: `max(${width}%, 3px)` };
  if (piece.kind === 'gap') return { ...place, ...GAP_STYLE };
  if (piece.kind === 'later') return place;
  const token = markerToken({ kind: 'asset', colorKey: piece.segment.display });
  const color = `var(--${token})`;
  // Unknown or unmapped is a hollow box, like the hollow dot of the status tag.
  return token === 'status-unknown'
    ? { ...place, border: `2px solid ${color}`, background: 'transparent' }
    : { ...place, background: color };
}

/** A time on the day: "08:15", or with the date when it lies outside the day ("29 Nov 22:10"). */
function edge(timeline: Timeline, at: number): string {
  const to = Date.parse(timeline.to);
  if (at === to) return END_OF_DAY;
  const inside = at >= Date.parse(timeline.from) && at < to;
  const iso = new Date(at).toISOString();
  return inside ? formatDubaiTime(iso) : (formatDubai(iso) ?? iso);
}

/** The words for one piece, used by the detail line, the button name and the list. */
function describe(timeline: Timeline, piece: TimelinePiece): { title: string; times: string } {
  if (piece.kind === 'segment') {
    const { segment } = piece;
    const start = edge(timeline, Date.parse(segment.startedAt));
    const end =
      segment.endedAt === null ? 'still in force' : edge(timeline, Date.parse(segment.endedAt));
    return { title: segment.sourceValue, times: `${start} to ${end}` };
  }
  const times = `${edge(timeline, piece.start)} to ${edge(timeline, piece.end)}`;
  return piece.kind === 'gap'
    ? { title: 'No observed status', times }
    : { title: 'Later today', times };
}

/**
 * The DATOMS status over one Dubai day as Nexus observed it (docs/11 rule 6): a horizontal band of
 * the API's segments, coloured by their display bucket, with the stretches no segment covers drawn as
 * hatched gaps (never filled). Hovering, focusing or tapping a piece shows its times; the list below
 * says the same in text, so nothing depends on hover or on colour.
 */
export function StatusTimeline({ timeline, now }: { timeline: Timeline; now: number }) {
  const pieces = useMemo(() => timelinePieces(timeline, now), [timeline, now]);
  const [active, setActive] = useState<number | null>(null);
  const shown = pieces.filter((piece) => piece.kind !== 'later');
  const activePiece = active === null ? undefined : pieces[active];
  const legend = useMemo(() => {
    const seen = new Map<string, { label: string; display: string }>();
    for (const piece of pieces) {
      if (piece.kind === 'segment') {
        const key = `${piece.segment.sourceValue}|${piece.segment.display}`;
        seen.set(key, { label: piece.segment.sourceValue, display: piece.segment.display });
      }
    }
    return [...seen.values()];
  }, [pieces]);
  const hasGap = pieces.some((piece) => piece.kind === 'gap');
  const from = Date.parse(timeline.from);
  const to = Date.parse(timeline.to);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((share) => ({
    share,
    label: share === 1 ? END_OF_DAY : formatDubaiTime(new Date(from + share * (to - from))),
  }));
  const dayLabel = formatDay(timeline.date);

  return (
    <div className="min-w-0">
      <div
        role="group"
        aria-label={`Status timeline, ${dayLabel}`}
        className="relative h-11 overflow-hidden rounded-md border border-border bg-surface"
      >
        {pieces.map((piece, index) =>
          piece.kind === 'later' ? (
            <div
              key={`later-${piece.start}`}
              aria-hidden="true"
              className="absolute inset-y-0"
              style={pieceStyle(timeline, piece)}
            />
          ) : (
            <button
              key={`${piece.kind}-${piece.start}`}
              type="button"
              data-kind={piece.kind}
              aria-label={`${describe(timeline, piece).title}, ${describe(timeline, piece).times}`}
              aria-pressed={active === index}
              onMouseEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
              onClick={() => setActive(index)}
              className="absolute inset-y-0 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-fg aria-pressed:z-10 aria-pressed:outline-2 aria-pressed:outline-offset-[-2px] aria-pressed:outline-fg"
              style={pieceStyle(timeline, piece)}
            />
          ),
        )}
      </div>
      <div aria-hidden="true" className="relative mt-1 h-4 text-[0.7rem] text-fg-muted">
        {ticks.map((tick) => (
          <span
            key={tick.share}
            className="absolute"
            style={{
              left: `${tick.share * 100}%`,
              transform:
                tick.share === 0
                  ? 'none'
                  : tick.share === 1
                    ? 'translateX(-100%)'
                    : 'translateX(-50%)',
            }}
          >
            {tick.label}
          </span>
        ))}
      </div>
      <p aria-live="polite" className="mt-2 min-h-5 text-sm">
        {activePiece && activePiece.kind !== 'later' ? (
          <>
            <span className="font-semibold">{describe(timeline, activePiece).title}</span>:{' '}
            {describe(timeline, activePiece).times}
          </>
        ) : (
          <span className="text-fg-muted">Hover or tap the band to see the times.</span>
        )}
      </p>
      {legend.length > 0 || hasGap ? (
        <ul aria-label="Legend" className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {legend.map((entry) => {
            const token = markerToken({ kind: 'asset', colorKey: entry.display });
            const color = `var(--${token})`;
            return (
              <li
                key={`${entry.label}|${entry.display}`}
                className="inline-flex items-center gap-1.5"
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-5 rounded-sm"
                  style={
                    token === 'status-unknown'
                      ? { border: `2px solid ${color}` }
                      : { background: color }
                  }
                />
                {entry.label}
              </li>
            );
          })}
          {hasGap ? (
            <li className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-3 w-5 rounded-sm border border-border"
                style={GAP_STYLE}
              />
              No observed status
            </li>
          ) : null}
        </ul>
      ) : null}
      {timeline.segments.length === 0 ? (
        <p className="mt-2 text-sm text-fg-muted">
          Nexus observed no DATOMS status for this asset on {dayLabel}.
        </p>
      ) : null}
      <details className="mt-2">
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">
          Periods of the day ({shown.length})
        </summary>
        <ol aria-label="Status periods" className="divide-y divide-border text-sm">
          {shown.map((piece) => {
            const text = describe(timeline, piece);
            return (
              <li
                key={`${piece.kind}-${piece.start}`}
                className="flex flex-wrap justify-between gap-x-3 py-1.5"
              >
                <span className={piece.kind === 'gap' ? 'text-fg-muted' : 'font-medium'}>
                  {text.title}
                </span>
                <span className="text-fg-muted">{text.times}</span>
              </li>
            );
          })}
        </ol>
      </details>
    </div>
  );
}
