-- source_site_admin_retire (D21-06j; Q123 answered by Ahmed on 2026-12-15, option b; docs/07 section 6).
--
-- The admin action "retire this site" (POST /v1/admin/source-sites/{id}/retire) clears a site record that the catalogue
-- sync cannot retire by itself (site_retire_blocked). It does what the sync does: retired_at on the record and on the
-- link in force of that site id. Until now nexus_api could only read core.source_site and could not touch retired_at of
-- core.project_source.
--
--   * Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration
--     self-contained): nexus_api gets UPDATE (retired_at) on core.source_site and on core.project_source. No other
--     column, no INSERT on core.source_site, no DELETE.
--   * core.api_site_retire_guard(), BEFORE UPDATE on both tables when retired_at changes, for API sessions only
--     (membership of nexus_api and not of nexus_migrator, current_user or session_user: the 0011 and 0020 pattern;
--     SECURITY INVOKER, pinned search_path). A column grant cannot say "only from NULL", so the trigger does
--     (SQLSTATE 42501):
--       - a set retired_at is never cleared or moved: only the catalogue sync brings a site back;
--       - a link retires only while it is in force (not unlinked) and its site record is retired, so the record comes
--         first, in the same transaction;
--       - the value is stamped now(), whatever was sent: the wait before a project retires
--         (catalogue.retire_project_after_hours) is measured from it.
--     Worker, migrator and superuser sessions pass untouched. A login must not be a member of both app roles: the
--     trigger would treat it as the API, and a catalogue sync running as it could never bring a site back.
--   * Not checked here: that the site is missing. The rule needs the run history and a setting; the API applies the
--     worker's own rule (db/src/site-retire.ts), and only while the site list is still being read.
--   * What comes back: when the source lists the site again, the next sync brings the record back, and the link too, but
--     only while its project has not retired (24 hours or more later). A retired project does not come back and keeps
--     its link retired. The way back is an admin's: unlink the site, restore the project, link the site again.
--   * Clearing one stuck site ends the safety stop, so the next sync can retire other missing sites by itself, and their
--     projects can follow after 24 hours.
--
-- Down: drops the triggers, the function and the two column grants. No data is touched.

-- Up Migration
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION core.api_site_retire_guard() RETURNS trigger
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
  IF OLD.retired_at IS NOT NULL THEN
    RAISE EXCEPTION '%.% %: the API never clears or moves retired_at; the catalogue sync brings a site back (docs/07 section 6)',
      TG_TABLE_SCHEMA, TG_TABLE_NAME, OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Nested IF: unlinked_at exists only on core.project_source.
  IF TG_TABLE_NAME = 'project_source' THEN
    IF OLD.unlinked_at IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM core.source_site r
                       WHERE r.source_system = OLD.source_system AND r.external_id = OLD.external_id
                         AND r.retired_at IS NOT NULL) THEN
      RAISE EXCEPTION 'core.project_source %: the API retires only the link in force of a retired site record (docs/07 section 6)', OLD.id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  NEW.retired_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER source_site_api_retire BEFORE UPDATE ON core.source_site
  FOR EACH ROW WHEN (NEW.retired_at IS DISTINCT FROM OLD.retired_at)
  EXECUTE FUNCTION core.api_site_retire_guard();
CREATE TRIGGER project_source_api_retire BEFORE UPDATE ON core.project_source
  FOR EACH ROW WHEN (NEW.retired_at IS DISTINCT FROM OLD.retired_at)
  EXECUTE FUNCTION core.api_site_retire_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT UPDATE (retired_at) ON core.source_site TO nexus_api;
    GRANT UPDATE (retired_at) ON core.project_source TO nexus_api;
  END IF;
END $$;

-- Down Migration
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE UPDATE (retired_at) ON core.source_site FROM nexus_api;
    REVOKE UPDATE (retired_at) ON core.project_source FROM nexus_api;
  END IF;
END $$;
DROP TRIGGER project_source_api_retire ON core.project_source;
DROP TRIGGER source_site_api_retire ON core.source_site;
DROP FUNCTION core.api_site_retire_guard();
