-- latest_values_time (Q93, answered by Ahmed on 2026-12-07): keep the last real values when an empty reading follows.
--   * telemetry.latest_packet.values_ts: the device time (DATOMS data.time) of the reading that `values` came from,
--     that is the newest reading that HAD values. NULL = no reading with values is stored yet (then `values` is {}).
--     `ts` keeps its meaning: the newest reading of any kind, the "last seen" time that drives freshness (ADR 0013).
--   * The live poll (apps/worker/src/poll/poll-store.ts): a reading with values REPLACES `values` completely (no merging
--     of keys between two real readings) and sets `ts` and `values_ts`; a reading with no values (an empty parameter set,
--     Q86, or only null values, Q92) moves only `ts` and `received_at`, so the device card and every screen that shows
--     latest values keep the last real values with their own time. Both only when the reading is newer than `ts`.
--   * Backfill: a stored row with values gets values_ts = ts. A row whose values an empty reading already replaced with
--     {} (before this migration) gets back the newest history row with values (`telemetry.packet`, which never holds
--     an empty reading since Q86), with that row's own time. Nothing is invented: both are readings DATOMS reported.
--     A row with no such history keeps {} and values_ts NULL.
--   * During a rolling deploy an old worker writes `values` without `values_ts`; the next poll of the new worker sets
--     both again (every real reading sets both), so a stale values_ts lasts one poll at most.
-- Grants: none needed. nexus_worker has table-level INSERT and UPDATE on telemetry tables and both service roles have
-- table-level SELECT (db/roles.sql), which cover a new column. The read views (core.v_asset_live,
-- core.v_site_metric_live) are unchanged: the API reads values_ts from the table.
-- db:migrate runs every migration in one transaction (singleTransaction), so SET LOCAL lock_timeout makes a busy table
-- fail the run after 5 s instead of queueing every poll behind the ALTER. The column is nullable with no default (an
-- instant change) and is the last column of the table, in db/schema.sql too (pg_dump lists columns in creation order).

-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE telemetry.latest_packet ADD COLUMN values_ts timestamptz;

-- Rows that hold values: they came from the reading at `ts`.
UPDATE telemetry.latest_packet
   SET values_ts = ts
 WHERE EXISTS (SELECT 1 FROM jsonb_each(values) e WHERE e.value <> 'null'::jsonb);

-- Rows an empty reading emptied: the newest history row with values, with its own time (never newer than `ts`).
UPDATE telemetry.latest_packet lp
   SET values = h.values, values_ts = h.ts
  FROM telemetry.latest_packet x
  CROSS JOIN LATERAL (
    SELECT p.ts, p.values
      FROM telemetry.packet p
     WHERE p.asset_id = x.asset_id
       AND p.ts <= x.ts
       AND EXISTS (SELECT 1 FROM jsonb_each(p.values) e WHERE e.value <> 'null'::jsonb)
     ORDER BY p.ts DESC
     LIMIT 1
  ) h
 WHERE lp.asset_id = x.asset_id
   AND x.values_ts IS NULL;

-- Down Migration
SET LOCAL lock_timeout = '5s';

-- The restored values stay (they are real readings); only the time column goes.
ALTER TABLE telemetry.latest_packet DROP COLUMN IF EXISTS values_ts;
