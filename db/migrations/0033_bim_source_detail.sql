-- bim_source_detail (P2-39; ADR 0025 decision 4, ADR 0026; docs/06 section 3 item 25).
--
-- Number 0033: the next free one after 0032_bim_source (db:migrate runs with checkOrder). It depends on 0032 only.
--
-- Three columns for the step of bim-source-sync that reads what is INSIDE a tracked file's newest version (its sheets
-- and views, its levels, and which 2D view shows which level):
--
--   * bim.source_version.detail_read_at: when the worker read this version's views and levels TO THE END (a complete
--     read of a converted version). NULL = not read yet, not converted yet, or the last read dropped a row: the step
--     reads the version again at its next run. It is how "this version is done" is known without a call, also for a
--     file that has no view and no level at all.
--   * bim.source_version.detail_tried_at: when the worker last tried that read and it did not end complete. The step
--     reads such a version again a day later, and versions never tried go first.
--   * bim.source_level.plan_view_id: the 2D view that THE MODEL'S OWN DATA ties to this level (a viewport that names
--     the level, never a name; Q492). NULL = the model ties no view to it: the level has no plan. A composite foreign
--     key with source_item_id keeps the view a view of the same file. The tie is kept here, on the source side,
--     because a level of the catalogue exists before its core.level row does (P2-50 makes that one): bim.floor_plan
--     needs a core.level, so the link is written from this column once the level exists.
--
-- Grants (db/roles.sql carries the same): nexus_worker gains UPDATE (detail_read_at, detail_tried_at) on bim.source_version, and
-- INSERT (plan_view_id) and UPDATE (plan_view_id) on bim.source_level. nexus_api gains nothing: it has SELECT on
-- bim.source_version (so it can read detail_read_at) and none on bim.source_level.
--
-- Locks: two ALTER TABLE ... ADD COLUMN with no default (no rewrite) and one foreign key on a column that is NULL in
-- every row (nothing to check). lock_timeout bounds the wait.
--
-- Down: drops the three columns. Nothing is lost that the source does not still say: the next run of the step reads the
-- versions again and writes the same values. No row is deleted.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE bim.source_version ADD COLUMN detail_read_at timestamptz;
-- When the worker last tried to read this version and did NOT end complete. Such a version is read again a day
-- later, not at every run (review L1). NULL = never tried, or done. Worker only.
ALTER TABLE bim.source_version ADD COLUMN detail_tried_at timestamptz;

ALTER TABLE bim.source_level ADD COLUMN plan_view_id uuid;
ALTER TABLE bim.source_level ADD CONSTRAINT source_level_plan_view_fk
  FOREIGN KEY (plan_view_id, source_item_id) REFERENCES bim.source_view (id, source_item_id);
-- The levels a view is the plan of: read when a view is retired, and it backs the foreign key.
CREATE INDEX source_level_plan_view_idx ON bim.source_level (plan_view_id) WHERE plan_view_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT UPDATE (detail_read_at, detail_tried_at) ON bim.source_version TO nexus_worker;
    GRANT INSERT (plan_view_id) ON bim.source_level TO nexus_worker;
    GRANT UPDATE (plan_view_id) ON bim.source_level TO nexus_worker;
  END IF;
END $$;

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
-- No lossy-down guard (orchestrator 2026-12-29): the columns are a read copy, and the next run reads them again.
SET LOCAL lock_timeout = '5s';

DROP INDEX bim.source_level_plan_view_idx;
ALTER TABLE bim.source_level DROP CONSTRAINT source_level_plan_view_fk;
ALTER TABLE bim.source_level DROP COLUMN plan_view_id;
ALTER TABLE bim.source_version DROP COLUMN detail_tried_at;
ALTER TABLE bim.source_version DROP COLUMN detail_read_at;

SET LOCAL lock_timeout = DEFAULT;
