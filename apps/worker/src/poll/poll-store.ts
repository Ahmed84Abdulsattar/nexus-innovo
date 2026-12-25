import type { SourceReading } from '@nexus/connectors-core';
import type { Database } from '@nexus/db';
import { sql } from 'kysely';
import { shortTx } from '../db/tx.js';
import {
  TOUCH_INTERVAL_MS,
  dataTypeOf,
  parameterKey,
  type ParameterDataType,
} from './poll-rules.js';

/**
 * New (asset, parameter) pairs written per poll tick. Only the very first poll of a large fleet has
 * many (5,000 assets x about 55 keys = 275,000 rows, about 25 to 40 s of foreign-key checks); the
 * rest are discovered on the next ticks, so the first poll's packets and latest values are never
 * held back by them. A steady poll has none.
 */
export const MAX_NEW_PAIRS_PER_TICK = 50_000;
/**
 * Dictionary growth limits (M6): `telemetry.parameter` is keyed by what DATOMS sends, so a broken or
 * hostile response must not be able to grow it without bound. Above a limit the key is skipped (its
 * value is still in the packet) and the poll raises a `parameter_flood` warning.
 */
export const MAX_NEW_PARAMETERS_PER_TICK = 2_000;
export const MAX_PARAMETERS_PER_SOURCE_TYPE = 2_000;

/** Rows per statement for the daily refresh (the write path itself is one statement per 500-row page). */
const TOUCH_BATCH = 5_000;

export interface KnownAsset {
  id: string;
  externalId: string;
  sourceTypeName: string | null;
  /** The DATOMS category id (written by the asset-state job); null until it is known. */
  sourceTypeId: string | null;
  assetTypeId: string | null;
}

export interface LoadedAssets {
  active: Map<string, KnownAsset>;
  /** External ids of retired assets: skipped, and never a reason for an early catalogue sync. */
  retired: Set<string>;
}

export interface Accepted {
  asset: KnownAsset;
  reading: SourceReading;
}

/**
 * One asset of a page after `dedupeAccepted`: `reading` is the newest reading WITH values when the page has one (else
 * the newest one), and `lastSeen` the newest reading time of any kind (Q93).
 */
export interface Deduped extends Accepted {
  lastSeen: Date;
}

export interface PartitionRange {
  fromMs: number;
  toMs: number;
}

export interface BatchResult {
  packets: number;
  latest: number;
  historySkipped: number;
  /** Written readings with no values (empty or all-null, Q86, Q92): "last seen" only, no history row; the last real values stay (Q93). */
  emptySkipped: number;
  newParameters: number;
  newAssetParameters: number;
  /** Distinct keys not added to the dictionary because a growth limit was reached. */
  parameterFlood: number;
}

interface ParamRow {
  id: number;
  dataType: ParameterDataType;
}

/**
 * The database side of the live poll (docs/06 section 4). Rules it keeps:
 * - one short transaction per page of at most 500 readings, a handful of multi-row statements;
 * - `telemetry.packet`: INSERT ... ON CONFLICT DO NOTHING; never for a reading with no values (Q86);
 * - `telemetry.latest_packet`: upsert only when `ts` is newer. A reading with values REPLACES `values` (never merged)
 *   and sets `ts` and `values_ts`; a reading with no values moves only `ts`, so the last real values stay (Q93);
 * - `telemetry.parameter`: insert new (source type, key) pairs; `data_type` from the first value;
 * - `telemetry.asset_parameter`: insert new pairs only. The known pairs live in memory, so a poll
 *   does no bookkeeping UPDATE; `last_seen_at` of both tables is refreshed once a day, and at once for a pair whose
 *   stored time is a day behind (so a worker that restarts often still refreshes it). A pair's `first_seen_at`
 *   and `last_seen_at` are reading times, not the time of the write: an asset may have moved in between (Q70). Only a
 *   reading older than the stored `first_seen_at` moves it (earlier);
 * - runs as `nexus_worker` (INSERT/UPDATE on telemetry.*).
 * Caches are updated only AFTER the transaction commits.
 */
export class PollStore {
  private loaded = false;
  private readonly params = new Map<string, ParamRow>();
  /** Known `asset|parameter` pairs with their stored `first_seen_at` and `last_seen_at` (epoch ms). */
  private readonly pairs = new Map<string, { first: number; last: number }>();
  /** Parameter ids whose data type was already decided in this process (set once, ADR 0011). */
  private readonly decided = new Set<number>();
  /** Pairs seen since the last daily refresh, with the newest reading time (epoch ms). */
  private readonly touchPairs = new Map<string, number>();
  /** The pairs of `touchPairs` whose stored `last_seen_at` is a day behind: refreshed without waiting for the day. */
  private readonly overduePairs = new Set<string>();
  private lastTouchAt: number;
  private pairBudget = MAX_NEW_PAIRS_PER_TICK;
  private parameterBudget = MAX_NEW_PARAMETERS_PER_TICK;
  private readonly typeKeyCount = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly sourceSystem: string,
    now: () => number = Date.now,
  ) {
    this.lastTouchAt = now();
  }

  /** Called at the start of every poll tick. */
  beginTick(): void {
    this.pairBudget = MAX_NEW_PAIRS_PER_TICK;
    this.parameterBudget = MAX_NEW_PARAMETERS_PER_TICK;
  }

  async loadAssets(): Promise<LoadedAssets> {
    const rows = await this.db
      .selectFrom('core.asset')
      .select([
        'id',
        'external_id',
        'source_type_name',
        'source_type_id',
        'asset_type_id',
        'retired_at',
      ])
      .where('source_system', '=', this.sourceSystem)
      .execute();
    const active = new Map<string, KnownAsset>();
    const retired = new Set<string>();
    for (const r of rows) {
      if (r.retired_at !== null) retired.add(r.external_id);
      else {
        active.set(r.external_id, {
          id: r.id,
          externalId: r.external_id,
          sourceTypeName: r.source_type_name,
          sourceTypeId: r.source_type_id,
          assetTypeId: r.asset_type_id,
        });
      }
    }
    return { active, retired };
  }

  /** `latest_packet.ts` per asset (epoch ms), for the "newer than stored" rule. */
  async loadLatestTimes(): Promise<Map<string, number>> {
    const rows = await this.db
      .selectFrom('telemetry.latest_packet')
      .select(['asset_id', 'ts'])
      .execute();
    return new Map(rows.map((r) => [r.asset_id, r.ts.getTime()]));
  }

  /**
   * The time range the `telemetry.packet` partitions cover. A packet outside it (a frozen asset's
   * first packet from weeks ago) cannot be stored as history: its latest value is still written.
   */
  async loadPartitionRange(): Promise<PartitionRange | undefined> {
    const res = await sql<{ lo: string | null; hi: string | null }>`
      SELECT min(lo) AS lo, max(hi) AS hi FROM (
        SELECT extract(epoch FROM ((regexp_match(b, 'FROM \\(''([^'']+)''\\)'))[1])::timestamptz) AS lo,
               extract(epoch FROM ((regexp_match(b, 'TO \\(''([^'']+)''\\)'))[1])::timestamptz) AS hi
        FROM (
          SELECT pg_get_expr(c.relpartbound, c.oid) AS b
          FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
          WHERE i.inhparent = 'telemetry.packet'::regclass
        ) x
      ) y`.execute(this.db);
    const row = res.rows[0];
    if (!row || row.lo === null || row.hi === null) return undefined;
    return { fromMs: Number(row.lo) * 1000, toMs: Number(row.hi) * 1000 };
  }

  /** Loads the parameter dictionary and the known pairs once per process. */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const params = await this.db
      .selectFrom('telemetry.parameter')
      .select(['id', 'source_type_name', 'key', 'data_type'])
      .where('source_system', '=', this.sourceSystem)
      .execute();
    for (const p of params) {
      this.params.set(parameterKey(p.source_type_name, p.key), {
        id: p.id,
        dataType: p.data_type as ParameterDataType,
      });
      const tk = p.source_type_name ?? '';
      this.typeKeyCount.set(tk, (this.typeKeyCount.get(tk) ?? 0) + 1);
    }
    const pairs = await this.db
      .selectFrom('telemetry.asset_parameter')
      .select(['asset_id', 'parameter_id', 'first_seen_at', 'last_seen_at'])
      .execute();
    for (const p of pairs) {
      this.pairs.set(`${p.asset_id}|${p.parameter_id}`, {
        first: p.first_seen_at.getTime(),
        last: p.last_seen_at.getTime(),
      });
    }
    this.loaded = true;
  }

  /** Writes one page of accepted readings. */
  async writeBatch(
    input: Accepted[],
    range: PartitionRange | undefined,
    signal?: AbortSignal,
  ): Promise<BatchResult> {
    // One row per asset (a duplicate id in one page would fail the upsert, M1): its newest real reading and the
    // newest reading time of any kind (Q93).
    const accepted = dedupeAccepted(input);
    if (accepted.length === 0) {
      return {
        packets: 0,
        latest: 0,
        historySkipped: 0,
        emptySkipped: 0,
        newParameters: 0,
        newAssetParameters: 0,
        parameterFlood: 0,
      };
    }
    await this.ensureLoaded();

    // 1. Which dictionary rows are missing, and which known ones get their type from this page.
    const missing = new Map<string, { t: string | null; k: string; dt: ParameterDataType }>();
    const retype = new Map<number, ParameterDataType>();
    const flooded = new Set<string>();
    const addedPerType = new Map<string, number>();
    const firstType = new Map<string, ParameterDataType>();
    for (const { asset, reading } of accepted) {
      for (const key of reading.seenKeys) {
        const pk = parameterKey(asset.sourceTypeName, key);
        const dt = dataTypeOf(Object.hasOwn(reading.values, key) ? reading.values[key] : undefined);
        if (dt !== undefined && !firstType.has(pk)) firstType.set(pk, dt);
      }
    }
    for (const { asset, reading } of accepted) {
      for (const key of reading.seenKeys) {
        const pk = parameterKey(asset.sourceTypeName, key);
        const known = this.params.get(pk);
        if (!known) {
          if (flooded.has(pk)) continue;
          if (!missing.has(pk)) {
            // Growth limits (M6): per tick and per source type. The key is skipped, never half-added.
            const tk = asset.sourceTypeName ?? '';
            const perType = (this.typeKeyCount.get(tk) ?? 0) + (addedPerType.get(tk) ?? 0);
            if (missing.size >= this.parameterBudget || perType >= MAX_PARAMETERS_PER_SOURCE_TYPE) {
              flooded.add(pk);
              continue;
            }
            addedPerType.set(tk, (addedPerType.get(tk) ?? 0) + 1);
            // A key seen only as null so far keeps the column default; the first value sets it later.
            missing.set(pk, {
              t: asset.sourceTypeName,
              k: key,
              dt: firstType.get(pk) ?? 'number',
            });
          }
        } else if (!this.decided.has(known.id)) {
          const dt = firstType.get(pk);
          if (dt !== undefined && dt !== known.dataType) retype.set(known.id, dt);
        }
      }
    }

    const result = await shortTx(this.db, signal, async (trx) => {
      const newParams = new Map<string, ParamRow>();
      let inserted = 0;
      if (missing.size > 0) {
        const payload = JSON.stringify([...missing.values()]);
        const ins = await sql<{ id: number }>`
          INSERT INTO telemetry.parameter (source_system, source_type_name, key, data_type)
          SELECT ${this.sourceSystem}, x.t, x.k, x.dt
          FROM jsonb_to_recordset(${payload}::jsonb) AS x(t text, k text, dt text)
          ON CONFLICT ON CONSTRAINT parameter_source_type_key_uq DO NOTHING
          RETURNING id`.execute(trx);
        inserted = ins.rows.length;
        // Read back every missing pair (also rows another process inserted first).
        const back = await sql<{
          id: number;
          source_type_name: string | null;
          key: string;
          data_type: string;
        }>`
          SELECT p.id, p.source_type_name, p.key, p.data_type
          FROM telemetry.parameter p
          JOIN jsonb_to_recordset(${payload}::jsonb) AS x(t text, k text, dt text)
            ON p.source_type_name IS NOT DISTINCT FROM x.t AND p.key = x.k
          WHERE p.source_system = ${this.sourceSystem}`.execute(trx);
        for (const r of back.rows) {
          newParams.set(parameterKey(r.source_type_name, r.key), {
            id: r.id,
            dataType: r.data_type as ParameterDataType,
          });
        }
      }
      if (retype.size > 0) {
        const payload = JSON.stringify([...retype].map(([id, dt]) => ({ id, dt })));
        await sql`
          UPDATE telemetry.parameter p SET data_type = x.dt
          FROM jsonb_to_recordset(${payload}::jsonb) AS x(id int, dt text)
          WHERE p.id = x.id`.execute(trx);
      }
      const idOf = (assetType: string | null, key: string): number | undefined => {
        const pk = parameterKey(assetType, key);
        return (this.params.get(pk) ?? newParams.get(pk))?.id;
      };

      // 2. New (asset, parameter) pairs, and known ones a late reading shows to be older than stored.
      const newPairs: { a: string; p: number; ts: string }[] = [];
      const pairKeys: string[] = [];
      for (const { asset, reading } of accepted) {
        for (const key of reading.seenKeys) {
          const pid = idOf(asset.sourceTypeName, key);
          if (pid === undefined) continue;
          const pairKey = `${asset.id}|${pid}`;
          if (reading.ts.getTime() < (this.pairs.get(pairKey)?.first ?? Infinity)) {
            newPairs.push({ a: asset.id, p: pid, ts: reading.ts.toISOString() });
            pairKeys.push(pairKey);
          }
        }
      }
      // Cold start only: at most `pairBudget` new pairs per tick; the rest follow on later ticks.
      if (newPairs.length > this.pairBudget) {
        newPairs.length = this.pairBudget;
        pairKeys.length = this.pairBudget;
      }
      let newAssetParameters = 0;
      if (newPairs.length > 0) {
        // `xmax = 0`: the row was inserted, not updated.
        const r = await sql<{ inserted: boolean }>`
          INSERT INTO telemetry.asset_parameter AS ap (asset_id, parameter_id, first_seen_at, last_seen_at)
          SELECT DISTINCT x.a, x.p, x.ts, x.ts
          FROM jsonb_to_recordset(${JSON.stringify(newPairs)}::jsonb) AS x(a uuid, p int, ts timestamptz)
          ON CONFLICT (asset_id, parameter_id) DO UPDATE SET first_seen_at = EXCLUDED.first_seen_at
            WHERE EXCLUDED.first_seen_at < ap.first_seen_at
          RETURNING (xmax = 0) AS inserted`.execute(trx);
        newAssetParameters = r.rows.filter((x) => x.inserted).length;
      }

      // 3. History rows (only where a partition exists) and latest values.
      // `ts` = last seen; `vts` = the time of the values, null for a reading with no values (Q86, Q92).
      const rows = accepted.map(({ asset, reading, lastSeen }) => {
        const empty = isEmptyValues(reading.values);
        return {
          a: asset.id,
          ts: lastSeen.toISOString(),
          v: empty ? {} : reading.values,
          vts: empty ? null : reading.ts.toISOString(),
        };
      });
      // A reading with no values writes no history row: there is nothing to chart or export.
      const withValues = rows.flatMap((r) =>
        r.vts === null ? [] : [{ a: r.a, ts: r.vts, v: r.v }],
      );
      const inRange = range
        ? withValues.filter((r) => {
            const t = Date.parse(r.ts);
            return t >= range.fromMs && t < range.toMs;
          })
        : [];
      let packets = 0;
      if (inRange.length > 0) {
        const r = await sql<{ x: number }>`
          INSERT INTO telemetry.packet (asset_id, ts, values)
          SELECT x.a, x.ts, x.v
          FROM jsonb_to_recordset(${JSON.stringify(inRange)}::jsonb) AS x(a uuid, ts timestamptz, v jsonb)
          ON CONFLICT DO NOTHING
          RETURNING 1 AS x`.execute(trx);
        packets = r.rows.length;
      }
      // Latest values, only for readings newer than the stored `ts` (Q93, Ahmed 2026-12-07):
      // - `ts` ("last seen", drives freshness) and `received_at` move to the newest reading of any kind;
      // - a reading WITH values that is newer than the stored `ts` replaces `values` as it is (never merged with the
      //   old keys) and sets `values_ts`; otherwise the last real values stay, with their own time. A first reading
      //   with no values stores {} and a NULL `values_ts` ("no values yet"). In SET, `lp` is the stored row.
      const latest = await sql<{ x: number }>`
        INSERT INTO telemetry.latest_packet AS lp (asset_id, ts, values, values_ts)
        SELECT x.a, x.ts, x.v, x.vts
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(a uuid, ts timestamptz, v jsonb, vts timestamptz)
        ON CONFLICT (asset_id) DO UPDATE
          SET ts = EXCLUDED.ts,
              values = CASE WHEN EXCLUDED.values_ts > lp.ts THEN EXCLUDED.values ELSE lp.values END,
              values_ts = CASE WHEN EXCLUDED.values_ts > lp.ts THEN EXCLUDED.values_ts ELSE lp.values_ts END,
              received_at = now()
          WHERE EXCLUDED.ts > lp.ts
        RETURNING 1 AS x`.execute(trx);
      return {
        newParams,
        newPairs,
        pairKeys,
        packets,
        latest: latest.rows.length,
        inserted,
        newAssetParameters,
        historySkipped: withValues.length - inRange.length,
        emptySkipped: rows.length - withValues.length,
      };
    });

    // Committed: now the caches.
    this.parameterBudget -= missing.size;
    for (const [tk, n] of addedPerType)
      this.typeKeyCount.set(tk, (this.typeKeyCount.get(tk) ?? 0) + n);
    for (const [pk, row] of result.newParams) {
      this.params.set(pk, row);
      // Decided only when a value was seen: a key seen only as null keeps its default until then.
      if (firstType.has(pk)) this.decided.add(row.id);
    }
    for (const [id, dt] of retype) {
      this.decided.add(id);
      for (const row of this.params.values()) if (row.id === id) row.dataType = dt;
    }
    result.pairKeys.forEach((k, i) => {
      const first = Date.parse(result.newPairs[i]!.ts);
      this.pairs.set(k, { first, last: Math.max(first, this.pairs.get(k)?.last ?? first) });
    });
    this.pairBudget -= result.pairKeys.length;
    for (const { asset, reading } of accepted) {
      for (const key of reading.seenKeys) {
        const row = this.params.get(parameterKey(asset.sourceTypeName, key));
        if (row) {
          const pairKey = `${asset.id}|${row.id}`;
          const ts = reading.ts.getTime();
          this.touchPairs.set(pairKey, Math.max(this.touchPairs.get(pairKey) ?? -Infinity, ts));
          const stored = this.pairs.get(pairKey);
          if (stored && ts - stored.last >= TOUCH_INTERVAL_MS) this.overduePairs.add(pairKey);
          // A known row whose type needed no change is decided by its first value too.
          if (firstType.has(parameterKey(asset.sourceTypeName, key))) this.decided.add(row.id);
        }
      }
    }
    return {
      packets: result.packets,
      latest: result.latest,
      historySkipped: result.historySkipped,
      emptySkipped: result.emptySkipped,
      newParameters: result.inserted,
      newAssetParameters: result.newAssetParameters,
      parameterFlood: flooded.size,
    };
  }

  /**
   * The only UPDATE the poll ever makes on dictionary tables: `last_seen_at` (docs/06 section 4). Once a day for every
   * pair seen since the last time; on the other ticks only for the overdue pairs, so each pair is written at most daily.
   * Returns the number of rows refreshed.
   */
  async touchDaily(nowMs: number, signal?: AbortSignal): Promise<number> {
    const daily = nowMs - this.lastTouchAt >= TOUCH_INTERVAL_MS;
    const due = [...(daily ? this.touchPairs.keys() : this.overduePairs)];
    signal?.throwIfAborted();
    if (daily) this.lastTouchAt = nowMs;
    this.overduePairs.clear(); // after a failure the next reading marks them again
    const pairs = due.map((key) => {
      const [a, id] = key.split('|');
      return { key, a: a!, p: Number(id), ms: this.touchPairs.get(key)! };
    });
    let n = 0;
    const ids = [...new Set(pairs.map((x) => x.p))];
    for (let i = 0; i < ids.length; i += TOUCH_BATCH) {
      const part = ids.slice(i, i + TOUCH_BATCH);
      const r =
        await sql`UPDATE telemetry.parameter SET last_seen_at = now() WHERE id = ANY(${part}::int[])`.execute(
          this.db,
        );
      n += Number(r.numAffectedRows ?? 0);
    }
    for (let i = 0; i < pairs.length; i += TOUCH_BATCH) {
      const part = pairs.slice(i, i + TOUCH_BATCH);
      const payload = JSON.stringify(
        part.map(({ a, p, ms }) => ({ a, p, ts: new Date(ms).toISOString() })),
      );
      const r = await shortTx(this.db, signal, (trx) =>
        sql`
        UPDATE telemetry.asset_parameter ap SET last_seen_at = x.ts
        FROM jsonb_to_recordset(${payload}::jsonb) AS x(a uuid, p int, ts timestamptz)
        WHERE ap.asset_id = x.a AND ap.parameter_id = x.p AND ap.last_seen_at < x.ts`.execute(trx),
      );
      n += Number(r.numAffectedRows ?? 0);
      for (const { key, ms } of part) {
        this.touchPairs.delete(key);
        const stored = this.pairs.get(key);
        if (stored) stored.last = Math.max(stored.last, ms);
      }
    }
    return n;
  }
}

/**
 * True when a reading has no values: DATOMS sent an empty `parameters` object (Q86) or only null-valued keys (Q92,
 * Ahmed 2026-12-07: an all-null reading counts as empty). Null means "no data"; the mapping already drops null keys
 * (docs/07 section 4 item 7), and a null that still arrives here is not a value either. Such a reading writes no
 * history row and moves only the "last seen" time of `latest_packet`, keeping the last real values (Q93).
 */
export function isEmptyValues(values: Record<string, unknown>): boolean {
  for (const key in values) if (Object.hasOwn(values, key) && values[key] !== null) return false;
  return true;
}

/**
 * One row per asset of a page (M1; Q93 QA): the reading is the newest one WITH values, or the newest one when none
 * has values (a real reading beats an empty one at the same time; an equal time otherwise keeps the first), and
 * `lastSeen` is the newest reading time of any kind. So a real reading followed in the same page by a newer empty one
 * still gives the values and their time, and the empty one gives "last seen".
 */
export function dedupeAccepted(items: readonly Accepted[]): Deduped[] {
  const byAsset = new Map<string, Deduped>();
  for (const item of items) {
    const prev = byAsset.get(item.asset.id);
    const t = item.reading.ts.getTime();
    if (!prev) {
      byAsset.set(item.asset.id, { ...item, lastSeen: item.reading.ts });
      continue;
    }
    const lastSeen = t > prev.lastSeen.getTime() ? item.reading.ts : prev.lastSeen;
    const real = !isEmptyValues(item.reading.values);
    const prevReal = !isEmptyValues(prev.reading.values);
    const better = real === prevReal ? t > prev.reading.ts.getTime() : real; // a real reading always beats an empty one
    byAsset.set(item.asset.id, better ? { ...item, lastSeen } : { ...prev, lastSeen });
  }
  return [...byAsset.values()];
}
