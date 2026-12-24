-- spatial_phase2 (P2-05; docs/proposals/phase2/05-architecture.md sections 8.5 and 8.5a; ADR 0026).
--
-- ADR 0026 (automation first): Nexus shows, it does not record. The spatial tables of migration 0001 (core.building,
-- core.level, core.zone) are read copies that the WORKER fills from the Autodesk model; nobody draws, types or
-- uploads. This migration changes only what that needs. No project, site or folder is named.
--
--   * Source system 'bim': the model registry of Nexus (migration 0028). A building and a level that a model version
--     made carry source_system = 'bim' and an external_id built from the model id (05 section 8.5), and the
--     site_layout row of core.project_module names it. It is a source inside Nexus, so no connector polls it.
--   * Names are unique among LIVE rows only. The three table constraints of 0001 become partial unique indexes
--     WHERE retired_at IS NULL, so a retired building, level or zone no longer blocks its name for good (rows are
--     retired and never deleted, CLAUDE.md rule 8):
--       - core.building  (project_id, name)             building_live_name_uq
--       - core.level     (building_id, name)            level_live_name_uq
--       - core.zone      (project_id, level_id, name)   zone_live_name_uq, NULLS NOT DISTINCT
--     A zone name is now unique per level, not per project: two levels can each have a "Room 101". NULLS NOT DISTINCT
--     makes the site-wide zones (level_id NULL) one group. Names are compared exactly as stored. Whether a model's
--     rooms can share a name on one level is open (Q460): if they can, the zone sync needs this index changed.
--   * core.zone gains updated_at (touch trigger zone_touch). Existing rows get the time of this migration: adding a
--     column with the default now() does not rewrite the table. No created_by and no updated_by: no person makes or
--     changes a zone (ADR 0026).
--   * The shape of a building, for the light 3D blocks on the map: the project's own buildings are drawn from an
--     outline plus a height, with the floors stacked, and a click on a floor opens that floor's 2D view. The worker
--     reads the shape from the model (P2-48). core.building gains
--       - footprint                a GeoJSON Polygon or MultiPolygon in WGS 84 (longitude, latitude), at most 64 KB as
--                                  text. The database checks only that it is an object of one of the two types; the
--                                  worker checks the geometry before it writes.
--       - footprint_source         'model', the only source (ADR 0026). NULL exactly when the footprint is NULL.
--       - footprint_kind           'outline' (the building's real outline) or 'bounding_box' (the model's box). NULL
--                                  exactly when the footprint is NULL.
--       - footprint_missing_reason why there is no outline: 'no_georeference', 'outline_not_readable',
--                                  'geometry_invalid', 'too_far_from_project' or 'not_read_yet'. NULL when there is an
--                                  outline. It may also be NULL with no outline (a building nothing has looked at).
--       - base_elevation_m         the ground level of the building, in metres.
--       - height_m                 the building's physical height: a size above its ground level, NOT an elevation.
--                                  Above 0 and at most 1,000 m.
--       - shape_updated_at         when the worker last wrote the shape.
--     (shape_source_version_id, the model version the shape was read from, is added by migration 0028: its foreign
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
--   * nexus_worker
--       core.building  UPDATE (footprint, footprint_source, footprint_kind, footprint_missing_reason,
--                              base_elevation_m, height_m, shape_updated_at)
--       core.level     UPDATE (elevation_m, elevation_source, height_m)
--       core.zone      INSERT (id, project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
--                      UPDATE (level_id, name, kind, boundary, bim_ref, retired_at)
--     It cannot insert, rename or retire a building or a level yet (Q459: the model sync of P2-50 needs that).
--   * nexus_api
--       core.zone      SELECT only: the INSERT and UPDATE of phase 1 are revoked.
--       core.level     loses UPDATE (elevation_m). Its INSERT becomes a column list without elevation_m,
--                      elevation_source and height_m.
--       core.building  its INSERT becomes a column list without the shape columns. No UPDATE on them.
--     The API keeps its phase 1 grants on the other columns of core.building and core.level (Q459).
--
-- Down: puts the three table constraints back and drops zone.updated_at and the shape columns (every footprint and
-- height and the source of every elevation is lost; the buildings, the levels and their elevations stay). It gives
-- the API role its phase 1 grants back. It REFUSES, and changes nothing, while the data needs the new rules:
--   - two rows that share a name under the old rule (a retired row and a live one, or two zones on different levels);
--   - any row that names the source system 'bim' (the foreign keys refuse the DELETE): buildings, levels and zones of
--     a model, a core.project_module row. Nothing is deleted to make the down pass.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO core.source_system (code, name) VALUES ('bim', 'BIM model registry')
ON CONFLICT (code) DO NOTHING;

ALTER TABLE core.building DROP CONSTRAINT building_project_id_name_key;
CREATE UNIQUE INDEX building_live_name_uq ON core.building (project_id, name) WHERE retired_at IS NULL;

ALTER TABLE core.level DROP CONSTRAINT level_building_id_name_key;
CREATE UNIQUE INDEX level_live_name_uq ON core.level (building_id, name) WHERE retired_at IS NULL;

ALTER TABLE core.zone DROP CONSTRAINT zone_project_id_name_key;
CREATE UNIQUE INDEX zone_live_name_uq ON core.zone (project_id, level_id, name) NULLS NOT DISTINCT
  WHERE retired_at IS NULL;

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
      footprint_missing_reason IN ('no_georeference', 'outline_not_readable', 'geometry_invalid', 'too_far_from_project', 'not_read_yet')
    ),
  ADD COLUMN base_elevation_m numeric(8,2),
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE INSERT, UPDATE ON core.zone FROM nexus_api;
    REVOKE UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone FROM nexus_api;
    REVOKE UPDATE (elevation_m) ON core.level FROM nexus_api;
    REVOKE INSERT ON core.building, core.level FROM nexus_api;
    GRANT INSERT (id, project_id, name, code, bim_ref, source_system, external_id) ON core.building TO nexus_api;
    GRANT INSERT (id, building_id, name, sort_order, bim_ref, source_system, external_id) ON core.level TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT UPDATE (footprint, footprint_source, footprint_kind, footprint_missing_reason, base_elevation_m, height_m,
                  shape_updated_at) ON core.building TO nexus_worker;
    GRANT UPDATE (elevation_m, elevation_source, height_m) ON core.level TO nexus_worker;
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
    RAISE EXCEPTION '0027_spatial_phase2 down: buildings, levels or zones share a name under the old rule (a retired row and a live one, or zones on two levels). Nothing was changed.'
      USING ERRCODE = 'unique_violation';
  END IF;
END $$;

-- The roles first: a column grant goes with its column, the others are taken back or given back by name.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE UPDATE (elevation_m) ON core.level FROM nexus_worker;
    REVOKE INSERT (id, project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
      ON core.zone FROM nexus_worker;
    REVOKE UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone FROM nexus_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE INSERT (id, project_id, name, code, bim_ref, source_system, external_id) ON core.building FROM nexus_api;
    REVOKE INSERT (id, building_id, name, sort_order, bim_ref, source_system, external_id) ON core.level FROM nexus_api;
    GRANT INSERT ON core.building, core.level, core.zone TO nexus_api;
    GRANT UPDATE (elevation_m) ON core.level TO nexus_api;
    GRANT UPDATE (level_id, name, kind, boundary, bim_ref, retired_at) ON core.zone TO nexus_api;
  END IF;
END $$;

ALTER TABLE core.level DROP COLUMN height_m, DROP COLUMN elevation_source;
ALTER TABLE core.building
  DROP COLUMN footprint, DROP COLUMN footprint_source, DROP COLUMN footprint_kind, DROP COLUMN footprint_missing_reason,
  DROP COLUMN base_elevation_m, DROP COLUMN height_m, DROP COLUMN shape_updated_at;

DROP TRIGGER zone_touch ON core.zone;
ALTER TABLE core.zone DROP COLUMN updated_at;

DROP INDEX core.zone_live_name_uq;
ALTER TABLE core.zone ADD CONSTRAINT zone_project_id_name_key UNIQUE (project_id, name);
DROP INDEX core.level_live_name_uq;
ALTER TABLE core.level ADD CONSTRAINT level_building_id_name_key UNIQUE (building_id, name);
DROP INDEX core.building_live_name_uq;
ALTER TABLE core.building ADD CONSTRAINT building_project_id_name_key UNIQUE (project_id, name);

DELETE FROM core.source_system WHERE code = 'bim';
