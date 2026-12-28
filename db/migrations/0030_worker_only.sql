-- worker_only (P2-52; ADR 0026 "What the database work must change"; the nits of the P2-05 review, 2026-12-25).
-- The file number is provisional: it is renamed to the next free number when the task merges.
--
-- ADR 0026: the worker writes synced data, the API reads it. Migrations 0028 and 0029 already did that for
-- core.building, core.level, core.zone, bim.model and bim.model_version. What was left:
--
-- 1. core.project_module (0026). The API's INSERT and UPDATE are revoked; it keeps SELECT. They existed so the API
--    could feed 'materials' (an applied import) and 'site_layout' (a published version), and both are gone. The trigger
--    project_module_api_guard and its function go with them: with no API write there is nothing for it to guard. The
--    worker stays the only writer. This replaces the answer to Q376.
--
-- 2. The zone-project rule, both sides. core.spatial_source_guard (0028) refuses, for every session, a zone that is
--    placed on a level whose building is in another project. New here:
--      * the up REFUSES (SQLSTATE 23514) while any zone, live or retired, is on a level of a building of another
--        project. Such a row can only be older than 0028. Nothing is changed or deleted to make the up pass: correct
--        the zone (its level_id or its project) and run the up again;
--      * core.zone_parent_project_guard (triggers level_zone_project_guard and building_zone_project_guard) checks
--        the other side, for every session (SQLSTATE 23514): a level cannot move to a building of another project,
--        and a building cannot move to another project, while a zone, live or retired, would then be in the wrong
--        project. Retired zones count because the worker can make one live again without placing it.
--
-- 3. bim.model_version_guard: a version that is retired from 'failed' keeps its failure_reason. Changing or clearing
--    it, at the retirement or after it, is refused (42501, service sessions; an administrator can correct a row).
--
-- 4. core.spatial_source_guard: when the parent building of a worker's row is not found or is not a building of the
--    model, the message says so ("the parent building was not found or is not a model building"). No rule changes.
--
-- Locks: ACCESS EXCLUSIVE on core.project_module, core.level and core.building for the trigger changes (short), and
-- one read of core.zone joined to its level and building for the check. lock_timeout keeps the wait short.
--
-- Down: gives the API its 0026 grants and the trigger project_module_api_guard back, drops the two zone-project
-- triggers and their function, and puts the 0028 and 0029 bodies of the two guard functions back. Nothing is lost.

-- Up Migration
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n
    FROM core.zone z JOIN core.level l ON l.id = z.level_id JOIN core.building b ON b.id = l.building_id
   WHERE z.project_id <> b.project_id;
  IF n > 0 THEN
    RAISE EXCEPTION 'worker_only up: % zone(s) are on a level of a building of another project (core.zone.project_id differs from core.building.project_id). Correct them first: SELECT z.id FROM core.zone z JOIN core.level l ON l.id = z.level_id JOIN core.building b ON b.id = l.building_id WHERE z.project_id <> b.project_id. Nothing was changed.', n
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

-- 1. core.project_module: the API only reads.
DROP TRIGGER project_module_api_guard ON core.project_module;
DROP FUNCTION core.project_module_api_guard();

-- 2. The zone-project rule, from the level's and the building's side.
CREATE FUNCTION core.zone_parent_project_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- For EVERY session. The rule "a zone on a level is in the project of that level's building" is checked on the zone
  -- by core.spatial_source_guard; this is the other side: the level moves to another building, or the building to
  -- another project. Retired zones count too, like in the up check of this migration: a retired zone can be made live
  -- again (the worker un-retires a zone that is back in the model), and that write does not place the zone, so it is
  -- not checked there. Take a zone off the level first (level_id NULL) to move the level or the building.
  IF TG_TABLE_NAME = 'level' THEN
    IF EXISTS (SELECT 1 FROM core.zone z JOIN core.building b ON b.id = NEW.building_id
                WHERE z.level_id = NEW.id AND z.project_id <> b.project_id) THEN
      RAISE EXCEPTION 'level: a zone on this level, live or retired, is in another project than the new building (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM core.level l JOIN core.zone z ON z.level_id = l.id
                WHERE l.building_id = NEW.id AND z.project_id <> NEW.project_id) THEN
      RAISE EXCEPTION 'building: a zone on a level of this building, live or retired, is in another project than the new one (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER level_zone_project_guard BEFORE UPDATE OF building_id ON core.level
  FOR EACH ROW WHEN (NEW.building_id IS DISTINCT FROM OLD.building_id) EXECUTE FUNCTION core.zone_parent_project_guard();
CREATE TRIGGER building_zone_project_guard BEFORE UPDATE OF project_id ON core.building
  FOR EACH ROW WHEN (NEW.project_id IS DISTINCT FROM OLD.project_id) EXECUTE FUNCTION core.zone_parent_project_guard();

-- 3 and 4. The two guard functions, with the same rules and the changes of the header.
CREATE OR REPLACE FUNCTION core.spatial_source_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
  placed boolean := false;       -- this write places the row under a parent building
  has_parent boolean := false;   -- that building was found
  parent_source text;
  parent_project uuid;
BEGIN
  -- The parent building: of a level when it is placed (INSERT, or building_id changes), of a zone when it is placed on
  -- a level (INSERT, or level_id or project_id changes).
  IF TG_TABLE_NAME = 'level' THEN
    IF TG_OP = 'INSERT' OR NEW.building_id IS DISTINCT FROM OLD.building_id THEN
      placed := true;
      SELECT b.source_system INTO parent_source FROM core.building b WHERE b.id = NEW.building_id;
      has_parent := FOUND;
    END IF;
  ELSIF TG_TABLE_NAME = 'zone' THEN
    IF NEW.level_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.level_id IS DISTINCT FROM OLD.level_id OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
      placed := true;
      SELECT b.source_system, b.project_id INTO parent_source, parent_project
        FROM core.level l JOIN core.building b ON b.id = l.building_id WHERE l.id = NEW.level_id;
      has_parent := FOUND;
      -- For EVERY session, an administrator too: a zone and its level are in one project (Q456).
      IF has_parent AND parent_project IS DISTINCT FROM NEW.project_id THEN
        RAISE EXCEPTION 'zone: the level of a zone is in a building of the zone''s own project (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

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

  -- A login in both roles is treated as the API.
  IF is_api THEN
    IF NEW.source_system IS NOT DISTINCT FROM 'bim'
       OR (TG_OP = 'UPDATE' AND OLD.source_system IS NOT DISTINCT FROM 'bim') THEN
      RAISE EXCEPTION '%: a row of the model (source system bim) is written by the worker only (ADR 0026; docs/06 section 3)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A parent that is not found is refused too: the rule is never skipped.
    IF placed AND (NOT has_parent OR parent_source IS NOT DISTINCT FROM 'bim') THEN
      RAISE EXCEPTION '%: the parent building was not found or is a model building, which takes only rows of the model, written by the worker (docs/06 section 3)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.source_system IS DISTINCT FROM 'bim'
     OR (TG_OP = 'UPDATE' AND OLD.source_system IS DISTINCT FROM 'bim') THEN
    RAISE EXCEPTION '%: the worker writes only rows of the model (source system bim; docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF placed AND (NOT has_parent OR parent_source IS DISTINCT FROM 'bim') THEN
    RAISE EXCEPTION '%: the parent building was not found or is not a model building (docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_TABLE_NAME = 'level' THEN
    -- 'legacy' marks an elevation stored before migration 0028. Nothing writes it afterwards.
    IF NEW.elevation_source IS NOT DISTINCT FROM 'legacy'
       AND (TG_OP = 'INSERT' OR OLD.elevation_source IS DISTINCT FROM 'legacy') THEN
      RAISE EXCEPTION 'level: the worker writes an elevation with the source model, never legacy (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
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
       ('superseded', 'ready'), ('superseded', 'retired')) THEN
    RAISE EXCEPTION 'bim.model_version: status "%" to "%" is not a step of the sync (docs/06 section 3)', OLD.status, NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE INSERT, UPDATE ON core.project_module FROM nexus_api;
  END IF;
END $$;

SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

DROP TRIGGER building_zone_project_guard ON core.building;
DROP TRIGGER level_zone_project_guard ON core.level;
DROP FUNCTION core.zone_parent_project_guard();

CREATE OR REPLACE FUNCTION core.spatial_source_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
  placed boolean := false;       -- this write places the row under a parent building
  has_parent boolean := false;   -- that building was found
  parent_source text;
  parent_project uuid;
BEGIN
  -- The parent building: of a level when it is placed (INSERT, or building_id changes), of a zone when it is placed on
  -- a level (INSERT, or level_id or project_id changes).
  IF TG_TABLE_NAME = 'level' THEN
    IF TG_OP = 'INSERT' OR NEW.building_id IS DISTINCT FROM OLD.building_id THEN
      placed := true;
      SELECT b.source_system INTO parent_source FROM core.building b WHERE b.id = NEW.building_id;
      has_parent := FOUND;
    END IF;
  ELSIF TG_TABLE_NAME = 'zone' THEN
    IF NEW.level_id IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.level_id IS DISTINCT FROM OLD.level_id OR NEW.project_id IS DISTINCT FROM OLD.project_id) THEN
      placed := true;
      SELECT b.source_system, b.project_id INTO parent_source, parent_project
        FROM core.level l JOIN core.building b ON b.id = l.building_id WHERE l.id = NEW.level_id;
      has_parent := FOUND;
      -- For EVERY session, an administrator too: a zone and its level are in one project (Q456).
      IF has_parent AND parent_project IS DISTINCT FROM NEW.project_id THEN
        RAISE EXCEPTION 'zone: the level of a zone is in a building of the zone''s own project (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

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

  -- A login in both roles is treated as the API.
  IF is_api THEN
    IF NEW.source_system IS NOT DISTINCT FROM 'bim'
       OR (TG_OP = 'UPDATE' AND OLD.source_system IS NOT DISTINCT FROM 'bim') THEN
      RAISE EXCEPTION '%: a row of the model (source system bim) is written by the worker only (ADR 0026; docs/06 section 3)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- A parent that is not found is refused too: the rule is never skipped.
    IF placed AND (NOT has_parent OR parent_source IS NOT DISTINCT FROM 'bim') THEN
      RAISE EXCEPTION '%: a building of the model takes only rows of the model, written by the worker (docs/06 section 3)', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.source_system IS DISTINCT FROM 'bim'
     OR (TG_OP = 'UPDATE' AND OLD.source_system IS DISTINCT FROM 'bim') THEN
    RAISE EXCEPTION '%: the worker writes only rows of the model (source system bim; docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF placed AND (NOT has_parent OR parent_source IS DISTINCT FROM 'bim') THEN
    RAISE EXCEPTION '%: the worker places a row only in a building of the model (docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_TABLE_NAME = 'level' THEN
    -- 'legacy' marks an elevation stored before migration 0028. Nothing writes it afterwards.
    IF NEW.elevation_source IS NOT DISTINCT FROM 'legacy'
       AND (TG_OP = 'INSERT' OR OLD.elevation_source IS DISTINCT FROM 'legacy') THEN
      RAISE EXCEPTION 'level: the worker writes an elevation with the source model, never legacy (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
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

  -- A reason belongs to a failed version, and stays on one that was retired from failed. Nothing else carries one.
  IF NEW.failure_reason IS NOT NULL AND NEW.status <> 'failed'
     AND NOT (NEW.status = 'retired' AND OLD.status IN ('failed', 'retired')
              AND NEW.failure_reason IS NOT DISTINCT FROM OLD.failure_reason) THEN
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
    GRANT INSERT (project_id, module_key, source_system, feed_kind, last_data_at) ON core.project_module TO nexus_api;
    GRANT UPDATE (last_data_at, retired_at) ON core.project_module TO nexus_api;
  END IF;
END $$;
