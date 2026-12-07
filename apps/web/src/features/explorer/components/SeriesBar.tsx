import { EXPLORER_MAX_SERIES, type ExplorerSeriesRef } from '@nexus/shared';
import { Button } from '../../../components/ui';
import { seriesColorVar } from '../chart/palette';
import { seriesKey } from '../selection';

/** The series on the chart, each with a remove button. Labels come from the API response. */
export function SeriesBar({
  series,
  labelOf,
  onRemove,
  onClear,
}: {
  series: readonly ExplorerSeriesRef[];
  labelOf: (s: ExplorerSeriesRef) => string;
  onRemove: (s: ExplorerSeriesRef) => void;
  onClear: () => void;
}) {
  if (series.length === 0) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-fg-muted" aria-live="polite">
          {series.length} of {EXPLORER_MAX_SERIES} series
          {series.length >= EXPLORER_MAX_SERIES ? ' (the most one chart holds)' : ''}
        </p>
        {series.length > 1 ? (
          <Button variant="ghost" onClick={onClear}>
            Remove all
          </Button>
        ) : null}
      </div>
      <ul aria-label="Chart series" className="flex flex-wrap gap-2">
        {series.map((s, index) => {
          const label = labelOf(s);
          return (
            <li
              key={seriesKey(s)}
              className="flex max-w-full min-w-0 items-center gap-2 rounded-full border border-border bg-surface-raised py-0.5 pl-3 text-sm"
            >
              <span
                aria-hidden="true"
                className="inline-block size-2.5 shrink-0 rounded-full"
                style={{ background: seriesColorVar(index) }}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
              <Button
                variant="ghost"
                className="rounded-full px-3"
                aria-label={`Remove ${label}`}
                onClick={() => onRemove(s)}
              >
                <span aria-hidden="true">×</span>
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
