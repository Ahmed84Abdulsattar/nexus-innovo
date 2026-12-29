import type { DeviceCard, DeviceValue } from '@nexus/shared';
import type { ReactNode } from 'react';
import { ReportedValue } from '../../../components/data/ReportedValue';
import { ValuesAsOf } from '../../../components/data/ValuesAsOf';
import { formatDubai } from '../format';
import { Freshness } from '../../../components/data/Freshness';

type Latest = DeviceCard['latest'];

/** The heading of values whose parameter has no category in the dictionary. */
const NO_CATEGORY = 'Other values';

interface Group {
  category: string | null;
  values: DeviceValue[];
}

/**
 * Groups by the parameter category the API sends (`telemetry.parameter.category`, Q65), so DG fault
 * flags form their own group because the data says so, not because a key list here says so. The
 * groups are in alphabetical order with uncategorised values last; inside a group the API's order is kept.
 */
export function groupValues(values: readonly DeviceValue[]): Group[] {
  const groups = new Map<string | null, DeviceValue[]>();
  for (const value of values) {
    const key = value.category && value.category.trim() !== '' ? value.category : null;
    groups.set(key, [...(groups.get(key) ?? []), value]);
  }
  return [...groups.entries()]
    .map(([category, list]) => ({ category, values: list }))
    .sort((a, b) =>
      a.category === null ? 1 : b.category === null ? -1 : a.category.localeCompare(b.category),
    );
}

/** A category key as a heading: "fault_flags" reads "Fault flags". The key itself is the data. */
const heading = (category: string | null) =>
  category === null
    ? NO_CATEGORY
    : category.charAt(0).toUpperCase() + category.slice(1).replaceAll('_', ' ');

/**
 * Every latest value the API returns for this asset (docs/11 rule 2): the display name and unit of
 * this asset's own source type (ADR 0011), the raw key and no unit when the dictionary has no entry,
 * the value as reported (a 0 or false stays) and the time of its packet. Stale data is greyed with a
 * clock and the label, from the API's flag. No packet at all is "—" and "No data yet".
 * The freshness line shows the newest reading ("last seen"); when newer readings carried no values,
 * the values are the last real ones and their own time is shown too (Q93, `latest.valuesTs`).
 * `compact` is the project page's asset panel, which already shows the freshness in its "Last packet"
 * row: that line is left out here, and the group headings sit one level lower.
 */
export function LatestValues({
  latest,
  assetName,
  wide = false,
  compact = false,
  action,
}: {
  latest: Latest;
  assetName: string;
  /** The panel spans the page: the groups sit in two columns from `lg`. */
  wide?: boolean;
  compact?: boolean;
  /** A button at the end of each row ("Report a data issue"). */
  action?: (entry: DeviceValue) => ReactNode;
}) {
  const packet = (
    <Freshness lastPacketAt={latest.ts} stale={latest.stale} offline={latest.offline} />
  );
  if (latest.ts === null) {
    return <p className="text-sm">{packet}</p>;
  }
  if (latest.values.length === 0) {
    return (
      <div className="text-sm text-fg-muted">
        <p>
          <span aria-hidden="true">—</span> No values to show for this project yet.
        </p>
        {compact ? null : <p className="mt-1">{packet}</p>}
      </div>
    );
  }
  const groups = groupValues(latest.values);
  const received = compact ? null : formatDubai(latest.receivedAt);
  const GroupHeading = compact ? 'h4' : 'h3';
  return (
    <div className="flex flex-col gap-4" data-stale={latest.stale || undefined}>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm empty:hidden">
        {compact ? null : packet}
        {received ? (
          <span className="text-xs text-fg-muted">
            Received by Nexus <time dateTime={latest.receivedAt ?? undefined}>{received}</time>
          </span>
        ) : null}
        <ValuesAsOf ts={latest.ts} valuesTs={latest.valuesTs} format={formatDubai} />
      </p>
      <div className={`grid items-start gap-4 ${wide ? 'lg:grid-cols-2 lg:gap-x-8' : ''}`}>
        {groups.map((group) => (
          <section key={group.category ?? ''} aria-label={heading(group.category)}>
            <GroupHeading className="mb-1 text-xs font-medium tracking-wide text-fg-muted uppercase">
              {heading(group.category)} <span className="font-normal">({group.values.length})</span>
            </GroupHeading>
            <dl
              aria-label={`${assetName} ${heading(group.category)}`}
              className={`divide-y divide-border ${latest.stale ? 'text-fg-muted' : ''}`}
            >
              {group.values.map((entry) => (
                // The name keeps at least 40 % of the row. With a minimum of 0, a long value took its whole
                // width first and left the name 0 to 3 px: gone, or one clipped letter (P1-FLAKE-NAV).
                <div
                  key={entry.key}
                  className="grid grid-cols-[minmax(40%,1fr)_minmax(0,auto)] items-center gap-x-3 py-1.5 text-sm"
                >
                  <dt className="min-w-0 [overflow-wrap:anywhere]">
                    {entry.displayName ?? <code className="font-mono text-xs">{entry.key}</code>}
                  </dt>
                  <dd className="flex min-w-0 items-center justify-end gap-1 text-right">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <ReportedValue
                        value={entry.value}
                        unit={entry.unit}
                        displayFormat={entry.displayFormat}
                        className="font-medium"
                      />
                      <time dateTime={entry.ts} className="ml-2 text-xs text-fg-muted">
                        {formatDubai(entry.ts)}
                      </time>
                    </span>
                    {action?.(entry)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}
