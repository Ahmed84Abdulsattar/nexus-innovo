import { useEffect, useId, useState } from 'react';
import { HISTORY_RESOLUTIONS } from '@nexus/shared';
import { Button } from '../../../components/ui';
import { cn } from '../../../components/ui/cn';
import {
  RANGE_LABELS,
  RANGES,
  RESOLUTION_LABELS,
  type RangeKey,
  type ResolutionChoice,
  type Selection,
} from '../selection';
import { selectClass } from './Pickers';

const inputClass =
  'min-h-11 w-full min-w-0 rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg';

/** Range (24 h, 7 days, 30 days, custom in Dubai time), resolution and the previous-period overlay. */
export function RangeBar({
  selection,
  windowError,
  onRange,
  onCustom,
  onResolution,
  onCompare,
  onRefresh,
  refreshing = false,
}: {
  selection: Selection;
  windowError: string | undefined;
  onRange: (range: RangeKey) => void;
  onCustom: (from: string, to: string) => void;
  onResolution: (resolution: ResolutionChoice) => void;
  onCompare: (compare: boolean) => void;
  onRefresh: () => void;
  /** The chart's data is being read: Refresh is busy until it arrives (docs/11 "Busy buttons"). */
  refreshing?: boolean;
}) {
  const id = useId();
  const [from, setFrom] = useState(selection.from ?? '');
  const [to, setTo] = useState(selection.to ?? '');
  // The box shows the click at once; the URL (the source of truth) follows in a router transition.
  const [compare, setCompare] = useState(selection.compare);
  useEffect(() => setCompare(selection.compare), [selection.compare]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div role="group" aria-label="Time range" className="flex flex-wrap gap-1">
          {RANGES.map((range) => (
            <Button
              key={range}
              variant={selection.range === range ? 'primary' : 'secondary'}
              aria-pressed={selection.range === range}
              onClick={() => onRange(range)}
            >
              {RANGE_LABELS[range]}
            </Button>
          ))}
        </div>
        {selection.range !== 'custom' ? (
          <Button variant="ghost" onClick={onRefresh} busy={refreshing} busyLabel="Refreshing…">
            Refresh
          </Button>
        ) : null}
      </div>
      {selection.range === 'custom' ? (
        <form
          className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            onCustom(from, to);
          }}
        >
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${id}-from`} className="block text-sm font-medium">
              From (Dubai time)
            </label>
            <input
              id={`${id}-from`}
              type="datetime-local"
              className={inputClass}
              value={from}
              min="2000-01-01T00:00"
              max="2100-12-31T23:59"
              onChange={(event) => setFrom(event.target.value)}
            />
          </div>
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${id}-to`} className="block text-sm font-medium">
              To (Dubai time)
            </label>
            <input
              id={`${id}-to`}
              type="datetime-local"
              className={inputClass}
              value={to}
              min="2000-01-01T00:00"
              max="2100-12-31T23:59"
              onChange={(event) => setTo(event.target.value)}
            />
          </div>
          <Button type="submit">Apply</Button>
        </form>
      ) : null}
      {windowError ? (
        <p role="alert" className="text-sm font-medium text-error">
          {windowError}
        </p>
      ) : null}
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={`${id}-res`} className="block text-sm font-medium">
            Resolution
          </label>
          <select
            id={`${id}-res`}
            className={cn(selectClass, 'w-auto')}
            value={selection.resolution}
            onChange={(event) => onResolution(event.target.value as ResolutionChoice)}
          >
            {(['auto', ...HISTORY_RESOLUTIONS] as const).map((r) => (
              <option key={r} value={r}>
                {RESOLUTION_LABELS[r]}
              </option>
            ))}
          </select>
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-5"
            checked={compare}
            onChange={(event) => {
              setCompare(event.target.checked);
              onCompare(event.target.checked);
            }}
          />
          Show the previous period
        </label>
      </div>
    </div>
  );
}
