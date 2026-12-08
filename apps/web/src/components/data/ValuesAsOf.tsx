/**
 * "Values as of <time>; newer readings carried no values" (Q93, Ahmed 2026-12-07). When the newest readings of an
 * asset carried no values, the API keeps the last real values and sends their own time as `valuesTs`, next to the
 * last seen time `ts` (which drives the Stale and Offline labels). Shown only when the two differ; nothing when the
 * values are from the newest reading or the API sends no `valuesTs` (older API, additive field).
 * `format` is the screen's own Dubai time format, so the time reads like the rest of the screen.
 */
export function ValuesAsOf({
  ts,
  valuesTs,
  format,
  className = '',
}: {
  ts: string | null;
  valuesTs: string | null | undefined;
  format: (iso: string) => string | null;
  className?: string;
}) {
  if (!valuesTs || valuesTs === ts) return null;
  return (
    <span className={`text-xs text-fg-muted ${className}`}>
      Values as of <time dateTime={valuesTs}>{format(valuesTs) ?? valuesTs}</time>; newer readings
      carried no values
    </span>
  );
}
