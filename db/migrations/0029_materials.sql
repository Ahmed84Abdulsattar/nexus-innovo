-- materials (P2-10; ADR 0021; docs/proposals/phase2/05-architecture.md sections 7.5, 8.3, 8.7, 8.11, 9.8 and 10.2).
--
-- Schema materials: the long-lead materials of a project, from the site store's own list, uploaded by an admin. The
-- first write feature of Nexus. Only the API writes here (the audit row must be in the same transaction, and the
-- worker cannot write the audit log); the worker has no right on the schema at all.
--
--   * materials.import: one row per APPLIED import. No status and no errors column: a rejected file leaves only an
--     audit row, a dry run, an unchanged file and a refused import leave nothing (ADR 0021 decision 5a). The file is not
--     kept, only its name, size and SHA-256 (the idempotency key: the same file again changes nothing). A row never
--     changes: no role has UPDATE.
--   * materials.material_package: one tracked item. Its identity inside a project is (source_system, external_id);
--     external_id is the serial number, trimmed. One row per project and serial number, for ever: a row missing from a
--     later file gets retired_at (never a delete, CLAUDE.md rule 8) and the same row is restored when the serial number
--     comes back, so the unique rule covers retired rows too. source_state is the status word exactly as the store wrote
--     it: Nexus never works a status out from the dates, and no CHECK compares two dates. No price column and no person
--     column. building_id, level_id and zone_id are the BIM-ready links (not set by the sheet in step 1), with the
--     composite foreign keys of core.asset, so a link never points into another project.
--   * materials.package_history: what each import changed, the timeline of one material. Append-only: no role has UPDATE.
--   * materials.status_label: the tone an admin picks for a status word, like telemetry.status_map. Starts empty: a
--     word with no row is drawn hollow. Nexus never guesses what a word means.
--   * Nothing leaks between projects: (last_import_id, project_id) of a package, and (package_id, project_id) and
--     (import_id, project_id) of a history row, are composite foreign keys. A package can only name an import of its
--     own project, and a history row only a package and an import of its own project.
--   * Text caps, in characters: the status word 120 (MATERIAL_STATUS_MAX), supplier and LPO number 600
--     (MATERIAL_FIELD_MAX_CHARS of the parser), description and remarks 2,000 (what materialSchema returns), package
--     1,000 (materials.max_cell_chars), file name 200. The serial number 200 (Q472): it is in the unique index, whose
--     entry may be about 2,700 bytes, and 200 characters of any script stay well inside it (at most 800 bytes). The
--     parser refuses a longer cell first; the CHECKs are the second layer.
--   * No fillfactor: a row changes at most once per import, and the columns that change (source_state,
--     required_on_site_date, retired_at) are in the partial indexes, so an update is not a HOT update anyway.
--   * No partitions (about 250,000 rows at 500 sites). Kept for the life of the project.
--   * Indexes (05 section 8.7): the default sort and the counts of the live rows, the imports of a project newest first,
--     the timeline of one material. P2-12 proves them with a query plan on 20,000 rows.
--   * Locks: the foreign keys take SHARE ROW EXCLUSIVE on core.project, core.source_system, core.building, core.level,
--     core.zone and access.app_user until the migration run commits. Reads go on; writes wait. lock_timeout (5 s) bounds
--     the wait to get the locks. Deploys stop the worker before migrating (runbook).
--
-- Source system materials_sheet ("Site store list (uploaded)"), the source of an uploaded list in step 1.
--
-- Settings:
--   * materials.column_map.materials_sheet: which of the store's column names holds each field, with its version. The
--     seed equals DEFAULT_MATERIALS_COLUMN_MAP of packages/connectors/materials-sheet (all 11 fields; Q419: a test of
--     P2-12 compares the two).
--   * Deploy-only: materials.max_file_bytes 5242880, materials.max_rows 20000, materials.max_cell_chars 1000,
--     materials.retire_confirm_fraction 0.3 (the API asks for a confirmation above it, P2-12; Q418).
--
-- Settings guard: core.guard_setting_write() (0011, 0021) refuses a member of nexus_api every key outside its
-- four-number allowlist, so the API could not store a column map. It is replaced here with one added block for the
-- prefix materials. (white space removed, any case), before the allowlist:
--   * materials.column_map.<code>, exactly, for a code of core.source_system: allowed. The value must be an object with
--     only version, columns, ignoredColumns and sourceSystem (if given, the code of the key). columns: only the 11
--     fields of MATERIAL_COLUMN_FIELDS, each a text of at most 120 characters, with serialNo, package and status.
--     ignoredColumns: at most 50 texts of at most 120 characters. The same shape as materialsColumnMapSchema
--     (@nexus/shared); a blank or duplicate column name is the API's 422. version is a whole number: 1 on insert, and
--     the stored version plus one on every change, so two admins saving at once cannot both win and an import's
--     column_map_version always names one map. A wrong value is SQLSTATE 23514.
--   * every other materials. key (the four limits, a padded or re-cased key, a map of an unknown source): refused by
--     name with 42501, so the limits stay closed even if a later migration widens the allowlist.
-- The rest of the body is unchanged; the down restores the 0021 body.
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration self-contained).
-- 05 section 8.11 gives the API SELECT, INSERT and UPDATE on materials.*; the grants here are narrower, by column, and
-- nobody has DELETE or TRUNCATE:
--   * nexus_api, schema: USAGE.
--   * materials.import: SELECT; INSERT of every column but imported_at (no backdating). No UPDATE.
--   * materials.material_package: SELECT; INSERT of the identity, the sheet columns and last_import_id (never
--     retired_at: a new row is live; never created_at, updated_at or the three spatial links); UPDATE of the sheet
--     columns, last_import_id and retired_at (never id, project_id, source_system or external_id: a row keeps its
--     identity; never created_at; updated_at is the touch trigger's).
--   * materials.package_history: SELECT; INSERT of every column but id and at. No UPDATE.
--   * materials.status_label: SELECT; INSERT of every column but updated_at; UPDATE of display_tone, sort_order and
--     updated_by (never the word itself).
--   * nexus_worker: nothing, not even USAGE on the schema.
-- No row-level security (decided 2026-12-14) and no new permission: the API's routes use admin.projects.manage and
-- project scope (P2-12).
--
-- Down: drops the four tables and the schema, the materials settings, the materials module rows of
-- core.project_module that name this source, and the source system row, and puts the 0021 settings guard back.
-- LOSSY: every material, its history, every import record and every status tone is dropped. Refused (SQLSTATE 55000)
-- while any of these tables has a row, unless the session sets nexus.allow_lossy_down = '0029' (for example
-- PGOPTIONS='-c nexus.allow_lossy_down=0029'). The audit rows stay. The down fails on the source system row if
-- anything else still names it (for example a core.project_source link an admin made): remove that first, by hand.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE SCHEMA materials;

INSERT INTO core.source_system (code, name) VALUES ('materials_sheet', 'Site store list (uploaded)')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE materials.import (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id         uuid NOT NULL REFERENCES core.project(id),
  source_system      text NOT NULL REFERENCES core.source_system(code),
  file_name          text NOT NULL
                     CONSTRAINT import_file_name_len_chk CHECK (char_length(file_name) BETWEEN 1 AND 200),
  file_sha256        text NOT NULL
                     CONSTRAINT import_file_sha256_chk CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_bytes         int NOT NULL
                     CONSTRAINT import_file_bytes_chk CHECK (file_bytes > 0),
  column_map_version int NOT NULL
                     CONSTRAINT import_column_map_version_chk CHECK (column_map_version >= 1),
  counts             jsonb NOT NULL
                     CONSTRAINT import_counts_chk CHECK (
                       jsonb_typeof(counts) = 'object'
                       AND coalesce(jsonb_typeof(counts -> 'rows') = 'number', false)
                       AND coalesce(jsonb_typeof(counts -> 'created') = 'number', false)
                       AND coalesce(jsonb_typeof(counts -> 'changed') = 'number', false)
                       AND coalesce(jsonb_typeof(counts -> 'retired') = 'number', false)
                       AND coalesce(jsonb_typeof(counts -> 'restored') = 'number', false)
                       AND coalesce(jsonb_typeof(counts -> 'unchanged') = 'number', false)),
  imported_by        uuid NOT NULL REFERENCES access.app_user(id),
  imported_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT import_id_project_key UNIQUE (id, project_id)
);
CREATE INDEX import_project_time_idx ON materials.import (project_id, imported_at DESC);

CREATE TABLE materials.material_package (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id             uuid NOT NULL REFERENCES core.project(id),
  source_system          text NOT NULL REFERENCES core.source_system(code),
  external_id            text NOT NULL
                         CONSTRAINT material_package_external_id_chk
                         CHECK (char_length(external_id) BETWEEN 1 AND 200 AND external_id = btrim(external_id)),
  serial_no              text NOT NULL
                         CONSTRAINT material_package_serial_no_len_chk CHECK (char_length(serial_no) BETWEEN 1 AND 200),
  package                text NOT NULL
                         CONSTRAINT material_package_package_len_chk CHECK (char_length(package) BETWEEN 1 AND 1000),
  description            text
                         CONSTRAINT material_package_description_len_chk CHECK (char_length(description) <= 2000),
  supplier               text
                         CONSTRAINT material_package_supplier_len_chk CHECK (char_length(supplier) <= 600),
  lpo_number             text
                         CONSTRAINT material_package_lpo_number_len_chk CHECK (char_length(lpo_number) <= 600),
  order_date             date,
  required_on_site_date  date,
  expected_delivery_date date,
  source_state           text NOT NULL
                         CONSTRAINT material_package_source_state_len_chk CHECK (char_length(source_state) BETWEEN 1 AND 120),
  source_updated_at      date,
  remarks                text
                         CONSTRAINT material_package_remarks_len_chk CHECK (char_length(remarks) <= 2000),
  building_id            uuid REFERENCES core.building(id),
  level_id               uuid REFERENCES core.level(id),
  zone_id                uuid REFERENCES core.zone(id),
  last_import_id         uuid NOT NULL,
  retired_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT material_package_source_key UNIQUE (project_id, source_system, external_id),
  CONSTRAINT material_package_id_project_key UNIQUE (id, project_id),
  CONSTRAINT material_package_level_needs_building_chk CHECK (level_id IS NULL OR building_id IS NOT NULL),
  CONSTRAINT material_package_import_project_fk
    FOREIGN KEY (last_import_id, project_id) REFERENCES materials.import (id, project_id),
  CONSTRAINT material_package_building_project_fk
    FOREIGN KEY (building_id, project_id) REFERENCES core.building (id, project_id),
  CONSTRAINT material_package_level_building_fk
    FOREIGN KEY (level_id, building_id) REFERENCES core.level (id, building_id),
  CONSTRAINT material_package_zone_project_fk
    FOREIGN KEY (zone_id, project_id) REFERENCES core.zone (id, project_id)
);
CREATE INDEX material_package_required_idx ON materials.material_package (project_id, required_on_site_date, id)
  WHERE retired_at IS NULL;
CREATE INDEX material_package_state_idx ON materials.material_package (project_id, source_state)
  WHERE retired_at IS NULL;
CREATE TRIGGER material_package_touch BEFORE UPDATE ON materials.material_package
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE materials.package_history (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  package_id        uuid NOT NULL,
  project_id        uuid NOT NULL REFERENCES core.project(id),
  import_id         uuid NOT NULL,
  change            text NOT NULL
                    CONSTRAINT package_history_change_chk CHECK (change IN ('created', 'changed', 'retired', 'restored')),
  source_state      text
                    CONSTRAINT package_history_source_state_len_chk CHECK (char_length(source_state) BETWEEN 1 AND 120),
  source_updated_at date,
  changed_fields    jsonb
                    CONSTRAINT package_history_changed_fields_chk
                    CHECK (changed_fields IS NULL OR (change = 'changed' AND jsonb_typeof(changed_fields) = 'object')),
  at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT package_history_package_project_fk
    FOREIGN KEY (package_id, project_id) REFERENCES materials.material_package (id, project_id),
  CONSTRAINT package_history_import_project_fk
    FOREIGN KEY (import_id, project_id) REFERENCES materials.import (id, project_id)
);
CREATE INDEX package_history_package_time_idx ON materials.package_history (package_id, at DESC);

CREATE TABLE materials.status_label (
  source_system text NOT NULL REFERENCES core.source_system(code),
  source_value  text NOT NULL
                CONSTRAINT status_label_source_value_len_chk CHECK (char_length(source_value) BETWEEN 1 AND 120),
  display_tone  text NOT NULL
                CONSTRAINT status_label_tone_chk CHECK (display_tone IN ('positive', 'caution', 'negative', 'neutral')),
  sort_order    int NOT NULL DEFAULT 0
                CONSTRAINT status_label_sort_order_chk CHECK (sort_order BETWEEN 0 AND 1000),
  updated_by    uuid REFERENCES access.app_user(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT status_label_pkey PRIMARY KEY (source_system, source_value)
);
CREATE TRIGGER status_label_touch BEFORE UPDATE ON materials.status_label
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

INSERT INTO core.setting (key, value, description) VALUES
  ('materials.column_map.materials_sheet', '{"version": 1, "columns": {"serialNo": "Serial No", "package": "Package", "status": "Status", "description": "Description", "supplier": "Supplier", "lpoNumber": "LPO number", "orderDate": "Order date", "requiredOnSiteDate": "Required-on-site date", "expectedDeliveryDate": "Expected delivery date", "sourceUpdatedAt": "Last update", "remarks": "Remarks"}, "ignoredColumns": []}', 'Which column of the site store''s list holds each field of a material, for the source materials_sheet, with its version (ADR 0021). The seed is the map of the template Nexus offers. An admin changes it through PUT /v1/admin/materials/column-map only (audited; the version goes up by one).'),
  ('materials.max_file_bytes', '5242880', 'The largest materials list an admin may upload (bytes). Deploy-only (ADR 0021).'),
  ('materials.max_rows', '20000', 'The most data rows of an uploaded materials list. Deploy-only (ADR 0021).'),
  ('materials.max_cell_chars', '1000', 'The most characters in one cell of a mapped column of an uploaded materials list. At most 1000: materials.material_package caps the package there (and the serial number at 200). Deploy-only (ADR 0021).'),
  ('materials.retire_confirm_fraction', '0.3', 'An import that would retire more than this share of a project''s live materials is refused (409) until the admin confirms it. Deploy-only (ADR 0021 decision 7).')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION core.guard_setting_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  lo numeric;
  hi numeric;
  n numeric;
  v jsonb;
  old_version numeric;
BEGIN
  IF to_regrole('nexus_api') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.key IS DISTINCT FROM OLD.key THEN
    RAISE EXCEPTION 'core.setting key "%" cannot be renamed by the API role', OLD.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Data issue limits are deploy-only by name (migration 0021, ADR 0016), whatever the allowlist below says.
  -- Every white-space character is removed first, so a padded or split key is caught too (security review I1).
  IF lower(regexp_replace(NEW.key, '[[:space:]]', '', 'g')) LIKE 'data\_issue.%' THEN
    RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (data issue limits, ADR 0016)', NEW.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Materials (migration 0029, ADR 0021). The column map of a source system is the API's to write, through its own
  -- audited route; every other materials. key (the upload limits and the retire guard) is deploy-only by name.
  IF lower(regexp_replace(NEW.key, '[[:space:]]', '', 'g')) LIKE 'materials.%' THEN
    IF NOT EXISTS (SELECT 1 FROM core.source_system s WHERE NEW.key = 'materials.column_map.' || s.code) THEN
      RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (materials limits, ADR 0021)', NEW.key
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    v := NEW.value;
    -- An update that leaves the map as it is (the touch of updated_at) is not a new version.
    IF TG_OP = 'UPDATE' AND v = OLD.value THEN
      RETURN NEW;
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'core.setting key "%" must be an object', NEW.key USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_object_keys(v) AS k WHERE k NOT IN ('sourceSystem', 'version', 'columns', 'ignoredColumns'))
       OR (v ? 'sourceSystem'
           AND (jsonb_typeof(v -> 'sourceSystem') <> 'string'
                OR 'materials.column_map.' || (v ->> 'sourceSystem') IS DISTINCT FROM NEW.key)) THEN
      RAISE EXCEPTION 'core.setting key "%": only version, columns, ignoredColumns and the sourceSystem of the key', NEW.key
        USING ERRCODE = 'check_violation';
    END IF;
    IF jsonb_typeof(v -> 'version') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'core.setting key "%": version must be a whole number', NEW.key USING ERRCODE = 'check_violation';
    END IF;
    n := (v ->> 'version')::numeric;
    IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.value) = 'object' AND jsonb_typeof(OLD.value -> 'version') = 'number' THEN
      old_version := (OLD.value ->> 'version')::numeric;
    END IF;
    IF n <> trunc(n) OR n < 1 OR n > 2147483647
       OR (TG_OP = 'INSERT' AND n <> 1)
       OR (old_version IS NOT NULL AND n <> old_version + 1) THEN
      RAISE EXCEPTION 'core.setting key "%": version must be 1 for a new map and the stored version plus one for a change', NEW.key
        USING ERRCODE = 'check_violation';
    END IF;
    IF jsonb_typeof(v -> 'columns') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'core.setting key "%": columns must be an object', NEW.key USING ERRCODE = 'check_violation';
    END IF;
    IF NOT (v -> 'columns') ?& ARRAY['serialNo', 'package', 'status']
       OR EXISTS (
         SELECT 1 FROM jsonb_each(v -> 'columns') AS c(field, name)
          WHERE c.field NOT IN ('serialNo', 'package', 'status', 'description', 'supplier', 'lpoNumber', 'orderDate',
                                'requiredOnSiteDate', 'expectedDeliveryDate', 'sourceUpdatedAt', 'remarks')
             OR jsonb_typeof(c.name) <> 'string'
             OR char_length(c.name #>> '{}') > 120) THEN
      RAISE EXCEPTION 'core.setting key "%": columns maps serialNo, package and status, only known fields, each to a text of at most 120 characters', NEW.key
        USING ERRCODE = 'check_violation';
    END IF;
    IF v ? 'ignoredColumns' THEN
      IF jsonb_typeof(v -> 'ignoredColumns') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'core.setting key "%": ignoredColumns must be a list', NEW.key USING ERRCODE = 'check_violation';
      END IF;
      IF jsonb_array_length(v -> 'ignoredColumns') > 50
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(v -> 'ignoredColumns') AS i(name)
            WHERE jsonb_typeof(i.name) <> 'string' OR char_length(i.name #>> '{}') > 120) THEN
        RAISE EXCEPTION 'core.setting key "%": ignoredColumns holds at most 50 texts of at most 120 characters', NEW.key
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  CASE NEW.key
    WHEN 'display.stale_after_seconds'   THEN lo := 60;   hi := 3600;
    WHEN 'display.offline_after_seconds' THEN lo := 3600; hi := 2592000;
    WHEN 'catalogue.interval_minutes'    THEN lo := 15;   hi := 1440;
    WHEN 'audit.sign_in_gap_minutes'     THEN lo := 5;    hi := 1440;
    ELSE
      RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (docs/06 section 8, Q53)', NEW.key
        USING ERRCODE = 'insufficient_privilege';
  END CASE;
  IF jsonb_typeof(NEW.value) IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'core.setting key "%" must be a number', NEW.key USING ERRCODE = 'check_violation';
  END IF;
  n := (NEW.value #>> '{}')::numeric;
  IF n <> trunc(n) OR n < lo OR n > hi THEN
    RAISE EXCEPTION 'core.setting key "%" must be a whole number from % to %', NEW.key, lo, hi
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT USAGE ON SCHEMA materials TO nexus_api;
    GRANT SELECT ON materials.import, materials.material_package, materials.package_history, materials.status_label TO nexus_api;
    GRANT INSERT (id, project_id, source_system, file_name, file_sha256, file_bytes, column_map_version, counts, imported_by)
      ON materials.import TO nexus_api;
    GRANT INSERT (id, project_id, source_system, external_id, serial_no, package, description, supplier, lpo_number,
                  order_date, required_on_site_date, expected_delivery_date, source_state, source_updated_at, remarks,
                  last_import_id)
      ON materials.material_package TO nexus_api;
    GRANT UPDATE (serial_no, package, description, supplier, lpo_number, order_date, required_on_site_date,
                  expected_delivery_date, source_state, source_updated_at, remarks, last_import_id, retired_at)
      ON materials.material_package TO nexus_api;
    GRANT INSERT (package_id, project_id, import_id, change, source_state, source_updated_at, changed_fields)
      ON materials.package_history TO nexus_api;
    GRANT INSERT (source_system, source_value, display_tone, sort_order, updated_by) ON materials.status_label TO nexus_api;
    GRANT UPDATE (display_tone, sort_order, updated_by) ON materials.status_label TO nexus_api;
  END IF;
END $$;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
-- LOSSY: every material, its history, every import record and every status tone is dropped with its table. Refused
-- while any of them exists, unless the session sets nexus.allow_lossy_down = '0029' (header).
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF (EXISTS (SELECT 1 FROM materials.import) OR EXISTS (SELECT 1 FROM materials.material_package)
      OR EXISTS (SELECT 1 FROM materials.status_label))
     AND coalesce(current_setting('nexus.allow_lossy_down', true), '') <> '0029' THEN
    RAISE EXCEPTION 'the down of 0029 would drop every material, import record and status tone; set nexus.allow_lossy_down = ''0029'' to accept the loss'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
DROP TABLE materials.package_history;
DROP TABLE materials.material_package;
DROP TABLE materials.import;
DROP TABLE materials.status_label;
DROP SCHEMA materials;
DELETE FROM core.setting
 WHERE key LIKE 'materials.column\_map.%'
    OR key IN ('materials.max_file_bytes', 'materials.max_rows', 'materials.max_cell_chars', 'materials.retire_confirm_fraction');
-- The module rows of this source go with it (the tab comes back with the next import after a new up).
DELETE FROM core.project_module WHERE source_system = 'materials_sheet';
DELETE FROM core.source_system WHERE code = 'materials_sheet';

CREATE OR REPLACE FUNCTION core.guard_setting_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  lo numeric;
  hi numeric;
  n numeric;
BEGIN
  IF to_regrole('nexus_api') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.key IS DISTINCT FROM OLD.key THEN
    RAISE EXCEPTION 'core.setting key "%" cannot be renamed by the API role', OLD.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Data issue limits are deploy-only by name (migration 0021, ADR 0016), whatever the allowlist below says.
  -- Every white-space character is removed first, so a padded or split key is caught too (security review I1).
  IF lower(regexp_replace(NEW.key, '[[:space:]]', '', 'g')) LIKE 'data\_issue.%' THEN
    RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (data issue limits, ADR 0016)', NEW.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  CASE NEW.key
    WHEN 'display.stale_after_seconds'   THEN lo := 60;   hi := 3600;
    WHEN 'display.offline_after_seconds' THEN lo := 3600; hi := 2592000;
    WHEN 'catalogue.interval_minutes'    THEN lo := 15;   hi := 1440;
    WHEN 'audit.sign_in_gap_minutes'     THEN lo := 5;    hi := 1440;
    ELSE
      RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (docs/06 section 8, Q53)', NEW.key
        USING ERRCODE = 'insufficient_privilege';
  END CASE;
  IF jsonb_typeof(NEW.value) IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'core.setting key "%" must be a number', NEW.key USING ERRCODE = 'check_violation';
  END IF;
  n := (NEW.value #>> '{}')::numeric;
  IF n <> trunc(n) OR n < lo OR n > hi THEN
    RAISE EXCEPTION 'core.setting key "%" must be a whole number from % to %', NEW.key, lo, hi
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
