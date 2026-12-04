-- customer_events (D21-03d; ADR 0015, Q76 answered by Ahmed on 2026-12-04: Notifications come from DATOMS Customer Events).
--   * No new table or column: events.event, events.event_read, events.read_marker and the permission events.read
--     exist since 0001. This migration adds the settings of the events-sync job, narrows one grant and adds one guard.
--   * Settings (core.setting), all deploy-only (packages/shared/src/settings.ts, DEPLOY_ONLY_SETTING_KEYS): the 0011
--     trigger core.guard_setting_write() refuses every member of nexus_api any key outside the four admin-editable
--     numbers, so no request can raise the DATOMS call rate (ADR 0015 section 2, Q53) and the guard needs no change.
--       events.enabled                  true   the dev seed (db/seeds/dev-datoms-scope.sql) sets false
--       events.poll_interval_seconds    60     minimum 60
--       events.lookback_minutes         15     1 to 1,440 (Q81 d)
--       events.sweep_interval_minutes   60     0 = off; else 15 to 1,440
--       events.sweep_hours              24     1 to 168
--       events.backfill_days            7      1 to 31
--       events.max_calls_per_tick       3      1 to 5 (security review L3)
--       events.forbidden_retry_minutes  60     15 to 1,440
--       events.unread_window_days       30     1 to 365 (read by the API)
--     The ranges are enforced by the reader (parseEventsSettings, packages/shared/src/events-settings.ts), which falls
--     back to the default for a bad number and to "off" for a bad or missing events.enabled. The sweep pair is also
--     bounded together: more than 48 sweeps reading the same event (sweep_hours * 60 / sweep_interval_minutes) makes
--     both fall back to their defaults (security review L3), and so does the poll pair when more than 48 polls would
--     read the same event (lookback_minutes * 60 / poll_interval_seconds; security re-check L-d).
--     retention.event_days gets a description that says what it keeps (the value and the 730-day floor are unchanged).
--   * Events never change (ADR 0015 section 3.3). nexus_worker keeps INSERT, and its UPDATE on events.event is narrowed
--     from twelve columns to the two link columns (asset_id, project_id): the worker fills a link that was unknown when
--     the event was stored, nothing else. db/roles.sql carries the same grant (re-applied after each run).
--   * One link at most (security review L1): CHECK event_one_link_check (asset_id IS NULL OR project_id IS NULL). An
--     asset event has only asset_id (its project is found at read time through core.asset_project_period); a site event
--     has only project_id. The table has no rows yet in any environment (nothing writes it before D21-03e), so the
--     validating scan is empty. On the parent of a partitioned table the CHECK applies to every partition.
--   * Fill once: the BEFORE UPDATE row trigger event_guard_worker_update (events.guard_event_worker_update()) refuses,
--     with SQLSTATE 42501, a worker session that changes a link that is already set, sets both links, or changes any
--     other column (the last check matters only if a wider grant ever reaches a worker login). "The worker" is role MEMBERSHIP of
--     current_user or of session_user in nexus_worker (the 0011 pattern: in Azure the worker logs in as an Entra
--     principal that is a member, and a SECURITY DEFINER wrapper changes current_user only), never a name compare.
--     A session that is also a member of nexus_migrator (the administrator, db:migrate, superusers) passes. A row
--     trigger on a partitioned table is cloned to every partition, present and future (PostgreSQL 13 and later).
--   * Partitions (security review L2): db/roles.sql revokes INSERT, UPDATE, DELETE and TRUNCATE on every partition of
--     events.event from nexus_worker and nexus_api, so writes go through the parent and its column grant only.
--   * No index: the read side (D21-04a, D21-04b) uses event_asset_time_idx and event_project_time_idx of 0001. An index
--     is added only with EXPLAIN ANALYZE evidence from the 1 M event benchmark (docs/06 section 7; D21-04g).
-- Self-contained: needs only core.setting and events.event (0001) and the roles db:migrate creates.

-- Up Migration
INSERT INTO core.setting (key, value, description) VALUES
  ('events.enabled',                 'true', 'Read DATOMS Customer Events (ADR 0015). The dev seed sets false. A 403 from the events endpoint switches the job off by itself (events_forbidden); stored events stay readable either way.'),
  ('events.poll_interval_seconds',   '60',   'Poll interval of the recent events window (ADR 0015 section 2), times the budget slow-down. Minimum 60.'),
  ('events.lookback_minutes',        '15',   'Each poll re-reads this many minutes before the end of the last complete window, for events DATOMS records late (recorded_at after generated_at). 1 to 1,440, and at most 48 polls per event with events.poll_interval_seconds (lookback * 60 / interval), or both fall back to their defaults. Q81 (d).'),
  ('events.sweep_interval_minutes',  '60',   'How often the last events.sweep_hours are read again. 0 = off; else 15 to 1,440. With events.sweep_hours, at most 48 sweeps may read an event again (sweep_hours * 60 / this), or both fall back to their defaults.'),
  ('events.sweep_hours',             '24',   'Length of the sweep window (hours). 1 to 168, and at most 48 sweeps per event with events.sweep_interval_minutes.'),
  ('events.backfill_days',           '7',    'Furthest catch-up after an outage or on the first run (days). 1 to 31.'),
  ('events.max_calls_per_tick',      '3',    'DATOMS events calls per tick: poll pages first, then catch-up, then sweep pages. 1 to 5.'),
  ('events.forbidden_retry_minutes', '60',   'After a 403 from the events endpoint (the key lacks events_read, Q77), try one call again this often. 15 to 1,440.'),
  ('events.unread_window_days',      '30',   'The bell and unread=true count only events this recent (days). 1 to 365. Read by the API.')
ON CONFLICT (key) DO NOTHING;

UPDATE core.setting
   SET description = 'Nexus keeps its copy of source events this many days (ADR 0015; DATOMS keeps 365). Floor 730 in the database.'
 WHERE key = 'retention.event_days' AND description = 'Events kept (days)';

CREATE FUNCTION events.guard_event_worker_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF to_regrole('nexus_worker') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_worker', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_worker', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  IF NEW.asset_id IS NOT NULL AND NEW.project_id IS NOT NULL THEN
    RAISE EXCEPTION 'events.event %: an event links to an asset or to a site project, never both (ADR 0015)', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (OLD.asset_id IS NOT NULL AND NEW.asset_id IS DISTINCT FROM OLD.asset_id)
     OR (OLD.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
    RAISE EXCEPTION 'events.event %: the worker may fill an empty link, never change a set one (ADR 0015)', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - 'asset_id' - 'project_id') IS DISTINCT FROM (to_jsonb(OLD) - 'asset_id' - 'project_id') THEN
    RAISE EXCEPTION 'events.event %: events never change; the worker may only fill asset_id and project_id (ADR 0015)', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER event_guard_worker_update
  BEFORE UPDATE ON events.event
  FOR EACH ROW EXECUTE FUNCTION events.guard_event_worker_update();

ALTER TABLE events.event
  ADD CONSTRAINT event_one_link_check CHECK (asset_id IS NULL OR project_id IS NULL);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE UPDATE ON events.event FROM nexus_worker;
    GRANT UPDATE (asset_id, project_id) ON events.event TO nexus_worker;
  END IF;
END $$;

-- Down Migration
-- The grant goes back to the column list of 0001 here. db/roles.sql is re-applied only after `up`, so after a
-- `down` this block is what holds; the roles.sql of a branch without 0015 has the same list.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE UPDATE ON events.event FROM nexus_worker;
    GRANT UPDATE (project_id, asset_id, building_id, level_id, zone_id, category, severity, title, message,
                  source_state, cleared_at, payload) ON events.event TO nexus_worker;
  END IF;
END $$;
ALTER TABLE events.event DROP CONSTRAINT event_one_link_check;
DROP TRIGGER event_guard_worker_update ON events.event;
DROP FUNCTION events.guard_event_worker_update();
UPDATE core.setting
   SET description = 'Events kept (days)'
 WHERE key = 'retention.event_days'
   AND description = 'Nexus keeps its copy of source events this many days (ADR 0015; DATOMS keeps 365). Floor 730 in the database.';
DELETE FROM core.setting WHERE key IN (
  'events.enabled',
  'events.poll_interval_seconds',
  'events.lookback_minutes',
  'events.sweep_interval_minutes',
  'events.sweep_hours',
  'events.backfill_days',
  'events.max_calls_per_tick',
  'events.forbidden_retry_minutes',
  'events.unread_window_days'
);
