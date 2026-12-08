-- latest_values_time (Q93, answered by Ahmed on 2026-12-07): keep the last real values when an empty reading follows.
--   * telemetry.latest_packet.values_ts: the device time (DATOMS data.time) of the reading that `values` came from,
--     that is the newest reading that HAD values. NULL = no reading with values is stored yet (then `values` is {}).
--     `ts` keeps its meaning: the newest reading of any kind, the "last seen" time that drives freshness (ADR 0013).
--   * The live poll (apps/worker/src/poll/poll-store.ts): a reading with values REPLACES `values` completely (no merging
--     of keys between two real readings) and sets `ts` and `values_ts`; a reading with no values (an empty parameter set,
--     Q86, or only null values, Q92) moves only `ts` and `received_at`, so the device card and every screen that shows
--     latest values keep the last real values with their own time. Both only when the reading is newer than `ts`.
--   * Backfill: only the cheap one. A stored row whose `values` is a non-empty object came from the reading at `ts`, so
--     values_ts = ts. A row an empty reading already emptied (before this migration) stays {} with a NULL values_ts until
--     the asset's next real reading: true, nothing is restored from history (Nexus has no production data yet, and a
--     search of telemetry.packet per asset is not worth its cost in a migration).
--   * Deploy: stop the old worker before this migration runs (docs/runbooks/runbook.md, deploy steps). A worker built
--     before 0019 writes `values` without `values_ts`, which would leave a wrong values_ts until the asset's next real
--     reading written by a new worker.
-- Grants: none needed. nexus_worker has table-level INSERT and UPDATE on telemetry tables and both service roles have
-- table-level SELECT (db/roles.sql), which cover a new column. The read views (core.v_asset_live,
-- core.v_site_metric_live) are unchanged: the API reads values_ts from the table.
-- db:migrate runs every migration in one transaction (singleTransaction), so SET LOCAL lock_timeout makes a busy table
-- fail the run after 5 s instead of queueing every poll behind the ALTER, and statement_timeout bounds the backfill
-- (one row per asset); both are set back to DEFAULT at the end of the Up section. The column is nullable with no default (an instant change) and is the last column of the table,
-- in db/schema.sql too (pg_dump lists columns in creation order).

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE telemetry.latest_packet ADD COLUMN values_ts timestamptz;

-- Rows that hold values came from the reading at `ts`. The cheap test first; the CASE makes sure jsonb_each only
-- ever sees an object, and an all-null object (Q92) is no values.
UPDATE telemetry.latest_packet
   SET values_ts = ts
 WHERE values <> '{}'::jsonb
   AND CASE WHEN jsonb_typeof(values) = 'object'
            THEN EXISTS (SELECT 1 FROM jsonb_each(values) e WHERE e.value <> 'null'::jsonb)
            ELSE false
       END;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE telemetry.latest_packet DROP COLUMN IF EXISTS values_ts;
