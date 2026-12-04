import { formatDubai } from '../../lib/format-dubai';
import { cn } from '../ui/cn';
import { ClockIcon } from './ClockIcon';
import { FRESHNESS_LABELS, freshnessLabel } from './labels';

/**
 * The freshness of an asset's data (ADR 0013, docs/11 rule 3), the same on every page:
 * - fresh: "Updated 14:32";
 * - stale: clock, "Stale · last data 14:02";
 * - no packet for 24 h: clock, the offline label and "· last data 05 Oct 08:28";
 * - no packet at all: "— No data yet".
 * Times are Asia/Dubai. The two flags come from the API; nothing is worked out here. These are labels
 * about the age of the data, never a status: they change no colour and sit next to the DATOMS status.
 */
export function Freshness({
  lastPacketAt,
  stale,
  offline,
  className,
}: {
  lastPacketAt: string | null;
  stale: boolean;
  offline: boolean;
  className?: string;
}) {
  const when = formatDubai(lastPacketAt);
  if (when === null) {
    return (
      <span className={cn('text-xs text-fg-muted', className)} data-freshness="no-data">
        <span aria-hidden="true">— </span>
        {FRESHNESS_LABELS.noData}
      </span>
    );
  }
  const label = freshnessLabel({ stale, offline });
  return (
    <span
      className={cn('inline-flex flex-wrap items-center gap-x-1 text-xs text-fg-muted', className)}
      data-freshness={offline ? 'offline' : stale ? 'stale' : 'fresh'}
      data-stale={stale || undefined}
      data-offline={offline || undefined}
    >
      {label ? <ClockIcon /> : null}
      {label ? <span className="font-semibold whitespace-nowrap text-fg">{label}</span> : null}
      {label ? <span aria-hidden="true">·</span> : null}
      <span>{label ? FRESHNESS_LABELS.lastData : FRESHNESS_LABELS.updated}</span>
      <time dateTime={new Date(lastPacketAt as string).toISOString()} className="whitespace-nowrap">
        {when}
      </time>
    </span>
  );
}
