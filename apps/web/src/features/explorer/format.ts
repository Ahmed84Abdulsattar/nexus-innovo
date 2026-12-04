/**
 * Label helpers of the explorer. Reported numbers are formatted only by the shared
 * `lib/format-reported` (and `components/data/ReportedValue`), never here (docs/11 rule 5).
 */
const integers = new Intl.NumberFormat('en-AE', { maximumFractionDigits: 0 });

/** A count Nexus made (buckets, readings, samples): a whole number. */
export function formatCount(value: number): string {
  return integers.format(value);
}

/** "kW" or "" (no unit: the raw key is shown without one). */
export function unitSuffix(unit: string | null | undefined): string {
  return unit ? ` ${unit}` : '';
}
