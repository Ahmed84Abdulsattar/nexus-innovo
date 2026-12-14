-- data_issue_reports (DI-02; S8-04; Q64 answered by Ahmed on 2026-12-04, Q95 on 2026-12-07; ADR 0016; plan
-- docs/sprints/Q64-data-issue.md section 3 "DI-02"). Numbered 0021 after 0020 (D21-06d); the runner accepts a gap.
--
-- A data issue report is a note written by a signed-in user about data they saw. Nexus stores it and shows it in-app
-- to the holders of data_issue.read whose scope includes the report's project. It is never a DATOMS event and changes
-- no data (ADR 0016 section 1).
--
--   * events.data_issue: one row per report, never deleted (no DELETE grant to anyone; Q74 "no purge"). Not
--     partitioned: a few rows a day. In the `events` schema because that is the notifications area, but NOT in
--     events.event: that table stays "DATOMS events exactly as reported", and its fill-once trigger, worker grants,
--     redaction and partitions must never cover user text (ADR 0016 option (a), rejected).
--       project_id    the project the report is about, checked in the reporter's scope by the API at creation; the
--                     report stays with it after the asset moves (ADR 0012 rule for site events). Never updated.
--       asset_id      optional; never updated.
--       parameter_key optional, 1 to 128 characters, only with an asset (no value is stored, only the key).
--       data_from/to  optional: the reading time (data_from only) or the chart range the reporter looked at.
--       context       where it was sent from (^[a-z_]{1,32}$); the values are the shared zod enum
--                     (dataIssueContextSchema), so a new place needs no migration.
--       description   1 to 1,000 characters, cleaned by the API (dataIssueTextSchema) before insert.
--       reported_by   from the token, never the body (the API's INSERT grant names it, the API code sets it).
--       status        'open' | 'resolved'. Open: resolved_at, resolved_by and resolution_note are all NULL.
--                     Resolved: resolved_at and resolved_by set, note 1 to 1,000 characters or NULL
--                     (CHECK data_issue_resolution_chk, stricter than the plan's equality: an open report carries
--                     no half-cleared resolution).
--       updated_at    touch trigger.
--     No ON DELETE CASCADE anywhere: a project, asset or user is never deleted (retired_at / is_active), and a
--     report must not vanish with one.
--     Indexes (new, empty table, so no CONCURRENTLY): (project_id, reported_at DESC) for the recipients' list,
--     (reported_by, reported_at DESC) for "mine" and the per-user limits, and a partial (project_id, reported_at DESC)
--     WHERE status = 'open' for the unread count. EXPLAIN ANALYZE on 100,000 reports (docs/06 section 7, and the
--     DI-02 commit): 0.02 to 0.44 ms with them, 2.4 to 7.9 ms without. DI-04 benches the endpoints
--     (db/bench/screens.ts).
--   * events.data_issue_read: per-user read state (user_id, data_issue_id, read_at), primary key (user_id,
--     data_issue_id). Rows are never deleted. No ON DELETE CASCADE.
--   * Permissions (access.permission) and role grants (access.role_permission). The keys are data; the API and web
--     never name a role (ADR 0016 section 2):
--       data_issue.report   admin, leadership, project_manager, site_user, viewer (Q95: every role may report)
--       data_issue.read     admin, leadership, project_manager
--       data_issue.resolve  admin, leadership, project_manager (Q95)
--     Admin's three rows are inserted explicitly: the schema seed "SELECT 'admin', key FROM access.permission" runs
--     only on a fresh schema. The access triggers send NOTIFY nexus_access (scope all) when this commits, so every API
--     access cache is refreshed.
--   * Settings (deploy-only, DEPLOY_ONLY_SETTING_KEYS; parsed by parseDataIssueSettings in @nexus/shared):
--       data_issue.max_per_user_per_hour  10  1 to 100
--       data_issue.max_per_user_per_day   30  1 to 1,000, and at least the hourly value
--       data_issue.unread_window_days     30  1 to 365
--   * Settings guard: core.guard_setting_write() (0011) already refuses every key outside its four-key allowlist to a
--     member of nexus_api. It is replaced here with one added block that refuses the prefix `data_issue.` (trimmed,
--     any case) by name, before the allowlist, so the abuse limits stay closed even if a later migration widens the
--     allowlist by mistake (plan item 6). The rest of the body is unchanged; the down restores the 0011 body.
--   * Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration
--     self-contained, like 0015 and 0020):
--       nexus_api     SELECT on both tables (also from the schema-wide grant of roles.sql);
--                     INSERT (project_id, asset_id, parameter_key, data_from, data_to, context, description,
--                     reported_by) on events.data_issue: never id, reported_at (no backdating), status or the
--                     resolution columns on insert;
--                     UPDATE (status, resolved_at, resolved_by, resolution_note, updated_at) on events.data_issue:
--                     never the report itself (description, reported_by, reported_at, project_id, asset_id,
--                     parameter_key, data_from, data_to, context);
--                     INSERT (user_id, data_issue_id) on events.data_issue_read: read_at is always now() (narrower
--                     than the plan's table-wide INSERT; nothing needs to choose read_at);
--                     no UPDATE on data_issue_read, no DELETE and no TRUNCATE on either.
--       nexus_worker  nothing on either table, not even SELECT (roles.sql grants SELECT on the whole events schema
--                     to the worker, so it revokes both tables after that grant). The worker never reads user text.
--
-- Down: drops both tables (LOSSY: every report and read row is lost; ADR 0016 "How to reverse"), deletes the role
-- grants, the three permissions and the three settings, and restores the 0011 guard body.
-- db:migrate runs every migration in one transaction (singleTransaction), so SET LOCAL lock_timeout makes a busy
-- core.project, core.asset or access.app_user (the foreign keys take a SHARE ROW EXCLUSIVE lock) fail the run after
-- 5 s instead of queueing every reader behind it.

-- Up Migration
SET LOCAL lock_timeout = '5s';

CREATE TABLE events.data_issue (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES core.project(id),
  asset_id        uuid REFERENCES core.asset(id),
  parameter_key   text,
  data_from       timestamptz,
  data_to         timestamptz,
  context         text NOT NULL,
  description     text NOT NULL,
  reported_by     uuid NOT NULL REFERENCES access.app_user(id),
  reported_at     timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'open',
  resolved_at     timestamptz,
  resolved_by     uuid REFERENCES access.app_user(id),
  resolution_note text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT data_issue_parameter_key_len_chk CHECK (char_length(parameter_key) BETWEEN 1 AND 128),
  CONSTRAINT data_issue_parameter_needs_asset_chk CHECK (parameter_key IS NULL OR asset_id IS NOT NULL),
  CONSTRAINT data_issue_data_range_chk CHECK (data_to IS NULL OR (data_from IS NOT NULL AND data_to > data_from)),
  CONSTRAINT data_issue_context_chk CHECK (context ~ '^[a-z_]{1,32}$'),
  CONSTRAINT data_issue_description_len_chk CHECK (char_length(description) BETWEEN 1 AND 1000),
  CONSTRAINT data_issue_status_chk CHECK (status IN ('open', 'resolved')),
  CONSTRAINT data_issue_resolution_chk CHECK (
    (status = 'open' AND resolved_at IS NULL AND resolved_by IS NULL AND resolution_note IS NULL)
    OR (status = 'resolved' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
  ),
  CONSTRAINT data_issue_resolution_note_len_chk CHECK (char_length(resolution_note) BETWEEN 1 AND 1000)
);
CREATE INDEX data_issue_project_time_idx  ON events.data_issue (project_id, reported_at DESC);
CREATE INDEX data_issue_reporter_time_idx ON events.data_issue (reported_by, reported_at DESC);
CREATE INDEX data_issue_open_project_time_idx ON events.data_issue (project_id, reported_at DESC) WHERE status = 'open';
CREATE TRIGGER data_issue_touch BEFORE UPDATE ON events.data_issue
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE events.data_issue_read (
  user_id        uuid NOT NULL REFERENCES access.app_user(id),
  data_issue_id  uuid NOT NULL REFERENCES events.data_issue(id),
  read_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, data_issue_id)
);

INSERT INTO access.permission (key, description) VALUES
  ('data_issue.report',   'Report a data issue about a project, asset or value you can see'),
  ('data_issue.read',     'Receive data issue reports for your projects'),
  ('data_issue.resolve',  'Mark data issue reports resolved or open')
ON CONFLICT (key) DO NOTHING;
INSERT INTO access.role_permission (role_code, permission_key) VALUES
  ('admin','data_issue.report'),('admin','data_issue.read'),('admin','data_issue.resolve'),
  ('leadership','data_issue.report'),('leadership','data_issue.read'),('leadership','data_issue.resolve'),
  ('project_manager','data_issue.report'),('project_manager','data_issue.read'),('project_manager','data_issue.resolve'),
  ('site_user','data_issue.report'),
  ('viewer','data_issue.report')
ON CONFLICT DO NOTHING;

INSERT INTO core.setting (key, value, description) VALUES
  ('data_issue.max_per_user_per_hour', '10', 'The most data issue reports one user may send in a rolling hour (429 above). 1 to 100. Deploy-only (ADR 0016).'),
  ('data_issue.max_per_user_per_day',  '30', 'The most data issue reports one user may send in a rolling 24 hours (429 above). 1 to 1,000, and at least data_issue.max_per_user_per_hour. Deploy-only (ADR 0016).'),
  ('data_issue.unread_window_days',    '30', 'Unread data issue counts include only open reports this recent (days). 1 to 365. Read by the API. Deploy-only (ADR 0016).')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION core.guard_setting_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  lo numeric;
  hi numeric;
  n numeric;
BEGIN
  IF to_regrole('nexus_api') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.key IS DISTINCT FROM OLD.key THEN
    RAISE EXCEPTION 'core.setting key "%" cannot be renamed by the API role', OLD.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Data issue limits are deploy-only by name (migration 0021, ADR 0016), whatever the allowlist below says.
  IF starts_with(lower(btrim(NEW.key)), 'data_issue.') THEN
    RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (data issue limits, ADR 0016)', NEW.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  CASE NEW.key
    WHEN 'display.stale_after_seconds'   THEN lo := 60;   hi := 3600;
    WHEN 'display.offline_after_seconds' THEN lo := 3600; hi := 2592000;
    WHEN 'catalogue.interval_minutes'    THEN lo := 15;   hi := 1440;
    WHEN 'audit.sign_in_gap_minutes'     THEN lo := 5;    hi := 1440;
    ELSE
      RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (docs/06 section 8, Q53)', NEW.key
        USING ERRCODE = 'insufficient_privilege';
  END CASE;
  IF jsonb_typeof(NEW.value) IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'core.setting key "%" must be a number', NEW.key USING ERRCODE = 'check_violation';
  END IF;
  n := (NEW.value #>> '{}')::numeric;
  IF n <> trunc(n) OR n < lo OR n > hi THEN
    RAISE EXCEPTION 'core.setting key "%" must be a whole number from % to %', NEW.key, lo, hi
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE ALL ON events.data_issue, events.data_issue_read FROM nexus_api;
    GRANT SELECT ON events.data_issue, events.data_issue_read TO nexus_api;
    GRANT INSERT (project_id, asset_id, parameter_key, data_from, data_to, context, description, reported_by)
      ON events.data_issue TO nexus_api;
    GRANT UPDATE (status, resolved_at, resolved_by, resolution_note, updated_at) ON events.data_issue TO nexus_api;
    GRANT INSERT (user_id, data_issue_id) ON events.data_issue_read TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE ALL ON events.data_issue, events.data_issue_read FROM nexus_worker;
  END IF;
END $$;

-- Down Migration
-- LOSSY: every data issue report and read row is dropped with its table.
DROP TABLE events.data_issue_read;
DROP TABLE events.data_issue;
DELETE FROM access.role_permission
 WHERE permission_key IN ('data_issue.report', 'data_issue.read', 'data_issue.resolve');
DELETE FROM access.permission
 WHERE key IN ('data_issue.report', 'data_issue.read', 'data_issue.resolve');
DELETE FROM core.setting
 WHERE key IN ('data_issue.max_per_user_per_hour', 'data_issue.max_per_user_per_day', 'data_issue.unread_window_days');

CREATE OR REPLACE FUNCTION core.guard_setting_write() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  lo numeric;
  hi numeric;
  n numeric;
BEGIN
  IF to_regrole('nexus_api') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_api', 'MEMBER')
        AND NOT (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.key IS DISTINCT FROM OLD.key THEN
    RAISE EXCEPTION 'core.setting key "%" cannot be renamed by the API role', OLD.key
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  CASE NEW.key
    WHEN 'display.stale_after_seconds'   THEN lo := 60;   hi := 3600;
    WHEN 'display.offline_after_seconds' THEN lo := 3600; hi := 2592000;
    WHEN 'catalogue.interval_minutes'    THEN lo := 15;   hi := 1440;
    WHEN 'audit.sign_in_gap_minutes'     THEN lo := 5;    hi := 1440;
    ELSE
      RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (docs/06 section 8, Q53)', NEW.key
        USING ERRCODE = 'insufficient_privilege';
  END CASE;
  IF jsonb_typeof(NEW.value) IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'core.setting key "%" must be a number', NEW.key USING ERRCODE = 'check_violation';
  END IF;
  n := (NEW.value #>> '{}')::numeric;
  IF n <> trunc(n) OR n < lo OR n > hi THEN
    RAISE EXCEPTION 'core.setting key "%" must be a whole number from % to %', NEW.key, lo, hi
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
