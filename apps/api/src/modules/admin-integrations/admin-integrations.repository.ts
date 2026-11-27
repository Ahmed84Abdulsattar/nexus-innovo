import { Inject, Injectable } from '@nestjs/common';
import type { DB, Database } from '@nexus/db';
import {
  BUDGET_WINDOWS,
  LINK_TODO_KINDS,
  SYNC_RUN_JOBS,
  livePollDetailsSchema,
  rollupDetailsSchema,
  syncRunDetailsSchema,
  type BudgetUsage,
  type BudgetWindow,
  type IntegrationHealth,
  type IntegrationRun,
  type JobHealth,
  type SyncRunJob,
  type SyncRunStatus,
} from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { DB as DB_TOKEN } from '../../common/db/database.module.js';

type Trx = Transaction<DB>;

/** Phase 1 has one source. The tables carry `source_system`, so a second connector adds a parameter here. */
export const SOURCE_SYSTEM = 'datoms';

/** A run whose typed details are larger than this (JSON characters) is not returned. The worker writes counts only. */
const MAX_DETAILS_CHARS = 20_000;
const MAX_ERROR_CHARS = 300;
const MAX_WARNING_CODES_PER_JOB = 20;

export interface RunKeyset {
  /** `started_at` of the last row of the previous page, microsecond precision, UTC. */
  at: string;
  id: string;
}

export interface RunFilters {
  job: SyncRunJob;
  status?: SyncRunStatus | undefined;
  from: Date;
  to: Date;
}

export const ADMIN_INTEGRATIONS_REPOSITORY = Symbol('ADMIN_INTEGRATIONS_REPOSITORY');

/**
 * Reads of `integration.*` for the health page. Admin-wide: these tables have no project column, so there is no
 * withProjectScope here and access is the `admin.integrations` permission alone. Every query has a time filter or
 * is a keyed lookup, and runs in a read transaction with a 5 s statement timeout.
 */
export interface AdminIntegrationsRepository {
  health(): Promise<IntegrationHealth>;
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

/** Everything but control characters, cut to `max`. */
function clean(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

function errorOf(error: unknown): { message: string | null } | null {
  if (error === null || error === undefined) return null;
  if (typeof error === 'string') return { message: clean(error, MAX_ERROR_CHARS) };
  if (typeof error === 'object' && !Array.isArray(error)) {
    const message = (error as { message?: unknown }).message;
    return { message: typeof message === 'string' ? clean(message, MAX_ERROR_CHARS) : null };
  }
  return { message: null };
}

/** The typed details when they match the job's schema; nothing else is ever passed on. */
function detailsOf(row: RunRow): Pick<IntegrationRun, 'details' | 'detailsState'> {
  if (row.details === null || row.details === undefined)
    return { details: null, detailsState: 'none' };
  const parsed = syncRunDetailsSchema.safeParse(row.details);
  if (!parsed.success || parsed.data.job !== row.job)
    return { details: null, detailsState: 'unreadable' };
  if (JSON.stringify(parsed.data).length > MAX_DETAILS_CHARS) {
    return { details: null, detailsState: 'too_large' };
  }
  return { details: parsed.data, detailsState: 'ok' };
}

function toRun(row: RunRow): IntegrationRun {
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
    ...detailsOf(row),
  };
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
  constructor(@Inject(DB_TOKEN) private readonly db: Database) {}

  async health(): Promise<IntegrationHealth> {
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx);
        const jobs = [...SYNC_RUN_JOBS];
        const now = await sql<{ now: Date }>`SELECT now() AS now`.execute(trx);
        const generatedAt = (now.rows[0]?.now ?? new Date()).toISOString();

        const lateral = (extra: ReturnType<typeof sql>) => sql<RunRow>`
        SELECT ${RUN_COLUMNS}
        FROM unnest(${jobs}::text[]) AS j(job)
        CROSS JOIN LATERAL (
          SELECT * FROM integration.sync_run s
          WHERE s.source_system = ${SOURCE_SYSTEM} AND s.job = j.job ${extra}
          ORDER BY s.started_at DESC, s.id DESC LIMIT 1
        ) r`;
        const lastRuns = await lateral(sql``).execute(trx);
        const lastOk = await sql<{ job: string; at: Date | null }>`
        SELECT j.job, (SELECT s.finished_at FROM integration.sync_run s
                       WHERE s.source_system = ${SOURCE_SYSTEM} AND s.job = j.job
                         AND s.status = 'ok' AND s.finished_at IS NOT NULL
                       ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS at
        FROM unnest(${jobs}::text[]) AS j(job)`.execute(trx);
        const lastDone = await sql<{ job: string; at: Date | null }>`
        SELECT j.job, (SELECT s.finished_at FROM integration.sync_run s
                       WHERE s.source_system = ${SOURCE_SYSTEM} AND s.job = j.job
                         AND s.status IN ('ok', 'partial') AND s.finished_at IS NOT NULL
                       ORDER BY s.started_at DESC, s.id DESC LIMIT 1) AS at
        FROM unnest(${jobs}::text[]) AS j(job)`.execute(trx);
        const lagRun = await sql<RunRow>`
        SELECT ${RUN_COLUMNS} FROM integration.sync_run r
        WHERE r.source_system = ${SOURCE_SYSTEM} AND r.job = 'live_poll' AND r.lag_seconds IS NOT NULL
        ORDER BY r.started_at DESC, r.id DESC LIMIT 1`.execute(trx);
        const rollupRun = await sql<RunRow>`
        SELECT ${RUN_COLUMNS} FROM integration.sync_run r
        WHERE r.source_system = ${SOURCE_SYSTEM} AND r.job = 'rollup' AND r.details IS NOT NULL
        ORDER BY r.started_at DESC, r.id DESC LIMIT 1`.execute(trx);
        const counts = await sql<{
          job: string;
          runs: number;
          failed: number;
          partial: number;
          skipped: number;
        }>`
        SELECT job, count(*)::int AS runs,
               (count(*) FILTER (WHERE status = 'failed'))::int AS failed,
               (count(*) FILTER (WHERE status = 'partial'))::int AS partial,
               (count(*) FILTER (WHERE status = 'skipped'))::int AS skipped
        FROM integration.sync_run
        WHERE source_system = ${SOURCE_SYSTEM} AND job = ANY(${jobs}::text[])
          AND started_at >= now() - interval '24 hours'
        GROUP BY job`.execute(trx);
        const warnings = await sql<{ job: string; code: string; runs: number; last_seen: Date }>`
        SELECT r.job, w.value->>'code' AS code, count(DISTINCT r.id)::int AS runs, max(r.started_at) AS last_seen
        FROM integration.sync_run r
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(r.details->'warnings') = 'array' THEN r.details->'warnings' ELSE '[]'::jsonb END
        ) AS w(value)
        WHERE r.source_system = ${SOURCE_SYSTEM} AND r.job = ANY(${jobs}::text[])
          AND r.started_at >= now() - interval '24 hours'
          AND jsonb_typeof(w.value) = 'object' AND jsonb_typeof(w.value->'code') = 'string'
        GROUP BY r.job, w.value->>'code'
        ORDER BY runs DESC, last_seen DESC`.execute(trx);

        const lastRunOf = new Map(lastRuns.rows.map((r) => [r.job, r]));
        const okOf = new Map(lastOk.rows.map((r) => [r.job, r.at]));
        const doneOf = new Map(lastDone.rows.map((r) => [r.job, r.at]));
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

        const jobHealth: JobHealth[] = jobs.map((job) => {
          const c = countOf.get(job);
          const last = lastRunOf.get(job);
          const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
          return {
            job,
            lastRun: last ? toRun(last) : null,
            lastSuccessAt: iso(okOf.get(job)),
            lastCompletedAt: iso(doneOf.get(job)),
            runs24h: c?.runs ?? 0,
            failed24h: c?.failed ?? 0,
            partial24h: c?.partial ?? 0,
            skipped24h: c?.skipped ?? 0,
            lag: job === 'live_poll' ? pollLag(lagRun.rows[0]) : null,
            rollup: job === 'rollup' ? rollupProgress(rollupRun.rows[0]) : null,
            warnings24h: warningsOf.get(job) ?? [],
          };
        });

        return {
          generatedAt,
          sourceSystem: SOURCE_SYSTEM,
          jobs: jobHealth,
          budget: await this.budget(trx),
          linkTodos: await this.linkTodos(trx),
        };
      });
  }

  private async budget(trx: Trx): Promise<BudgetUsage> {
    const cols = BUDGET_WINDOWS.map((w) => {
      // `w` and the interval come from fixed tables, never from a request.
      const at = sql.raw(`at >= now() - interval '${WINDOW_INTERVAL[w]}'`);
      const name = (suffix: string) => sql.raw(`w${w}_${suffix}`);
      return sql`
        (count(*) FILTER (WHERE ${at}))::int AS ${name('calls')},
        (count(*) FILTER (WHERE ${at} AND endpoint = 'assets.list'))::int AS ${name('list')},
        (coalesce(sum(credits) FILTER (WHERE ${at}), 0))::bigint AS ${name('credits')},
        (count(*) FILTER (WHERE ${at} AND (http_status = 0 OR http_status >= 400 OR error_code IS NOT NULL)))::int AS ${name('errors')},
        (count(*) FILTER (WHERE ${at} AND http_status = 429))::int AS ${name('rl')}`;
    });
    const res = await sql<Record<string, number | string>>`
      SELECT ${sql.join(cols)}
      FROM integration.api_call
      WHERE source_system = ${SOURCE_SYSTEM} AND at >= now() - interval '30 days'`.execute(trx);
    const row = res.rows[0] ?? {};
    const num = (key: string): number => Number(row[key] ?? 0);
    const windows: BudgetWindow[] = BUDGET_WINDOWS.map((w) => ({
      window: w,
      calls: num(`w${w}_calls`),
      listCalls: num(`w${w}_list`),
      bulkCalls: num(`w${w}_calls`) - num(`w${w}_list`),
      credits: num(`w${w}_credits`),
      errors: num(`w${w}_errors`),
      rateLimited: num(`w${w}_rl`),
    }));

    const latest = await sql<{ at: Date; endpoint: string; rate_limit: unknown }>`
      SELECT at, endpoint, rate_limit FROM integration.api_call
      WHERE source_system = ${SOURCE_SYSTEM} AND at >= now() - interval '30 days'
      ORDER BY at DESC LIMIT 1`.execute(trx);
    const share = await sql<{ value: unknown }>`
      SELECT value FROM core.setting WHERE key = 'budget.max_share'`.execute(trx);
    const shareValue = share.rows[0]?.value;
    const l = latest.rows[0];
    const rl =
      l && typeof l.rate_limit === 'object' && l.rate_limit !== null
        ? (l.rate_limit as Record<string, unknown>)
        : {};
    return {
      windows,
      configuredShare: finiteOrNull(shareValue),
      lastCallAt: l ? l.at.toISOString() : null,
      latestRateLimit: l
        ? {
            at: l.at.toISOString(),
            endpoint: clean(l.endpoint, 100),
            unit: typeof rl['unit'] === 'string' ? clean(rl['unit'], 50) : null,
            limit: finiteOrNull(rl['limit']),
            remaining: finiteOrNull(rl['remaining']),
            reset: finiteOrNull(rl['reset']),
          }
        : null,
    };
  }

  private async linkTodos(trx: Trx): Promise<IntegrationHealth['linkTodos']> {
    const res = await sql<{ entity_type: string; open: number }>`
      SELECT entity_type, count(*)::int AS open FROM integration.link_todo
      WHERE source_system = ${SOURCE_SYSTEM} AND status = 'open'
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
        WHERE r.source_system = ${SOURCE_SYSTEM} AND r.job = ${filters.job}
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
      items: page.map(toRun),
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
