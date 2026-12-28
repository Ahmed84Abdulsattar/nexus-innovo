-- bim_source (P2-28; docs/proposals/phase2/05-architecture.md sections 7.2, 8.6, 8.6a and 9.8a; ADR 0025 and 0026).
--
-- The source catalogue: a read copy of what the model source (Autodesk Forma) lists. Projects, folders, files and
-- the versions of files, then, per tracked file, the sheets, views and levels the source already converted, and the
-- link from a level to the 2D view that is its floor plan. The WORKER fills all of it (job bim-source-sync and its
-- steps; ADR 0026: nobody links, tracks or assigns by hand). The API only reads, and only what it needs. Nexus copies
-- no file, starts no conversion and stores no name or email of a person.
--
-- Tables
--   * bim.source_project: one row per project the service account can see. source_system and external_id are the
--     key (CLAUDE.md rule 8). project_id is the Nexus project it feeds: NULL = seen, not linked; the worker sets it by
--     a key of the source (P2-50, Q490), never by a similar name. walk_requested_at asks for a folder walk at the next
--     tick; last_walk_at is when the last walk that ran to its end FINISHED (the walk rhythm counts from it, so a walk
--     that took several runs is not due again the moment it ends), last_walk_complete whether it read every
--     folder (both NULL before the first walk). walk_failed_runs counts the runs in a row in which the walk in
--     progress failed on a passing fault: its progress is kept until the third. walk_started_at is the start of a walk that one run could not finish
--     (NULL when none is in progress) and last_walk_attempt_at when a run last worked on the walk: a cut walk goes on
--     at a later run from the folders it finished, behind the other projects that are due.
--   * bim.source_item: one folder or file. external_id is the source's lineage id, unique per source project; it
--     stays when a file is renamed or moved, so a move changes parent_id and path only. parent_id is the folder
--     above, of the same source project (composite foreign key); NULL for a top folder. path is display text,
--     absolute from the project's root. file_type, latest_version_no and tracked are for files only. tracked is set
--     by the worker's own rule (P2-50, Q491): the versions of a tracked file are read every bim.source_poll_minutes.
--     walk_seen_at and walk_listed_at are the marks of a walk that takes more than one run: the start of the walk
--     that listed the item, and that read a folder's own contents to the end. Written only when a run is cut.
--     A folder is never below itself (trigger source_item_cycle_guard, at most bim.source_max_depth folders up).
--   * bim.source_version: one version of one file. has_derivative and derivative_state say what the source has
--     ALREADY converted, as it reports it (derivative_state is the manifest's own word; P2-39 fills it). Never
--     requested by Nexus.
--   * bim.source_view: one sheet or view of a tracked file, as its converted result lists it. kind is 'sheet' or
--     'view', or NULL when the source does not say which (Q501): never guessed from a name. dimension is '2d' or '3d'.
--   * bim.source_level: one level of a tracked model file. elevation and height are EXACTLY as the source reports
--     them (numeric, no scale, no conversion) and elevation_unit is the unit the source states, NULL when it states
--     none: a unit is never guessed, and core.level.elevation_m is written only from a known unit (P2-50).
--     level_guid is the level's unique id INSIDE the model, as the source gives it (AECModelData), NULL when it gives
--     none; unique among the live levels of a file (source_level_live_guid_uq). Names are NOT unique (Q460).
--   * core.level.model_level_guid (new column): the same guid on the Nexus level made from it, written by the worker
--     only. Unique only inside one model, so unique per building among live rows (level_live_model_guid_uq). The API
--     reads it (its table SELECT) and has no write. For P2-50: a bim level's external_id is
--     '<source item id>:<level guid>', where the source item id is the SOURCE's own item id
--     (bim.source_item.external_id), not the Nexus row id.
--   * bim.floor_plan: a LINK from a level to a 2D view (ADR 0025 decision 4), written by the worker (ADR 0026
--     decision 7). Nothing is stored or drawn: there is no file, page, state or render column. kind is 'link', the
--     only kind built ('pdf_copy' comes with P2-32, when asked). The view belongs to source_item_id (composite foreign
--     key). project_id is the project of the level's building (trigger floor_plan_guard). ONE LIVE LINK PER LEVEL
--     (floor_plan_level_live_uq): to change a level's plan, retire the link and insert the new one in one transaction.
--
-- Never deleted (CLAUDE.md rule 8): every table has retired_at, and nobody has DELETE or TRUNCATE.
--   * missed_reads (source_project, source_item, source_version) counts the COMPLETE reads of the source in a row
--     that did not list the row: the project list, the folder walk of the project, the version list of the file. A
--     read that was cut, failed or dropped a row counts nothing. The worker retires a row when the count reaches
--     catalogue.retire_after_misses (the rule of sites, docs/sprints/D21-06-sites.md), and a row that is listed again
--     goes back to 0 and is live again. So there is no last_seen_at: a live row with 0 was in the last complete read,
--     and a sync that finds nothing changed writes nothing.
--   * A view or a level is tied to versions instead (first_seen_version_id, last_seen_version_id): one that is gone
--     from a newer version is retired by the step that reads that version (P2-39).
--   * Retirement goes DOWN in the same transaction (the worker does it; nothing is deleted): a retired project
--     retires its items, versions, views, levels and floor plan links; a retired file retires its versions, views,
--     levels and floor plan links. So retired_at IS NULL is true by itself for every reader. What is listed again is
--     made live again by the read that lists it.
--
-- Also here
--   * core.source_system gains ('autodesk_forma', 'Autodesk Forma'), NOT enabled: no connector is wired yet (P2-29).
--   * Settings, all deploy-only (the API role may write none of them: core.guard_setting_write allows four other
--     keys), read by the worker at the start of every run:
--       bim.source_poll_minutes (15), bim.source_walk_hour_local (3), bim.source_file_types
--       (["rvt","ifc","nwd","dwg","pdf"]), bim.source_max_depth (12), bim.source_budget_share (0.5),
--       bim.source_linked_walk_hours (2; Q524) and job.bim-source-sync.max_run_seconds (3000; Q382).
--   * NOT here (ADR 0026): no root_folder_item_id and no link_todo type 'bim_source_project' (no admin limits a walk
--     or links a project), no title, page_no, format, plan_version, state, reject_reason, blob_path, size_bytes or
--     sha256 on bim.floor_plan, and no created_by or retired_by. bim.model_version.source_version_id stays the text
--     of migration 0029 (Q462).
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration self-contained).
--   * nexus_api: SELECT on the views bim.api_source_item and bim.api_source_view and on bim.source_version and
--     bim.floor_plan (a level's plan needs the view, its file and that file's version). NOTHING on bim.source_item,
--     bim.source_view, bim.source_project and bim.source_level (levels reach the API through core.level).
--   * nexus_worker: SELECT on the six tables, and by column
--       bim.source_project  INSERT (id, source_system, external_id, hub_external_id, hub_name, name, region)
--                           UPDATE (hub_external_id, hub_name, name, region, project_id, walk_requested_at,
--                                   last_walk_at, last_walk_complete, walk_started_at, last_walk_attempt_at,
--                                   walk_failed_runs, missed_reads, retired_at)
--       bim.source_item     INSERT (id, source_project_id, external_id, parent_id, kind, name, path, file_type,
--                                   latest_version_no)
--                           UPDATE (parent_id, name, path, file_type, latest_version_no, tracked, walk_seen_at,
--                                   walk_listed_at, missed_reads, retired_at)
--       bim.source_version  INSERT (id, source_item_id, external_id, version_no, source_created_at, size_bytes,
--                                   authoring_version, has_derivative, derivative_state)
--                           UPDATE (version_no, source_created_at, size_bytes, authoring_version, has_derivative,
--                                   derivative_state, missed_reads, retired_at)
--       bim.source_view     INSERT (id, source_item_id, external_id, name, kind, dimension, first_seen_version_id,
--                                   last_seen_version_id)
--                           UPDATE (name, kind, dimension, last_seen_version_id, retired_at)
--       bim.source_level    INSERT (id, source_item_id, level_guid, name, elevation, elevation_unit, height,
--                                   building_story, first_seen_version_id, last_seen_version_id)
--                           UPDATE (level_guid, name, elevation, elevation_unit, height, building_story,
--                                   last_seen_version_id, retired_at)
--       bim.floor_plan      INSERT (id, project_id, level_id, source_view_id, source_item_id)
--                           UPDATE (retired_at)
--       core.level          INSERT (model_level_guid), UPDATE (model_level_guid): added to the grants of 0028
--     Never the key of a row after the insert (source system, external id, the project or file it belongs to, the
--     kind of an item), and never first_seen_at, created_at or updated_at.
--
-- Guards (the 0029 pattern: SECURITY INVOKER, pinned search_path; a session that is also a member of nexus_migrator
-- passes, so an administrator can still correct a row).
--   * bim.source_catalogue_guard, on the five source_* tables: an API session writes none of them (SQLSTATE 42501).
--     Defence in depth: the API has no write grant.
--   * bim.floor_plan_guard: for EVERY session (SQLSTATE 23514; on INSERT and when a link of the plan changes), the
--     level is a level of a building of the plan's project AND a level of a model (source_system 'bim'); the view is
--     a 2D view; and the view's file is in a source project whose project_id is the plan's project. And an API
--     session writes no plan (42501).
--   * bim.source_item_cycle_guard: for EVERY session, the folders above an item never lead back to it (23514).
--   * The view bim.api_source_item is the API's only way to a file row: files named by a live floor plan link or a
--     live model of the same Nexus project, with id, project_id, external_id, name, file_type, latest_version_no
--     and retired_at. No folder and no path. bim.api_source_view shows the sheets and views of those files only
--     (id, source_item_id, project_id, external_id, name, kind, dimension, last_seen_version_id, retired_at).
--
-- Down: drops the view, the six tables, core.level.model_level_guid, the three guard functions and the seven settings, and the source system row unless
-- something still refers to it. LOSSY: the whole catalogue is gone (the next sync reads it again, but first_seen_at,
-- the tracked marks and every retired row are lost), so it REFUSES (SQLSTATE 55000) while bim.source_project has any
-- row, unless the session sets nexus.allow_lossy_down = '0032' (the convention of 0021 and 0029).

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO core.source_system (code, name, enabled) VALUES ('autodesk_forma', 'Autodesk Forma', false)
  ON CONFLICT (code) DO NOTHING;

CREATE TABLE bim.source_project (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_system       text NOT NULL REFERENCES core.source_system(code),
  external_id         text NOT NULL
                      CONSTRAINT source_project_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  hub_external_id     text NOT NULL
                      CONSTRAINT source_project_hub_external_id_len_chk CHECK (char_length(hub_external_id) BETWEEN 1 AND 500),
  hub_name            text CONSTRAINT source_project_hub_name_len_chk CHECK (char_length(hub_name) BETWEEN 1 AND 500),
  name                text NOT NULL CONSTRAINT source_project_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  region              text CONSTRAINT source_project_region_len_chk CHECK (char_length(region) BETWEEN 1 AND 100),
  project_id          uuid REFERENCES core.project(id),
  walk_requested_at   timestamptz,
  last_walk_at        timestamptz,
  last_walk_complete  boolean,
  -- A walk that one run could not finish (H1): when it started, NULL when no walk is in progress. The next run goes
  -- on from the folders it finished (bim.source_item.walk_listed_at). last_walk_attempt_at is when a run last worked
  -- on this project's walk, finished or cut: the due list is ordered by it, so a cut project waits behind the others.
  walk_started_at       timestamptz,
  last_walk_attempt_at  timestamptz,
  -- Runs in a row in which the walk in progress FAILED on a passing fault (a timeout, a 5xx, the network). Its
  -- progress is kept until the third such run; a run that is cut or that finishes sets it back to 0 (N4).
  walk_failed_runs      smallint NOT NULL DEFAULT 0
                        CONSTRAINT source_project_walk_failed_runs_chk CHECK (walk_failed_runs >= 0),
  missed_reads        int NOT NULL DEFAULT 0 CONSTRAINT source_project_missed_reads_chk CHECK (missed_reads >= 0),
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  retired_at          timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_project_source_key UNIQUE (source_system, external_id),
  CONSTRAINT source_project_walk_pair_chk CHECK ((last_walk_at IS NULL) = (last_walk_complete IS NULL))
);
CREATE INDEX source_project_live_idx ON bim.source_project (source_system, last_walk_at) WHERE retired_at IS NULL;
CREATE INDEX source_project_live_project_idx ON bim.source_project (project_id)
  WHERE project_id IS NOT NULL AND retired_at IS NULL;
CREATE TRIGGER source_project_touch BEFORE UPDATE ON bim.source_project
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_item (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_project_id  uuid NOT NULL REFERENCES bim.source_project(id),
  external_id        text NOT NULL
                     CONSTRAINT source_item_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  parent_id          uuid,
  kind               text NOT NULL CONSTRAINT source_item_kind_chk CHECK (kind IN ('folder', 'file')),
  name               text NOT NULL CONSTRAINT source_item_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  path               text NOT NULL CONSTRAINT source_item_path_len_chk CHECK (char_length(path) BETWEEN 1 AND 4000),
  file_type          text CONSTRAINT source_item_file_type_len_chk CHECK (char_length(file_type) BETWEEN 1 AND 32),
  latest_version_no  int CONSTRAINT source_item_latest_version_no_chk CHECK (latest_version_no > 0),
  tracked            boolean NOT NULL DEFAULT false,
  -- Marks of a walk that takes more than one run (H1), written only when a run is cut: the start of the walk
  -- (bim.source_project.walk_started_at) that listed this item, and, for a folder, that read its own contents to the
  -- end. A mark of an older walk means nothing. A walk that one run finishes writes neither.
  walk_seen_at       timestamptz,
  walk_listed_at     timestamptz,
  missed_reads       int NOT NULL DEFAULT 0 CONSTRAINT source_item_missed_reads_chk CHECK (missed_reads >= 0),
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  retired_at         timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_item_project_external_key UNIQUE (source_project_id, external_id),
  CONSTRAINT source_item_id_project_key UNIQUE (id, source_project_id),   -- target of the parent foreign key
  CONSTRAINT source_item_parent_fk FOREIGN KEY (parent_id, source_project_id)
    REFERENCES bim.source_item (id, source_project_id),
  CONSTRAINT source_item_parent_not_self_chk CHECK (parent_id <> id),
  -- A folder has no file type and no version, and is never tracked.
  CONSTRAINT source_item_folder_chk
    CHECK (kind = 'file' OR (file_type IS NULL AND latest_version_no IS NULL AND NOT tracked))
);
CREATE INDEX source_item_live_parent_idx ON bim.source_item (source_project_id, parent_id) WHERE retired_at IS NULL;
CREATE INDEX source_item_tracked_idx ON bim.source_item (id) WHERE tracked AND retired_at IS NULL;   -- the version poll
CREATE TRIGGER source_item_touch BEFORE UPDATE ON bim.source_item
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_version (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id     uuid NOT NULL REFERENCES bim.source_item(id),
  external_id        text NOT NULL
                     CONSTRAINT source_version_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  version_no         int NOT NULL CONSTRAINT source_version_no_chk CHECK (version_no > 0),
  source_created_at  timestamptz,
  size_bytes         bigint CONSTRAINT source_version_size_chk CHECK (size_bytes >= 0),
  authoring_version  text CONSTRAINT source_version_authoring_len_chk CHECK (char_length(authoring_version) BETWEEN 1 AND 100),
  has_derivative     boolean,
  derivative_state   text CONSTRAINT source_version_derivative_state_len_chk CHECK (char_length(derivative_state) BETWEEN 1 AND 100),
  missed_reads       int NOT NULL DEFAULT 0 CONSTRAINT source_version_missed_reads_chk CHECK (missed_reads >= 0),
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  retired_at         timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_version_item_external_key UNIQUE (source_item_id, external_id),
  CONSTRAINT source_version_id_item_key UNIQUE (id, source_item_id)   -- target of the view and level foreign keys
);
CREATE INDEX source_version_live_item_idx ON bim.source_version (source_item_id, version_no DESC) WHERE retired_at IS NULL;
CREATE TRIGGER source_version_touch BEFORE UPDATE ON bim.source_version
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_view (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id         uuid NOT NULL REFERENCES bim.source_item(id),
  external_id            text NOT NULL
                         CONSTRAINT source_view_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  name                   text NOT NULL CONSTRAINT source_view_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  kind                   text CONSTRAINT source_view_kind_chk CHECK (kind IN ('sheet', 'view')),
  dimension              text NOT NULL CONSTRAINT source_view_dimension_chk CHECK (dimension IN ('2d', '3d')),
  first_seen_version_id  uuid NOT NULL,
  last_seen_version_id   uuid NOT NULL,
  retired_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_view_item_external_key UNIQUE (source_item_id, external_id),
  CONSTRAINT source_view_id_item_key UNIQUE (id, source_item_id),   -- target of bim.floor_plan's foreign key
  CONSTRAINT source_view_first_version_fk FOREIGN KEY (first_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id),
  CONSTRAINT source_view_last_version_fk FOREIGN KEY (last_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id)
);
CREATE INDEX source_view_live_item_idx ON bim.source_view (source_item_id) WHERE retired_at IS NULL;
CREATE TRIGGER source_view_touch BEFORE UPDATE ON bim.source_view
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_level (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id         uuid NOT NULL REFERENCES bim.source_item(id),
  -- The level's unique id INSIDE its model, as the source gives it (AECModelData). NULL when the source gives none.
  level_guid             text CONSTRAINT source_level_level_guid_len_chk CHECK (char_length(level_guid) BETWEEN 1 AND 500),
  name                   text NOT NULL CONSTRAINT source_level_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  -- As the source reports them: no scale, no rounding, no conversion. The unit is the one the source states.
  elevation              numeric,
  elevation_unit         text CONSTRAINT source_level_elevation_unit_len_chk CHECK (char_length(elevation_unit) BETWEEN 1 AND 50),
  height                 numeric,
  building_story         boolean,
  first_seen_version_id  uuid NOT NULL,
  last_seen_version_id   uuid NOT NULL,
  retired_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_level_first_version_fk FOREIGN KEY (first_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id),
  CONSTRAINT source_level_last_version_fk FOREIGN KEY (last_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id)
);
-- Names are NOT unique (Q460: a sync never fails on a name; a model may hold two storeys with one name). The live
-- levels of a file are found by this index; a level with no guid is matched by name in the worker's code.
CREATE INDEX source_level_live_item_idx ON bim.source_level (source_item_id, name) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX source_level_live_guid_uq ON bim.source_level (source_item_id, level_guid)
  WHERE retired_at IS NULL AND level_guid IS NOT NULL;
CREATE TRIGGER source_level_touch BEFORE UPDATE ON bim.source_level
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

-- core.level.model_level_guid: the level's unique id inside its model (bim.source_level.level_guid), so a level keeps
-- its row when the model renames it. Unique only INSIDE ONE MODEL, never globally: unique per building among live
-- rows. Written by the worker only (the column grants below); NULL on every level that is not from a model.
ALTER TABLE core.level ADD COLUMN model_level_guid text
  CONSTRAINT level_model_level_guid_len_chk CHECK (char_length(model_level_guid) BETWEEN 1 AND 500);
CREATE UNIQUE INDEX level_live_model_guid_uq ON core.level (building_id, model_level_guid)
  WHERE retired_at IS NULL AND model_level_guid IS NOT NULL;

CREATE TABLE bim.floor_plan (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES core.project(id),
  level_id        uuid NOT NULL REFERENCES core.level(id),
  kind            text NOT NULL DEFAULT 'link' CONSTRAINT floor_plan_kind_chk CHECK (kind IN ('link')),
  source_view_id  uuid NOT NULL,
  source_item_id  uuid NOT NULL,
  retired_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT floor_plan_view_fk FOREIGN KEY (source_view_id, source_item_id)
    REFERENCES bim.source_view (id, source_item_id)
);
CREATE UNIQUE INDEX floor_plan_level_live_uq ON bim.floor_plan (level_id) WHERE retired_at IS NULL;
CREATE INDEX floor_plan_live_project_idx ON bim.floor_plan (project_id) WHERE retired_at IS NULL;
CREATE INDEX floor_plan_view_idx ON bim.floor_plan (source_view_id);
CREATE TRIGGER floor_plan_touch BEFORE UPDATE ON bim.floor_plan
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE FUNCTION bim.source_catalogue_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
BEGIN
  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  IF to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))) THEN
    RAISE EXCEPTION 'bim.%: only the worker writes the source catalogue (ADR 0026; docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER source_project_guard BEFORE INSERT OR UPDATE ON bim.source_project
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_item_guard BEFORE INSERT OR UPDATE ON bim.source_item
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_version_guard BEFORE INSERT OR UPDATE ON bim.source_version
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_view_guard BEFORE INSERT OR UPDATE ON bim.source_view
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_level_guard BEFORE INSERT OR UPDATE ON bim.source_level
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();

-- A folder tree has no cycle: the folders above an item never lead back to it. Checked for EVERY session, on INSERT
-- and when parent_id changes, by going up at most bim.source_max_depth folders (50 when the setting is missing or
-- not a number from 1 to 50). A chain longer than that is refused too: the walk never lists one (SQLSTATE 23514).
CREATE FUNCTION bim.source_item_cycle_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  bound int;
  above uuid := NEW.parent_id;
  steps int := 0;
BEGIN
  IF above IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT CASE WHEN jsonb_typeof(s.value) = 'number' AND (s.value #>> '{}')::numeric BETWEEN 1 AND 50
              THEN floor((s.value #>> '{}')::numeric)::int END
    INTO bound FROM core.setting s WHERE s.key = 'bim.source_max_depth';
  bound := coalesce(bound, 50);
  WHILE above IS NOT NULL LOOP
    IF above = NEW.id THEN
      RAISE EXCEPTION 'bim.source_item: a folder cannot be below itself (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
    steps := steps + 1;
    IF steps > bound THEN
      RAISE EXCEPTION 'bim.source_item: more than % folders above an item (bim.source_max_depth; docs/06 section 3)', bound
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT i.parent_id INTO above FROM bim.source_item i WHERE i.id = above;
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER source_item_cycle_guard BEFORE INSERT OR UPDATE OF parent_id ON bim.source_item
  FOR EACH ROW EXECUTE FUNCTION bim.source_item_cycle_guard();

-- What the API may read of the catalogue's files (M4): ONLY a file that something shown names, a live floor plan
-- link or a live model of the same Nexus project, and only the columns a screen needs. No folder, no path, and no
-- file of a project that is not linked: the API role has no SELECT on bim.source_item itself. The view runs with
-- its owner's rights (not security_invoker), which is the point; security_barrier keeps a caller's function from
-- seeing a row before the filter.
CREATE VIEW bim.api_source_item WITH (security_barrier = true) AS
  SELECT i.id, p.project_id, i.external_id, i.name, i.file_type, i.latest_version_no, i.retired_at
    FROM bim.source_item i
    JOIN bim.source_project p ON p.id = i.source_project_id
   WHERE i.kind = 'file'
     AND p.project_id IS NOT NULL
     AND (EXISTS (SELECT 1 FROM bim.floor_plan f WHERE f.source_item_id = i.id AND f.retired_at IS NULL)
          OR EXISTS (SELECT 1 FROM bim.model m
                      WHERE m.source_system = p.source_system AND m.external_id = i.external_id
                        AND m.project_id = p.project_id AND m.retired_at IS NULL));

-- The sheets and views of those files, and of no other (N2): the API role has no SELECT on bim.source_view itself,
-- so the view names of a project that nothing shows stay unread. Joined to bim.api_source_item, so it opens and
-- closes with the file. project_id is the Nexus project, for the API's project scope.
CREATE VIEW bim.api_source_view WITH (security_barrier = true) AS
  SELECT v.id, v.source_item_id, i.project_id, v.external_id, v.name, v.kind, v.dimension, v.last_seen_version_id,
         v.retired_at
    FROM bim.source_view v
    JOIN bim.api_source_item i ON i.id = v.source_item_id;

CREATE FUNCTION bim.floor_plan_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  view_dimension text;
  view_project_id uuid;
BEGIN
  -- For EVERY session, on INSERT and when one of the four links changes:
  IF TG_OP = 'INSERT' OR NEW.level_id IS DISTINCT FROM OLD.level_id OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.source_view_id IS DISTINCT FROM OLD.source_view_id OR NEW.source_item_id IS DISTINCT FROM OLD.source_item_id THEN
    -- 1. the level is a level of a building of the plan's project,
    IF NOT EXISTS (SELECT 1 FROM core.level l JOIN core.building b ON b.id = l.building_id
                    WHERE l.id = NEW.level_id AND b.project_id = NEW.project_id) THEN
      RAISE EXCEPTION 'bim.floor_plan: the level of a plan is a level of the plan''s project (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
    -- 2. and a level that a model made (source_system ''bim''), never one typed by hand;
    IF NOT EXISTS (SELECT 1 FROM core.level l WHERE l.id = NEW.level_id AND l.source_system = 'bim') THEN
      RAISE EXCEPTION 'bim.floor_plan: the level of a plan is a level of a model (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
    -- 3. the view is a 2D view, and 4. its file is in a source project that feeds the plan''s project. A view that
    --    does not exist, or is not a view of source_item_id, is left to the foreign key (23503).
    SELECT v.dimension, p.project_id INTO view_dimension, view_project_id
      FROM bim.source_view v
      JOIN bim.source_item i ON i.id = v.source_item_id
      JOIN bim.source_project p ON p.id = i.source_project_id
     WHERE v.id = NEW.source_view_id AND v.source_item_id = NEW.source_item_id;
    IF FOUND THEN
      IF view_dimension <> '2d' THEN
        RAISE EXCEPTION 'bim.floor_plan: the view of a plan is a 2D view (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
      IF view_project_id IS DISTINCT FROM NEW.project_id THEN
        RAISE EXCEPTION 'bim.floor_plan: the view of a plan is in a file of a source project of the plan''s project (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  IF to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))) THEN
    RAISE EXCEPTION 'bim.floor_plan: only the worker writes a floor plan link (ADR 0026; docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER floor_plan_guard BEFORE INSERT OR UPDATE ON bim.floor_plan
  FOR EACH ROW EXECUTE FUNCTION bim.floor_plan_guard();

INSERT INTO core.setting (key, value, description) VALUES
  ('bim.source_poll_minutes', '15', 'How often the worker job bim-source-sync runs, in minutes (1 to 1440): every run reads the versions of the tracked files. Deploy-only.'),
  ('bim.source_walk_hour_local', '3', 'The hour of the day (0 to 23, Asia/Dubai) from which the daily read of the model source''s project list and folder trees is due. Deploy-only.'),
  ('bim.source_file_types', '["rvt","ifc","nwd","dwg","pdf"]', 'The file types the folder walk of the model source keeps (lower case, no dot). Folders are always kept. Deploy-only.'),
  ('bim.source_max_depth', '12', 'How many folder levels below a project''s root the walk of the model source opens (1 to 50). A walk cut by it is not complete and retires nothing. Deploy-only.'),
  ('bim.source_budget_share', '0.5', 'The share of every request limit of the model source that Nexus may use (above 0, at most 1): the quota is for the whole organisation. Deploy-only.'),
  ('bim.source_linked_walk_hours', '2', 'How often the folder tree of a model source project that feeds a Nexus project is read again, in hours (1 to 168). A project that feeds none is read once a day. Deploy-only (Q524).'),
  ('job.bim-source-sync.max_run_seconds', '3000', 'The longest one run of the worker job bim-source-sync may take, in seconds (60 to 86400). At the limit it keeps what is complete and goes on at the next run. Deploy-only (Q382).')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT SELECT ON bim.api_source_item, bim.api_source_view, bim.source_version, bim.floor_plan TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT SELECT ON bim.source_project, bim.source_item, bim.source_version, bim.source_view, bim.source_level,
      bim.floor_plan TO nexus_worker;
    GRANT INSERT (id, source_system, external_id, hub_external_id, hub_name, name, region)
      ON bim.source_project TO nexus_worker;
    GRANT UPDATE (hub_external_id, hub_name, name, region, project_id, walk_requested_at, last_walk_at,
                  last_walk_complete, walk_started_at, last_walk_attempt_at, walk_failed_runs, missed_reads, retired_at)
      ON bim.source_project TO nexus_worker;
    GRANT INSERT (id, source_project_id, external_id, parent_id, kind, name, path, file_type, latest_version_no)
      ON bim.source_item TO nexus_worker;
    GRANT UPDATE (parent_id, name, path, file_type, latest_version_no, tracked, walk_seen_at, walk_listed_at, missed_reads,
                  retired_at)
      ON bim.source_item TO nexus_worker;
    GRANT INSERT (id, source_item_id, external_id, version_no, source_created_at, size_bytes, authoring_version,
                  has_derivative, derivative_state)
      ON bim.source_version TO nexus_worker;
    GRANT UPDATE (version_no, source_created_at, size_bytes, authoring_version, has_derivative, derivative_state,
                  missed_reads, retired_at)
      ON bim.source_version TO nexus_worker;
    GRANT INSERT (id, source_item_id, external_id, name, kind, dimension, first_seen_version_id, last_seen_version_id)
      ON bim.source_view TO nexus_worker;
    GRANT UPDATE (name, kind, dimension, last_seen_version_id, retired_at) ON bim.source_view TO nexus_worker;
    GRANT INSERT (id, source_item_id, level_guid, name, elevation, elevation_unit, height, building_story,
                  first_seen_version_id, last_seen_version_id)
      ON bim.source_level TO nexus_worker;
    GRANT UPDATE (level_guid, name, elevation, elevation_unit, height, building_story, last_seen_version_id, retired_at)
      ON bim.source_level TO nexus_worker;
    GRANT INSERT (model_level_guid) ON core.level TO nexus_worker;
    GRANT UPDATE (model_level_guid) ON core.level TO nexus_worker;
    GRANT INSERT (id, project_id, level_id, source_view_id, source_item_id) ON bim.floor_plan TO nexus_worker;
    GRANT UPDATE (retired_at) ON bim.floor_plan TO nexus_worker;
  END IF;
END $$;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

-- LOSSY: the whole source catalogue is dropped with its tables, and core.level.model_level_guid with every guid in
-- it. Refused while the catalogue holds a project or a level holds a guid, unless the session
-- sets nexus.allow_lossy_down = '0032' (header).
DO $$
BEGIN
  IF (EXISTS (SELECT 1 FROM bim.source_project)
      OR EXISTS (SELECT 1 FROM core.level WHERE model_level_guid IS NOT NULL))
     AND coalesce(current_setting('nexus.allow_lossy_down', true), '') <> '0032' THEN
    RAISE EXCEPTION 'the down of 0032 would drop the whole model source catalogue; set nexus.allow_lossy_down = ''0032'' to accept the loss'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

DROP VIEW bim.api_source_view;
DROP VIEW bim.api_source_item;
DROP TABLE bim.floor_plan;
DROP TABLE bim.source_level;
DROP TABLE bim.source_view;
DROP TABLE bim.source_version;
DROP TABLE bim.source_item;
DROP TABLE bim.source_project;
DROP FUNCTION bim.floor_plan_guard();
DROP FUNCTION bim.source_catalogue_guard();
DROP FUNCTION bim.source_item_cycle_guard();
DROP INDEX core.level_live_model_guid_uq;
ALTER TABLE core.level DROP COLUMN model_level_guid;

DELETE FROM core.setting
 WHERE key IN ('bim.source_poll_minutes', 'bim.source_walk_hour_local', 'bim.source_file_types', 'bim.source_max_depth',
               'bim.source_budget_share', 'bim.source_linked_walk_hours', 'job.bim-source-sync.max_run_seconds');

-- The source system row goes too, unless a row of another table still names it (a model, a module): then it stays.
DO $$
BEGIN
  DELETE FROM core.source_system WHERE code = 'autodesk_forma';
EXCEPTION WHEN foreign_key_violation THEN
  NULL;
END $$;
