-- zone_boundary (P2-51; ADR 0026; docs/06 section 3; P2-31 review N4, Q539).
--
-- Number 0034: P2-39 holds 0033; P2-51 lands before P2-50, which takes 0035 (orchestrator, 2026-12-29). It depends on
-- 0028_spatial_phase2 only.
--
-- A zone's boundary is a clean GeoJSON geometry or nothing:
--
--   * core.zone.boundary: zone_boundary_chk. NULL (no outline), or a JSON object with exactly the two members "type"
--     and "coordinates", where type is 'Polygon' or 'MultiPolygon' and coordinates is an array, at most 64 KB as
--     text. So no "crs", no "bbox", no Feature and no other geometry can be stored, and a value can never carry
--     anything but an outline. Like building_footprint_chk, with the two members named.
--     The worker checks the geometry itself before it stores one (closed rings, the ring direction of RFC 7946,
--     the ranges of longitude and latitude: cleanZoneBoundary of @nexus/shared); the database checks the shape and
--     the size.
--     Up REFUSES (SQLSTATE 55000) while a zone has a boundary that is not of this shape. No such row should exist:
--     nothing wrote a boundary before P2-51 (the API has no grant, and the zone sync is this task). A row is never
--     deleted or rewritten by a migration (CLAUDE.md rule 8).
--
--   * zone_bim_model_idx: the zones of one model, live or retired, by bim_ref ->> 'modelId', rows of the model only
--     (source_system 'bim'). The zone sync reads a model's zones with it (BimZoneStore.storedZones, retired rows
--     included, so a room that is back is revived on its row) and retires the zones of a retired model with it
--     (retireOrphans). Without it both read every zone of the model rows: 20,000 assets and 500 sites can mean
--     hundreds of thousands of rooms.
--
-- No grant changes: the worker already has INSERT and UPDATE on boundary (0028), and the API reads.
-- Locks: one ALTER TABLE and one CREATE INDEX on core.zone (ACCESS EXCLUSIVE and SHARE, short: the table is empty
-- or small before the first zone sync, so the index is not built CONCURRENTLY). lock_timeout bounds the wait.
--
-- Down: drops the index and the check. No row changes.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n
    FROM core.zone
   WHERE boundary IS NOT NULL
     AND NOT (
       CASE
         WHEN jsonb_typeof(boundary) <> 'object' THEN false
         WHEN boundary - ARRAY['type', 'coordinates'] <> '{}'::jsonb THEN false
         WHEN jsonb_typeof(boundary -> 'type') IS DISTINCT FROM 'string' THEN false
         WHEN jsonb_typeof(boundary -> 'coordinates') IS DISTINCT FROM 'array' THEN false
         ELSE (boundary ->> 'type') IN ('Polygon', 'MultiPolygon') AND octet_length(boundary::text) <= 65536
       END);
  IF n > 0 THEN
    RAISE EXCEPTION 'zone_boundary up: % zone(s) have a boundary that is not a GeoJSON Polygon or MultiPolygon with only "type" and "coordinates"; the migration changes no row. Set those boundaries to NULL first.', n
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

ALTER TABLE core.zone
  -- CASE: each step is reached only when the ones before it hold, so no step sees a NULL or a value of the wrong
  -- type, and the ELSE is never NULL (a CHECK lets NULL through).
  ADD CONSTRAINT zone_boundary_chk CHECK (
    boundary IS NULL
    OR CASE
         WHEN jsonb_typeof(boundary) <> 'object' THEN false
         WHEN boundary - ARRAY['type', 'coordinates'] <> '{}'::jsonb THEN false
         WHEN jsonb_typeof(boundary -> 'type') IS DISTINCT FROM 'string' THEN false
         WHEN jsonb_typeof(boundary -> 'coordinates') IS DISTINCT FROM 'array' THEN false
         ELSE (boundary ->> 'type') IN ('Polygon', 'MultiPolygon') AND octet_length(boundary::text) <= 65536
       END
  );

CREATE INDEX zone_bim_model_idx ON core.zone ((bim_ref ->> 'modelId')) WHERE source_system = 'bim';

-- Down Migration
SET LOCAL lock_timeout = '5s';

DROP INDEX core.zone_bim_model_idx;
ALTER TABLE core.zone DROP CONSTRAINT zone_boundary_chk;
