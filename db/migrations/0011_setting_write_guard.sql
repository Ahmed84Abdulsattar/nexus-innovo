-- setting_write_guard (S8-01; Q53; security review of PR #42, M1 and M2; S8-01 review H1, L1, L2).
--   * nexus_api can write core.setting, and the DATOMS quota is shared by the whole organisation (ADR 0005).
--     The settings admin screen (S9) only offers an allowlist of keys (packages/shared/src/settings.ts),
--     but that is application code. This trigger makes the database refuse by DEFAULT: a member of nexus_api
--     may write only the four admin-editable keys, and only a number inside the same bounds as the zod
--     schemas of ADMIN_EDITABLE_SETTINGS (a test compares the two). Every other key, present or future
--     (budget.*, poll.*, retention.*, catalogue.retire_*, privacy.*, linking.*, access.admin_check_recent_days ...),
--     is closed to the API until a migration opens it.
--   * "The API" is not `current_user = 'nexus_api'`: in Azure the API logs in as an Entra principal that is a
--     MEMBER of nexus_api. The guard tests membership of current_user AND of session_user (a SECURITY DEFINER
--     wrapper owned by nexus_migrator changes current_user, not session_user), and lets through only a
--     session that is also a member of nexus_migrator (the administrator, db:migrate and the seeds). The
--     worker is not a member of nexus_api, so it is not affected.
--   * An UPDATE may not change the key.
--   * Least privilege: UPDATE on core.setting is limited to the columns an edit changes (value, updated_at).
--   * display.offline_after_seconds is seeded (86400, ADR 0013; S4-03 reads it) and the INTERIM wording of
--     display.stale_after_seconds is dropped.
--   * public.nexus_environment: the one-row environment marker (local, dev or prod) that `db:migrate` writes
--     and the dev-*.sql seeds, the seed runner and the API and worker at boot read. It is a table, not an
--     ALTER DATABASE setting, because setting a custom GUC on a database needs a superuser and the Azure
--     Flexible Server administrator is not one. A dump or restore carries the row, so a copy of a prod
--     database stays marked prod and the dev seeds still refuse it (fails closed). Only nexus_migrator
--     writes it; nexus_api and nexus_worker may read it.
-- Self-contained: needs only the tables of 0001 and the roles db:migrate creates. db/roles.sql carries the
-- same grants (re-applied after each run).

-- Up Migration
INSERT INTO core.setting (key, value, description) VALUES
  ('display.offline_after_seconds', '86400', 'Asset offline label after this many seconds without a newer packet (ADR 0013). Freshness label only, never a status.')
ON CONFLICT (key) DO NOTHING;
UPDATE core.setting SET description = 'Asset stale label after this many seconds without a newer packet (ADR 0013). Never less than twice the asset type poll interval (ADR 0006). Freshness label only, never a status. Q8: follows DATOMS if it states its own rule.'
 WHERE key = 'display.stale_after_seconds' AND description = 'INTERIM stale rule until DATOMS states its offline rule (open question Q8)';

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

CREATE TRIGGER setting_guard_write
  BEFORE INSERT OR UPDATE ON core.setting
  FOR EACH ROW EXECUTE FUNCTION core.guard_setting_write();

CREATE TABLE public.nexus_environment (
  only_row    boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  environment text NOT NULL CHECK (environment IN ('local', 'dev', 'prod')),
  set_at      timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.nexus_environment FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE UPDATE ON core.setting FROM nexus_api;
    GRANT UPDATE (value, updated_at) ON core.setting TO nexus_api;
    REVOKE ALL ON public.nexus_environment FROM nexus_api;
    GRANT SELECT ON public.nexus_environment TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE ALL ON public.nexus_environment FROM nexus_worker;
    GRANT SELECT ON public.nexus_environment TO nexus_worker;
  END IF;
END $$;

-- Down Migration
DROP TABLE IF EXISTS public.nexus_environment;
DELETE FROM core.setting WHERE key = 'display.offline_after_seconds';
UPDATE core.setting SET description = 'INTERIM stale rule until DATOMS states its offline rule (open question Q8)'
 WHERE key = 'display.stale_after_seconds';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE UPDATE (value, updated_at) ON core.setting FROM nexus_api;
    GRANT UPDATE ON core.setting TO nexus_api;
  END IF;
END $$;
DROP TRIGGER setting_guard_write ON core.setting;
DROP FUNCTION core.guard_setting_write();
