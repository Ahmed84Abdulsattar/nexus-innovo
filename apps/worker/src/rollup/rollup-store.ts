import type { Database, DB } from '@nexus/db';
import { sql, type Transaction } from 'kysely';
import { shortTx } from '../db/tx.js';
import {
  ROLLUP_CURSOR,
  rollupStateSchema,
  type RollupLevel,
  type RollupState,
} from './rollup-state.js';
import { ROLLUP_TIME_ZONE } from './rollup-time.js';

/** Where each level reads from and writes to (docs/06 section 4). */
const SOURCE = {
  '5m': { table: 'telemetry.packet', time: 'ts' },
  '1h': { table: 'telemetry.rollup_5m', time: 'bucket' },
  '1d': { table: 'telemetry.rollup_1h', time: 'bucket' },
} as const satisfies Record<RollupLevel, { table: string; time: string }>;

export interface LateRun {
  id: number;
  buckets: string[];
}

/**
 * All SQL of the rollup job. The rollup arithmetic itself is in the database functions
 * `telemetry.refresh_rollup_5m` and `telemetry.refresh_rollup_combine` (ADR 0007, SQL only); this class
 * only chooses windows and asset batches and reads/writes the job's own bookkeeping.
 */
export class RollupStore {
  constructor(private readonly db: Database) {}

  async loadState(): Promise<RollupState | null> {
    const row = await this.db
      .selectFrom('integration.cursor')
      .select('value')
      .where('source_system', '=', ROLLUP_CURSOR.source_system)
      .where('job', '=', ROLLUP_CURSOR.job)
      .executeTakeFirst();
    if (!row) return null;
    return rollupStateSchema.parse(row.value);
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
    const r = await sql<{ id: string | null }>`
      SELECT max(id)::text AS id FROM integration.sync_run WHERE job = 'live_poll'`.execute(
      this.db,
    );
    return Number(r.rows[0]?.id ?? 0);
  }

  /** Poll runs after `afterId` with the closed buckets they wrote late packets into (docs/07 section 5). */
  async lateRunsAfter(afterId: number, limit: number): Promise<LateRun[]> {
    const r = await sql<{ id: string; late: unknown }>`
      SELECT id::text AS id, details->'lateBuckets' AS late
      FROM integration.sync_run
      WHERE job = 'live_poll' AND id > ${afterId}
      ORDER BY id
      LIMIT ${limit}`.execute(this.db);
    return r.rows.map((row) => ({
      id: Number(row.id),
      buckets: Array.isArray(row.late)
        ? row.late.filter((b): b is string => typeof b === 'string')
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
    const r = await sql<{ floor: Date | null }>`
      SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM 'FROM [(]''([^'']+)''[)]'))::timestamptz) AS floor
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent = ${table}::regclass`.execute(this.db);
    const floor = r.rows[0]?.floor;
    return floor ? new Date(floor).getTime() : null;
  }

  /** The first source timestamp at or after `from` and before `to` (epoch ms), or null: gaps are skipped in one query. */
  async firstSourceTime(level: RollupLevel, from: number, to: number): Promise<number | null> {
    const s = SOURCE[level];
    const r = await sql<{ t: Date | null }>`
      SELECT min(${sql.ref(s.time)}) AS t FROM ${sql.table(s.table)}
      WHERE ${sql.ref(s.time)} >= ${new Date(from).toISOString()}::timestamptz
        AND ${sql.ref(s.time)} < ${new Date(to).toISOString()}::timestamptz`.execute(this.db);
    const t = r.rows[0]?.t;
    return t ? new Date(t).getTime() : null;
  }

  /** The oldest packet at or after `from` (a first run starts there), or null. */
  firstPacketTime(from: number): Promise<number | null> {
    return this.firstSourceTime('5m', from, from + 3_650 * 86_400_000);
  }

  /** Up to `limit` asset ids that have source rows in the window, after `after`, in id order. */
  async assetBatch(
    level: RollupLevel,
    from: number,
    to: number,
    after: string | null,
    limit: number,
  ): Promise<string[]> {
    const s = SOURCE[level];
    const r = await sql<{ asset_id: string }>`
      SELECT DISTINCT asset_id FROM ${sql.table(s.table)}
      WHERE ${sql.ref(s.time)} >= ${new Date(from).toISOString()}::timestamptz
        AND ${sql.ref(s.time)} < ${new Date(to).toISOString()}::timestamptz
        AND (${after}::uuid IS NULL OR asset_id > ${after}::uuid)
      ORDER BY asset_id
      LIMIT ${limit}`.execute(this.db);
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
