-- building_shape_unit (P2-48b; ADR 0026; docs/06 section 3 item 28; the P2-48a review note in docs/sprints/P2.md).
--
-- Number 0037, FOR NOW: P2-50b (PR #40) takes 0036_worker_columns_floor_plan_item_idx and merges first. If another
-- branch takes 0037 before this one merges, this file takes the next free number at the merge. It depends on 0028
-- (the shape columns) and 0029 (shape_source_version_id's foreign key) only.
--
-- The shape of a building is ONE UNIT FROM ONE VERSION (05 section 7.2a). The worker's shape fill
-- (apps/worker/src/jobs/bim-shape-fill/) writes the outline or the reason there is none, its kind and source, the
-- height, the version and the time together, in one statement. building_shape_unit_chk makes the database hold it:
--
--   * shape_updated_at and shape_source_version_id are set together, or neither;
--   * an outline or a reason exactly when they are set: a written unit always says what it is (an outline, or why
--     there is none), and a row that was never written has neither. The API (P2-48a) answers such a row with
--     not_read_yet, which is never stored.
--
-- The height is not tied in: it is a value of the unit like the kind, and the worker writes it only in a unit. A
-- check on it would add nothing the shape fill does not already hold, and the read side gives it as stored.
--
-- With the pair checks of 0028 (an outline exactly when its source and its kind are set, never an outline and a
-- reason together) the safety nets of the API's read (building-shape.ts) can never fire.
--
-- Up REFUSES (SQLSTATE 55000) while a building breaks the rule, and changes no row. No such row should exist:
-- nothing wrote a shape before the shape fill (the API has no grant, P2-52, and the shape fill is this task). A row
-- is never deleted or rewritten by a migration (CLAUDE.md rule 8).
--
-- No grant changes: the worker already has UPDATE on every shape column (0028), and the API reads.
-- Lock: one ALTER TABLE ADD CONSTRAINT on core.building (ACCESS EXCLUSIVE while the rows are checked; the table holds
-- one row per building, a few thousand at most). lock_timeout bounds the wait.
--
-- Down: drops the check. No row changes.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n
    FROM core.building
   WHERE NOT (
     (shape_updated_at IS NULL) = (shape_source_version_id IS NULL)
     AND (footprint IS NOT NULL OR footprint_missing_reason IS NOT NULL) = (shape_source_version_id IS NOT NULL));
  IF n > 0 THEN
    RAISE EXCEPTION 'building_shape_unit up: % building(s) have shape columns that are not one written unit (an outline or a reason exactly when shape_updated_at and shape_source_version_id are set); the migration changes no row. Put those rows right first.', n
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

ALTER TABLE core.building
  ADD CONSTRAINT building_shape_unit_chk CHECK (
    (shape_updated_at IS NULL) = (shape_source_version_id IS NULL)
    AND (footprint IS NOT NULL OR footprint_missing_reason IS NOT NULL) = (shape_source_version_id IS NOT NULL)
  );

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE core.building DROP CONSTRAINT building_shape_unit_chk;
