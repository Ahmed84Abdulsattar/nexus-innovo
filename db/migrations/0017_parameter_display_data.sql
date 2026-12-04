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
--   * Q85 core.nameplate_field: label and unit per (source system, DATOMS category name, asset_info key), seeded from
--     "Asset info by category" of the reference. The same key means different things per category (`capacity` is
--     the fuel tank in litres for DG Set and Fuel Tank, a rating in `capacity_unit` for Solar Inverter, and has no
--     stated unit for Elevator and the default categories), so the list is per category, keyed like
--     telemetry.parameter by the category NAME exactly as stored in core.asset.source_type_name (the catalogue sync
--     writes it from the same Asset List row as asset_info; ADR 0011). `unit` is a fixed unit; `unit_key` names
--     the asset_info key whose own value is the unit, returned exactly as the asset reports it (Solar Inverter
--     `capacity` -> `capacity_unit`, "KVA or VA"). Where the reference gives no unit there is no row (or no unit):
--     nothing is guessed. `label` only where the reference says more than the key (DG Set `capacity` is the fuel
--     tank; Solar Inverter `rated_current` is per phase). `kva` is in kVA by its name (DG Set, Gas Genset; the
--     default categories' `kva` is not listed, the reference gives them no unit). Category names are the
--     reference's; the four live categories (DG Set, Fuel Tank, AC Sub-Meter, Solar Inverter) match the recordings.
--     Read by the API only (SELECT through db/roles.sql); no service role writes it, so a change is a migration.
--   * Q72 telemetry.parameter.energy_role (load | generation | NULL): the role of an approved energy parameter in the
--     energy charts, so the charts follow the data and name no key. Tagged: DG Set `watt` (Generator Total Active
--     Power) and the mains power `mt_power` (DG Set "Mains Total Active Power" and AC Sub-Meter "Total Active Power",
--     the two pairs the web chart offered under that key) as `load`; Solar Inverter `inv_power` and `sol_enrg` as
--     `generation`. These are the R-25 keys of docs/proposals/energy-parameters.md (approved 2026-11-27), all tagged
--     `energy` by migration 0010, so only the role is set here. Like the hint, no service role can change it.
--   * Security review M1: nexus_worker inserts dictionary rows with only (source_system, source_type_name, key,
--     data_type); the table-level INSERT is replaced by that column list, so the worker cannot set a hint, a role,
--     a category or a name on insert either. db/roles.sql holds the same grant (re-applied after every `up`); the
--     DO blocks below keep it true after this migration alone and restore the table-level INSERT on `down`, like 0015.
--
-- Rows are never deleted (CLAUDE.md rule 8): the down migration drops the new columns (and with them the hints) and
-- the reference table it created, but keeps the dictionary rows it inserted. db:migrate runs every migration in one
-- transaction, so SET LOCAL lock_timeout makes a busy table fail the run after 5 s instead of queueing every reader
-- behind the ALTER. Each new column is nullable with no default (instant) and is added at the end of its table, in
-- db/schema.sql too (pg_dump lists columns in creation order).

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

CREATE TABLE core.nameplate_field (
  source_system    text NOT NULL REFERENCES core.source_system(code),
  source_type_name text NOT NULL CONSTRAINT nameplate_field_type_len_chk CHECK (char_length(source_type_name) BETWEEN 1 AND 512),
  key              text NOT NULL CONSTRAINT nameplate_field_key_len_chk CHECK (char_length(key) BETWEEN 1 AND 200),
  label            text CONSTRAINT nameplate_field_label_len_chk CHECK (char_length(label) BETWEEN 1 AND 200),
  unit             text CONSTRAINT nameplate_field_unit_len_chk CHECK (char_length(unit) BETWEEN 1 AND 50),
  unit_key         text CONSTRAINT nameplate_field_unit_key_len_chk CHECK (char_length(unit_key) BETWEEN 1 AND 200),
  CONSTRAINT nameplate_field_pkey PRIMARY KEY (source_system, source_type_name, key),
  CONSTRAINT nameplate_field_one_unit_chk CHECK (unit IS NULL OR unit_key IS NULL)
);

INSERT INTO core.nameplate_field (source_system, source_type_name, key, label, unit, unit_key) VALUES
  ('datoms', 'DG Set',                   'kva',                 NULL,                        'kVA', NULL),
  ('datoms', 'DG Set',                   'capacity',            'Fuel tank capacity',        'L',   NULL),
  ('datoms', 'DG Set',                   'battery_voltage',     NULL,                        'V',   NULL),
  ('datoms', 'Fuel Tank',                'capacity',            NULL,                        'L',   NULL),
  ('datoms', 'AC Sub-Meter',             'max_current',         NULL,                        'A',   NULL),
  ('datoms', 'Solar Inverter',           'capacity',            NULL,                        NULL,  'capacity_unit'),
  ('datoms', 'Solar Inverter',           'rated_current',       'Rated current (per phase)', 'A',   NULL),
  ('datoms', 'Solar Inverter',           'system_capacity_kwp', NULL,                        'kWp', NULL),
  ('datoms', 'Battery',                  'rated_capacity',      NULL,                        'Ah',  NULL),
  ('datoms', 'Battery',                  'rated_voltage',       NULL,                        'V',   NULL),
  ('datoms', 'Gas Genset',               'kva',                 NULL,                        'kVA', NULL),
  ('datoms', 'Manhole Sensor',           'int_vbat_cap',        NULL,                        'mAh', NULL),
  ('datoms', 'Manhole Sensor',           'int_vbat_rvol',       NULL,                        'V',   NULL),
  ('datoms', 'Appliance (Single Phase)', 'power',               NULL,                        'kW',  NULL),
  ('datoms', 'Appliance (Single Phase)', 'current',             NULL,                        'A',   NULL);

ALTER TABLE telemetry.parameter
  ADD COLUMN energy_role text
    CONSTRAINT parameter_energy_role_chk CHECK (energy_role IN ('load', 'generation'));

UPDATE telemetry.parameter p
   SET energy_role = x.role
  FROM (VALUES
    ('DG Set',         'watt',      'load'),
    ('DG Set',         'mt_power',  'load'),
    ('AC Sub-Meter',   'mt_power',  'load'),
    ('Solar Inverter', 'inv_power', 'generation'),
    ('Solar Inverter', 'sol_enrg',  'generation')
  ) AS x(t, k, role)
 WHERE p.source_system = 'datoms' AND p.source_type_name = x.t AND p.key = x.k;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT ON telemetry.parameter FROM nexus_worker;
    GRANT INSERT (source_system, source_type_name, key, data_type) ON telemetry.parameter TO nexus_worker;
  END IF;
END $$;

-- Down Migration
SET LOCAL lock_timeout = '5s';

-- The table-level INSERT of the schema-wide telemetry grant comes back (db/roles.sql of a branch without 0017).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT ON telemetry.parameter FROM nexus_worker;
    GRANT INSERT ON telemetry.parameter TO nexus_worker;
  END IF;
END $$;

ALTER TABLE telemetry.parameter DROP COLUMN IF EXISTS energy_role;
DROP TABLE IF EXISTS core.nameplate_field;
ALTER TABLE telemetry.parameter DROP COLUMN IF EXISTS display_format;
