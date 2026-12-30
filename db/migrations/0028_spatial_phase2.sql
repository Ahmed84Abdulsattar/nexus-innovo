-- spatial_phase2 (P2-05; docs/proposals/phase2/05-architecture.md sections 8.5 and 8.5a; ADR 0026).
--
-- ADR 0026 (automation first): Nexus shows, it does not record. The spatial tables of migration 0001 (core.building,
-- core.level, core.zone) are read copies that the WORKER fills from the Autodesk model; nobody draws, types or
-- uploads. This migration changes only what that needs. No project, site or folder is named.
--
--   * Source system 'bim': the model registry of Nexus (migration 0029). A building and a level that a model version
--     made carry source_system = 'bim' and an external_id built from the model id (05 section 8.5), and the
--     site_layout row of core.project_module names it. It is a source inside Nexus, so no connector polls it.
--   * Names are unique among LIVE rows that are NOT from the model. The three table constraints of 0001 become partial
--     unique indexes WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim'. A retired building, level or
--     zone no longer blocks its name for good (rows are retired and never deleted, CLAUDE.md rule 8). And a row of
--     the model is identified by (source_system, external_id), which is unique since 0001: two rooms with one name on
--     a level, or two model files with one name, are stored as the model has them, and a sync never fails on a name
--     (Q460).
--       - core.building  (project_id, name)             building_live_name_uq
--       - core.level     (building_id, name)            level_live_name_uq
--       - core.zone      (project_id, level_id, name)   zone_live_name_uq, NULLS NOT DISTINCT
--     A zone name is now unique per level, not per project: two levels can each have a "Room 101". NULLS NOT DISTINCT
--     makes the site-wide zones (level_id NULL) one group. Names are compared exactly as stored.
--   * core.zone gains updated_at (touch trigger zone_touch). Existing rows get the time of this migration: adding a
--     column with the default now() does not rewrite the table. No created_by and no updated_by: no person makes or
--     changes a zone (ADR 0026).
--   * The shape of a building, for the light 3D blocks on the map: the project's own buildings are drawn from an
--     outline plus a height, with the floors stacked, and a click on a floor opens that floor's 2D view. The worker
--     reads the shape from the model (P2-48). core.building gains
--       - footprint                a GeoJSON Polygon or MultiPolygon in WGS 84 (longitude, latitude), at most 64 KB as
--                                  text. The database checks only that it is an object of one of the two types; the
--                                  worker checks the geometry before it writes. The 64 KB are measured on the text
--                                  form that PostgreSQL stores (footprint::text), so the worker measures that form
--                                  and simplifies the outline until it fits; it never fails on the size. (P2-48b:
--                                  at most 500 positions in all; refused only as cannot_simplify, stored as
--                                  geometry_invalid, when the simplification cannot keep it sound.)
--       - footprint_source         'model', the only source (ADR 0026). NULL exactly when the footprint is NULL.
--       - footprint_kind           'outline' (the building's real outline) or 'bounding_box' (the model's box). NULL
--                                  exactly when the footprint is NULL.
--       - footprint_missing_reason why there is no outline: 'no_georeference', 'outline_not_readable',
--                                  'geometry_invalid' or 'too_far_from_project'. NULL when there is an outline. NULL
--                                  with no outline means "not read yet": the API says so, the worker never stores it.
--       - base_elevation_m         the ground level of the building, in metres, from -1,000 to 10,000.
--       - height_m                 the building's physical height: a size above its ground level, NOT an elevation.
--                                  Above 0 and at most 1,000 m.
--       - shape_updated_at         when the worker last wrote the shape.
--     (shape_source_version_id, the model version the shape was read from, is added by migration 0029: its foreign
--     key needs bim.model_version.)
--     core.level gains height_m (above 0, at most 100 m). A floor's slice runs from its elevation_m to the next
--     level's elevation_m, or to its own height_m for the top level.
--     core.level also gains elevation_source: 'model' (read from the model) or 'legacy' (stored before this
--     migration). NULL exactly when elevation_m is NULL (Q480). The one backfill of this migration: a level that
--     already has an elevation gets 'legacy', because nothing in phase 1 came from a model. Nothing writes 'legacy'
--     afterwards.
--     Every one of these is NULL when it is not known. Nothing is guessed (CLAUDE.md rule 1): a building with no
--     height is a flat outline, a level with no elevation has no slice.
--   * integration.link_todo is not changed: no new to-do types for a person to link by hand (ADR 0026).
--   * Locks: every statement here takes ACCESS EXCLUSIVE on a small table for a moment (the three spatial tables are
--     empty in phase 1 outside the benchmark seed). All of it is held until the migration run commits; lock_timeout
--     (5 s) bounds the wait to GET each lock. Deploys stop the worker before migrating (runbook).
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`). The worker writes, the API reads:
--   * nexus_worker (Q459: the model sync of P2-50 upserts buildings and levels and retires the ones that are gone)
--       core.building  INSERT (id, project_id, name, code, bim_ref, source_system, external_id)
--                      UPDATE (name, bim_ref, retired_at, footprint, footprint_source, footprint_kind,
--                              footprint_missing_reason, base_elevation_m, height_m, shape_updated_at)
--       core.level     INSERT (id, building_id, name, elevation_m, sort_order, bim_ref, source_system, external_id,
--                              height_m, elevation_source)
--                      UPDATE (name, elevation_m, sort_order, bim_ref, retired_at, height_m, elevation_source)
--       core.zone      INSERT (id, project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
--                      UPDATE (level_id, name, kind, boundary, bim_ref, retired_at)
--     Never created_at, updated_at, or the identity or the source key of a row after the insert.
--   * nexus_api: SELECT only on the three tables. Its INSERT and UPDATE of phase 1 on core.building, core.level and
--     core.zone are revoked: no route used them, and nobody enters project data (ADR 0026).
--
-- Guard. A grant cannot say "only these rows" and there is no row-level security (decided), so the trigger function
-- core.spatial_source_guard does, on core.building, core.level and core.zone, for service sessions only (membership of
-- nexus_api or nexus_worker and not of nexus_migrator, current_user or session_user: the 0011, 0020, 0023 and 0026
-- pattern; SECURITY INVOKER, pinned search_path; SQLSTATE 42501):
--   * a worker session writes only rows whose source_system is 'bim' (the new row, and the old row of an UPDATE);
--   * an API session never inserts, updates or retires a row whose source_system is 'bim' (it has no grant either:
--     the guard is defence in depth, also against a SECURITY DEFINER function);
--   * the parent counts too. A level is placed (INSERT, or a change of building_id) only in a building of the model
--     by the worker, and never in one by the API. A zone on a level follows that level's building the same way;
--   * a worker session never writes elevation_source = 'legacy'.
-- Migrator and superuser sessions pass these untouched. A login in both roles is treated as the API.
-- One rule of the same function holds for EVERY session, an administrator too (SQLSTATE 23514): a zone on a level is
-- in the project of that level's building (Q456).
--
-- Indexes for the reads (the name indexes leave out the rows of the model): building_live_project_idx (project_id),
-- level_live_building_idx (building_id), zone_live_project_level_idx (project_id, level_id) and zone_live_level_idx
-- (level_id), each WHERE retired_at IS NULL.
--
-- Down: puts the three table constraints back and drops the guard, zone.updated_at and the shape columns (every footprint and
-- height and the source of every elevation is lost; the buildings, the levels and their elevations stay). It gives
-- the API role its phase 1 grants back. It REFUSES, and changes nothing, while the data needs the new rules:
--   - two rows that share a name under the old rule (a retired row and a live one, two zones on different levels, or
--     two rows of the model with one name);
--   - any row that names the source system 'bim': buildings, levels and zones of a model (refused with a message of
--     its own, SQLSTATE 23503), a core.project_module row (the foreign key refuses the DELETE). Nothing is deleted to
--     make the down pass.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO core.source_system (code, name) VALUES ('bim', 'BIM model registry')
ON CONFLICT (code) DO NOTHING;

ALTER TABLE core.building DROP CONSTRAINT building_project_id_name_key;
CREATE UNIQUE INDEX building_live_name_uq ON core.building (project_id, name)
  WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim';

ALTER TABLE core.level DROP CONSTRAINT level_building_id_name_key;
CREATE UNIQUE INDEX level_live_name_uq ON core.level (building_id, name)
  WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim';

ALTER TABLE core.zone DROP CONSTRAINT zone_project_id_name_key;
CREATE UNIQUE INDEX zone_live_name_uq ON core.zone (project_id, level_id, name) NULLS NOT DISTINCT
  WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim';

-- Plain indexes for the reads of a site layout (the unique name indexes above leave out the rows of the model).
CREATE INDEX building_live_project_idx ON core.building (project_id) WHERE retired_at IS NULL;
CREATE INDEX level_live_building_idx ON core.level (building_id) WHERE retired_at IS NULL;
CREATE INDEX zone_live_project_level_idx ON core.zone (project_id, level_id) WHERE retired_at IS NULL;
CREATE INDEX zone_live_level_idx ON core.zone (level_id) WHERE retired_at IS NULL;

ALTER TABLE core.zone
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER zone_touch BEFORE UPDATE ON core.zone
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

ALTER TABLE core.building
  ADD COLUMN footprint jsonb
    CONSTRAINT building_footprint_chk CHECK (
      footprint IS NULL
      OR (jsonb_typeof(footprint) = 'object'
          AND coalesce(footprint ->> 'type' IN ('Polygon', 'MultiPolygon'), false)   -- no type at all is refused too
          AND octet_length(footprint::text) <= 65536)
    ),
  ADD COLUMN footprint_source text CONSTRAINT building_footprint_source_chk CHECK (footprint_source IN ('model')),
  ADD COLUMN footprint_kind text CONSTRAINT building_footprint_kind_chk CHECK (footprint_kind IN ('outline', 'bounding_box')),
  ADD COLUMN footprint_missing_reason text
    CONSTRAINT building_footprint_missing_reason_chk CHECK (
      footprint_missing_reason IN ('no_georeference', 'outline_not_readable', 'geometry_invalid', 'too_far_from_project')
    ),
  ADD COLUMN base_elevation_m numeric(8,2)
    CONSTRAINT building_base_elevation_chk CHECK (base_elevation_m BETWEEN -1000 AND 10000),
  ADD COLUMN height_m numeric(7,2) CONSTRAINT building_height_chk CHECK (height_m > 0 AND height_m <= 1000),
  ADD COLUMN shape_updated_at timestamptz,
  ADD CONSTRAINT building_footprint_source_pair_chk CHECK ((footprint IS NULL) = (footprint_source IS NULL)),
  ADD CONSTRAINT building_footprint_kind_pair_chk CHECK ((footprint IS NULL) = (footprint_kind IS NULL)),
  ADD CONSTRAINT building_footprint_missing_chk CHECK (footprint IS NULL OR footprint_missing_reason IS NULL);

ALTER TABLE core.level
  ADD COLUMN height_m numeric(6,2) CONSTRAINT level_height_chk CHECK (height_m > 0 AND height_m <= 100),
  ADD COLUMN elevation_source text CONSTRAINT level_elevation_source_chk CHECK (elevation_source IN ('model', 'legacy'));
-- Before the both-ways CHECK: nothing in phase 1 came from a model, so an elevation that exists is 'legacy'.
UPDATE core.level SET elevation_source = 'legacy' WHERE elevation_m IS NOT NULL;
ALTER TABLE core.level
  ADD CONSTRAINT level_elevation_source_pair_chk CHECK ((elevation_m IS NULL) = (elevation_source IS NULL));

CREATE FUNCTION core.spatial_source_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
  placed boolean := false;       -- this write places the row under a parent building
  has_parent boolean := false;   -- that building was found
  parent_source text;
  parent_project uuid;
BEGIN
  -- The parent building: of a level when it is placed (INSERT, or building_id changes), of a zone when it is placed on
  -- a level (INSERT, or level_id or project_id changes).
  IF TG_TABLE_NAME = 'level' THEN
    IF TG_OP = 'INSERT' OR NEW.building_id IS DISTINCT FROM OLD.building_id THEN
      placed := true;
      SELECT b.source_system INTO parent_source FROM core.building b WHERE b.id = NEW.building_id;
      has_parent := FOUND;
    END IF;
  ELSIF TG_TABLE_NAME = 'zone' THEN
    IF NEW.level_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.level_id IS DISTINCT FROM OLD.level_id OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
      placed := true;
      SELECT b.source_system, b.project_id INTO parent_source, parent_project
        FROM core.level l JOIN core.building b ON b.id = l.building_id WHERE l.id = NEW.level_id;
      has_parent := FOUND;
      -- For EVERY session, an administrator too: a zone and its level are in one project (Q456).
      IF has_parent AND parent_project IS DISTINCT FROM NEW.project_id THEN
        RAISE EXCEPTION 'zone: the level of a zone is in a building of the zone''s own project (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  is_api := to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  is_worker := to_regrole('nexus_worker') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_worker', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_worker', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  IF NOT is_api AND NOT is_worker THEN
    RETURN NEW;
  END IF;

  -- A login in both roles is treated as the API.
  IF is_api THEN
    IF NEW.source_system IS NOT DISTINCT FROM 'bim'
       OR (TG_OP = 'UPDATE' AND OLD.source_system IS NOT DISTINCT FROM 'bim') THEN
      RAISE EXCEPTION '%: a row of the model (source system bim) is written by the worker only (ADR 0026; docs/06 section 3)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A parent that is not found is refused too: the rule is never skipped.
    IF placed AND (NOT has_parent OR parent_source IS NOT DISTINCT FROM 'bim') THEN
      RAISE EXCEPTION '%: a building of the model takes only rows of the model, written by the worker (docs/06 section 3)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.source_system IS DISTINCT FROM 'bim'
     OR (TG_OP = 'UPDATE' AND OLD.source_system IS DISTINCT FROM 'bim') THEN
    RAISE EXCEPTION '%: the worker writes only rows of the model (source system bim; docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF placed AND (NOT has_parent OR parent_source IS DISTINCT FROM 'bim') THEN
    RAISE EXCEPTION '%: the worker places a row only in a building of the model (docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_TABLE_NAME = 'level' THEN
    -- 'legacy' marks an elevation stored before migration 0028. Nothing writes it afterwards.
    IF NEW.elevation_source IS NOT DISTINCT FROM 'legacy'
       AND (TG_OP = 'INSERT' OR OLD.elevation_source IS DISTINCT FROM 'legacy') THEN
      RAISE EXCEPTION 'level: the worker writes an elevation with the source model, never legacy (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER building_source_guard BEFORE INSERT OR UPDATE ON core.building
  FOR EACH ROW EXECUTE FUNCTION core.spatial_source_guard();
CREATE TRIGGER level_source_guard BEFORE INSERT OR UPDATE ON core.level
  FOR EACH ROW EXECUTE FUNCTION core.spatial_source_guard();
CREATE TRIGGER zone_source_guard BEFORE INSERT OR UPDATE ON core.zone
  FOR EACH ROW EXECUTE FUNCTION core.spatial_source_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE INSERT, UPDATE ON core.zone FROM nexus_api;
    REVOKE UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone FROM nexus_api;
    REVOKE INSERT, UPDATE ON core.building, core.level FROM nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT INSERT (id, project_id, name, code, bim_ref, source_system, external_id) ON core.building TO nexus_worker;
    GRANT UPDATE (name, bim_ref, retired_at, footprint, footprint_source, footprint_kind, footprint_missing_reason,
                  base_elevation_m, height_m, shape_updated_at) ON core.building TO nexus_worker;
    GRANT INSERT (id, building_id, name, elevation_m, sort_order, bim_ref, source_system, external_id, height_m, elevation_source)
      ON core.level TO nexus_worker;
    GRANT UPDATE (name, elevation_m, sort_order, bim_ref, retired_at, height_m, elevation_source)
      ON core.level TO nexus_worker;
    GRANT INSERT (id, project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
      ON core.zone TO nexus_worker;
    GRANT UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone TO nexus_worker;
  END IF;
END $$;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

-- Refuse with a clear message before anything changes (the constraints below would refuse too, less clearly).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM core.building GROUP BY project_id, name HAVING count(*) > 1)
     OR EXISTS (SELECT 1 FROM core.level GROUP BY building_id, name HAVING count(*) > 1)
     OR EXISTS (SELECT 1 FROM core.zone GROUP BY project_id, name HAVING count(*) > 1) THEN
    RAISE EXCEPTION '0028_spatial_phase2 down: buildings, levels or zones share a name under the old rule (a retired row and a live one, or zones on two levels). Nothing was changed.'
      USING ERRCODE = 'unique_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM core.building WHERE source_system = 'bim')
     OR EXISTS (SELECT 1 FROM core.level WHERE source_system = 'bim')
     OR EXISTS (SELECT 1 FROM core.zone WHERE source_system = 'bim') THEN
    RAISE EXCEPTION '0028_spatial_phase2 down: buildings, levels or zones of a model exist (source system bim), and the down deletes that source system. Nothing was changed.'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
END $$;

-- The roles first: a column grant goes with its column, the others are taken back or given back by name.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT (id, project_id, name, code, bim_ref, source_system, external_id) ON core.building FROM nexus_worker;
    REVOKE UPDATE (name, bim_ref, retired_at) ON core.building FROM nexus_worker;
    REVOKE INSERT (id, building_id, name, elevation_m, sort_order, bim_ref, source_system, external_id)
      ON core.level FROM nexus_worker;
    REVOKE UPDATE (name, elevation_m, sort_order, bim_ref, retired_at) ON core.level FROM nexus_worker;
    REVOKE INSERT (id, project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
      ON core.zone FROM nexus_worker;
    REVOKE UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone FROM nexus_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT INSERT ON core.building, core.level, core.zone TO nexus_api;
    GRANT UPDATE (name, code, bim_ref, retired_at) ON core.building TO nexus_api;
    GRANT UPDATE (name, elevation_m, sort_order, bim_ref, retired_at) ON core.level TO nexus_api;
    GRANT UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone TO nexus_api;
  END IF;
END $$;

DROP TRIGGER zone_source_guard ON core.zone;
DROP TRIGGER level_source_guard ON core.level;
DROP TRIGGER building_source_guard ON core.building;
DROP FUNCTION core.spatial_source_guard();

ALTER TABLE core.level DROP COLUMN height_m, DROP COLUMN elevation_source;
ALTER TABLE core.building
  DROP COLUMN footprint, DROP COLUMN footprint_source, DROP COLUMN footprint_kind, DROP COLUMN footprint_missing_reason,
  DROP COLUMN base_elevation_m, DROP COLUMN height_m, DROP COLUMN shape_updated_at;

DROP TRIGGER zone_touch ON core.zone;
ALTER TABLE core.zone DROP COLUMN updated_at;

DROP INDEX core.zone_live_level_idx;
DROP INDEX core.zone_live_project_level_idx;
DROP INDEX core.level_live_building_idx;
DROP INDEX core.building_live_project_idx;
DROP INDEX core.zone_live_name_uq;
ALTER TABLE core.zone ADD CONSTRAINT zone_project_id_name_key UNIQUE (project_id, name);
DROP INDEX core.level_live_name_uq;
ALTER TABLE core.level ADD CONSTRAINT level_building_id_name_key UNIQUE (building_id, name);
DROP INDEX core.building_live_name_uq;
ALTER TABLE core.building ADD CONSTRAINT building_project_id_name_key UNIQUE (project_id, name);

DELETE FROM core.source_system WHERE code = 'bim';
