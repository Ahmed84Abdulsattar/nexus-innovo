import { exactReportedNumber, formatReported } from '../../lib/format-reported';

/**
 * One reported value with its unit, formatted by `lib/format-reported` (docs/11 rule 5). A number
 * shown in scientific form carries its full value in a title and in text for screen readers, so the
 * exact figure is never hover-only. The unit is shown exactly as the API gave it.
 */
export function ReportedValue({
  value,
  unit,
  className,
}: {
  value: string | number | boolean;
  unit?: string | null;
  className?: string;
}) {
  const suffix = unit ? ` ${unit}` : '';
  const full = typeof value === 'number' ? exactReportedNumber(value) : undefined;
  return (
    <span className={className} title={full === undefined ? undefined : `${full}${suffix}`}>
      {formatReported(value)}
      {suffix}
      {full === undefined ? null : <span className="sr-only"> (exact value {full})</span>}
    </span>
  );
}
