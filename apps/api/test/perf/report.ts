import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * P2-36a: the report of the loading measurement (`06` section 8.4). `pnpm perf:check` and `pnpm perf:full` both write
 * one: a Markdown table for people and the same rows as JSON. Each row is a case against its budget; a row fails
 * only when its gated value is over the budget. A value that is reported only has no result.
 */

/** Where the reports go: `apps/api/test/perf/out/` (git-ignored; a CI artifact when run there). */
export const REPORT_DIR =
  process.env['PERF_OUT_DIR'] ?? join(dirname(fileURLToPath(import.meta.url)), 'out');

export interface ReportRow {
  case: string;
  profile: string;
  cache: string;
  measure: string;
  /** The budget in words ("3,000,000 bytes", "0 (a 304)", "reported"). */
  budget: string;
  /** What was measured: one value, or the 75th and 95th percentile ("12,345 / 13,000"). */
  got: string;
  /** `pass`, `fail`, or `reported` for a value that is not gated. */
  result: 'pass' | 'fail' | 'reported';
}

export interface Report {
  title: string;
  /** When, on which machine, on which commit, with which data. */
  context: Record<string, string>;
  rows: ReportRow[];
  /** Sentences under the table: what the run does not show. */
  notes: string[];
}

/**
 * The nearest-rank percentile (`p` from 0 to 100) of `samples`: the smallest value with at least p% of the
 * samples at or below it. Of 20 runs the 75th is the 15th value and the 95th the 19th (the second-worst).
 */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) throw new Error('percentile of no samples');
  if (p <= 0 || p > 100) throw new Error(`percentile ${p} is not in (0, 100]`);
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1] as number;
}

/** A whole number with thousands separators, for the table. */
export const n = (value: number): string => Math.round(value).toLocaleString('en-US');

/** A gated row: passes when `value` is at most `max`. */
export function gated(
  row: Omit<ReportRow, 'result' | 'got' | 'budget'>,
  value: number,
  max: number,
  unit = '',
): ReportRow {
  return {
    ...row,
    budget: `at most ${n(max)}${unit}`,
    got: `${n(value)}${unit}`,
    result: value <= max ? 'pass' : 'fail',
  };
}

/** A row that is reported only. */
export function reported(row: Omit<ReportRow, 'result' | 'budget'>): ReportRow {
  return { ...row, budget: 'reported', result: 'reported' };
}

const cell = (text: string): string => text.replace(/\|/g, '\\|');

/** The report as Markdown. */
export function renderReport(report: Report): string {
  const failed = report.rows.filter((r) => r.result === 'fail').length;
  const lines = [
    `# ${report.title}`,
    '',
    ...Object.entries(report.context).map(([key, value]) => `- **${key}:** ${value}`),
    `- **Result:** ${failed === 0 ? 'every gated row passed' : `${failed} gated row(s) failed`}`,
    '',
    '| Case | Profile | Cache | Measure | Budget | Got | Result |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.rows.map(
      (r) =>
        `| ${[r.case, r.profile, r.cache, r.measure, r.budget, r.got, r.result === 'reported' ? '—' : r.result].map(cell).join(' | ')} |`,
    ),
  ];
  if (report.notes.length > 0) lines.push('', ...report.notes.map((note) => `- ${note}`));
  return `${lines.join('\n')}\n`;
}

/** Writes `<name>.md` and `<name>.json` into the report folder and gives the path of the Markdown file. */
export function writeReport(name: string, report: Report, dir = REPORT_DIR): string {
  mkdirSync(dir, { recursive: true });
  const markdown = join(dir, `${name}.md`);
  writeFileSync(markdown, renderReport(report));
  writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
  return markdown;
}
