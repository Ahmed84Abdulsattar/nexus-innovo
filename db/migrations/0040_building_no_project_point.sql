-- building_no_project_point (P2-48c review M1; Q767; docs/06 section 3 item 28).
--
-- Number 0040: it follows 0039_analyze_event_parents (P2-EVENTS-READ). If another branch takes 0040 before this one merges, this
-- file takes the next free number at the merge. It depends on 0028 (the column and its check) only.
--
-- core.building.footprint_missing_reason gains 'no_project_point': the shape fill does not store an outline for a
-- project that has neither a point nor a boundary, because nothing can show that the outline stands at the project
-- (a model at a default location would otherwise be drawn wherever that is). The zone sync already says the same
-- with the same word (Q643, Q704). The read side gives the stored reason as it is.
--
-- The check is replaced by the same list plus the new word. Every row that passed the old check passes the new one,
-- so the up changes no row and cannot fail on the data.
--
-- Down REFUSES (SQLSTATE 55000) while a building stores 'no_project_point', and changes no row: a row is never
-- deleted or rewritten by a migration (CLAUDE.md rule 8). The operator clears those reasons first (the shape fill
-- writes them again after the up).
--
-- No grant changes. Lock: ALTER TABLE on core.building (ACCESS EXCLUSIVE while the rows are checked; one row per
-- building, a few thousand at most). lock_timeout bounds the wait.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE core.building
  DROP CONSTRAINT building_footprint_missing_reason_chk,
  ADD CONSTRAINT building_footprint_missing_reason_chk CHECK (
    footprint_missing_reason IN ('no_georeference', 'outline_not_readable', 'geometry_invalid', 'too_far_from_project', 'no_project_point')
  );

-- Down Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM core.building WHERE footprint_missing_reason = 'no_project_point';
  IF n > 0 THEN
    RAISE EXCEPTION 'building_no_project_point down: % building(s) store the reason no_project_point, which the old check refuses; the migration changes no row. Clear those reasons first.', n
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

ALTER TABLE core.building
  DROP CONSTRAINT building_footprint_missing_reason_chk,
  ADD CONSTRAINT building_footprint_missing_reason_chk CHECK (
    footprint_missing_reason IN ('no_georeference', 'outline_not_readable', 'geometry_invalid', 'too_far_from_project')
  );
