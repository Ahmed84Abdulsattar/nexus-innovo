import type {
  ApiCallRecord,
  BudgetStore,
  CallGroup,
  LearnedPageSize,
  PageSizeStore,
  UsageBucket,
} from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { sql } from 'kysely';
import { z } from 'zod';

/** The request groups of the budget tracker, as stored in `rate_limit.mode` (both bulk modes are `bulk`). */
const GROUPS: readonly CallGroup[] = ['bulk', 'assets', 'sites', 'events'];
const MODES = ['fleet', 'id', 'assets', 'sites', 'events'] as const;
type Mode = (typeof MODES)[number];

/** The group of a stored call: from `rate_limit.mode` (the client wrote it), else the old endpoint rule. */
function groupOf(mode: unknown, endpoint: string): CallGroup {
  if (mode === 'assets' || mode === 'sites' || mode === 'events') return mode;
  if (mode === 'fleet' || mode === 'id') return 'bulk';
  return endpoint === 'assets.list' ? 'assets' : 'bulk';
}

/**
 * `integration.api_call` as the budget tracker's memory (L3, ADR 0005). Every call is written; at
 * start the last 30 days are read back, so a restart (or a crash loop) never resets the 1 h and 24 h
 * windows or the optional monthly allowance. The bulk credit quota is organisation-wide and the request limits
 * are per API key and organisation, so the server's headers stay the truth.
 *
 * Column use: `endpoint` is the logical name (`assets.list`, `telemetry.bulk`); `rate_limit` holds the
 * X-RateLimit-* values as received plus `mode` and `page`; `credits` is the credits charged. The request group of
 * a row (bulk, assets, sites, events) comes from `rate_limit.mode`, so a 429 pause and the usage are restored per
 * group (a 429 on one endpoint never pauses the others).
 */
export class ApiCallLog implements BudgetStore {
  private bulkCalls = 0;
  private bulkCredits = 0;
  private listCalls = 0;

  constructor(
    private readonly db: Database,
    private readonly sourceSystem = 'datoms',
  ) {}

  /**
   * Calls and credits counted since the last `drain`, for the poll's `sync_run` row. The counters
   * move synchronously with every call (before the database write), so they are exact per tick.
   */
  drain(): { bulkCalls: number; bulkCredits: number; listCalls: number } {
    const out = {
      bulkCalls: this.bulkCalls,
      bulkCredits: this.bulkCredits,
      listCalls: this.listCalls,
    };
    this.bulkCalls = 0;
    this.bulkCredits = 0;
    this.listCalls = 0;
    return out;
  }

  async append(record: ApiCallRecord): Promise<void> {
    const group = groupOf(record.mode, record.endpoint);
    if (group === 'assets') this.listCalls += record.requests;
    else if (group === 'bulk') {
      this.bulkCalls += record.requests;
      this.bulkCredits += record.credits;
    }
    const rateLimit = {
      ...(record.unit !== undefined ? { unit: record.unit } : {}),
      ...(record.limit !== undefined ? { limit: record.limit } : {}),
      ...(record.remaining !== undefined ? { remaining: record.remaining } : {}),
      ...(record.reset !== undefined ? { reset: record.reset } : {}),
      mode: record.mode,
      ...(record.page !== undefined ? { page: record.page } : {}),
      ...(record.retryAfterMs !== undefined ? { retryAfterMs: record.retryAfterMs } : {}),
    };
    await this.db
      .insertInto('integration.api_call')
      .values({
        at: new Date(record.at),
        source_system: this.sourceSystem,
        endpoint: record.endpoint,
        http_status: record.status,
        duration_ms: Math.round(record.durationMs),
        credits: record.credits,
        rate_limit: JSON.stringify(rateLimit),
        correlation_id: record.correlationId,
      })
      .execute();
  }

  /**
   * Usage per minute and group, summed in SQL (M5): at most 2 x 43,200 rows for 30 days, however many calls
   * there were. `credits` is what was charged (or estimated for a timeout).
   */
  async loadBuckets(sinceMs: number): Promise<UsageBucket[]> {
    const res = await sql<{ m: Date; g: string; n: number; credits: string }>`
      SELECT date_trunc('minute', at) AS m,
             CASE WHEN rate_limit->>'mode' IN ('assets', 'sites', 'events') THEN rate_limit->>'mode'
                  WHEN rate_limit->>'mode' IN ('fleet', 'id') THEN 'bulk'
                  WHEN endpoint = 'assets.list' THEN 'assets'
                  ELSE 'bulk' END AS g,
             count(*)::int AS n,
             coalesce(sum(credits), 0)::bigint AS credits
      FROM integration.api_call
      WHERE source_system = ${this.sourceSystem} AND at >= ${new Date(sinceMs)}
      GROUP BY 1, 2
      ORDER BY 1, 2`.execute(this.db);
    return res.rows.map((r) => ({
      minuteMs: r.m.getTime(),
      group: GROUPS.find((g) => g === r.g) ?? 'bulk',
      requests: r.n,
      credits: Number(r.credits),
    }));
  }

  /**
   * The latest still-running pause of each group, from the 429s and the 503s with Retry-After (a Retry-After longer
   * than one tick must survive a restart). Only the group of the endpoint that answered is paused.
   */
  async loadBlocks(): Promise<Partial<Record<CallGroup, number>>> {
    const res = await sql<{ mode: string | null; endpoint: string; until: Date | null }>`
      SELECT rate_limit->>'mode' AS mode, endpoint,
             max(at + ((rate_limit->>'retryAfterMs')::bigint * interval '1 millisecond')) AS until
      FROM integration.api_call
      WHERE source_system = ${this.sourceSystem} AND http_status IN (429, 503)
        AND at >= now() - interval '1 day' AND rate_limit ? 'retryAfterMs'
      GROUP BY 1, 2`.execute(this.db);
    const out: Partial<Record<CallGroup, number>> = {};
    const now = Date.now();
    for (const r of res.rows) {
      const until = r.until?.getTime();
      if (until === undefined || until <= now) continue;
      const g = groupOf(r.mode, r.endpoint);
      out[g] = Math.max(out[g] ?? 0, until);
    }
    return out;
  }

  async loadSince(sinceMs: number): Promise<ApiCallRecord[]> {
    const rows = await this.db
      .selectFrom('integration.api_call')
      .select([
        'at',
        'endpoint',
        'http_status',
        'duration_ms',
        'credits',
        'rate_limit',
        'correlation_id',
      ])
      .where('source_system', '=', this.sourceSystem)
      .where('at', '>=', new Date(sinceMs))
      .execute();
    return rows.map((r) => {
      const rl = (r.rate_limit ?? {}) as { mode?: unknown };
      const mode: Mode = MODES.find((m) => m === rl.mode) ?? 'id';
      return {
        at: r.at.getTime(),
        endpoint: r.endpoint,
        mode,
        status: r.http_status ?? 0,
        durationMs: r.duration_ms ?? 0,
        credits: r.credits ?? 0,
        requests: 1,
        correlationId: r.correlation_id ?? '',
      };
    });
  }
}

const pageSizeSchema = z.object({
  pageLimit: z.number().int().min(1).max(500),
  learnedAt: z.number().int().min(0),
});

/**
 * The learned bulk page size, in `integration.cursor` (`job = 'live_poll'`, `value.pageLimit`).
 * Written only when it changes (a 422, or the daily retry of 500), never every poll.
 */
export class CursorPageSizeStore implements PageSizeStore {
  constructor(
    private readonly db: Database,
    private readonly sourceSystem = 'datoms',
  ) {}

  async get(): Promise<LearnedPageSize | undefined> {
    const row = await this.db
      .selectFrom('integration.cursor')
      .select('value')
      .where('source_system', '=', this.sourceSystem)
      .where('job', '=', 'live_poll')
      .executeTakeFirst();
    const parsed = pageSizeSchema.safeParse(row?.value);
    return parsed.success
      ? { limit: parsed.data.pageLimit, learnedAt: parsed.data.learnedAt }
      : undefined;
  }

  async set(value: LearnedPageSize): Promise<void> {
    const json = JSON.stringify({ pageLimit: value.limit, learnedAt: value.learnedAt });
    await sql`
      INSERT INTO integration.cursor (source_system, job, value)
      VALUES (${this.sourceSystem}, 'live_poll', ${json}::jsonb)
      ON CONFLICT (source_system, job) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `.execute(this.db);
  }
}
