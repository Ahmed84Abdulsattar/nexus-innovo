import type { LiveValue } from '@nexus/shared';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { FRESHNESS_LABELS } from '../../../components/data/labels';
import { Missing } from '../../../components/data/Missing';

/**
 * Values exactly as DATOMS reported them, rendered generically (docs/11 rule 2): the display name and
 * unit come with each value (per source type, ADR 0011); with no display name the raw key is shown
 * and with no unit none. Nothing is summed, rounded beyond 2 decimals or looked up by key here.
 * No values at all is "—" with the packet time, never a zero.
 */
export function ReportedValues({
  values,
  ts,
  label,
}: {
  values: readonly LiveValue[];
  /** The packet time the values came from; `null` when the asset has no packet. */
  ts: string | null;
  label: string;
}) {
  if (values.length === 0) {
    // "—" with the packet time, never a zero (the shared missing-value look, docs/11 rule 3).
    return (
      <p className="text-sm">
        {ts ? (
          <Missing at={ts} atLabel="no values reported · packet" srLabel="No values reported" />
        ) : (
          <Missing>
            <span className="ml-1">{FRESHNESS_LABELS.noData}</span>
          </Missing>
        )}
      </p>
    );
  }
  return (
    <dl aria-label={label} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-sm">
      {values.map((entry) => (
        <div key={entry.key} className="col-span-2 grid grid-cols-subgrid">
          <dt className="min-w-0 text-fg-muted [overflow-wrap:anywhere]">
            {entry.displayName ?? entry.key}
          </dt>
          <dd className="min-w-0 text-right font-medium [overflow-wrap:anywhere]">
            <ReportedValue
              value={entry.value}
              unit={entry.unit}
              displayFormat={entry.displayFormat}
            />
          </dd>
        </div>
      ))}
    </dl>
  );
}
