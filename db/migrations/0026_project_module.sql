-- project_module (P2-02; docs/proposals/phase2/05-architecture.md sections 7.1, 8.3, 8.4 and 8.11).
--
-- core.project_module: one row per project, module and source. The read model behind the blinking pin and the tab
-- list of a project: the worker stores when each feed last delivered data, the API decides stale and live when it
-- reads (ADR 0013 rule 2, with the feed's own poll interval). No screen scans telemetry to build the map.
--
--   * module_key is a short technical list owned by Nexus, like core.asset.kind. It mirrors MODULE_KEYS of
--     packages/shared/src/schemas/modules.ts (apps/api/test/module-keys-mirror.test.ts compares the two). A new module
--     is a migration that replaces project_module_key_chk, and the same change adds the key to MODULE_KEYS.
--   * feed_kind: only a 'live' feed can make a pin blink. poll_interval_seconds is the feed's current interval, written
--     by the worker; a static feed (an upload, a published model) has none.
--   * last_data_at only moves forward: every writer writes GREATEST(old, new), in one set-based INSERT ... ON CONFLICT
--     per run. NULL = connected, no data yet. A row is never deleted.
--   * retired_at: the project no longer has data of this kind from this source (for equipment and energy: no asset left that is not retired, Q375); for a static module, the API retired it.
--   * No index besides the key: at most 500 projects x 7 modules. fillfactor 70, as on telemetry.latest_packet: the
--     live rows are updated after every poll and no updated column is indexed, so an update can stay on its page (HOT)
--     whenever the page has room. The free 30% makes that likely, it does not promise it: a page fills up between two
--     prunings and the update then goes to another page, which costs one index entry and nothing else. 50 was not
--     chosen: the rows are about 100 bytes, so 30% of a page already holds some 25 new versions, and the table is too
--     small for the difference to be measured. Not benchmarked; no index was added.
--   * Locks: the two foreign keys take SHARE ROW EXCLUSIVE on core.project and core.source_system, and the lock is
--     held until the migration run commits (db:migrate runs every pending migration in one transaction). Reads go on;
--     writes to those two tables wait. lock_timeout (5 s) bounds the wait to GET the locks, not the time they are held:
--     deploys stop the worker before migrating (runbook), and the backfill is one statement over core.asset.
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration self-contained):
--   * nexus_worker: SELECT, INSERT, UPDATE. No DELETE.
--   * nexus_api: SELECT. INSERT of (project_id, module_key, source_system, feed_kind, last_data_at) and UPDATE of
--     (last_data_at, retired_at) only: never connected_at (no backdating), the poll interval or the key of a row.
--     A grant cannot say "only these rows" and there is no row-level security (decided), so the trigger
--     project_module_api_guard does, for API sessions only (membership of nexus_api and not of nexus_migrator,
--     current_user or session_user: the 0011, 0020 and 0023 pattern; SECURITY INVOKER, pinned search_path;
--     SQLSTATE 42501):
--       - only the modules the API feeds itself, 'materials' (an applied import) and 'site_layout' (a published model
--         version), and only as feed_kind 'static', so an API session can never make a pin blink;
--       - last_data_at is never cleared or moved back, and never set more than 5 minutes in the future (the API
--         stamps it itself, and could not correct a future time afterwards).
--     Worker, migrator and superuser sessions pass untouched. A login must not be a member of both app roles: the
--     trigger would treat it as the API.
--
-- Feature flags: project.trips and project.cctv (off). project.bim now names what it turns on in phase 2, and
-- project.gallery no longer names CCTV, which has its own flag.
--
-- Backfill (phase 1 data; Q375, orchestrator 2026-12-22): a module row exists only where the project has real data of
-- that kind, so a module with nothing behind it gets no tab. A link alone (core.project_source) makes no row.
--   - equipment: the project has at least one physical asset that is not retired (core.asset.kind = 'physical',
--     ADR 0009; energy assets are physical assets too, 05 section 7.1);
--   - energy: it has at least one energy asset that is not retired (a physical asset whose asset type has category
--     'energy', the rule of the phase 1 energy box). Site-level records (kind = 'site_metric') never count.
-- One row per project, module and source system of those assets. Only projects that are not retired and source
-- systems that are enabled (the local 'sample' source has no feed).
-- last_data_at is the newest reading of those assets (telemetry.latest_packet.ts, the newest stored packet of an
-- asset; telemetry.packet is not read). A reading counts only when the asset's open project period owns it (S3-09,
-- "history stays with its project": taken since the period started, or the period is the asset's first), so a project
-- never shows the time of a reading an asset sent while it belonged to another project. No such reading = NULL
-- (connected, no data yet). poll_interval_seconds stays NULL: the worker writes it with its first run.
--
-- Rules the worker's freshness step (P2-03) shares with this backfill (Q377, accepted; docs/06 section 3 item 20):
--   1. the same two definitions of equipment and energy assets, and the same "not retired, enabled source" rules;
--   2. the same period condition on every reading;
--   3. a NULL poll_interval_seconds means "no interval known": the reader uses display.stale_after_seconds alone;
--   4. last_data_at is a device time and GREATEST keeps it for ever, so a reading the poll refuses as too far in the
--      future (isTooFarInFuture) must never reach it.
--
-- Down: drops the table (its grants and triggers go with it) and the guard function, removes the two flags and puts
-- the old descriptions of project.bim and project.gallery back (each only where the text is still the one this
-- migration wrote, so a description an admin changed is kept; the up is conditional in the same way).
-- Lossy. The worker can write the equipment and energy rows again from the stored data, and the other live and
-- catalogue rows with its next runs. It cannot bring back: the materials and site_layout rows, which only the API
-- writes (once P2-09 and P2-12 exist: until the next import or publish, those modules lose their tab), the
-- connected_at of any row, and the enabled state of project.trips and project.cctv (both come back off).

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE core.project_module (
  project_id            uuid NOT NULL REFERENCES core.project(id),
  module_key            text NOT NULL
                        CONSTRAINT project_module_key_chk
                        CHECK (module_key IN ('equipment', 'energy', 'site_layout', 'manpower', 'trips', 'materials', 'cctv')),
  source_system         text NOT NULL REFERENCES core.source_system(code),
  feed_kind             text NOT NULL
                        CONSTRAINT project_module_feed_kind_chk CHECK (feed_kind IN ('live', 'catalogue', 'static')),
  poll_interval_seconds int
                        CONSTRAINT project_module_poll_interval_chk
                        CHECK (poll_interval_seconds IS NULL OR (poll_interval_seconds > 0 AND feed_kind <> 'static')),
  connected_at          timestamptz NOT NULL DEFAULT now(),
  last_data_at          timestamptz,
  last_checked_at       timestamptz,
  retired_at            timestamptz,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_module_pkey PRIMARY KEY (project_id, module_key, source_system)
) WITH (fillfactor = 70);

CREATE TRIGGER project_module_touch BEFORE UPDATE ON core.project_module
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE FUNCTION core.project_module_api_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
BEGIN
  IF to_regrole('nexus_api') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_api', 'MEMBER')
        AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_api', 'MEMBER')
        AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  -- The OLD test is defence in depth: the API's column grants do not let it change module_key or feed_kind, so OLD
  -- equals NEW there today. It keeps a row of another module closed even if a later grant widens the columns.
  IF NEW.module_key NOT IN ('materials', 'site_layout') OR NEW.feed_kind <> 'static'
     OR (TG_OP = 'UPDATE' AND (OLD.module_key NOT IN ('materials', 'site_layout') OR OLD.feed_kind <> 'static')) THEN
    RAISE EXCEPTION 'core.project_module: the API writes only the static rows of materials and site_layout; every other module is the worker''s (docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.last_data_at IS NOT NULL
     AND (NEW.last_data_at IS NULL OR NEW.last_data_at < OLD.last_data_at) THEN
    RAISE EXCEPTION 'core.project_module: last_data_at only moves forward (docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The API stamps the time itself (an import applied, a version published), so it is never ahead of the clock. A time
  -- in the future could not be corrected by the API afterwards (forward only). 5 minutes allow for clock differences.
  -- clock_timestamp(), not now(): now() is the start of the transaction, so a long one would refuse a correct time.
  IF NEW.last_data_at > clock_timestamp() + interval '5 minutes'
     AND (TG_OP = 'INSERT' OR NEW.last_data_at IS DISTINCT FROM OLD.last_data_at) THEN
    RAISE EXCEPTION 'core.project_module: last_data_at is more than 5 minutes in the future (docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_module_api_guard BEFORE INSERT OR UPDATE ON core.project_module
  FOR EACH ROW EXECUTE FUNCTION core.project_module_api_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT SELECT ON core.project_module TO nexus_api;
    GRANT INSERT (project_id, module_key, source_system, feed_kind, last_data_at) ON core.project_module TO nexus_api;
    GRANT UPDATE (last_data_at, retired_at) ON core.project_module TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT SELECT, INSERT, UPDATE ON core.project_module TO nexus_worker;
  END IF;
END $$;

INSERT INTO core.feature_flag (key, enabled, description) VALUES
  ('project.trips', false, 'Trips: vehicle movement (phase 2)'),
  ('project.cctv',  false, 'CCTV: camera list and live view (phase 2)')
ON CONFLICT (key) DO NOTHING;
-- Only where the description is still the seeded one: a text an admin changed is kept.
UPDATE core.feature_flag SET description = 'Site layout: model, floor plans, zones (phase 2)'
 WHERE key = 'project.bim' AND description = 'BIM digital twin (phase 3)';
UPDATE core.feature_flag SET description = 'Gallery, drone library (phase 2)'
 WHERE key = 'project.gallery' AND description = 'Gallery, drone library, CCTV overlay (phase 2)';

WITH placed AS (
  SELECT a.project_id, a.source_system,
         coalesce(t.category = 'energy', false) AS is_energy,
         (SELECT lp.ts
            FROM telemetry.latest_packet lp
            JOIN core.asset_project_period cur
              ON cur.asset_id = lp.asset_id AND cur.valid_to IS NULL AND cur.project_id = a.project_id
           WHERE lp.asset_id = a.id
             AND (lp.ts >= cur.valid_from
                  OR NOT EXISTS (SELECT 1 FROM core.asset_project_period old
                                  WHERE old.asset_id = a.id AND old.valid_to IS NOT NULL))) AS owned_ts
    FROM core.asset a
    JOIN core.project p       ON p.id = a.project_id AND p.retired_at IS NULL
    JOIN core.source_system s ON s.code = a.source_system AND s.enabled
    LEFT JOIN core.asset_type t ON t.id = a.asset_type_id
   WHERE a.retired_at IS NULL AND a.kind = 'physical'
)
INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind, last_data_at)
SELECT pl.project_id, m.module_key, pl.source_system, 'live', max(pl.owned_ts)
  FROM placed pl
  CROSS JOIN (VALUES ('equipment'), ('energy')) AS m(module_key)
 WHERE m.module_key = 'equipment' OR pl.is_energy
 GROUP BY pl.project_id, m.module_key, pl.source_system;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

DROP TABLE core.project_module;
DROP FUNCTION core.project_module_api_guard();
DELETE FROM core.feature_flag WHERE key IN ('project.trips', 'project.cctv');
UPDATE core.feature_flag SET description = 'BIM digital twin (phase 3)'
 WHERE key = 'project.bim' AND description = 'Site layout: model, floor plans, zones (phase 2)';
UPDATE core.feature_flag SET description = 'Gallery, drone library, CCTV overlay (phase 2)'
 WHERE key = 'project.gallery' AND description = 'Gallery, drone library (phase 2)';
