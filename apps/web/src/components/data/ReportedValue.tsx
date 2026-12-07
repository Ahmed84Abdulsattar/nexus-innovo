import {
  exactReportedNumber,
  formatByHint,
  formatReported,
  hintInstant,
  type DisplayFormat,
} from '../../lib/format-reported';

/**
 * One reported value with its unit, formatted by `lib/format-reported` (docs/11 rule 5). A number
 * shown in scientific form carries its full value in a title and in text for screen readers, so the
 * exact figure is never hover-only. The unit is shown exactly as the API gave it.
 *
 * With a display hint (`displayFormat`, Q84) a positive number reads as a Dubai date-time or as hours
 * and minutes; that text carries its own unit, so the API's unit is not added, and the value as
 * reported (with its unit) stays in the title. 0 and every other value the hint does not change are
 * shown as without a hint (docs/11 rule 5).
 */
export function ReportedValue({
  value,
  unit,
  displayFormat,
  className,
}: {
  value: string | number | boolean;
  unit?: string | null;
  displayFormat?: DisplayFormat | null;
  className?: string;
}) {
  const suffix = unit ? ` ${unit}` : '';
  const readable = formatByHint(value, displayFormat);
  if (readable !== null) {
    const reported = `Reported value: ${String(value)}${suffix}`;
    const instant = hintInstant(value, displayFormat);
    return instant === null ? (
      <span className={className} title={reported} data-reported={String(value)}>
        {readable}
      </span>
    ) : (
      <time className={className} title={reported} data-reported={String(value)} dateTime={instant}>
        {readable}
      </time>
    );
  }
  const full = typeof value === 'number' ? exactReportedNumber(value) : undefined;
  return (
    <span className={className} title={full === undefined ? undefined : `${full}${suffix}`}>
      {formatReported(value)}
      {suffix}
      {full === undefined ? null : <span className="sr-only"> (exact value {full})</span>}
    </span>
  );
}
