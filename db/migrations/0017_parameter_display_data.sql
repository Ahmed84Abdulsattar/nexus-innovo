-- parameter_display_data (Ahmed's answers of 2026-12-04; docs/source/datoms-api-v4.md, the 21 Oct 2026 reference).
-- Display hints held as DATA, so no parameter or nameplate key is named in code (CLAUDE.md rule 3). Values are never
-- changed: every hint only tells a client how to show a value exactly as DATOMS reported it (rule 1).
--
--   * Q84 telemetry.parameter.display_format (unix_seconds | duration_seconds | NULL): how a client shows a number.
--     The reference (Appendix A) says the DG Set keys fuel_filling_start_time, fuel_filling_end_time,
--     fuel_drain_start_time and fuel_drain_end_time are integer Unix seconds ("Zero is preserved"), and
--     calculated_idle_hour ("Idle Run Hour") is integer seconds ("no hours conversion"). A Unix time is shown as an
--     Asia/Dubai date-time, a duration as hours and minutes; 0 stays 0, never 1970-01-01. A pair that is not in the
--     dictionary yet is INSERTED (display name and unit from docs/source/datoms-parameters.md), an existing one only
--     gets its hint. The live poll inserts new pairs with ON CONFLICT DO NOTHING and nexus_worker may update only
--     data_type and last_seen_at, and nexus_api only display_name, unit, category and is_hidden (db/roles.sql), so
--     neither can overwrite the hint; db/seeds/datoms-parameters.sql updates only display_name and unit.
--
-- Rows are never deleted (CLAUDE.md rule 8): the down migration drops the new column (and with it the hints) but
-- keeps the dictionary rows it inserted. db:migrate runs every migration in one transaction, so SET LOCAL lock_timeout
-- makes a busy table fail the run after 5 s instead of queueing every reader behind the ALTER. The new column is
-- nullable with no default (instant) and is the last column of its table, in db/schema.sql too (pg_dump lists
-- columns in creation order).

-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE telemetry.parameter
  ADD COLUMN display_format text
    CONSTRAINT parameter_display_format_chk CHECK (display_format IN ('unix_seconds', 'duration_seconds'));

INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, display_format) VALUES
  ('datoms', 'DG Set', 'fuel_filling_start_time', 'Fuel Filling Start Time', NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'fuel_filling_end_time',   'Fuel Filling End Time',   NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'fuel_drain_start_time',   'Fuel Drain Start Time',   NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'fuel_drain_end_time',     'Fuel Drain End Time',     NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'calculated_idle_hour',    'Idle Run Hour',           'Sec', 'duration_seconds')
ON CONFLICT ON CONSTRAINT parameter_source_type_key_uq DO UPDATE SET display_format = EXCLUDED.display_format;

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE telemetry.parameter DROP COLUMN IF EXISTS display_format;
