import type {
  ApiCallRecord,
  BudgetStore,
  LearnedPageSize,
  PageSizeStore,
} from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { sql } from 'kysely';
import { z } from 'zod';

/**
 * `integration.api_call` as the budget tracker's memory (L3, ADR 0005). Every call is written; at
 * start the last 30 days are read back, so a restart (or a crash loop) never resets the 1 h, 24 h
 * and 30 d windows. The quota is organisation-wide, so the server's headers stay the truth.
 *
 * Column use: `endpoint` is the logical name (`assets.list`, `telemetry.bulk`); `rate_limit` holds the
 * X-RateLimit-* values as received plus `mode` and `page`; `credits` is the credits charged.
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
    if (record.mode === 'assets') this.listCalls += record.requests;
    else {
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
      const mode = rl.mode === 'fleet' || rl.mode === 'id' || rl.mode === 'assets' ? rl.mode : 'id';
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
