-- spatial_phase2 (P2-05; docs/proposals/phase2/05-architecture.md sections 8.3, 8.5 and 8.11).
--
-- The spatial tables of migration 0001 (core.building, core.level, core.zone) get their first writers in phase 2: a
-- published model version fills buildings and levels, and an admin draws zones. This migration changes only what those
-- writers need. No row is written, changed or deleted, and no project, site or folder is named.
--
--   * Source system 'bim': the model registry of Nexus (migration 0028). A building and a level that a published
--     model version made carry source_system = 'bim' and an external_id built from the model id (05 section 8.5), and
--     the site_layout row of core.project_module names it. It is a source inside Nexus, so no connector polls it.
--   * Names are unique among LIVE rows only. The three table constraints of 0001 become partial unique indexes
--     WHERE retired_at IS NULL, so a retired building, level or zone no longer blocks its name for good (rows are
--     retired and never deleted, CLAUDE.md rule 8):
--       - core.building  (project_id, name)             building_live_name_uq
--       - core.level     (building_id, name)            level_live_name_uq
--       - core.zone      (project_id, level_id, name)   zone_live_name_uq, NULLS NOT DISTINCT
--     A zone name is now unique per level, not per project: two levels can each have a "Room 101". NULLS NOT DISTINCT
--     makes the site-wide zones (level_id NULL) one group, so two live site zones cannot share a name either.
--     Names are compared exactly as stored (the API trims and cleans them, P2-31).
--   * core.zone gains created_by, updated_by (who drew and who last changed it; NULL on a row no user made) and
--     updated_at (touch trigger zone_touch). Existing rows get the time of this migration as updated_at: adding a
--     column with the default now() does not rewrite the table.
--   * The shape of a building, for the light 3D blocks on the map (orchestrator, 2026-12-24): the project's own
--     buildings are drawn from an outline plus a height, with the floors stacked, and a click on a floor opens that
--     floor's 2D view. core.building gains
--       - footprint          a GeoJSON Polygon or MultiPolygon in WGS 84 (longitude, latitude), at most 64 KB as text.
--                            The database checks only that it is an object of one of the two types; the API checks
--                            the geometry (rings, point count, crossings).
--       - footprint_source   'drawn' (an admin drew it) or 'model' (read from the model). NULL exactly when the
--                            footprint is NULL, both ways (Q480).
--       - base_elevation_m   the ground level of the building, in metres.
--       - height_m           the height above the base, above 0 and at most 1,000 m.
--       - shape_updated_at, shape_updated_by   when and who last changed the shape (NULL: nobody, or a job).
--     core.level gains height_m (above 0, at most 100 m). A floor's slice runs from its elevation_m to the next
--     level's elevation_m, or to its own height_m for the top level.
--     core.level also gains elevation_source: 'model' (read from the model) or 'admin' (an admin typed it). NULL
--     exactly when elevation_m is NULL (Q480). The one backfill of this migration: a level that already has an
--     elevation gets 'admin'. That is a fact, not a guess: until now only the admin API and an administrator could
--     write a level (the worker had no write on the table), and no model was ever read.
--     Every one of these is NULL when it is not known. Nothing is guessed (CLAUDE.md rule 1): a building with no
--     height is a flat outline, a level with no elevation has no slice. No default, no backfill.
--   * integration.link_todo.entity_type also accepts 'camera', 'material_status' and 'bim_source_project' (the to-do
--     items of the media, materials and bim source tasks). A technical list owned by Nexus, like the four of 0001.
--     LINK_TODO_ENTITY_TYPES of @nexus/shared gains each word with the task that first writes it.
--   * Locks: every statement here takes ACCESS EXCLUSIVE on a small table for a moment (the three spatial tables are
--     empty in phase 1 outside the benchmark seed; link_todo holds a few hundred rows and its CHECK is re-validated in
--     one scan). The foreign keys of the zone columns also take SHARE ROW EXCLUSIVE on access.app_user. All of it is
--     held until the migration run commits; lock_timeout (5 s) bounds the wait to GET each lock. Deploys stop the
--     worker before migrating (runbook).
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`): nexus_api may also UPDATE core.zone.updated_by.
-- created_by is written at INSERT only (the API has table INSERT on core.zone since 0001) and is never updated;
-- updated_at is stamped by the trigger. Both nexus_api (an admin draws or corrects a shape) and nexus_worker (the
-- source sync fills it from the Autodesk model, P2-37) may UPDATE the six shape columns of core.building and
-- core.level.height_m and elevation_source. That is the worker's first and only write to the spatial tables: it still
-- cannot insert a row, rename or retire one, or touch a zone. It has no UPDATE on core.level.elevation_m, so by
-- itself it can only relabel the source of an elevation that is already stored (Q458).
--
-- Down: puts the three table constraints and the old CHECK back and drops the zone columns (who drew and who changed
-- a zone is lost; the zones stay) and the shape columns (every footprint and height and the source of every elevation
-- is lost; the buildings, the levels and their elevations stay). It REFUSES, and changes nothing, while the data needs the new rules:
--   - two rows that share a name under the old rule (a retired row and a live one, or two zones on different levels);
--   - a linking to-do item of one of the three new entity types;
--   - any row that names the source system 'bim' (the foreign keys refuse the DELETE): buildings and levels of a
--     published model, a core.project_module row. Nothing is deleted to make the down pass.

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
  ADD COLUMN created_by uuid CONSTRAINT zone_created_by_fkey REFERENCES access.app_user(id),
  ADD COLUMN updated_by uuid CONSTRAINT zone_updated_by_fkey REFERENCES access.app_user(id),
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
  ADD COLUMN base_elevation_m numeric(8,2),
  ADD COLUMN height_m numeric(7,2) CONSTRAINT building_height_chk CHECK (height_m > 0 AND height_m <= 1000),
  ADD COLUMN footprint_source text CONSTRAINT building_footprint_source_chk CHECK (footprint_source IN ('drawn', 'model')),
  ADD COLUMN shape_updated_at timestamptz,
  ADD COLUMN shape_updated_by uuid CONSTRAINT building_shape_updated_by_fkey REFERENCES access.app_user(id),
  ADD CONSTRAINT building_footprint_source_pair_chk CHECK ((footprint IS NULL) = (footprint_source IS NULL));

ALTER TABLE core.level
  ADD COLUMN height_m numeric(6,2) CONSTRAINT level_height_chk CHECK (height_m > 0 AND height_m <= 100),
  ADD COLUMN elevation_source text CONSTRAINT level_elevation_source_chk CHECK (elevation_source IN ('model', 'admin'));
-- Levels written before this migration came from the admin API or an administrator (see the header).
UPDATE core.level SET elevation_source = 'admin' WHERE elevation_m IS NOT NULL;
ALTER TABLE core.level
  ADD CONSTRAINT level_elevation_source_pair_chk CHECK ((elevation_m IS NULL) = (elevation_source IS NULL));

ALTER TABLE integration.link_todo DROP CONSTRAINT link_todo_entity_type_check;
ALTER TABLE integration.link_todo ADD CONSTRAINT link_todo_entity_type_check
  CHECK (entity_type IN ('site', 'asset', 'asset_type', 'status_value', 'camera', 'material_status', 'bim_source_project'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT UPDATE (updated_by) ON core.zone TO nexus_api;
    GRANT UPDATE (footprint, base_elevation_m, height_m, footprint_source, shape_updated_at, shape_updated_by)
      ON core.building TO nexus_api;
    GRANT UPDATE (height_m, elevation_source) ON core.level TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT UPDATE (footprint, base_elevation_m, height_m, footprint_source, shape_updated_at, shape_updated_by)
      ON core.building TO nexus_worker;
    GRANT UPDATE (height_m, elevation_source) ON core.level TO nexus_worker;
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
  IF EXISTS (SELECT 1 FROM integration.link_todo
              WHERE entity_type IN ('camera', 'material_status', 'bim_source_project')) THEN
    RAISE EXCEPTION '0027_spatial_phase2 down: linking to-do items of a phase 2 entity type exist. Nothing was changed.'
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

ALTER TABLE integration.link_todo DROP CONSTRAINT link_todo_entity_type_check;
ALTER TABLE integration.link_todo ADD CONSTRAINT link_todo_entity_type_check
  CHECK (entity_type IN ('site', 'asset', 'asset_type', 'status_value'));

ALTER TABLE core.level DROP COLUMN height_m, DROP COLUMN elevation_source;
ALTER TABLE core.building
  DROP COLUMN footprint, DROP COLUMN base_elevation_m, DROP COLUMN height_m, DROP COLUMN footprint_source,
  DROP COLUMN shape_updated_at, DROP COLUMN shape_updated_by;

DROP TRIGGER zone_touch ON core.zone;
ALTER TABLE core.zone DROP COLUMN created_by, DROP COLUMN updated_by, DROP COLUMN updated_at;

DROP INDEX core.zone_live_name_uq;
ALTER TABLE core.zone ADD CONSTRAINT zone_project_id_name_key UNIQUE (project_id, name);
DROP INDEX core.level_live_name_uq;
ALTER TABLE core.level ADD CONSTRAINT level_building_id_name_key UNIQUE (building_id, name);
DROP INDEX core.building_live_name_uq;
ALTER TABLE core.building ADD CONSTRAINT building_project_id_name_key UNIQUE (project_id, name);

DELETE FROM core.source_system WHERE code = 'bim';
