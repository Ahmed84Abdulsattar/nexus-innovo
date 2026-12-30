-- worker_columns_floor_plan_item_idx (P2-50b; P2-52 security review; docs/06 section 3 item 20 and section 9).
--
-- The worker's grant on core.project_module was table-wide (INSERT and UPDATE of every column, migration 0026). It
-- is the only writer, and two steps write the table, so the grant is narrowed to the columns they write:
--
--   * jobs/module-freshness.step.ts (phase 1, equipment and energy): INSERT of the key, feed_kind,
--     poll_interval_seconds, last_data_at and last_checked_at; on conflict UPDATE of last_data_at,
--     poll_interval_seconds, last_checked_at and retired_at; and UPDATE of retired_at.
--   * jobs/bim-model-sync/model-sync-step.ts (P2-50, site_layout): INSERT of the key, feed_kind, last_data_at and
--     last_checked_at; on conflict UPDATE of last_data_at, last_checked_at and retired_at; and UPDATE of retired_at.
--
-- So the worker never writes connected_at (its default is the time of the insert) and never changes the key of a
-- row (project_id, module_key, source_system) or its feed_kind after the insert. updated_at is set by the trigger
-- project_module_touch, which needs no grant. poll_interval_seconds is in the UPDATE list because the freshness step
-- writes it on conflict (Q674). The API keeps SELECT only (P2-52). Nobody has DELETE.
--
-- REVOKE of a table privilege also takes back the column privileges of that kind, so the order is REVOKE, then GRANT.
-- roles.sql says the same (it is applied after every migration run).
--
-- Also (P2-50b review L4): bim.floor_plan gets floor_plan_live_item_idx, the live links of one file. The API's
-- bim.api_source_item asks "has this file a live link?" for each file it shows, and the buildings answer reads the
-- links of each model's file; without it both read every live link (10,000 at the design target).
--
-- And (P2-50b re-check L2) two changes so that bim.api_source_item reads one project's files by index:
--   * source_project_project_idx, the source projects of a Nexus project, live or not: the view does not filter
--     p.retired_at, so source_project_live_project_idx cannot serve it and the planner read the whole table;
--   * in the view, the model's project is compared with IS NOT DISTINCT FROM instead of =. Both sides are NOT NULL
--     (bim.model.project_id, and the view keeps p.project_id IS NOT NULL), so the rows are the same. The difference
--     is for the planner: an EXISTS whose only outer references are = can be turned into a hashed subplan, which
--     reads every row of bim.model, and it chose that for a file with no live link; with this condition only the
--     per-file lookup by model_source_key remains. The columns, the grants and security_barrier stay.
--
-- Down: the table-wide INSERT and UPDATE of migration 0026 come back, the view is as migration 0032 made it, and the
-- two indexes go. Nothing is lost: no row changes.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT, UPDATE ON core.project_module FROM nexus_worker;
    GRANT INSERT (project_id, module_key, source_system, feed_kind, poll_interval_seconds, last_data_at, last_checked_at)
      ON core.project_module TO nexus_worker;
    GRANT UPDATE (poll_interval_seconds, last_data_at, last_checked_at, retired_at)
      ON core.project_module TO nexus_worker;
  END IF;
END $$;

CREATE INDEX floor_plan_live_item_idx ON bim.floor_plan (source_item_id) WHERE retired_at IS NULL;
CREATE INDEX source_project_project_idx ON bim.source_project (project_id) WHERE project_id IS NOT NULL;

CREATE OR REPLACE VIEW bim.api_source_item WITH (security_barrier = true) AS
  SELECT i.id, p.project_id, i.external_id, i.name, i.file_type, i.latest_version_no, i.retired_at
    FROM bim.source_item i
    JOIN bim.source_project p ON p.id = i.source_project_id
   WHERE i.kind = 'file'
     AND p.project_id IS NOT NULL
     AND (EXISTS (SELECT 1 FROM bim.floor_plan f WHERE f.source_item_id = i.id AND f.retired_at IS NULL)
          OR EXISTS (SELECT 1 FROM bim.model m
                      WHERE m.source_system = p.source_system AND m.external_id = i.external_id
                        AND m.project_id IS NOT DISTINCT FROM p.project_id AND m.retired_at IS NULL));

-- Down Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT, UPDATE ON core.project_module FROM nexus_worker;
    GRANT INSERT, UPDATE ON core.project_module TO nexus_worker;
  END IF;
END $$;

-- As migration 0032 made it.
CREATE OR REPLACE VIEW bim.api_source_item WITH (security_barrier = true) AS
  SELECT i.id, p.project_id, i.external_id, i.name, i.file_type, i.latest_version_no, i.retired_at
    FROM bim.source_item i
    JOIN bim.source_project p ON p.id = i.source_project_id
   WHERE i.kind = 'file'
     AND p.project_id IS NOT NULL
     AND (EXISTS (SELECT 1 FROM bim.floor_plan f WHERE f.source_item_id = i.id AND f.retired_at IS NULL)
          OR EXISTS (SELECT 1 FROM bim.model m
                      WHERE m.source_system = p.source_system AND m.external_id = i.external_id
                        AND m.project_id = p.project_id AND m.retired_at IS NULL));

DROP INDEX bim.source_project_project_idx;
DROP INDEX bim.floor_plan_live_item_idx;
