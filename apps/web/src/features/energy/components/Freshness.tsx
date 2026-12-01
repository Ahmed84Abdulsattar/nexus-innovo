import { formatDubai } from '../format';

export function ClockIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-3.5 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <circle cx="8" cy="8" r="6.5" />
      <path d="M8 4v4l2.5 1.5" />
    </svg>
  );
}

/**
 * Freshness of an asset's data (ADR 0013, docs/11 rule 3): "Offline", "Stale" or "Updated hh:mm",
 * with the time of the last packet. These are labels about the age of the data, never statuses. The
 * flags come from the API; nothing is worked out here. No packet at all is "No data yet".
 */
export function Freshness({
  lastPacketAt,
  stale,
  offline,
  className = '',
}: {
  lastPacketAt: string | null;
  stale: boolean;
  offline: boolean;
  className?: string;
}) {
  const when = formatDubai(lastPacketAt);
  if (when === null) {
    return <span className={`text-xs text-fg-muted ${className}`}>No data yet</span>;
  }
  const label = offline ? 'Offline' : stale ? 'Stale' : null;
  return (
    <span
      className={`inline-flex flex-wrap items-center gap-x-1 text-xs text-fg-muted ${className}`}
      data-stale={stale || undefined}
      data-offline={offline || undefined}
    >
      {label ? <ClockIcon /> : null}
      {label ? <span className="font-semibold text-fg">{label}</span> : null}
      {label ? <span aria-hidden="true">·</span> : null}
      <span>{label ? 'last data' : 'Updated'}</span>
      <time dateTime={new Date(lastPacketAt as string).toISOString()}>{when}</time>
    </span>
  );
}
