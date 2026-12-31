-- bim_model_sync (P2-50; ADR 0026 decisions 5 to 7; docs/06 section 3 item 27).
--
-- Number 0035: 0034 went to 0034_zone_boundary (P2-51), which merged first. The number is set again at the merge if
-- another branch took it. It depends on 0029, 0031, 0032 and 0033 (not on 0034).
--
-- What the automatic model sync needs (the steps of bim-source-sync in apps/worker/src/jobs/bim-model-sync/):
--
--   * bim.source_project.job_number: the project's own code AS THE SOURCE REPORTS IT (Q490). The worker links a
--     source project to the Nexus project whose core.project.code is exactly equal, and to no other. NULL = the
--     source reports none: the project is not linked. Never a name.
--   * bim.source_project.job_number_misses (review M2): complete project lists in a row that reported ANOTHER valid
--     code for the project, or none. One bad read never changes job_number, so a link is never lost on one read:
--     the stored code (and the link) is kept until catalogue.retire_after_misses such reads in a row, then the
--     newest reported value is taken. A read that reports the stored code sets it back to 0.
--   * bim.source_item.model_sync_failed_at (review L4): when the model sync last failed on this file (the database
--     refused its rows). The file is tried again 24 hours later, not at every run; a good sync clears it.
--   * bim.model_version_guard: one more step, retired -> syncing. A version that was retired because the source
--     stopped listing it comes back ON THE SAME ROW when the source lists it again (review N5): the two unique
--     keys of a version (its number and its source id) leave no room for a second row. From syncing it becomes
--     ready like any other version. Nothing else of the guard changes.
--   * the feature flag project.bim is turned on: the site layout routes answer for every project, and a project
--     shows the module only when the worker has written its core.project_module row (it has a model). Until the
--     worker is wired to Autodesk (Q527) no project has one, so no screen changes.
--
-- Lock: ADD COLUMN with no default, or with a constant default, is a catalog change. lock_timeout bounds the wait.
--
-- Down: the flag is set off, the state before this migration. Whether an admin turned it on again by hand later
-- cannot be told, so that choice is not kept. The guard gets its old text back. The three columns are dropped: the
-- next project list reads job_number again, and the miss count and the failure mark start again from nothing. No
-- lossy-down guard, for the same reason as 0033. A version that is syncing after it was retired stays as it is;
-- the old guard takes every step from syncing.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE bim.source_project ADD COLUMN job_number text
  CONSTRAINT source_project_job_number_len_chk CHECK (char_length(job_number) BETWEEN 1 AND 100);
ALTER TABLE bim.source_project ADD COLUMN job_number_misses int NOT NULL DEFAULT 0
  CONSTRAINT source_project_job_number_misses_chk CHECK (job_number_misses >= 0);
ALTER TABLE bim.source_item ADD COLUMN model_sync_failed_at timestamptz;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT INSERT (job_number) ON bim.source_project TO nexus_worker;
    GRANT UPDATE (job_number, job_number_misses) ON bim.source_project TO nexus_worker;
    GRANT UPDATE (model_sync_failed_at) ON bim.source_item TO nexus_worker;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION bim.model_version_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
BEGIN
  is_api := to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  is_worker := to_regrole('nexus_worker') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_worker', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_worker', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  IF NOT is_api AND NOT is_worker THEN
    RETURN NEW;
  END IF;

  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  IF is_api THEN
    RAISE EXCEPTION 'bim.model_version: only the worker writes a version (ADR 0026; docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'syncing' THEN
      RAISE EXCEPTION 'bim.model_version: a new version is syncing (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  -- A reason belongs to a failed version. A version that is retired from failed keeps the reason it had: it is not
  -- changed and not cleared, at the retirement or after it. Nothing else carries one.
  IF NEW.status = 'retired' AND OLD.status IN ('failed', 'retired') THEN
    IF NEW.failure_reason IS DISTINCT FROM OLD.failure_reason THEN
      RAISE EXCEPTION 'bim.model_version: a retired version keeps the failure reason it had, or none (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.failure_reason IS NOT NULL AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION 'bim.model_version: only a failed version has a failure reason (status "%"; docs/06 section 3)', NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) NOT IN (
       ('syncing', 'ready'), ('syncing', 'failed'), ('syncing', 'retired'),
       ('failed', 'syncing'), ('failed', 'retired'),
       ('ready', 'superseded'), ('ready', 'retired'),
       ('superseded', 'ready'), ('superseded', 'retired'),
       ('retired', 'syncing')) THEN
    RAISE EXCEPTION 'bim.model_version: status "%" to "%" is not a step of the sync (docs/06 section 3)', OLD.status, NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

UPDATE core.feature_flag SET enabled = true WHERE key = 'project.bim';

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
-- No lossy-down guard: job_number is a read copy, and the next project list reads it again; the other two columns
-- are bookkeeping of the worker.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

UPDATE core.feature_flag SET enabled = false WHERE key = 'project.bim';

CREATE OR REPLACE FUNCTION bim.model_version_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
BEGIN
  is_api := to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  is_worker := to_regrole('nexus_worker') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_worker', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_worker', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  IF NOT is_api AND NOT is_worker THEN
    RETURN NEW;
  END IF;

  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  IF is_api THEN
    RAISE EXCEPTION 'bim.model_version: only the worker writes a version (ADR 0026; docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'syncing' THEN
      RAISE EXCEPTION 'bim.model_version: a new version is syncing (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  -- A reason belongs to a failed version. A version that is retired from failed keeps the reason it had: it is not
  -- changed and not cleared, at the retirement or after it. Nothing else carries one.
  IF NEW.status = 'retired' AND OLD.status IN ('failed', 'retired') THEN
    IF NEW.failure_reason IS DISTINCT FROM OLD.failure_reason THEN
      RAISE EXCEPTION 'bim.model_version: a retired version keeps the failure reason it had, or none (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.failure_reason IS NOT NULL AND NEW.status <> 'failed' THEN
    RAISE EXCEPTION 'bim.model_version: only a failed version has a failure reason (status "%"; docs/06 section 3)', NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) NOT IN (
       ('syncing', 'ready'), ('syncing', 'failed'), ('syncing', 'retired'),
       ('failed', 'syncing'), ('failed', 'retired'),
       ('ready', 'superseded'), ('ready', 'retired'),
       ('superseded', 'ready'), ('superseded', 'retired')) THEN
    RAISE EXCEPTION 'bim.model_version: status "%" to "%" is not a step of the sync (docs/06 section 3)', OLD.status, NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE bim.source_item DROP COLUMN model_sync_failed_at;
ALTER TABLE bim.source_project DROP COLUMN job_number_misses;
ALTER TABLE bim.source_project DROP COLUMN job_number;

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;
