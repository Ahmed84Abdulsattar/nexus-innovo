import type { Database, DB } from '@nexus/db';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { shortTx } from '../db/tx.js';
import {
  ROLLUP_CURSOR,
  rollupStateSchema,
  type RollupLevel,
  type RollupState,
} from './rollup-state.js';
import { FIVE_MIN_MS, ROLLUP_TIME_ZONE } from './rollup-time.js';

export interface LateRun {
  id: number;
  buckets: string[];
}

/** What `bucketsToRepair` searches; times are epoch ms. */
export interface RepairSearch {
  since: number;
  missingFrom: number;
  floor: number;
  done: number;
  skip: string[];
  limit: number;
}

/**
 * All SQL of the rollup job. The rollup arithmetic itself is in the database functions
 * `telemetry.refresh_rollup_5m` and `telemetry.refresh_rollup_combine` (ADR 0007, SQL only); this class
 * only chooses windows and asset batches and reads/writes the job's own bookkeeping.
 */
export class RollupStore {
  constructor(private readonly db: Database) {}

  /**
   * Every read of the job runs in its own short transaction with its own limits, so a slow scan or a lock
   * wait fails the tick instead of holding a connection (docs/06 section 7).
   */
  private read<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL statement_timeout = '15s'`.execute(trx);
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
      return fn(trx);
    });
  }

  /** The saved progress, null when there is none, or 'invalid' when it cannot be read (the job starts again). */
  async loadState(): Promise<RollupState | null | 'invalid'> {
    const row = await this.read((trx) =>
      trx
        .selectFrom('integration.cursor')
        .select('value')
        .where('source_system', '=', ROLLUP_CURSOR.source_system)
        .where('job', '=', ROLLUP_CURSOR.job)
        .executeTakeFirst(),
    );
    if (!row) return null;
    const parsed = rollupStateSchema.safeParse(row.value);
    return parsed.success ? parsed.data : 'invalid';
  }

  saveState(state: RollupState, signal: AbortSignal | undefined): Promise<void> {
    const value = JSON.stringify(state);
    return shortTx(this.db, signal, async (trx) => {
      await trx
        .insertInto('integration.cursor')
        .values({ ...ROLLUP_CURSOR, value })
        .onConflict((oc) =>
          oc.columns(['source_system', 'job']).doUpdateSet({ value, updated_at: sql`now()` }),
        )
        .execute();
    });
  }

  /** The newest `live_poll` run id (a new state starts after it: older runs are covered by the normal path). */
  async newestPollRunId(): Promise<number> {
    const r = await this.read((trx) =>
      sql<{ id: string | null }>`
        SELECT max(id)::text AS id FROM integration.sync_run WHERE job = 'live_poll'`.execute(trx),
    );
    return Number(r.rows[0]?.id ?? 0);
  }

  /** Poll runs after `afterId` with the closed buckets they wrote late packets into (docs/07 section 5). */
  async lateRunsAfter(afterId: number, limit: number): Promise<LateRun[]> {
    const r = await this.read((trx) =>
      sql<{ id: string; late: unknown }>`
        SELECT id::text AS id, details->'lateBuckets' AS late
        FROM integration.sync_run
        WHERE job = 'live_poll' AND id > ${afterId}
        ORDER BY id
        LIMIT ${limit}`.execute(trx),
    );
    return r.rows.map((row) => ({
      id: Number(row.id),
      // The poll writes at most 100; a longer list is not trusted beyond that.
      buckets: Array.isArray(row.late)
        ? row.late.filter((b): b is string => typeof b === 'string').slice(0, 100)
        : [],
    }));
  }

  /**
   * Start of the oldest partition of a rollup table (epoch ms), or null when it has none. Anything before it
   * may have been dropped by retention (docs/06 section 6a, I6): it is never recomputed.
   */
  async partitionFloor(
    table: 'telemetry.rollup_5m' | 'telemetry.rollup_1h',
  ): Promise<number | null> {
    const r = await this.read((trx) =>
      sql<{ floor: Date | null }>`
        SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM 'FROM [(]''([^'']+)''[)]'))::timestamptz) AS floor
        FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
        WHERE i.inhparent = ${table}::regclass`.execute(trx),
    );
    const floor = r.rows[0]?.floor;
    return floor ? new Date(floor).getTime() : null;
  }

  /** The first packet at or after `from` and before `to` (epoch ms), or null: gaps are skipped in one query (`packet_ts_idx`). */
  async firstPacketIn(from: number, to: number): Promise<number | null> {
    const r = await this.read((trx) =>
      sql<{ t: Date | null }>`
        SELECT min(ts) AS t FROM telemetry.packet
        WHERE ts >= ${new Date(from).toISOString()}::timestamptz
          AND ts < ${new Date(to).toISOString()}::timestamptz`.execute(trx),
    );
    const t = r.rows[0]?.t;
    return t ? new Date(t).getTime() : null;
  }

  /**
   * Closed 5-minute buckets (epoch ms, oldest first, at most `limit`) whose rollup rows miss a packet (Q57). Only
   * buckets in [`floor`, `done`) and not in `skip` count. Two searches:
   *   1. Late packets received since `since`, of any age: the row is older than the packet, or there is none. They come
   *      from the partial index `packet_late_idx` (migration 0025, the same condition word for word), so the cost is
   *      the number of late packets, not of packets.
   *   2. Assets with packets but no row, in the buckets from `missingFrom` on. It starts from the rows each asset has
   *      and looks only for the packets of the buckets that are missing, so it never reads the packets of the window.
   * A packet with no numeric value never makes a row, so it does not count as missing one. Every rollup row is read by
   * its primary key, in a subquery the planner cannot turn into a join: as a join it read the whole table (2 minutes
   * at 20,000 assets, docs/06 section 7).
   */
  async bucketsToRepair(q: RepairSearch): Promise<number[]> {
    const r = await this.read((trx) => this.repairQuery(q).execute(trx));
    return r.rows.map((x) => new Date(x.bucket).getTime());
  }

  /** The search of `bucketsToRepair` (public so a test can read its plan). */
  repairQuery(q: RepairSearch): RawBuilder<{ bucket: Date }> {
    const at = (t: number) => sql`${new Date(t).toISOString()}::timestamptz`;
    const bucket = sql`date_bin('5 minutes', p.ts, timestamptz '2000-01-01 00:00:00+00')`;
    const hasNumber = sql`EXISTS (SELECT 1 FROM jsonb_each(p.values) e WHERE jsonb_typeof(e.value) = 'number')`;
    return sql<{ bucket: Date }>`
      SELECT b.bucket FROM (
        SELECT ${bucket} AS bucket
          FROM telemetry.packet p
         WHERE p.received_at - p.ts > interval '2 minutes' AND p.received_at >= ${at(q.since)}
           AND p.ts >= ${at(q.floor)} AND p.ts < ${at(q.done)}
           AND coalesce((SELECT p.received_at > r.refreshed_at FROM telemetry.rollup_5m r
                          WHERE r.asset_id = p.asset_id AND r.bucket = ${bucket}), ${hasNumber})
        UNION ALL
        SELECT m.bucket
          FROM core.asset a
         CROSS JOIN LATERAL (
                SELECT ARRAY(SELECT r.bucket FROM telemetry.rollup_5m r
                              WHERE r.asset_id = a.id AND r.bucket >= ${at(q.missingFrom)}
                                AND r.bucket < ${at(q.done)}) AS buckets OFFSET 0) has
         CROSS JOIN generate_series(${at(q.missingFrom)}, ${at(q.done - FIVE_MIN_MS)},
                                    interval '5 minutes') AS m(bucket)
         WHERE m.bucket <> ALL (has.buckets)
           AND (SELECT true FROM telemetry.packet p
                 WHERE p.asset_id = a.id AND p.ts >= ${at(q.missingFrom)} AND p.ts < ${at(q.done)}
                   AND p.ts >= m.bucket AND p.ts < m.bucket + interval '5 minutes' AND ${hasNumber}
                 LIMIT 1)
      ) b
      WHERE b.bucket <> ALL (${q.skip}::timestamptz[])
      GROUP BY b.bucket ORDER BY b.bucket LIMIT ${q.limit}`;
  }

  /** The oldest packet at or after `from` (a first run starts there), or null. */
  firstPacketTime(from: number): Promise<number | null> {
    return this.firstPacketIn(from, from + 3_650 * 86_400_000);
  }

  /**
   * Up to `limit` asset ids after `after`, in id order. 5 minutes: the assets that have packets in the window
   * (`packet_ts_idx`). 1 hour and 1 day: every asset in `core.asset` (retired ones too: their history is
   * combined as well), paged by primary key, so the rollup tables are never scanned by `bucket` alone
   * (they have no index on it; the function reads them through their primary key).
   */
  async assetBatch(
    level: RollupLevel,
    from: number,
    to: number,
    after: string | null,
    limit: number,
  ): Promise<string[]> {
    const r = await this.read((trx) =>
      level === '5m'
        ? sql<{ asset_id: string }>`
            SELECT DISTINCT asset_id FROM telemetry.packet
            WHERE ts >= ${new Date(from).toISOString()}::timestamptz
              AND ts < ${new Date(to).toISOString()}::timestamptz
              AND (${after}::uuid IS NULL OR asset_id > ${after}::uuid)
            ORDER BY asset_id
            LIMIT ${limit}`.execute(trx)
        : sql<{ asset_id: string }>`
            SELECT id AS asset_id FROM core.asset
            WHERE (${after}::uuid IS NULL OR id > ${after}::uuid)
            ORDER BY id
            LIMIT ${limit}`.execute(trx),
    );
    return r.rows.map((x) => x.asset_id);
  }

  /** One batch: the database function for the level, in one short transaction. Returns the rows written. */
  refresh(
    level: RollupLevel,
    from: number,
    to: number,
    assets: string[],
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const f = new Date(from).toISOString();
    const t = new Date(to).toISOString();
    return shortTx(this.db, signal, async (trx: Transaction<DB>) => {
      const q =
        level === '5m'
          ? sql<{
              n: number;
            }>`SELECT telemetry.refresh_rollup_5m(${f}::timestamptz, ${t}::timestamptz, ${assets}::uuid[]) AS n`
          : level === '1h'
            ? sql<{
                n: number;
              }>`SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m'::regclass, 'telemetry.rollup_1h'::regclass, '1 hour'::interval, ${f}::timestamptz, ${t}::timestamptz, 'UTC', ${assets}::uuid[]) AS n`
            : sql<{
                n: number;
              }>`SELECT telemetry.refresh_rollup_combine('telemetry.rollup_1h'::regclass, 'telemetry.rollup_1d'::regclass, '1 day'::interval, ${f}::timestamptz, ${t}::timestamptz, ${ROLLUP_TIME_ZONE}, ${assets}::uuid[]) AS n`;
      const r = await q.execute(trx);
      return Number(r.rows[0]?.n ?? 0);
    });
  }
}
