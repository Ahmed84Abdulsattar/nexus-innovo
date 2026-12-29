/**
 * The numbers of the report: the median and the 95th percentile of each metric over the runs of one case
 * (a model, a route, a profile, cold or warm), and the markdown table made from them.
 */

export interface Summary {
  n: number;
  median: number;
  p95: number;
}

/** The middle value; the mean of the two middle values for an even count. `null` for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] as number;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
}

/**
 * The 95th percentile by the nearest-rank rule: the smallest value that at least 95 % of the values do not exceed.
 * With five runs that is the slowest run, which is the honest reading of so few values.
 */
export function p95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] as number;
}

export function summarise(values: readonly (number | null | undefined)[]): Summary | null {
  const present = values.filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  );
  if (present.length === 0) return null;
  return { n: present.length, median: median(present) as number, p95: p95(present) as number };
}

export type Unit = 'ms' | 'bytes' | 'fps' | 'count';

/** One number for a table. A missing value is a dash, never a zero. */
export function formatValue(value: number | null | undefined, unit: Unit): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  switch (unit) {
    case 'ms':
      return value >= 10_000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`;
    case 'bytes':
      return value >= 1024 * 1024
        ? `${(value / 1024 / 1024).toFixed(2)} MB`
        : `${(value / 1024).toFixed(1)} kB`;
    case 'fps':
      return value.toFixed(1);
    case 'count':
      return String(Math.round(value));
  }
}

/** "median / p95", or a dash when the metric was not measured. */
export function formatSummary(summary: Summary | null, unit: Unit): string {
  if (!summary) return '—';
  return `${formatValue(summary.median, unit)} / ${formatValue(summary.p95, unit)}`;
}

export function markdownTable(
  header: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const line = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}
