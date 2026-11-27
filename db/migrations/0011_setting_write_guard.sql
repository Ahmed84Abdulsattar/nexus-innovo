-- setting_write_guard (S8-01 item 2, Q53; security review of PR #42, M1 and M2).
--   * nexus_api can write core.setting, and the DATOMS quota is shared by the whole organisation (ADR 0005).
--     The settings admin screen (S9) will only offer an allowlist of keys (packages/shared/src/settings.ts),
--     but that is application code. This trigger makes the database refuse the sensitive keys to the API
--     whatever the code does: budget.*, poll.* (it holds poll.subset_external_ids), retention.*,
--     catalogue.retire_*, privacy.*, linking.*, and access.admin_check_recent_days.
--   * "The API" is not `current_user = 'nexus_api'`: in Azure the API logs in as an Entra principal that is a
--     MEMBER of nexus_api. The guard tests membership, and lets through anyone who is also a member of
--     nexus_migrator (the administrator, db:migrate and the seeds run as it). The worker is not a member of
--     nexus_api, so it is not affected.
--   * Both the old and the new key are checked, so a guarded key cannot be renamed into an editable one or
--     the other way round.
--   * Least privilege: UPDATE on core.setting is limited to the columns an edit changes (value, updated_at).
--   * display.offline_after_seconds is seeded (86400, ADR 0013; S4-03 reads it) and the INTERIM wording of
--     display.stale_after_seconds is dropped. Both are admin-editable (packages/shared/src/settings.ts).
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
  k text;
BEGIN
  IF to_regrole('nexus_api') IS NULL
     OR NOT pg_has_role(current_user, 'nexus_api', 'MEMBER')
     OR (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')) THEN
    RETURN NEW;
  END IF;
  FOREACH k IN ARRAY ARRAY[lower(btrim(NEW.key)), CASE WHEN TG_OP = 'UPDATE' THEN lower(btrim(OLD.key)) END] LOOP
    IF k IS NULL THEN CONTINUE; END IF;
    IF k LIKE 'budget.%'
       OR k LIKE 'poll.%'
       OR k LIKE 'retention.%'
       OR k LIKE 'catalogue.retire\_%'
       OR k LIKE 'privacy.%'
       OR k LIKE 'linking.%'
       OR k = 'access.admin_check_recent_days' THEN
      RAISE EXCEPTION 'core.setting key "%" is deploy-only: the API role may not write it (docs/06 section 8, Q53)', k
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER setting_guard_write
  BEFORE INSERT OR UPDATE ON core.setting
  FOR EACH ROW EXECUTE FUNCTION core.guard_setting_write();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE UPDATE ON core.setting FROM nexus_api;
    GRANT UPDATE (value, updated_at) ON core.setting TO nexus_api;
  END IF;
END $$;

-- Down Migration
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
