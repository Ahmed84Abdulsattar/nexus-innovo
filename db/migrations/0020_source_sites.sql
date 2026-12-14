-- source_sites (D21-06d; Q79 answered by Ahmed on 2026-12-04; ADR 0012 amended by D21-06; plan docs/sprints/D21-06-sites.md).
-- Numbered 0020 although 0018 and 0019 are built on other branches: node-pg-migrate checks the order of what is applied,
-- and the runner accepts the gap.
--
--   * core.source_site: one row per source site (DATOMS List Sites), exactly as last reported: name, site type id and
--     name, position (both or neither), first and last seen, retired_at. It is the RECORD of what the source says about
--     a site, including sites with no link and no assets. Identity and links stay in core.project_source (ADR 0012),
--     which is still the only place that ties a site to a project and is never used for scope. Never deleted: the
--     catalogue sync sets retired_at by the safe-retire rule and clears it when the site comes back (D21-06e). Length
--     checks are upper bounds (the API text limit is 500; a site type id is at most 64 characters). No index beyond the
--     unique one: the design target is 500 sites (docs/06 section 7).
--   * core.project.location_origin and type_origin ('source' | 'admin', NOT NULL DEFAULT 'admin'): who owns the
--     position (latitude and longitude together) and the project type, like state_origin (R-63). Added as the last
--     columns (pg_dump lists columns in creation order). A constant default makes ADD COLUMN instant on PostgreSQL 16.
--     Backfill: a project gets 'source' for a field only when it has its own active 'created' link (unlinked_at IS NULL
--     and linked_at = the project's created_at, true for the 0008 backfill and for the worker's create, which inserts
--     both in one transaction) and that field is NULL today (both coordinates NULL for the position). Every other
--     project keeps 'admin'. Worker-made
--     projects (name only so far) therefore become 'source' for both and are filled by the first sites walk; seeded and
--     admin projects keep what they have. The backfill does not move updated_at (project_touch is off for it).
--   * Trigger project_field_owner (core.project_field_owner(), BEFORE INSERT OR UPDATE on core.project). "The API" and
--     "the worker" are role MEMBERSHIP of current_user or of session_user in nexus_api / nexus_worker (the 0011 pattern:
--     in Azure the apps log in as Entra principals that are members, and a SECURITY DEFINER wrapper changes current_user
--     only), never a name compare. A session user that is also a member of nexus_migrator (the administrator,
--     db:migrate, the seeds, superusers) passes untouched. A member of both app roles gets the worker rules (stricter).
--       API:    an insert always gets 'admin' for both owners and created_at = now() (whatever it sent); an update
--               that changes latitude or longitude sets
--               location_origin = 'admin', one that changes project_type sets type_origin = 'admin'; otherwise the
--               owners keep their old values. The API can never set an owner to 'source'.
--       Worker: an insert gets 'source' for both owners and created_at = now(), a position only as a pair, and is
--               refused (42501) with a
--               retired_at or a state / state_origin other than the defaults ('unknown', 'source'). On update
--               (SQLSTATE 42501): a change of latitude/longitude is refused unless OLD.location_origin = 'source', a
--               change of project_type unless OLD.type_origin = 'source', and either only while the project has an
--               active (not unlinked, not retired) link with feeds_fields; setting either field to NULL is refused (a
--               missing value never clears a stored one, ADR 0012 section 4.4); any change of an owner column is
--               refused; a set retired_at may not be cleared or moved (the worker never un-retires a project, ADR 0012
--               section 4.1.1); retired_at may be set only when the project's own 'created' link (linked_at =
--               the project's created_at: made in the same transaction as the project by the worker, or by the 0008
--               backfill; no app session can choose either: neither role may set linked_at, both INSERT branches stamp
--               created_at = now(), and project_source_worker_insert refuses a worker 'created' link for a project
--               not created in the same transaction) is retired and not unlinked, and no
--               other link is active and not retired (ADR 0012 section 5), and it is then stamped now() whatever value
--               the worker sent; any other column is refused (matters only if a wider grant ever reaches a worker
--               login). Writing an unchanged value is allowed on any owner, so a re-run is safe.
--   * Trigger project_source_worker_insert (core.project_source_worker_insert(), BEFORE INSERT on
--     core.project_source; worker sessions only, same membership test; SECURITY INVOKER, pinned search_path): the
--     worker's column grant includes link_method and feeds_fields, so it refuses (42501) feeds_fields = true on any
--     link but 'created', and a 'created' link unless the project was created in the same transaction
--     (core.project.created_at = now()). The worker's create (apps/worker/src/linking/site-linker.ts) inserts the
--     project and its created link in one transaction; its auto_name links never feed fields.
--   * Grants (db/roles.sql carries the same, re-applied after every `up`; the DO blocks keep this migration
--     self-contained, like 0015 and 0017):
--       nexus_worker  core.project: INSERT (name, latitude, longitude, project_type), UPDATE (latitude, longitude,
--                     project_type, retired_at). core.source_site: SELECT (schema-wide), INSERT (source_system,
--                     external_id, name, site_type_id, site_type_name, latitude, longitude, first_seen_at,
--                     last_seen_at), UPDATE (name, site_type_id, site_type_name, latitude, longitude, last_seen_at,
--                     retired_at). No DELETE.
--       nexus_api     core.source_site: SELECT only (schema-wide). The UPDATE column list on core.project is unchanged:
--                     the owner columns are not granted, the trigger sets them.
--   * Settings (deploy-only, packages/shared/src/settings.ts; the 0011 guard refuses every catalogue.* key but
--     catalogue.interval_minutes to the API role, so it needs no change):
--       catalogue.sites_enabled              true   read the source's site list with each catalogue sync
--       catalogue.retire_max_sites_per_run   1      the most sites one catalogue sync may retire (a count: a fraction
--                                                   of a handful of sites would block every retirement)
--     Read by parseSiteCatalogueSettings (packages/shared/src/settings.ts).
--
-- Down: drops the two triggers and their functions, the owner columns, the table and the settings, and gives the worker back
-- INSERT (name) only and no UPDATE on core.project, the grants and the roles.sql comment of a branch without 0020
-- ("The worker has no UPDATE on core.project at all"). db/roles.sql is re-applied only after `up`, so after a `down`
-- the DO block below is what holds. The down is lossy for the site records (accepted: the next walk reads them again)
-- and for the owners (a later `up` backfills them again from the links).
-- db:migrate runs every migration in one transaction (singleTransaction), so SET LOCAL lock_timeout makes a busy
-- core.project fail the run after 5 s instead of queueing every reader behind the ALTER.

-- Up Migration
SET LOCAL lock_timeout = '5s';

CREATE TABLE core.source_site (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_system  text NOT NULL REFERENCES core.source_system(code),
  external_id    text NOT NULL,
  name           text,
  site_type_id   text,
  site_type_name text,
  latitude       numeric(9,6),
  longitude      numeric(9,6),
  first_seen_at  timestamptz NOT NULL,
  last_seen_at   timestamptz NOT NULL,
  retired_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_site_source_external_uq UNIQUE (source_system, external_id),
  CONSTRAINT source_site_external_id_chk CHECK (external_id = btrim(external_id) AND char_length(external_id) BETWEEN 1 AND 128),
  CONSTRAINT source_site_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 512),
  CONSTRAINT source_site_type_id_len_chk CHECK (char_length(site_type_id) BETWEEN 1 AND 64),
  CONSTRAINT source_site_type_name_len_chk CHECK (char_length(site_type_name) BETWEEN 1 AND 512),
  CONSTRAINT source_site_latitude_chk CHECK (latitude BETWEEN -90 AND 90),
  CONSTRAINT source_site_longitude_chk CHECK (longitude BETWEEN -180 AND 180),
  CONSTRAINT source_site_position_pair_chk CHECK ((latitude IS NULL) = (longitude IS NULL))
);
CREATE TRIGGER source_site_touch BEFORE UPDATE ON core.source_site
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

ALTER TABLE core.project
  ADD COLUMN location_origin text NOT NULL DEFAULT 'admin'
    CONSTRAINT project_location_origin_chk CHECK (location_origin IN ('source', 'admin')),
  ADD COLUMN type_origin text NOT NULL DEFAULT 'admin'
    CONSTRAINT project_type_origin_chk CHECK (type_origin IN ('source', 'admin'));

ALTER TABLE core.project DISABLE TRIGGER project_touch;
UPDATE core.project p
   SET location_origin = CASE WHEN p.latitude IS NULL AND p.longitude IS NULL THEN 'source' ELSE 'admin' END,
       type_origin     = CASE WHEN p.project_type IS NULL THEN 'source' ELSE 'admin' END
 WHERE EXISTS (SELECT 1 FROM core.project_source s
                WHERE s.project_id = p.id AND s.link_method = 'created' AND s.unlinked_at IS NULL
                  AND s.linked_at = p.created_at);
ALTER TABLE core.project ENABLE TRIGGER project_touch;

CREATE FUNCTION core.project_field_owner() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_worker boolean := false;
  is_api boolean := false;
  frozen constant text[] := ARRAY['latitude', 'longitude', 'project_type', 'retired_at', 'updated_at', 'name_changed_at'];
BEGIN
  IF to_regrole('nexus_worker') IS NOT NULL THEN
    is_worker :=
      (pg_has_role(current_user, 'nexus_worker', 'MEMBER')
       AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
      OR
      (pg_has_role(session_user, 'nexus_worker', 'MEMBER')
       AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')));
  END IF;
  IF to_regrole('nexus_api') IS NOT NULL THEN
    is_api :=
      (pg_has_role(current_user, 'nexus_api', 'MEMBER')
       AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
      OR
      (pg_has_role(session_user, 'nexus_api', 'MEMBER')
       AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')));
  END IF;

  IF is_worker THEN
    IF TG_OP = 'INSERT' THEN
      IF (NEW.latitude IS NULL) <> (NEW.longitude IS NULL) THEN
        RAISE EXCEPTION 'core.project: the worker sets a position only as a pair (ADR 0012 section 4.4)'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NEW.retired_at IS NOT NULL OR NEW.state IS DISTINCT FROM 'unknown' OR NEW.state_origin IS DISTINCT FROM 'source' THEN
        RAISE EXCEPTION 'core.project: a project the worker creates starts active, with state unknown from the source (ADR 0012 section 4.1)'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      NEW.location_origin := 'source';
      NEW.type_origin := 'source';
      NEW.created_at := now();
      RETURN NEW;
    END IF;
    IF NEW.location_origin IS DISTINCT FROM OLD.location_origin OR NEW.type_origin IS DISTINCT FROM OLD.type_origin THEN
      RAISE EXCEPTION 'core.project %: the worker may not change who owns a field (ADR 0012 section 4.4)', OLD.id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.latitude IS DISTINCT FROM OLD.latitude OR NEW.longitude IS DISTINCT FROM OLD.longitude THEN
      IF OLD.location_origin IS DISTINCT FROM 'source' THEN
        RAISE EXCEPTION 'core.project %: the position is admin-owned; a source never changes it (ADR 0012 section 4.4)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NEW.latitude IS NULL OR NEW.longitude IS NULL THEN
        RAISE EXCEPTION 'core.project %: a missing value never clears a stored position (ADR 0012 section 4.4)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM core.project_source s WHERE s.project_id = OLD.id AND s.feeds_fields
                        AND s.unlinked_at IS NULL AND s.retired_at IS NULL) THEN
        RAISE EXCEPTION 'core.project %: only an active link that feeds fields may change the position (ADR 0012 section 4.4)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
    IF NEW.project_type IS DISTINCT FROM OLD.project_type THEN
      IF OLD.type_origin IS DISTINCT FROM 'source' THEN
        RAISE EXCEPTION 'core.project %: the project type is admin-owned; a source never changes it (ADR 0012 section 4.4)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NEW.project_type IS NULL THEN
        RAISE EXCEPTION 'core.project %: a missing value never clears a stored project type (ADR 0012 section 4.4)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM core.project_source s WHERE s.project_id = OLD.id AND s.feeds_fields
                        AND s.unlinked_at IS NULL AND s.retired_at IS NULL) THEN
        RAISE EXCEPTION 'core.project %: only an active link that feeds fields may change the project type (ADR 0012 section 4.4)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
    END IF;
    IF NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
      IF OLD.retired_at IS NOT NULL THEN
        RAISE EXCEPTION 'core.project %: the worker never un-retires a project (ADR 0012 section 4.1.1)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      -- ADR 0012 section 5: the project's own created link (made with the project in one transaction: linked_at =
      -- created_at; an app session cannot choose either, see the INSERT branches and core.project_source_worker_insert)
      -- is retired and still linked, and no other link is active and not retired.
      IF NOT EXISTS (SELECT 1 FROM core.project_source s WHERE s.project_id = OLD.id AND s.link_method = 'created'
                        AND s.linked_at = OLD.created_at AND s.unlinked_at IS NULL AND s.retired_at IS NOT NULL)
         OR EXISTS (SELECT 1 FROM core.project_source s WHERE s.project_id = OLD.id
                       AND s.unlinked_at IS NULL AND s.retired_at IS NULL) THEN
        RAISE EXCEPTION 'core.project %: the worker retires only a project a source created, once its created link is retired and no other link is active (ADR 0012 section 5)', OLD.id
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      NEW.retired_at := now();
    END IF;
    IF (to_jsonb(NEW) - frozen) IS DISTINCT FROM (to_jsonb(OLD) - frozen) THEN
      RAISE EXCEPTION 'core.project %: the worker may change only the position, the project type and retired_at', OLD.id
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF is_api THEN
    IF TG_OP = 'INSERT' THEN
      NEW.location_origin := 'admin';
      NEW.type_origin := 'admin';
      NEW.created_at := now();
    ELSE
      NEW.location_origin := CASE
        WHEN NEW.latitude IS DISTINCT FROM OLD.latitude OR NEW.longitude IS DISTINCT FROM OLD.longitude THEN 'admin'
        ELSE OLD.location_origin END;
      NEW.type_origin := CASE
        WHEN NEW.project_type IS DISTINCT FROM OLD.project_type THEN 'admin'
        ELSE OLD.type_origin END;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_field_owner BEFORE INSERT OR UPDATE ON core.project
  FOR EACH ROW EXECUTE FUNCTION core.project_field_owner();

CREATE FUNCTION core.project_source_worker_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
BEGIN
  IF to_regrole('nexus_worker') IS NULL
     OR NOT (
       (pg_has_role(current_user, 'nexus_worker', 'MEMBER')
        AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
       OR
       (pg_has_role(session_user, 'nexus_worker', 'MEMBER')
        AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))
     ) THEN
    RETURN NEW;
  END IF;
  IF NEW.feeds_fields AND NEW.link_method IS DISTINCT FROM 'created' THEN
    RAISE EXCEPTION 'core.project_source: only a link the worker creates with its project may feed fields (ADR 0012 section 4.4)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.link_method = 'created'
     AND (SELECT p.created_at FROM core.project p WHERE p.id = NEW.project_id) IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'core.project_source: the worker makes a created link only for a project it created in the same transaction (ADR 0012 section 4.1)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER project_source_worker_insert BEFORE INSERT ON core.project_source
  FOR EACH ROW EXECUTE FUNCTION core.project_source_worker_insert();

INSERT INTO core.setting (key, value, description) VALUES
  ('catalogue.sites_enabled', 'true', 'Read the source''s site list (DATOMS List Sites) with each catalogue sync (D21-06). false = sites come only from the asset list, as before. A 403 switches it off for that run by itself (sites_forbidden).'),
  ('catalogue.retire_max_sites_per_run', '1', 'The most sites one catalogue sync may retire. If more are due, none is retired and the run records site_retire_blocked. Deploy-only (prefix catalogue.retire_, the 0011 guard).')
ON CONFLICT (key) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT, UPDATE ON core.project FROM nexus_worker;
    GRANT INSERT (name, latitude, longitude, project_type) ON core.project TO nexus_worker;
    GRANT UPDATE (latitude, longitude, project_type, retired_at) ON core.project TO nexus_worker;
    REVOKE ALL ON core.source_site FROM nexus_worker;
    GRANT SELECT ON core.source_site TO nexus_worker;
    GRANT INSERT (source_system, external_id, name, site_type_id, site_type_name, latitude, longitude, first_seen_at, last_seen_at)
      ON core.source_site TO nexus_worker;
    GRANT UPDATE (name, site_type_id, site_type_name, latitude, longitude, last_seen_at, retired_at)
      ON core.source_site TO nexus_worker;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE ALL ON core.source_site FROM nexus_api;
    GRANT SELECT ON core.source_site TO nexus_api;
  END IF;
END $$;

-- Down Migration
SET LOCAL lock_timeout = '5s';

-- The worker's grants on core.project go back to those of 0009 (db/roles.sql of a branch without 0020).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE INSERT, UPDATE ON core.project FROM nexus_worker;
    GRANT INSERT (name) ON core.project TO nexus_worker;
  END IF;
END $$;

DELETE FROM core.setting WHERE key IN ('catalogue.sites_enabled', 'catalogue.retire_max_sites_per_run');
DROP TRIGGER IF EXISTS project_source_worker_insert ON core.project_source;
DROP FUNCTION IF EXISTS core.project_source_worker_insert();
DROP TRIGGER IF EXISTS project_field_owner ON core.project;
DROP FUNCTION IF EXISTS core.project_field_owner();
ALTER TABLE core.project
  DROP COLUMN IF EXISTS type_origin,
  DROP COLUMN IF EXISTS location_origin;
DROP TABLE IF EXISTS core.source_site;
