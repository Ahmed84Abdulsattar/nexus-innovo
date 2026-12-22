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
--     per run. NULL = connected, no data yet. retired_at = the source link was removed; a row is never deleted.
--   * No index besides the key: at most 500 projects x 7 modules. fillfactor 70: the live rows are updated after every
--     poll and no updated column is indexed, so the updates stay on their page (HOT), as on telemetry.latest_packet.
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
--       - last_data_at is never cleared or moved back.
--     Worker, migrator and superuser sessions pass untouched. A login must not be a member of both app roles: the
--     trigger would treat it as the API.
--
-- Feature flags: project.trips and project.cctv (off). project.bim now names what it turns on in phase 2.
--
-- Backfill (phase 1 data): an 'equipment' and an 'energy' row for every project that has a source: a link in force
-- (core.project_source, not unlinked and not retired) or an asset of that source placed in it (an admin can place an
-- asset by hand, so a project can show equipment without a link). Only projects that are not retired and source
-- systems that are enabled (the local 'sample' source has no feed). last_data_at comes from the stored packets:
--   - equipment: the newest reading (telemetry.latest_packet.ts, the newest stored packet of an asset) of the project's
--     physical assets (core.asset.kind = 'physical', ADR 0009), retired ones left out;
--   - energy: the same over its energy assets (asset type category 'energy', the rule of the phase 1 energy box).
-- A reading counts only when the asset's open project period owns it (S3-09, "history stays with its project": taken
-- since the period started, or the period is the asset's first), so a project never shows the time of a reading an
-- asset sent while it belonged to another project. No reading = NULL (connected, no data yet).
-- poll_interval_seconds stays NULL: the worker writes it with its first run (P2-03).
-- telemetry.packet is not read: latest_packet already holds the newest packet time of every asset.
--
-- Down: drops the table (its grants and triggers go with it) and the guard function, removes the two flags and puts
-- the old description of project.bim back. Lossy only for what the worker can write again from the stored data.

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
UPDATE core.feature_flag SET description = 'Site layout: model, floor plans, zones (phase 2)' WHERE key = 'project.bim';

WITH connected AS (
  SELECT ps.project_id, ps.source_system
    FROM core.project_source ps
   WHERE ps.unlinked_at IS NULL AND ps.retired_at IS NULL
  UNION
  SELECT a.project_id, a.source_system
    FROM core.asset a
   WHERE a.project_id IS NOT NULL AND a.retired_at IS NULL
),
newest AS (
  SELECT a.project_id, a.source_system,
         max(lp.ts)                                      AS equipment_at,
         max(lp.ts) FILTER (WHERE t.category = 'energy') AS energy_at
    FROM core.asset a
    JOIN telemetry.latest_packet lp ON lp.asset_id = a.id
    JOIN core.asset_project_period cur
      ON cur.asset_id = a.id AND cur.valid_to IS NULL AND cur.project_id = a.project_id
    LEFT JOIN core.asset_type t ON t.id = a.asset_type_id
   WHERE a.project_id IS NOT NULL AND a.retired_at IS NULL AND a.kind = 'physical'
     AND (lp.ts >= cur.valid_from
          OR NOT EXISTS (SELECT 1 FROM core.asset_project_period old
                          WHERE old.asset_id = a.id AND old.valid_to IS NOT NULL))
   GROUP BY a.project_id, a.source_system
)
INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind, last_data_at)
SELECT c.project_id, m.module_key, c.source_system, 'live',
       CASE m.module_key WHEN 'equipment' THEN n.equipment_at ELSE n.energy_at END
  FROM connected c
  JOIN core.project p        ON p.id = c.project_id AND p.retired_at IS NULL
  JOIN core.source_system s  ON s.code = c.source_system AND s.enabled
  CROSS JOIN (VALUES ('equipment'), ('energy')) AS m(module_key)
  LEFT JOIN newest n         ON n.project_id = c.project_id AND n.source_system = c.source_system;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

DROP TABLE core.project_module;
DROP FUNCTION core.project_module_api_guard();
DELETE FROM core.feature_flag WHERE key IN ('project.trips', 'project.cctv');
UPDATE core.feature_flag SET description = 'BIM digital twin (phase 3)' WHERE key = 'project.bim';
