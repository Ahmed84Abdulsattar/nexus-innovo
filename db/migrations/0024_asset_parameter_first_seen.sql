-- asset_parameter_first_seen (Q70: names of parameters an asset first reported after it moved).
--   * telemetry.asset_parameter.first_seen_at: the device time of the earliest reading in which Nexus saw this asset
--     report this parameter. The live poll writes it when the pair is first stored; a newer packet never moves it, an
--     older one that arrives late may move it earlier. With last_seen_at it lets the API show a project only the names
--     the asset reported while it was in that project (docs/08 section 4).
--   * NOT NULL with DEFAULT now(): a writer that does not set it stores the latest possible time, which can only hide a
--     name from a past project, never show one too many. A constant default does not rewrite the table.
--   * Backfill: first_seen_at = last_seen_at. The true first time is not known for stored rows, so a past project may
--     miss a name. The stored last_seen_at values are the times of the WRITE (first poll, daily refresh), not of the
--     reading, so for an asset that moved before this migration they can lie after the move although the last reading
--     with the key was before it: its new project can then be shown an old name. Nothing is corrected here: only
--     throwaway local data has such rows, production starts empty.
-- Grants: none needed. nexus_worker has table-level INSERT and UPDATE and both service roles table-level SELECT
-- (db/roles.sql), which cover a new column.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE telemetry.asset_parameter ADD COLUMN first_seen_at timestamptz NOT NULL DEFAULT now();
UPDATE telemetry.asset_parameter SET first_seen_at = last_seen_at;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE telemetry.asset_parameter DROP COLUMN first_seen_at;
