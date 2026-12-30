import { Inject, Injectable } from '@nestjs/common';
import type { DB, Database } from '@nexus/db';
import {
  API_CALL_ENDPOINTS,
  API_CALL_SOURCES,
  AUTODESK_SOURCE_SYSTEM,
  BUDGET_WINDOWS,
  HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS,
  INTEGRATION_HEALTH_DEFAULT_SOURCE,
  INTEGRATION_SOURCE_CODE_MAX,
  INTEGRATION_SOURCE_NAME_MAX,
  LINK_TODO_KINDS,
  PER_SOURCE_JOBS,
  RUN_DETAILS_MAX_CHARS,
  integrationHealthJobsOf,
  livePollDetailsSchema,
  redactSecrets,
  rollupDetailsSchema,
  syncRunDetailsSchema,
  type BudgetUsage,
  type BudgetWindow,
  type IntegrationHealth,
  type IntegrationRun,
  type IntegrationSource,
  type JobHealth,
  type NotShownRun,
  type SyncRunJob,
  type SyncRunStatus,
} from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { DB as DB_TOKEN } from '../../common/db/database.module.js';

type Trx = Transaction<DB>;

/** The source of the health answer when the query names none (phase 1 had only this one). */
export const SOURCE_SYSTEM = INTEGRATION_HEALTH_DEFAULT_SOURCE;

/**
 * The `source_system` of each job's `sync_run` rows. The maintenance and rollup jobs are not tied to one source: the
 * worker writes their rows with `source_system = 'nexus'` (run-maintenance.ts writeMaintenanceRun, jobs/rollup.job.ts).
 * `bim_source_sync` writes the model source's own code (`connector.sourceSystem`: `autodesk_forma`, or `autodesk_oss`
 * for the Forge buckets, P2-OSS; see `sourceOf`). Every other job
 * belongs to DATOMS.
 */
const JOB_SOURCE: Partial<Record<SyncRunJob, string>> = {
  maintenance: 'nexus',
  rollup: 'nexus',
  bim_source_sync: AUTODESK_SOURCE_SYSTEM,
};
/**
 * The `source_system` of a job's rows. A job that runs once per model source (`PER_SOURCE_JOBS`, P2-OSS) writes the
 * code of the source it ran for: asked for a source that lists it, the rows are that source's. Otherwise the job's
 * fixed source (`bim_source_sync` with no source named: `autodesk_forma`, as before).
 */
export const sourceOf = (job: SyncRunJob, owner?: string): string =>
  owner !== undefined &&
  PER_SOURCE_JOBS.includes(job) &&
  integrationHealthJobsOf(owner).includes(job)
    ? owner
    : (JOB_SOURCE[job] ?? SOURCE_SYSTEM);

/** Health answers are shared for this long (single flight). */
export const HEALTH_TTL_MS = 20_000;

const MAX_ERROR_CHARS = 300;
const MAX_WARNING_CODES_PER_JOB = 20;

export interface RunKeyset {
  /** `started_at` of the last row of the previous page, microsecond precision, UTC. */
  at: string;
  id: string;
}

export interface RunFilters {
  job: SyncRunJob;
  /** P2-OSS: the model source whose `bim_source_sync` runs are listed (`sourceOf`). */
  sourceSystem?: string | undefined;
  status?: SyncRunStatus | undefined;
  from: Date;
  to: Date;
}

export const ADMIN_INTEGRATIONS_REPOSITORY = Symbol('ADMIN_INTEGRATIONS_REPOSITORY');

/**
 * Reads of `integration.*` for the health page. Admin-wide: these tables have no project column, so there is no
 * withProjectScope here and access is the `admin.integrations` permission alone. Every read is bounded in time (24 h,
 * 30 d for `api_call`, 92 days for the "newest ..." reads, or the caller's range for the run list) or is keyed by job,
 * and runs in a read-only transaction with a 5 s statement timeout. `health()` is shared for 20 s (single flight).
 */
export interface AdminIntegrationsRepository {
  /** The health of one source system; null when `core.source_system` has no such code (P2-50b). */
  health(sourceSystem: string): Promise<IntegrationHealth | null>;
  /** Every code of `core.source_system`, enabled or not, by code, with its health jobs and newest run (P2-50c). */
  sources(): Promise<IntegrationSource[]>;
  runs(
    filters: RunFilters,
    limit: number,
    after: RunKeyset | null,
  ): Promise<{ items: IntegrationRun[]; next: RunKeyset | null }>;
}

interface RunRow {
  id: string;
  job: string;
  status: string;
  started_at: Date;
  finished_at: Date | null;
  duration_ms: number | null;
  items_read: number;
  items_written: number;
  api_calls: number;
  credits_used: string;
  lag_seconds: number | null;
  error: unknown;
  details: unknown;
  started_key?: string;
}

/** Everything but control and invisible format characters, cut to `max`. */
function clean(text: string, max: number): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, max);
}

function errorOf(error: unknown): { message: string | null } | null {
  if (error === null || error === undefined) return null;
  if (typeof error === 'string') return { message: clean(redactSecrets(error), MAX_ERROR_CHARS) };
  if (typeof error === 'object' && !Array.isArray(error)) {
    const message = (error as { message?: unknown }).message;
    return {
      message: typeof message === 'string' ? clean(redactSecrets(message), MAX_ERROR_CHARS) : null,
    };
  }
  return { message: null };
}

/**
 * Details over `maxChars` with a `notShown[]` list (P2-50b, Q671): the lines are cut from the end of the list until
 * the details fit, `notShownTruncated` becomes true and `notShownCount` stays the real number (the length of the
 * whole list when the worker wrote no count). The lines of the hubs not read (`source_hub`: at most 20 named and one
 * counted, P2-50c review M2) get room first, then the counted lines with no project (`projectId` null, a `count`: one
 * line for many things, Q703), as in the worker's cut; the other lines then fill the rest in the worker's
 * fixed order, so the first of them stay. The answer keeps the worker's order. null when they do not fit even with
 * no line.
 */
export function cutNotShown(
  details: Record<string, unknown>,
  maxChars: number,
): Record<string, unknown> | null {
  const lines = details['notShown'];
  if (!Array.isArray(lines)) return null;
  const count =
    typeof details['notShownCount'] === 'number' ? details['notShownCount'] : lines.length;
  const cut = {
    ...details,
    notShown: [] as unknown[],
    notShownCount: count,
    notShownTruncated: true,
  };
  // The size with no line; each kept line adds its own JSON and one comma (none for the first).
  let size = JSON.stringify(cut).length;
  if (size > maxChars) return null;
  const kept = new Set<unknown>();
  const fill = (candidates: readonly unknown[]): void => {
    for (const line of candidates) {
      const add = JSON.stringify(line).length + (kept.size > 0 ? 1 : 0);
      if (size + add > maxChars) break;
      size += add;
      kept.add(line);
    }
  };
  fill(lines.filter(isSourceHubLine));
  fill(lines.filter((line) => !isSourceHubLine(line) && isNotShownSummary(line)));
  fill(lines.filter((line) => !isSourceHubLine(line) && !isNotShownSummary(line)));
  cut.notShown = lines.filter((line) => kept.has(line));
  // The sum above is exact for JSON.stringify; this check only guards the answer against a mistake in it.
  return JSON.stringify(cut).length <= maxChars ? cut : null;
}

/** A line of a hub the connector did not read (P2-50c, Q692), as the worker's `isSourceHubLine`. */
function isSourceHubLine(line: unknown): boolean {
  return (
    typeof line === 'object' && line !== null && (line as { kind?: unknown }).kind === 'source_hub'
  );
}

/** A counted line with no project (Q703), as the worker's `isNotShownSummary`. */
function isNotShownSummary(line: unknown): boolean {
  if (typeof line !== 'object' || line === null) return false;
  const { projectId, count } = line as { projectId?: unknown; count?: unknown };
  return projectId === null && typeof count === 'number';
}

/**
 * The typed details when they match the job's schema; nothing else is ever passed on. Over `maxChars` JSON
 * characters (the worker writes counts, codes and at most 200 `notShown` lines): a `notShown` list is cut to fit
 * (`cutNotShown`), anything else is `too_large`.
 */
export function detailsOf(
  row: { job: string; details: unknown },
  maxChars: number = RUN_DETAILS_MAX_CHARS,
): Pick<IntegrationRun, 'details' | 'detailsState'> {
  if (row.details === null || row.details === undefined)
    return { details: null, detailsState: 'none' };
  const parsed = syncRunDetailsSchema.safeParse(row.details);
  if (!parsed.success || parsed.data.job !== row.job)
    return { details: null, detailsState: 'unreadable' };
  if (JSON.stringify(parsed.data).length > maxChars) {
    const cut = cutNotShown(parsed.data, maxChars);
    return cut === null
      ? { details: null, detailsState: 'too_large' }
      : // The same parsed details, with a shorter list: still the job's typed shape.
        { details: cut as IntegrationRun['details'], detailsState: 'ok' };
  }
  return { details: parsed.data, detailsState: 'ok' };
}

/**
 * The details limit of a job's newest run in the health answer: more room for the job whose `notShown[]` list an
 * admin reads there (Q671). The run list (`/runs`, up to 100 runs a page) keeps `RUN_DETAILS_MAX_CHARS` for every job.
 */
export const healthDetailsMaxChars = (job: SyncRunJob): number =>
  job === 'bim_source_sync' ? HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS : RUN_DETAILS_MAX_CHARS;

function toRun(row: RunRow, maxDetailsChars: number = RUN_DETAILS_MAX_CHARS): IntegrationRun {
  return {
    id: String(row.id),
    job: row.job as SyncRunJob,
    status: row.status as SyncRunStatus,
    startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    durationMs: row.duration_ms === null ? null : Math.max(0, Math.round(Number(row.duration_ms))),
    itemsRead: row.items_read,
    itemsWritten: row.items_written,
    apiCalls: row.api_calls,
    creditsUsed: Number(row.credits_used),
    lagSeconds: row.lag_seconds === null ? null : Math.max(0, row.lag_seconds),
    error: errorOf(row.error),
    ...detailsOf(row, maxDetailsChars),
  };
}

/**
 * The list of the newest run that has one, for `notShownRun` (Q675): null when that run is the newest run (its list
 * is then in `lastRun.details`), when there is none, or when its details cannot be answered (unreadable, too large
 * even with no line). Cut like `lastRun` (Q671).
 */
export function notShownRunOf(
  listRow: RunRow | undefined,
  newestRunId: string | null,
  maxChars: number = HEALTH_NOT_SHOWN_DETAILS_MAX_CHARS,
): NotShownRun | null {
  if (listRow === undefined || String(listRow.id) === newestRunId) return null;
  const { details, detailsState } = detailsOf(listRow, maxChars);
  const lines = details?.notShown;
  if (detailsState !== 'ok' || !Array.isArray(lines)) return null;
  const count = details?.notShownCount ?? lines.length;
  return {
    id: String(listRow.id),
    startedAt: listRow.started_at.toISOString(),
    notShown: lines,
    notShownCount: count,
    notShownTruncated: details?.notShownTruncated ?? count > lines.length,
  };
}

/** The newest run of one (source, job) pair, as the source list reads it. */
export interface SourceJobRunRow {
  owner: string;
  job: string;
  status: string;
  started_at: Date;
  /** integration.sync_run.id (bigint) as text. */
  id: string;
}

/**
 * The newest run of each source over its jobs (P2-50c): by `started_at`, then by id, the same order as every
 * "newest" read of this file (`started_at DESC, id DESC`). The id is a bigint as text, so a longer one is larger.
 */
export function newestRunPerSource(rows: readonly SourceJobRunRow[]): Map<string, SourceJobRunRow> {
  const later = (a: SourceJobRunRow, b: SourceJobRunRow): number =>
    a.started_at.getTime() - b.started_at.getTime() ||
    a.id.length - b.id.length ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const out = new Map<string, SourceJobRunRow>();
  for (const row of rows) {
    const seen = out.get(row.owner);
    if (seen === undefined || later(row, seen) > 0) out.set(row.owner, row);
  }
  return out;
}

const RUN_COLUMNS = sql`r.id::text AS id, r.job, r.status, r.started_at, r.finished_at,
  (extract(epoch FROM (r.finished_at - r.started_at)) * 1000)::float8 AS duration_ms,
  r.items_read, r.items_written, r.api_calls, r.credits_used::text AS credits_used, r.lag_seconds,
  r.error, r.details`;

const WINDOW_INTERVAL: Record<(typeof BUDGET_WINDOWS)[number], string> = {
  '1h': '1 hour',
  '24h': '24 hours',
  '30d': '30 days',
};

const finiteOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

@Injectable()
export class PostgresAdminIntegrationsRepository implements AdminIntegrationsRepository {
  /**
   * How long one health answer is shared (M1). The data is admin-wide, so every admin gets the same one; the
   * browser still gets `no-store`. Tests set 0.
   */
  ttlMs = HEALTH_TTL_MS;
  /** Per source system (P2-50b). The keys are codes that `core.source_system` holds, so the map stays small. */
  private readonly cached = new Map<string, { at: number; value: IntegrationHealth | null }>();
  private readonly inflight = new Map<string, Promise<IntegrationHealth | null>>();

  constructor(@Inject(DB_TOKEN) private readonly db: Database) {}

  /**
   * Single flight per source system: one read at a time, shared by concurrent callers, reused for `ttlMs`. A failure
   * is not cached. An unknown code is not kept either, so the map holds known codes only.
   */
  health(sourceSystem: string): Promise<IntegrationHealth | null> {
    const now = Date.now();
    const cached = this.cached.get(sourceSystem);
    if (cached && now - cached.at < this.ttlMs) return Promise.resolve(cached.value);
    const running = this.inflight.get(sourceSystem);
    if (running) return running;
    const flight = this.readHealth(sourceSystem)
      .then((value) => {
        if (value !== null) this.cached.set(sourceSystem, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        this.inflight.delete(sourceSystem);
      });
    this.inflight.set(sourceSystem, flight);
    return flight;
  }

  /**
   * The source list (P2-50c, Q691): two statements in one read-only transaction. The sources table holds a handful
   * of rows (codes of at most 60 characters, as health takes them: review N2); the newest run is one index probe per
   * (source, own job) pair of `INTEGRATION_HEALTH_JOBS`
   * (`sync_run_job_time_idx`), the same probe as the health answer's `lastRun`. Not cached: it is that small.
   */
  async sources(): Promise<IntegrationSource[]> {
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        const systems = await sql<{ code: string; name: string; enabled: boolean }>`
          SELECT code, name, enabled FROM core.source_system
           WHERE length(code) <= ${INTEGRATION_SOURCE_CODE_MAX}
           ORDER BY code COLLATE "C"`.execute(trx);
        const owners: string[] = [];
        const jobs: string[] = [];
        const srcs: string[] = [];
        for (const { code } of systems.rows) {
          for (const job of integrationHealthJobsOf(code)) {
            // Only the source's own runs (review N1): a Nexus job listed with DATOMS never hides a DATOMS failure.
            if (sourceOf(job, code) !== code) continue;
            owners.push(code);
            jobs.push(job);
            srcs.push(sourceOf(job, code));
          }
        }
        const newest =
          owners.length === 0
            ? { rows: [] as SourceJobRunRow[] }
            : await sql<SourceJobRunRow>`
          SELECT j.owner, j.job, r.status, r.started_at, r.id::text AS id
          FROM unnest(${owners}::text[], ${jobs}::text[], ${srcs}::text[]) AS j(owner, job, src)
          JOIN LATERAL (
            SELECT s.status, s.started_at, s.id FROM integration.sync_run s
            WHERE s.source_system = j.src AND s.job = j.job
            ORDER BY s.started_at DESC, s.id DESC LIMIT 1
          ) r ON true`.execute(trx);
        const lastOf = newestRunPerSource(newest.rows);
        return systems.rows.map((row) => {
          const last = lastOf.get(row.code);
          return {
            sourceSystem: row.code,
            sourceName: clean(row.name, INTEGRATION_SOURCE_NAME_MAX),
            enabled: row.enabled,
            jobs: [...integrationHealthJobsOf(row.code)],
            lastRun:
              last === undefined
                ? null
                : {
                    job: last.job as SyncRunJob,
                    status: last.status as SyncRunStatus,
                    startedAt: last.started_at.toISOString(),
                  },
          };
        });
      });
  }

  private async readHealth(sourceSystem: string): Promise<IntegrationHealth | null> {
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        // Any code of core.source_system, enabled or not: a source that is switched off still has its runs to show.
        // `enabled` as stored, as the source list gives it (P2-50c F2): a source switched off writes no run row.
        const known = await sql<{ code: string; enabled: boolean }>`
          SELECT code, enabled FROM core.source_system WHERE code = ${sourceSystem}`.execute(trx);
        const source = known.rows[0];
        if (source === undefined) return null;
        const jobs = [...integrationHealthJobsOf(sourceSystem)];
        const sources = jobs.map((job) => sourceOf(job, sourceSystem));
        const jobSources = sql`unnest(${jobs}::text[], ${sources}::text[]) AS j(job, src)`;

        // One statement for the per-job reads: newest run, newest ok, newest ok or partial, and the database clock.
        // `sync_run` is kept 90 days, so the "newest ..." sub-reads look back 92 days at most.
        const perJob = await sql<
          RunRow & { job_key: string; ok_at: Date | null; done_at: Date | null; now: Date }
        >`
          SELECT j.job AS job_key, now() AS now,
                 (SELECT s.finished_at FROM integration.sync_run s
                   WHERE s.source_system = j.src AND s.job = j.job AND s.status = 'ok'
                     AND s.finished_at IS NOT NULL AND s.started_at >= now() - interval '92 days'
                   ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS ok_at,
                 (SELECT s.finished_at FROM integration.sync_run s
                   WHERE s.source_system = j.src AND s.job = j.job AND s.status IN ('ok', 'partial')
                     AND s.finished_at IS NOT NULL AND s.started_at >= now() - interval '92 days'
                   ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS done_at,
                 ${RUN_COLUMNS}
          FROM ${jobSources}
          LEFT JOIN LATERAL (
            SELECT * FROM integration.sync_run s
            WHERE s.source_system = j.src AND s.job = j.job
            ORDER BY s.started_at DESC, s.id DESC LIMIT 1
          ) r ON true`.execute(trx);

        // One statement for the two "newest run with ..." reads: poll lag and rollup progress. Only for a source
        // that lists one of those jobs (review N2).
        const progress = !(jobs.includes('live_poll') || jobs.includes('rollup'))
          ? { rows: [] as RunRow[] }
          : await sql<RunRow>`
          (SELECT ${RUN_COLUMNS} FROM integration.sync_run r
            WHERE r.source_system = ${sourceOf('live_poll')} AND r.job = 'live_poll'
              AND r.lag_seconds IS NOT NULL AND r.started_at >= now() - interval '92 days'
            ORDER BY r.started_at DESC, r.id DESC LIMIT 1)
          UNION ALL
          (SELECT ${RUN_COLUMNS} FROM integration.sync_run r
            WHERE r.source_system = ${sourceOf('rollup')} AND r.job = 'rollup'
              AND r.details IS NOT NULL AND r.started_at >= now() - interval '92 days'
            ORDER BY r.started_at DESC, r.id DESC LIMIT 1)`.execute(trx);

        // The newest model source run with a `notShown` list (Q675): a run cut short or whose model sync step failed
        // writes none, and the list before it still holds. Only for a source that lists `bim_source_sync`.
        const listRun = !jobs.includes('bim_source_sync')
          ? undefined
          : (
              await sql<RunRow>`
                SELECT ${RUN_COLUMNS} FROM integration.sync_run r
                 WHERE r.source_system = ${sourceOf('bim_source_sync', sourceSystem)} AND r.job = 'bim_source_sync'
                   AND r.details ? 'notShown' AND r.started_at >= now() - interval '92 days'
                 ORDER BY r.started_at DESC, r.id DESC LIMIT 1`.execute(trx)
            ).rows[0];

        const counts = await sql<{
          job: string;
          runs: number;
          failed: number;
          partial: number;
          skipped: number;
        }>`
          SELECT r.job, count(*)::int AS runs,
                 (count(*) FILTER (WHERE r.status = 'failed'))::int AS failed,
                 (count(*) FILTER (WHERE r.status = 'partial'))::int AS partial,
                 (count(*) FILTER (WHERE r.status = 'skipped'))::int AS skipped
          FROM ${jobSources}
          JOIN integration.sync_run r ON r.source_system = j.src AND r.job = j.job
          WHERE r.started_at >= now() - interval '24 hours'
          GROUP BY r.job`.execute(trx);
        const warnings = await sql<{ job: string; code: string; runs: number; last_seen: Date }>`
          SELECT r.job, w.value->>'code' AS code, count(DISTINCT r.id)::int AS runs, max(r.started_at) AS last_seen
          FROM ${jobSources}
          JOIN integration.sync_run r ON r.source_system = j.src AND r.job = j.job
          CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(r.details->'warnings') = 'array' THEN r.details->'warnings' ELSE '[]'::jsonb END
          ) AS w(value)
          WHERE r.started_at >= now() - interval '24 hours'
            AND jsonb_typeof(w.value) = 'object' AND jsonb_typeof(w.value->'code') = 'string'
          GROUP BY r.job, w.value->>'code'
          ORDER BY runs DESC, last_seen DESC`.execute(trx);

        const generatedAt = (perJob.rows[0]?.now ?? new Date()).toISOString();
        const lastOf = new Map(perJob.rows.map((r) => [r.job_key, r]));
        const lagRun = progress.rows.find((r) => r.job === 'live_poll');
        const rollupRun = progress.rows.find((r) => r.job === 'rollup');
        const countOf = new Map(counts.rows.map((r) => [r.job, r]));
        const warningsOf = new Map<string, JobHealth['warnings24h']>();
        for (const w of warnings.rows) {
          if (!/^[a-z][a-z0-9_]{0,49}$/.test(w.code)) continue;
          const list = warningsOf.get(w.job) ?? [];
          if (list.length < MAX_WARNING_CODES_PER_JOB) {
            list.push({ code: w.code, runs: w.runs, lastSeenAt: w.last_seen.toISOString() });
          }
          warningsOf.set(w.job, list);
        }
        const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

        const jobHealth: JobHealth[] = jobs.map((job) => {
          const c = countOf.get(job);
          const last = lastOf.get(job);
          return {
            job,
            // A job that never ran still yields a row (LEFT JOIN) with an empty `id`.
            lastRun: last && last.id !== null ? toRun(last, healthDetailsMaxChars(job)) : null,
            lastSuccessAt: iso(last?.ok_at),
            lastCompletedAt: iso(last?.done_at),
            runs24h: c?.runs ?? 0,
            failed24h: c?.failed ?? 0,
            partial24h: c?.partial ?? 0,
            skipped24h: c?.skipped ?? 0,
            lag: job === 'live_poll' ? pollLag(lagRun) : null,
            rollup: job === 'rollup' ? rollupProgress(rollupRun) : null,
            warnings24h: warningsOf.get(job) ?? [],
            notShownRun:
              job === 'bim_source_sync'
                ? notShownRunOf(listRun, last && last.id !== null ? String(last.id) : null)
                : null,
          };
        });

        return {
          generatedAt,
          sourceSystem,
          enabled: source.enabled,
          jobs: jobHealth,
          budget: await this.budget(trx, sourceSystem),
          linkTodos: await this.linkTodos(trx, sourceSystem),
        };
      });
  }

  /**
   * One statement: the window sums, the newest call and the share setting. Calls are split by the logical endpoint the
   * worker stored (`API_CALL_ENDPOINTS`): asset list, events list, site list, and the rest (bulk reads). Counts only.
   */
  private async budget(trx: Trx, sourceSystem: string): Promise<BudgetUsage | null> {
    // A source that records no call (Q676): its counts are not known, so null ("—"), never 0.
    if (!API_CALL_SOURCES.includes(sourceSystem)) return null;
    const cols = BUDGET_WINDOWS.map((w) => {
      // The interval is a bound parameter; the alias names come from the fixed window list.
      const at = sql`at >= now() - ${WINDOW_INTERVAL[w]}::interval`;
      const name = (suffix: string) => sql.id(`w${w}_${suffix}`);
      return sql`
        (count(*) FILTER (WHERE ${at}))::int AS ${name('calls')},
        (count(*) FILTER (WHERE ${at} AND endpoint = ${API_CALL_ENDPOINTS.assetsList}))::int AS ${name('list')},
        (count(*) FILTER (WHERE ${at} AND endpoint = ${API_CALL_ENDPOINTS.eventsList}))::int AS ${name('events')},
        (count(*) FILTER (WHERE ${at} AND endpoint = ${API_CALL_ENDPOINTS.sitesList}))::int AS ${name('sites')},
        (coalesce(sum(credits) FILTER (WHERE ${at}), 0))::bigint AS ${name('credits')},
        (count(*) FILTER (WHERE ${at} AND (http_status = 0 OR http_status >= 400 OR error_code IS NOT NULL)))::int AS ${name('errors')},
        (count(*) FILTER (WHERE ${at} AND http_status = 429))::int AS ${name('rl')}`;
    });
    const res = await sql<Record<string, unknown>>`
      SELECT agg.*, latest.at AS latest_at, latest.endpoint AS latest_endpoint, latest.rate_limit AS latest_rate_limit,
             -- budget.max_share is the DATOMS budget's setting: no other source has one (P2-50b).
             (SELECT value FROM core.setting
               WHERE key = 'budget.max_share' AND ${sourceSystem === SOURCE_SYSTEM}::boolean) AS share
      FROM (
        SELECT ${sql.join(cols)}
        FROM integration.api_call
        WHERE source_system = ${sourceSystem} AND at >= now() - interval '30 days'
      ) agg
      LEFT JOIN LATERAL (
        SELECT at, endpoint, rate_limit FROM integration.api_call
        WHERE source_system = ${sourceSystem} AND at >= now() - interval '30 days'
        ORDER BY at DESC LIMIT 1
      ) latest ON true`.execute(trx);
    const row = res.rows[0] ?? {};
    const num = (key: string): number => Number(row[key] ?? 0);
    const windows: BudgetWindow[] = BUDGET_WINDOWS.map((w) => ({
      window: w,
      calls: num(`w${w}_calls`),
      listCalls: num(`w${w}_list`),
      bulkCalls: num(`w${w}_calls`) - num(`w${w}_list`) - num(`w${w}_events`) - num(`w${w}_sites`),
      eventCalls: num(`w${w}_events`),
      // The rows the worker's budget tracker wrote for DATOMS List Sites (D21-06): a count, no cap invented.
      siteCalls: num(`w${w}_sites`),
      credits: num(`w${w}_credits`),
      errors: num(`w${w}_errors`),
      rateLimited: num(`w${w}_rl`),
    }));
    const latestAt = row['latest_at'] instanceof Date ? row['latest_at'] : null;
    const raw = row['latest_rate_limit'];
    const rl = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      windows,
      configuredShare: finiteOrNull(row['share']),
      lastCallAt: latestAt ? latestAt.toISOString() : null,
      latestRateLimit: latestAt
        ? {
            at: latestAt.toISOString(),
            endpoint: clean(String(row['latest_endpoint'] ?? ''), 100),
            unit: typeof rl['unit'] === 'string' ? clean(rl['unit'], 50) : null,
            limit: finiteOrNull(rl['limit']),
            remaining: finiteOrNull(rl['remaining']),
            reset: finiteOrNull(rl['reset']),
          }
        : null,
    };
  }

  private async linkTodos(trx: Trx, sourceSystem: string): Promise<IntegrationHealth['linkTodos']> {
    const res = await sql<{ entity_type: string; open: number }>`
      SELECT entity_type, count(*)::int AS open FROM integration.link_todo
      WHERE source_system = ${sourceSystem} AND status = 'open'
      GROUP BY entity_type`.execute(trx);
    const byKind = new Map(res.rows.map((r) => [r.entity_type, r.open]));
    // A count of rows is a real number: a kind with no open row is 0, not missing.
    return LINK_TODO_KINDS.map((entityType) => ({ entityType, open: byKind.get(entityType) ?? 0 }));
  }

  async runs(
    filters: RunFilters,
    limit: number,
    after: RunKeyset | null,
  ): Promise<{ items: IntegrationRun[]; next: RunKeyset | null }> {
    const res = await this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        return sql<RunRow>`
        SELECT ${RUN_COLUMNS},
               to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_key
        FROM integration.sync_run r
        WHERE r.source_system = ${sourceOf(filters.job, filters.sourceSystem)} AND r.job = ${filters.job}
          AND r.started_at >= ${filters.from} AND r.started_at < ${filters.to}
          ${filters.status ? sql`AND r.status = ${filters.status}` : sql``}
          ${after ? sql`AND (r.started_at, r.id) < (${after.at}::timestamptz, ${after.id}::bigint)` : sql``}
        ORDER BY r.started_at DESC, r.id DESC
        LIMIT ${limit + 1}`.execute(trx);
      });
    const rows = res.rows;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => toRun(row)),
      next: rows.length > limit && last?.started_key ? { at: last.started_key, id: last.id } : null,
    };
  }
}

/** A stored instant as ISO text, or null when it is not a valid date (the stored text is never passed through). */
function isoOrNull(value: string | null): string | null {
  if (value === null) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function pollLag(row: RunRow | undefined): JobHealth['lag'] {
  if (!row) return null;
  const parsed = livePollDetailsSchema.safeParse(row.details);
  return {
    lagSeconds: row.lag_seconds === null ? null : Math.max(0, row.lag_seconds),
    measuredAt: row.started_at.toISOString(),
    oldestTsWritten: parsed.success ? isoOrNull(parsed.data.oldestTsWritten) : null,
  };
}

function rollupProgress(row: RunRow | undefined): JobHealth['rollup'] {
  if (!row) return null;
  const parsed = rollupDetailsSchema.safeParse(row.details);
  if (!parsed.success) return null;
  const d = parsed.data;
  const backlog = d.warnings.find((w) => w.code === 'backlog');
  return {
    measuredAt: row.started_at.toISOString(),
    doneThroughFiveMin: isoOrNull(d.doneThrough.fiveMin),
    doneThroughHour: isoOrNull(d.doneThrough.hour),
    doneThroughDay: isoOrNull(d.doneThrough.day),
    pendingLate: d.pendingLate,
    retrying: d.retrying,
    budgetReached: d.budgetReached,
    backlogBuckets: backlog && backlog.code === 'backlog' ? backlog.buckets : null,
  };
}
