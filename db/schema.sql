-- =====================================================================
-- Nexus by Innovo — reference database schema (PostgreSQL 16)
-- ---------------------------------------------------------------------
-- This file is the TARGET STATE. Migrations in db/migrations must produce
-- exactly this. Explained in docs/06-database.md.
--
-- Runs on: Azure Database for PostgreSQL Flexible Server 16, and on-prem
-- PostgreSQL 16. Only extension: pg_trgm (standard contrib, allowed on Azure). Time series = native
-- partitioning + Nexus rollup tables (see docs/adr/0003, amended by docs/adr/0007).
--
-- Schemas
--   core         organisations, projects, spatial (BIM-ready), assets, settings
--   access       users, roles, permissions, Entra group mappings, project access
--   telemetry    parameter dictionary, latest + raw packets, rollups, status, location
--   events       alerts / notifications as reported by the source, read state
--   integration  sync runs, API call log, linking to-do, cursors
--   audit        audit log
--   bim          model registry: models, versions, served files, element links (phase 2)
--
-- Conventions
--   * snake_case, singular table names, uuid primary keys (app may send uuid v7)
--   * every synced row: source_system + external_id (unique together)
--   * all times timestamptz in UTC; display in Asia/Dubai
--   * never delete synced business rows: set retired_at
--   * values, statuses and alerts are stored AS THE SOURCE REPORTS THEM
-- =====================================================================

-- Fast "contains" search on names (Azure: allow-list PG_TRGM in azure.extensions first)
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS access;
CREATE SCHEMA IF NOT EXISTS telemetry;
CREATE SCHEMA IF NOT EXISTS events;
CREATE SCHEMA IF NOT EXISTS integration;
CREATE SCHEMA IF NOT EXISTS audit;
CREATE SCHEMA IF NOT EXISTS bim;

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Settings write guard (migration 0011, Q53). A member of nexus_api (in Azure the API logs in as an Entra
-- principal that is a member of it) may write only the four admin-editable keys, each as a number inside the
-- bounds of ADMIN_EDITABLE_SETTINGS (packages/shared/src/settings.ts); everything else is refused by default.
-- Checked for current_user and session_user; a session that is also a member of nexus_migrator passes.
-- The prefix data_issue. (white space removed, any case) is also refused by name, before the allowlist (migration 0021, ADR 0016).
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
  -- Every white-space character is removed first, so a padded or split key is caught too (security review I1).
  IF lower(regexp_replace(NEW.key, '[[:space:]]', '', 'g')) LIKE 'data\_issue.%' THEN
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

-- Partition maintenance. SECURITY DEFINER: creating or dropping a partition needs ownership of the
-- parent table, which the app roles (nexus_worker) do not have. The functions run as their owner
-- (nexus_migrator, the owner of every table) and therefore:
--   * pin search_path, so nothing can be shadowed;
--   * accept only partitioned tables in the telemetry, events, integration and audit schemas;
--   * are executable by nexus_worker only (db/roles.sql revokes them from PUBLIC and nexus_api).
-- Partition bounds are UTC midnights, whatever the caller's TimeZone setting.
--
-- Create range partitions for a partitioned table.
--   p_parent  'telemetry.packet'
--   p_step    'day' | 'month'
--   p_from    first period start (date)
--   p_count   number of periods (1 to 400)
-- Partition name: <table>_pYYYYMMDD (day) or <table>_pYYYYMM (month)
CREATE OR REPLACE FUNCTION core.create_range_partitions(
  p_parent text, p_step text, p_from date, p_count int
) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET TimeZone = 'UTC' SET DateStyle = 'ISO' AS $$
DECLARE
  v_schema text := split_part(p_parent, '.', 1);
  v_table  text := split_part(p_parent, '.', 2);
  v_start  date;
  v_end    date;
  v_name   text;
  v_made   int := 0;
BEGIN
  IF p_step NOT IN ('day', 'month') THEN
    RAISE EXCEPTION 'p_step must be day or month';
  END IF;
  IF p_count IS NULL OR p_count < 1 OR p_count > 400 THEN
    RAISE EXCEPTION 'p_count must be between 1 and 400';
  END IF;
  IF v_schema NOT IN ('telemetry', 'events', 'integration', 'audit') OR NOT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = v_schema AND c.relname = v_table AND c.relkind = 'p') THEN
    RAISE EXCEPTION '% is not a partitioned table that Nexus maintains', p_parent;
  END IF;
  v_start := CASE p_step WHEN 'day' THEN p_from ELSE date_trunc('month', p_from)::date END;
  -- A protected table gets no partition for a date older than the retention floor: otherwise rows could be
  -- moved into an old partition (UPDATE of the partition key) and the partition dropped.
  IF (v_schema = 'audit' OR (v_schema = 'events' AND v_table IN ('event', 'event_read')))
     AND v_start < (now() - interval '730 days')::date THEN
    RAISE EXCEPTION '% keeps at least 730 days; no partition older than that can be created', p_parent;
  END IF;
  FOR i IN 1..p_count LOOP
    v_end  := CASE p_step WHEN 'day' THEN v_start + 1 ELSE (v_start + interval '1 month')::date END;
    v_name := v_table || '_p' || to_char(v_start, CASE p_step WHEN 'day' THEN 'YYYYMMDD' ELSE 'YYYYMM' END);
    IF to_regclass(format('%I.%I', v_schema, v_name)) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I.%I PARTITION OF %I.%I FOR VALUES FROM (%L) TO (%L)',
        v_schema, v_name, v_schema, v_table,
        v_start::timestamp AT TIME ZONE 'UTC', v_end::timestamp AT TIME ZONE 'UTC');
      v_made := v_made + 1;
    END IF;
    v_start := v_end;
  END LOOP;
  RETURN v_made;
END $$;

-- Drop partitions whose upper bound is <= p_before. Returns names dropped.
-- Archive to Blob (Parquet) BEFORE calling this if archiving is enabled.
-- Guards (the worker is trusted to run maintenance, not to destroy history):
--   * p_before may not be in the future, so a wrong argument cannot drop the live partitions;
--   * audit.log, events.event and events.event_read keep at least 730 days, whatever the argument
--     (create_range_partitions also refuses to create a partition older than that for them);
--     (the settings retention.audit_days / retention.event_days default to 730; shortening them
--     needs a migration that changes this floor);
--   * every dropped partition is written to audit.log, inside this function.
CREATE OR REPLACE FUNCTION core.drop_partitions_before(p_parent text, p_before timestamptz)
RETURNS SETOF text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET TimeZone = 'UTC' SET DateStyle = 'ISO' AS $$
DECLARE
  v_schema text := split_part(p_parent, '.', 1);
  v_table  text := split_part(p_parent, '.', 2);
  r record;
  v_upper timestamptz;
BEGIN
  IF p_before IS NULL OR p_before > now() THEN
    RAISE EXCEPTION 'p_before must not be in the future';
  END IF;
  IF (v_schema = 'audit' OR (v_schema = 'events' AND v_table IN ('event', 'event_read')))
     AND p_before > now() - interval '730 days' THEN
    RAISE EXCEPTION '% keeps at least 730 days; p_before is too recent', p_parent;
  END IF;
  IF v_schema NOT IN ('telemetry', 'events', 'integration', 'audit') OR NOT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = v_schema AND c.relname = v_table AND c.relkind = 'p') THEN
    RAISE EXCEPTION '% is not a partitioned table that Nexus maintains', p_parent;
  END IF;
  FOR r IN
    SELECT c.oid::regclass::text AS part, pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = format('%I.%I', v_schema, v_table)::regclass
  LOOP
    v_upper := substring(r.bound FROM 'TO \(''([^'']+)''\)')::timestamptz;
    IF v_upper IS NOT NULL AND v_upper <= p_before THEN
      EXECUTE format('DROP TABLE %s', r.part);
      INSERT INTO audit.log (action, target_type, target_id, details)
      VALUES ('maintenance.partition_dropped', 'partition', r.part,
              jsonb_build_object('parent', format('%I.%I', v_schema, v_table),
                                 'before', p_before, 'upper_bound', v_upper, 'caller', session_user));
      RETURN NEXT r.part;
    END IF;
  END LOOP;
END $$;

-- ANALYZE of the partitioned parents of the events (migration 0039, Q734). Autovacuum analyses the leaf partitions but
-- never a partitioned parent, whose statistics the planner reads for a statement on the whole table (the bell's unread
-- count, docs/06 section 6, "Weak shape 3"). The worker's maintenance job calls it daily; ANALYZE needs the owner on
-- PostgreSQL 16 and the worker has no privilege on events.event_read, hence SECURITY DEFINER with no argument.
-- EXECUTE: nexus_worker only (db/roles.sql).
CREATE FUNCTION core.analyze_event_parents()
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  ANALYZE events.event, events.event_read;
END $$;

-- =====================================================================
-- CORE
-- =====================================================================

-- Key/value settings (retention, poll interval, timezone…). Read by api + worker.
CREATE TABLE core.setting (
  key          text PRIMARY KEY,
  value        jsonb NOT NULL,
  description  text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER setting_guard_write
  BEFORE INSERT OR UPDATE ON core.setting
  FOR EACH ROW EXECUTE FUNCTION core.guard_setting_write();

-- Environment marker (migration 0011): which environment this database belongs to. Written once by `db:migrate`
-- as nexus_migrator, read by the dev-*.sql seeds, the seed runner and the API and worker at boot. A dump or
-- restore carries the row, so a copy of prod stays marked prod.
CREATE TABLE public.nexus_environment (
  only_row    boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  environment text NOT NULL CHECK (environment IN ('local', 'dev', 'prod')),
  set_at      timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.nexus_environment FROM PUBLIC;

-- Feature flags for future slots (weather, manpower, materials, gallery, bim…)
CREATE TABLE core.feature_flag (
  key          text PRIMARY KEY,
  enabled      boolean NOT NULL DEFAULT false,
  description  text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Data sources. Phase 1: 'datoms'. Later: 'hse', 'materials', 'weather', …
CREATE TABLE core.source_system (
  code         text PRIMARY KEY,
  name         text NOT NULL,
  enabled      boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE core.district (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  emirate      text,
  UNIQUE (name, emirate)
);

-- Exact-name key (docs/adr/0012 section 4.1): drop zero-width characters, fold space separators into one space,
-- trim, lower-case. Nothing fuzzy.
CREATE FUNCTION core.normalise_name(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $$ SELECT lower(btrim(regexp_replace(
  regexp_replace($1, '[\x200b-\x200d\x2060\xfeff]', '', 'g'),
  '[\s\xa0\x2000-\x200a\x202f\x205f\x3000]+', ' ', 'g'))) $$;

-- A project = an Innovo site (DATOMS "site"/"territory"; one per construction project or store)
CREATE TABLE core.project (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  code            text,                                   -- Innovo project code if provided
  -- Portfolio map colour. From the source when available; else set by an admin.
  state           text NOT NULL DEFAULT 'unknown'
                  CHECK (state IN ('active','central_store','finished','in_bid','unknown')),
  state_origin    text NOT NULL DEFAULT 'source' CHECK (state_origin IN ('source','admin')),
  project_type    text,                                   -- as reported (e.g. residential, infra)
  district_id     uuid REFERENCES core.district(id),
  address         text,
  latitude        numeric(9,6) CHECK (latitude  BETWEEN -90  AND 90),
  longitude       numeric(9,6) CHECK (longitude BETWEEN -180 AND 180),
  boundary        jsonb,                                  -- optional GeoJSON polygon of the site
  timezone        text NOT NULL DEFAULT 'Asia/Dubai',
  -- future project details (admin-held if the source lacks them)
  client_name     text,
  consultant_name text,
  manager_name    text,
  -- No source identity here (docs/adr/0012): every source id of a project is a row of core.project_source.
  retired_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  -- When the name last changed (trigger below; the creation time for a new project). The worker links by exact
  -- name on its own only a project not renamed after the site was first seen (ADR 0012 section 4.1). Added by
  -- the linking_hardening migration.
  name_changed_at timestamptz NOT NULL DEFAULT now(),
  -- Who owns the position (latitude and longitude together) and the project type (migration 0020, ADR 0012 as
  -- amended by D21-06, R-63; like state_origin). 'source': the link with feeds_fields may set it (never to NULL);
  -- 'admin': only an admin changes it. Set by the trigger project_field_owner, never by the apps directly.
  location_origin text NOT NULL DEFAULT 'admin'
                  CONSTRAINT project_location_origin_chk CHECK (location_origin IN ('source', 'admin')),
  type_origin     text NOT NULL DEFAULT 'admin'
                  CONSTRAINT project_type_origin_chk CHECK (type_origin IN ('source', 'admin'))
);
CREATE INDEX project_state_idx    ON core.project (state) WHERE retired_at IS NULL;
CREATE INDEX project_district_idx ON core.project (district_id);
CREATE INDEX project_name_trgm_idx ON core.project USING gin (name gin_trgm_ops);   -- search: name ILIKE '%text%'
CREATE TRIGGER project_touch BEFORE UPDATE ON core.project
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();
-- Nobody sets name_changed_at: a new project gets now(); an update keeps the old value unless the name changes
-- or a retired project is restored (a restored project is "new" to a site that matched it by name).
CREATE FUNCTION core.project_track_name_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.name_changed_at := now();
  ELSIF NEW.name IS DISTINCT FROM OLD.name OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS NULL) THEN
    NEW.name_changed_at := now();
  ELSE
    NEW.name_changed_at := OLD.name_changed_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER project_name_changed BEFORE INSERT OR UPDATE ON core.project
  FOR EACH ROW EXECUTE FUNCTION core.project_track_name_change();
-- Field owners (migration 0020, ADR 0012 as amended by D21-06). "The API" / "the worker" = role MEMBERSHIP of
-- current_user or session_user in nexus_api / nexus_worker (the 0011 pattern); a session that is also a member of
-- nexus_migrator passes untouched, and a member of both app roles gets the worker rules. API: an insert gets 'admin'
-- for both owners, a change of the position or the type makes that field 'admin'. Worker (SQLSTATE 42501 otherwise):
-- an insert gets 'source' for both and created_at = now() (a position only as a pair; no retired_at, default state
-- and state_origin; the API's insert also gets created_at = now()); an
-- update may change the position or the type only while it is source-owned and an active link feeds fields, never to
-- NULL, never changes an owner, never clears or moves a set retired_at, retires (stamped now()) only a project whose
-- own created link (linked_at = created_at) is retired and still linked while no other link is active, and changes
-- no other column.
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

-- ---- Spatial hierarchy (BIM-ready). Nullable links on assets/events. ----
-- source_system + external_id: set when a source (BIM, another platform) feeds the row; NULL when
-- an admin created it. retired_at: never delete (CLAUDE.md rule 8).
-- Phase 2 (migration 0028; ADR 0026): the worker fills buildings, levels and zones from the model (source_system
-- 'bim'); nobody draws or types them, and the API only reads zones and the shape columns. Names are unique among LIVE rows that are
-- not from the model (the partial unique indexes below): a retired row never blocks its name, and a row of the model
-- is identified by its source key, so a model's own names never fail a sync. A zone name is unique per level; NULLS NOT DISTINCT makes the
-- site-wide zones (level_id NULL) one group.
CREATE TABLE core.building (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES core.project(id),
  name          text NOT NULL,
  code          text,
  bim_ref       jsonb,          -- e.g. {"ifcGuid": "...", "apsUrn": "...", "i3sLayer": "..."}
  source_system text REFERENCES core.source_system(code),
  external_id   text,
  retired_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- The shape of the building, for the light 3D blocks on the map (migrations 0028 and 0029): an outline plus a height,
  -- with the floors stacked. The worker reads it from the model (ADR 0026); the API only reads. Every column is NULL
  -- when it is not known; nothing is guessed (a building with no height is a flat outline). The worker checks the
  -- geometry; the database only the type and the size (64 KB as text).
  footprint         jsonb          -- GeoJSON Polygon or MultiPolygon, WGS 84 (longitude, latitude)
                    CONSTRAINT building_footprint_chk CHECK (
                      footprint IS NULL
                      OR (jsonb_typeof(footprint) = 'object'
                          AND coalesce(footprint ->> 'type' IN ('Polygon', 'MultiPolygon'), false)   -- no type at all is refused too
                          AND octet_length(footprint::text) <= 65536)
                    ),
  footprint_source  text CONSTRAINT building_footprint_source_chk CHECK (footprint_source IN ('model')),
  footprint_kind    text CONSTRAINT building_footprint_kind_chk CHECK (footprint_kind IN ('outline', 'bounding_box')),
  footprint_missing_reason text    -- why there is no outline; NULL when there is one
                    CONSTRAINT building_footprint_missing_reason_chk CHECK (
                      -- no_project_point since migration 0040 (Q767)
                      footprint_missing_reason IN ('no_georeference', 'outline_not_readable', 'geometry_invalid', 'too_far_from_project', 'no_project_point')
                    ),
  base_elevation_m  numeric(8,2)   -- the ground level, metres
                    CONSTRAINT building_base_elevation_chk CHECK (base_elevation_m BETWEEN -1000 AND 10000),
  -- The building's physical height: a size above its ground level, not an elevation.
  height_m          numeric(7,2) CONSTRAINT building_height_chk CHECK (height_m > 0 AND height_m <= 1000),
  shape_updated_at  timestamptz,
  shape_source_version_id uuid,    -- the bim.model_version the shape was read from (the foreign key is added with that table)
  UNIQUE (source_system, external_id),
  UNIQUE (id, project_id),        -- target of core.asset's (building_id, project_id) foreign key
  -- The source and the kind are NULL exactly when the footprint is NULL.
  CONSTRAINT building_footprint_source_pair_chk CHECK ((footprint IS NULL) = (footprint_source IS NULL)),
  CONSTRAINT building_footprint_kind_pair_chk CHECK ((footprint IS NULL) = (footprint_kind IS NULL)),
  CONSTRAINT building_footprint_missing_chk CHECK (footprint IS NULL OR footprint_missing_reason IS NULL),
  -- One unit from one version (migration 0037, P2-48b): the time and the version are set together, and an outline or
  -- a reason exactly when they are. The worker's shape fill writes the whole unit in one statement.
  CONSTRAINT building_shape_unit_chk CHECK (
    (shape_updated_at IS NULL) = (shape_source_version_id IS NULL)
    AND (footprint IS NOT NULL OR footprint_missing_reason IS NOT NULL) = (shape_source_version_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX building_live_name_uq ON core.building (project_id, name)
  WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim';
CREATE TABLE core.level (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  building_id   uuid NOT NULL REFERENCES core.building(id),
  name          text NOT NULL,
  elevation_m   numeric(8,2),
  sort_order    int NOT NULL DEFAULT 0,
  bim_ref       jsonb,
  source_system text REFERENCES core.source_system(code),
  external_id   text,
  retired_at    timestamptz,
  -- A floor's slice runs from its elevation_m to the next level's elevation_m, or to its own height_m for the top
  -- level (migration 0028). NULL when not known.
  height_m      numeric(6,2) CONSTRAINT level_height_chk CHECK (height_m > 0 AND height_m <= 100),
  -- Where elevation_m came from: 'model' (read from the model) or 'legacy' (stored before migration 0028). NULL
  -- exactly when elevation_m is.
  elevation_source text CONSTRAINT level_elevation_source_chk CHECK (elevation_source IN ('model', 'legacy')),
  -- The level's unique id inside its model (bim.source_level.level_guid; migration 0032). Unique only inside one
  -- model, so unique per building among live rows. Written by the worker only. NULL when the level is not from a model.
  model_level_guid text CONSTRAINT level_model_level_guid_len_chk CHECK (char_length(model_level_guid) BETWEEN 1 AND 500),
  UNIQUE (source_system, external_id),
  UNIQUE (id, building_id),       -- target of core.asset's (level_id, building_id) foreign key
  CONSTRAINT level_elevation_source_pair_chk CHECK ((elevation_m IS NULL) = (elevation_source IS NULL))
);
CREATE UNIQUE INDEX level_live_name_uq ON core.level (building_id, name)
  WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim';
CREATE UNIQUE INDEX level_live_model_guid_uq ON core.level (building_id, model_level_guid)
  WHERE retired_at IS NULL AND model_level_guid IS NOT NULL;
CREATE TABLE core.zone (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    uuid NOT NULL REFERENCES core.project(id),
  level_id      uuid REFERENCES core.level(id),
  name          text NOT NULL,
  kind          text,           -- as reported, e.g. 'laydown', 'gate', 'room'
  -- The outline: NULL, or a GeoJSON Polygon or MultiPolygon in WGS 84 with exactly "type" and "coordinates", at most
  -- 64 KB as text (migration 0034). The worker checks the geometry (closed rings, ring direction) before it stores one.
  boundary      jsonb
                CONSTRAINT zone_boundary_chk CHECK (
                  boundary IS NULL
                  OR CASE
                       WHEN jsonb_typeof(boundary) <> 'object' THEN false
                       WHEN boundary - ARRAY['type', 'coordinates'] <> '{}'::jsonb THEN false
                       WHEN jsonb_typeof(boundary -> 'type') IS DISTINCT FROM 'string' THEN false
                       WHEN jsonb_typeof(boundary -> 'coordinates') IS DISTINCT FROM 'array' THEN false
                       ELSE (boundary ->> 'type') IN ('Polygon', 'MultiPolygon') AND octet_length(boundary::text) <= 65536
                     END
                ),
  bim_ref       jsonb,
  source_system text REFERENCES core.source_system(code),
  external_id   text,
  retired_at    timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_system, external_id),
  UNIQUE (id, project_id)         -- target of core.asset's (zone_id, project_id) foreign key
);
CREATE UNIQUE INDEX zone_live_name_uq ON core.zone (project_id, level_id, name) NULLS NOT DISTINCT
  WHERE retired_at IS NULL AND source_system IS DISTINCT FROM 'bim';
CREATE TRIGGER zone_touch BEFORE UPDATE ON core.zone
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

-- Plain indexes for the reads of a site layout (the unique name indexes leave out the rows of the model; migration 0028).
CREATE INDEX building_live_project_idx ON core.building (project_id) WHERE retired_at IS NULL;
CREATE INDEX level_live_building_idx ON core.level (building_id) WHERE retired_at IS NULL;
CREATE INDEX zone_live_project_level_idx ON core.zone (project_id, level_id) WHERE retired_at IS NULL;
CREATE INDEX zone_live_level_idx ON core.zone (level_id) WHERE retired_at IS NULL;
-- The zones of one model, live or retired (migration 0034): the zone sync's read of a model and its retire net.
CREATE INDEX zone_bim_model_idx ON core.zone ((bim_ref ->> 'modelId')) WHERE source_system = 'bim';

-- Who may write which spatial row (migration 0028; service sessions only, like the other guards): a worker session
-- writes only rows of the model (source_system 'bim') and places them only in a building of the model; an API session
-- never writes one. For every session: a zone on a level is in the project of that level's building.
CREATE FUNCTION core.spatial_source_guard() RETURNS trigger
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

CREATE TRIGGER building_source_guard BEFORE INSERT OR UPDATE ON core.building
  FOR EACH ROW EXECUTE FUNCTION core.spatial_source_guard();
CREATE TRIGGER level_source_guard BEFORE INSERT OR UPDATE ON core.level
  FOR EACH ROW EXECUTE FUNCTION core.spatial_source_guard();
CREATE TRIGGER zone_source_guard BEFORE INSERT OR UPDATE ON core.zone
  FOR EACH ROW EXECUTE FUNCTION core.spatial_source_guard();

-- The other side of the zone-project rule (migration worker_only), for every session: a level cannot move to a
-- building of another project, and a building cannot move to another project, while a zone, live or retired, would
-- then be in the wrong project (SQLSTATE 23514).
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

-- ---- Asset types. Maps source type names to an icon/category. ----
-- New source types are inserted automatically as 'generic' until an admin maps them.
-- source_names holds source type names exactly as core.asset.source_type_name stores them. The DATOMS
-- category names are appended by db/seeds/datoms-parameters.sql (docs/adr/0011), not hard-coded here.
CREATE TABLE core.asset_type (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code          text NOT NULL UNIQUE,     -- tower_crane, hoist, diesel_generator, fuel_tank, solar, mains, forklift, …
  display_name  text NOT NULL,
  category      text NOT NULL CHECK (category IN ('equipment','energy','vehicle','environment','other')),
  icon          text NOT NULL DEFAULT 'generic',
  source_names  text[] NOT NULL DEFAULT '{}',  -- e.g. {'Solar Inverter'} as DATOMS names the category
  -- Poll interval for assets of this type (docs/adr/0006). NULL = setting poll.interval_seconds (60).
  -- Set by an admin only if the credit allowance requires it (open question Q14).
  poll_interval_seconds int CHECK (poll_interval_seconds IS NULL OR poll_interval_seconds >= 60),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---- Assets: every sensored item on site ----
-- Spatial links (BIM-ready): project_id, then optional building_id, level_id, zone_id. The two CHECKs
-- and three composite foreign keys keep them consistent: a building or zone belongs to the asset's
-- own project, a level to the asset's own building, and nothing is linked without a project.
-- project_id stays NULL only for a source asset not yet linked to a project (integration.link_todo);
-- such an asset is not shown anywhere project-scoped.
CREATE TABLE core.asset (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid REFERENCES core.project(id),     -- null until linked (see integration.link_todo)
  asset_type_id    uuid REFERENCES core.asset_type(id),
  building_id      uuid REFERENCES core.building(id),
  level_id         uuid REFERENCES core.level(id),
  zone_id          uuid REFERENCES core.zone(id),
  -- docs/adr/0009: 'physical' = a physical sensored item of any category (incl. DGs, solar, mains);
  -- 'site_metric' = values for a whole site as the source reports them (e.g. energy site totals).
  -- Every equipment list, count, map layer and view filters kind = 'physical'.
  -- Set by the connector from source data (rule lives in packages/datoms-client/src/mapping.ts).
  kind             text NOT NULL DEFAULT 'physical' CHECK (kind IN ('physical','site_metric')),
  name             text NOT NULL,
  source_type_name text,                                   -- type (DATOMS: asset category) exactly as the source names it;
                                                           -- also the key into telemetry.parameter (docs/adr/0011)
  make             text,
  model            text,
  serial_no        text,
  rated_kva        numeric,
  capacity         text,
  ownership        text CHECK (ownership IN ('owned','hired')),  -- only if the source provides it
  asset_info       jsonb NOT NULL DEFAULT '{}'::jsonb,     -- full nameplate from the source (extra columns)
  source_system    text NOT NULL REFERENCES core.source_system(code),
  external_id      text NOT NULL,                          -- DATOMS asset id, e.g. '36390'
  source_created_at timestamptz,
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  retired_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- DATOMS lifecycle_status exactly as reported. Display only: never used for status, counts, poll scope or
  -- retirement. Added by the catalogue_sync_details migration, so it is the last column (pg_dump lists columns in creation order).
  source_lifecycle_status text,
  -- The DATOMS category id as the Asset List gives it (S3-03, written by the asset-state job). Used with the setting
  -- privacy.location_reviewed_category_ids and privacy.location_withheld_category_ids (Q55, Q71); the category NAME
  -- is source_type_name.
  source_type_id text,
  -- The asset's own site exactly as the source reports it (DATOMS site_id, site_name; Q67, ADR 0014), written by the
  -- catalogue sync, cleared to null when the source stops sending it. Display only: the project comes from
  -- core.project_source (ADR 0012), never from these columns. Added by the asset_source_site migration (last columns).
  source_site_id   text CONSTRAINT asset_source_site_id_len_chk CHECK (char_length(source_site_id) BETWEEN 1 AND 128),
  source_site_name text CONSTRAINT asset_source_site_name_len_chk CHECK (char_length(source_site_name) BETWEEN 1 AND 512),
  UNIQUE (source_system, external_id),
  CONSTRAINT asset_spatial_needs_project_chk
    CHECK (project_id IS NOT NULL OR (building_id IS NULL AND level_id IS NULL AND zone_id IS NULL)),
  CONSTRAINT asset_level_needs_building_chk
    CHECK (level_id IS NULL OR building_id IS NOT NULL),
  CONSTRAINT asset_building_project_fk FOREIGN KEY (building_id, project_id) REFERENCES core.building (id, project_id),
  CONSTRAINT asset_level_building_fk   FOREIGN KEY (level_id, building_id)   REFERENCES core.level (id, building_id),
  CONSTRAINT asset_zone_project_fk     FOREIGN KEY (zone_id, project_id)     REFERENCES core.zone (id, project_id)
);
CREATE INDEX asset_project_idx ON core.asset (project_id) WHERE retired_at IS NULL;
CREATE INDEX asset_type_idx    ON core.asset (asset_type_id);
CREATE INDEX asset_zone_idx    ON core.asset (zone_id) WHERE zone_id IS NOT NULL;
CREATE INDEX asset_name_trgm_idx ON core.asset USING gin (name gin_trgm_ops);      -- search: name ILIKE '%text%'
CREATE TRIGGER asset_touch BEFORE UPDATE ON core.asset
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();
-- The worker places an asset that has no project; it never changes the project of one that has (ADR 0012 section 4.2).
-- Superusers (migrations, repairs) are not affected.
CREATE FUNCTION core.asset_worker_keeps_project() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.project_id IS NOT NULL AND NEW.project_id IS DISTINCT FROM OLD.project_id
     AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
     AND pg_catalog.pg_has_role(current_user, 'nexus_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'the worker may only place an asset that has no project (ADR 0012 section 4.2)'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_worker_keeps_project BEFORE UPDATE OF project_id ON core.asset
  FOR EACH ROW EXECUTE FUNCTION core.asset_worker_keeps_project();

-- Label and unit of a nameplate (asset_info) key per source category (migration 0017, Q85; seeded from the DATOMS
-- reference of 21 Oct 2026, "Asset info by category"). Keyed like telemetry.parameter by the category name exactly as
-- stored in core.asset.source_type_name. `unit` is a fixed unit; `unit_key` names the asset_info key whose own value is
-- the unit, returned as the asset reports it (Solar Inverter capacity -> capacity_unit). No row or no unit = the
-- reference gives none (nothing is guessed). Data, never a key list in code (CLAUDE.md rule 3). Read-only for the API.
CREATE TABLE core.nameplate_field (
  source_system    text NOT NULL REFERENCES core.source_system(code),
  source_type_name text NOT NULL CONSTRAINT nameplate_field_type_len_chk CHECK (char_length(source_type_name) BETWEEN 1 AND 512),
  key              text NOT NULL CONSTRAINT nameplate_field_key_len_chk CHECK (char_length(key) BETWEEN 1 AND 200),
  label            text CONSTRAINT nameplate_field_label_len_chk CHECK (char_length(label) BETWEEN 1 AND 200),
  unit             text CONSTRAINT nameplate_field_unit_len_chk CHECK (char_length(unit) BETWEEN 1 AND 50),
  unit_key         text CONSTRAINT nameplate_field_unit_key_len_chk CHECK (char_length(unit_key) BETWEEN 1 AND 200),
  CONSTRAINT nameplate_field_pkey PRIMARY KEY (source_system, source_type_name, key),
  CONSTRAINT nameplate_field_one_unit_chk CHECK (unit IS NULL OR unit_key IS NULL)
);

-- Which project an asset belonged to, and when (S3-09, ADR 0012 "History stays with its project"). Readings taken
-- while an asset belonged to project A stay visible only to A's users; after a move, B's users see only what came
-- after. History reads scope by this table (core.asset_project_at), never by the current core.asset.project_id.
-- Written only by the trigger below, so every writer (admin API, worker, manual SQL) keeps it true. Never deleted.
CREATE TABLE core.asset_project_period (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id    uuid NOT NULL REFERENCES core.asset(id),
  project_id  uuid NOT NULL REFERENCES core.project(id),
  valid_from  timestamptz NOT NULL DEFAULT now(),
  valid_to    timestamptz,
  -- The asset's placement when it left the project (a move clears it on core.asset). Filled when the period closes.
  building_id uuid REFERENCES core.building(id),
  level_id    uuid REFERENCES core.level(id),
  zone_id     uuid REFERENCES core.zone(id),
  CONSTRAINT asset_project_period_range_chk CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX asset_project_period_open_uq ON core.asset_project_period (asset_id) WHERE valid_to IS NULL;
CREATE INDEX asset_project_period_asset_idx ON core.asset_project_period (asset_id, valid_from);
CREATE INDEX asset_project_period_project_idx ON core.asset_project_period (project_id, valid_from);

-- No two periods of one asset overlap (half-open [valid_from, valid_to)). A trigger, not an exclusion constraint,
-- so no extension is needed (btree_gist). Writers of one asset are already serialised by its core.asset row lock
-- (the tracking trigger below runs inside the update of that row), so no per-row advisory lock is taken: a bulk insert
-- of 20,000 assets must not exhaust the lock table.
CREATE FUNCTION core.asset_project_period_no_overlap() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM core.asset_project_period p
     WHERE p.asset_id = NEW.asset_id AND p.id <> NEW.id
       AND tstzrange(p.valid_from, p.valid_to) && tstzrange(NEW.valid_from, NEW.valid_to)
  ) THEN
    RAISE EXCEPTION 'asset % already has a project period that overlaps this one', NEW.asset_id
      USING ERRCODE = '23P01';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_project_period_no_overlap BEFORE INSERT OR UPDATE ON core.asset_project_period
  FOR EACH ROW EXECUTE FUNCTION core.asset_project_period_no_overlap();

-- Keeps the periods true whenever core.asset.project_id is set or changed, in the same transaction as the change.
-- SECURITY DEFINER with a pinned search_path: the roles that move assets need no write access to the periods.
CREATE FUNCTION core.asset_project_period_track() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_close timestamptz;
  -- clock_timestamp(), not now(): a move that waited for the asset lock must come after the one before it. Never
  -- earlier than the end of the asset's last period, so a clock that stepped back cannot make periods overlap.
  v_at timestamptz := greatest(
    clock_timestamp(),
    coalesce((SELECT max(valid_to) FROM core.asset_project_period WHERE asset_id = NEW.id), '-infinity'));
  v_from timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The placement the asset had when it left the project is kept on the closed period (a move clears it on the asset).
    UPDATE core.asset_project_period
       SET valid_to = greatest(v_at, valid_from),
           building_id = OLD.building_id, level_id = OLD.level_id, zone_id = OLD.zone_id
     WHERE asset_id = NEW.id AND valid_to IS NULL
    RETURNING valid_to INTO v_close;
    v_at := coalesce(v_close, v_at);
  END IF;
  IF NEW.project_id IS NOT NULL THEN
    -- The first project of an asset also owns what the asset reported before it was assigned (Ahmed, 2026-11-27):
    -- the first period starts when the asset was first seen, like the migration's backfill.
    IF EXISTS (SELECT 1 FROM core.asset_project_period WHERE asset_id = NEW.id) THEN
      v_from := v_at;
    ELSE
      v_from := least(v_at, NEW.created_at, NEW.first_seen_at);
    END IF;
    INSERT INTO core.asset_project_period (asset_id, project_id, valid_from)
    VALUES (NEW.id, NEW.project_id, v_from);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER asset_project_period_track_ins AFTER INSERT ON core.asset
  FOR EACH ROW WHEN (NEW.project_id IS NOT NULL)
  EXECUTE FUNCTION core.asset_project_period_track();
CREATE TRIGGER asset_project_period_track_upd AFTER UPDATE OF project_id ON core.asset
  FOR EACH ROW WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id)
  EXECUTE FUNCTION core.asset_project_period_track();

-- The project an asset belonged to at time ts (null: none then). Scope history reads with this.
CREATE FUNCTION core.asset_project_at(p_asset_id uuid, p_ts timestamptz) RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT p.project_id FROM core.asset_project_period p
   WHERE p.asset_id = p_asset_id AND p.valid_from <= p_ts AND (p.valid_to IS NULL OR p_ts < p.valid_to)
   ORDER BY p.valid_from DESC LIMIT 1
$$;

-- =====================================================================
-- ACCESS
-- =====================================================================
CREATE TABLE access.app_user (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entra_oid     uuid NOT NULL UNIQUE,     -- 'oid' claim
  tenant_id     uuid NOT NULL,            -- 'tid' claim
  email         text,
  display_name  text,
  job_title     text,
  is_active     boolean NOT NULL DEFAULT true,
  last_seen_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Groups of the user's last token (ADR 0008, S2-06 D5): display only (admin users list, "mapped group never
  -- seen" warning). Lower-case, sorted. groups_seen_at = when this set was first seen. Never used for access.
  last_group_ids uuid[] NOT NULL DEFAULT '{}',
  groups_seen_at timestamptz
);
-- "Who was in this group when last seen" (admin group-role list, access-changed signal): last_group_ids @> ARRAY[g].
CREATE INDEX app_user_last_groups_idx ON access.app_user USING gin (last_group_ids);

-- Source identities of a project (docs/adr/0012). A project has zero (admin-created, awaiting a source), one or
-- many links. Never deleted: unlinking sets unlinked_at (Nexus side, an admin decision), a source that stops
-- reporting sets retired_at (worker). Never used for project scope. Placed here because it references access.app_user.
CREATE TABLE core.project_source (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id     uuid NOT NULL REFERENCES core.project(id),
  source_system  text NOT NULL REFERENCES core.source_system(code),
  external_id    text NOT NULL,
  link_method    text NOT NULL DEFAULT 'admin' CHECK (link_method IN ('created','auto_name','admin')),
  feeds_fields   boolean NOT NULL DEFAULT false,
  source_name    text,
  source_payload jsonb,
  first_seen_at  timestamptz,
  last_seen_at   timestamptz,
  retired_at     timestamptz,
  linked_at      timestamptz NOT NULL DEFAULT now(),
  linked_by      uuid REFERENCES access.app_user(id),
  unlinked_at    timestamptz,
  unlinked_by    uuid REFERENCES access.app_user(id),
  unlink_reason  text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_source_external_id_chk CHECK (external_id = btrim(external_id) AND external_id <> ''),
  CONSTRAINT project_source_admin_by_chk CHECK ((link_method = 'admin') = (linked_by IS NOT NULL)),
  CONSTRAINT project_source_unlink_chk CHECK (unlinked_at IS NOT NULL OR (unlinked_by IS NULL AND unlink_reason IS NULL)),
  CONSTRAINT project_source_feeds_chk CHECK (NOT (feeds_fields AND unlinked_at IS NOT NULL))
);
CREATE UNIQUE INDEX project_source_active_uq  ON core.project_source (source_system, external_id) WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX project_source_feeds_uq   ON core.project_source (project_id) WHERE feeds_fields;
CREATE UNIQUE INDEX project_source_created_uq ON core.project_source (project_id) WHERE link_method = 'created';
CREATE TRIGGER project_source_touch BEFORE UPDATE ON core.project_source
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();
CREATE INDEX project_source_project_idx ON core.project_source (project_id) WHERE unlinked_at IS NULL;

-- Worker link inserts (migration 0020): the worker's column grant includes link_method and feeds_fields, so a worker
-- session (role membership, the 0011 pattern) may set feeds_fields only on a 'created' link, and make a 'created' link
-- only for a project created in the same transaction (created_at = now()). SQLSTATE 42501 otherwise.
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

-- Site records (migration 0020, D21-06; ADR 0012 as amended): one row per source site (DATOMS List Sites), exactly as
-- last reported, including sites with no link and no assets. The record behind the links, not a replacement for them:
-- identity and links stay in core.project_source, and this table holds no project link. Never deleted: retired_at is
-- set by the safe-retire rule of the catalogue sync (or by an admin, migration 0023) and cleared when the site comes back. A position is both
-- coordinates or neither. No index beyond the unique one (design target 500 sites, docs/06 section 7).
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
  last_seen_at   timestamptz NOT NULL,     -- moves once per catalogue run that lists the site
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

-- Admin action "retire this site" (migration 0023, D21-06j, Q123): an API session (role membership, the 0011 pattern)
-- may only set retired_at, never clear or move it (the catalogue sync brings a site back), and on a link only while it is
-- in force and its site record is retired. The value is stamped now(). SQLSTATE 42501 otherwise.
-- A login must not be a member of both app roles: it would count as the API, so a catalogue sync running as it could
-- never bring a site back.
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

-- Modules of a project (migration 0026, phase 2; docs/06 section 3 item 20): one row per project, module and source.
-- The read model behind the blinking pin and the tab list: the worker stores when each feed last delivered data, the
-- API decides stale and live when it reads (ADR 0013). A module with no row is not connected: no tab, no box.
--   * module_key: a short technical list owned by Nexus, like core.asset.kind; it mirrors MODULE_KEYS
--     (packages/shared/src/schemas/modules.ts). Display names and source names come from data, never from this list.
--   * feed_kind: only 'live' can make a pin blink. poll_interval_seconds: the feed's current interval, written by the
--     worker (the "twice the interval" floor of the stale rule); a static feed has none.
--   * last_data_at: NULL = connected, no data yet. It only moves forward: writers write GREATEST(old, new), one
--     set-based INSERT ... ON CONFLICT per run. last_checked_at: the last complete run that looked at the project.
--   * retired_at: the project no longer has data of this kind from this source (for equipment and energy: no asset left that is not retired, Q375); for a static module, the API retired it.
--     A row is never deleted.
-- No index besides the key (at most 500 projects x 7 modules). fillfactor, as on telemetry.latest_packet: the live rows
-- are updated after every poll and no updated column is indexed, so an update can stay on its page (HOT) whenever the
-- page has room; the free 30% makes that likely, it does not promise it.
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

-- The worker is the only writer (migration worker_only, ADR 0026): the API reads. There is no API guard trigger.
-- Since migration 0036 (P2-50b) the worker's INSERT and UPDATE are column lists (db/roles.sql): never connected_at,
-- and never the key or feed_kind of a row after the insert.

CREATE TABLE access.role (
  code             text PRIMARY KEY,      -- admin, leadership, project_manager, site_user, viewer
  name             text NOT NULL,
  description      text,
  all_projects     boolean NOT NULL DEFAULT false,  -- true: sees every project without assignment
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- true: the role of a signed-in user who has no role (ADR 0024, migration 0027). At most one role.
  is_default       boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX role_default_uq ON access.role (is_default) WHERE is_default;

CREATE TABLE access.permission (
  key          text PRIMARY KEY,          -- 'project.read', 'admin.users.manage', … (packages/shared/permissions.ts)
  description  text NOT NULL
);

CREATE TABLE access.role_permission (
  role_code       text NOT NULL REFERENCES access.role(code) ON DELETE CASCADE,
  permission_key  text NOT NULL REFERENCES access.permission(key) ON DELETE CASCADE,
  PRIMARY KEY (role_code, permission_key)
);

-- Entra security group → Nexus role (managed in Admin)
CREATE TABLE access.group_role (
  entra_group_id  uuid NOT NULL,
  role_code       text NOT NULL REFERENCES access.role(code) ON DELETE CASCADE,
  group_name      text,
  created_by      uuid REFERENCES access.app_user(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entra_group_id, role_code)
);

-- Optional direct role for a user (break-glass admin, exceptions)
CREATE TABLE access.user_role (
  user_id     uuid NOT NULL REFERENCES access.app_user(id) ON DELETE CASCADE,
  role_code   text NOT NULL REFERENCES access.role(code) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role_code)
);

-- Project scope: a user or an Entra group is granted a project
CREATE TABLE access.project_access (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES core.project(id) ON DELETE CASCADE,
  user_id         uuid REFERENCES access.app_user(id) ON DELETE CASCADE,
  entra_group_id  uuid,
  granted_by      uuid REFERENCES access.app_user(id),
  granted_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NOT NULL) <> (entra_group_id IS NOT NULL))
);
CREATE UNIQUE INDEX project_access_user_uq  ON access.project_access (project_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX project_access_group_uq ON access.project_access (project_id, entra_group_id) WHERE entra_group_id IS NOT NULL;
CREATE INDEX project_access_user_idx  ON access.project_access (user_id);
CREATE INDEX project_access_group_idx ON access.project_access (entra_group_id);

-- Effective roles for a user given the group ids from their token. A user with no role gets the default
-- role (access.role.is_default, ADR 0024, migration 0027), so every signed-in user can read.
CREATE OR REPLACE FUNCTION access.user_roles(p_user_id uuid, p_group_ids uuid[])
RETURNS SETOF text LANGUAGE sql STABLE AS $$
  WITH own AS (
    SELECT role_code FROM access.user_role WHERE user_id = p_user_id
    UNION
    SELECT role_code FROM access.group_role WHERE entra_group_id = ANY (p_group_ids)
  )
  SELECT role_code FROM own
  UNION ALL
  SELECT code FROM access.role WHERE is_default AND NOT EXISTS (SELECT 1 FROM own)
$$;

-- Effective project ids. Returns NULL row set + all_projects flag handled in app:
-- if any role has all_projects, the API skips the filter.
CREATE OR REPLACE FUNCTION access.user_project_ids(p_user_id uuid, p_group_ids uuid[])
RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT project_id FROM access.project_access WHERE user_id = p_user_id
  UNION
  SELECT project_id FROM access.project_access WHERE entra_group_id = ANY (p_group_ids)
$$;

-- Access changes reach every API instance at once (docs/08 section 2, S1-01 step 6).
-- Every change that can alter a user's roles, permissions, project scope or active flag sends a
-- NOTIFY on channel 'nexus_access' when its transaction commits. Each API instance LISTENs and drops
-- the affected cache entries. Payload (small JSON):
--   {"scope":"user","userId":"<app_user.id>"}   one user is affected
--   {"scope":"all"}                             many users may be affected (a group, role or permission changed)
-- Triggers (not application code) so that a change made by any writer, including a manual SQL fix,
-- is announced. Identical notifications inside one transaction are delivered once.
CREATE OR REPLACE FUNCTION access.notify_access_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_row     jsonb;
  v_payload jsonb;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN   -- statement trigger: no rows; everybody may be affected
    PERFORM pg_notify('nexus_access', '{"scope":"all"}');
    RETURN NULL;
  END IF;
  FOR v_row IN
    SELECT r FROM unnest(ARRAY[
      CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END,
      CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END
    ]) AS r WHERE r IS NOT NULL
  LOOP
    v_payload := CASE
      WHEN TG_TABLE_NAME = 'user_role'      THEN jsonb_build_object('scope', 'user', 'userId', v_row->>'user_id')
      WHEN TG_TABLE_NAME = 'app_user'       THEN jsonb_build_object('scope', 'user', 'userId', v_row->>'id')
      WHEN TG_TABLE_NAME = 'project_access' AND v_row->>'user_id' IS NOT NULL
                                            THEN jsonb_build_object('scope', 'user', 'userId', v_row->>'user_id')
      ELSE jsonb_build_object('scope', 'all')   -- group_role, role, role_permission, permission, group project access
    END;
    PERFORM pg_notify('nexus_access', v_payload::text);
  END LOOP;
  RETURN NULL;
END $$;

CREATE TRIGGER user_role_notify        AFTER INSERT OR UPDATE OR DELETE ON access.user_role
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER group_role_notify       AFTER INSERT OR UPDATE OR DELETE ON access.group_role
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER project_access_notify   AFTER INSERT OR UPDATE OR DELETE ON access.project_access
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER role_notify             AFTER INSERT OR UPDATE OR DELETE ON access.role
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER role_permission_notify  AFTER INSERT OR UPDATE OR DELETE ON access.role_permission
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER permission_notify       AFTER INSERT OR UPDATE OR DELETE ON access.permission
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
-- app_user: only a change of the active flag (sign-in updates last_seen_at and must not notify), or a delete.
CREATE TRIGGER app_user_active_notify  AFTER UPDATE OF is_active ON access.app_user
  FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active)
  EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER app_user_delete_notify  AFTER DELETE ON access.app_user
  FOR EACH ROW EXECUTE FUNCTION access.notify_access_change();
-- TRUNCATE fires no row triggers: announce it too. (To remove a user, set is_active = false; do not delete the row.)
CREATE TRIGGER user_role_truncate_notify       AFTER TRUNCATE ON access.user_role
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER group_role_truncate_notify      AFTER TRUNCATE ON access.group_role
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER project_access_truncate_notify  AFTER TRUNCATE ON access.project_access
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER role_truncate_notify            AFTER TRUNCATE ON access.role
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER role_permission_truncate_notify AFTER TRUNCATE ON access.role_permission
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER permission_truncate_notify      AFTER TRUNCATE ON access.permission
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();
CREATE TRIGGER app_user_truncate_notify        AFTER TRUNCATE ON access.app_user
  FOR EACH STATEMENT EXECUTE FUNCTION access.notify_access_change();

-- Admin-wide permissions need all projects (Q115, migration 0022; docs/08 section 3, docs/06 section 3 item 18).
-- admin.integrations (/admin/integrations/*, /admin/link-todo*, the Web PubSub `admins` group), admin.settings
-- (/admin/settings, /admin/feature-flags), admin.users.manage (/admin/users*, /admin/group-roles*,
-- /admin/project-access*) and audit.read (/admin/audit) are not project-scoped: they show or change data of every
-- project, and admin.users.manage can grant any project. So only a role with all_projects = true may hold them.
-- The same list is ADMIN_WIDE_PERMISSION_KEYS in packages/shared; the API also drops these keys at runtime from a
-- user without all projects. Constraint triggers (ENABLE ALWAYS, so replica mode too) check the whole rule at the
-- end of each statement, and refuse a write at any isolation level but READ COMMITTED (55000: a stricter level
-- would check an old snapshot). DEFERRABLE INITIALLY IMMEDIATE: INITIALLY DEFERRED would leave pending trigger
-- events, and a later ALTER TABLE in the one-transaction db:migrate run would fail with 55006. The natural order
-- passes (set all_projects = true, then grant; revoke, then set it to false); for the other order run
--   SET CONSTRAINTS access.role_permission_admin_wide_chk, access.role_admin_wide_chk DEFERRED;
-- A rename away from a listed key is refused. A new admin-wide key, or a rename of one, replaces
-- access.admin_wide_permission_keys() in a migration and then calls access.assert_admin_wide_roles().
-- No service role may write access.role, access.permission or access.role_permission, or run these functions.
-- Open visibility (ADR 0024, migration 0027): every role has all_projects = true today, so the rule binds again only
-- when a role is limited to its projects. The same check also refuses an admin-wide key, and any admin.* key, on the default role.
CREATE FUNCTION access.admin_wide_permission_keys() RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['admin.integrations', 'admin.settings', 'admin.users.manage', 'audit.read']::text[] $$;

CREATE FUNCTION access.assert_admin_wide_roles() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_keys  text[] := access.admin_wide_permission_keys();
  v_role  text;
  v_key   text;
  v_count bigint;
BEGIN
  SELECT min(rp.role_code COLLATE "C"), count(*) INTO v_role, v_count
    FROM access.role_permission rp
    JOIN access.role r ON r.code = rp.role_code
   WHERE rp.permission_key = ANY (v_keys) AND NOT r.all_projects;
  IF v_count > 0 THEN
    SELECT min(rp.permission_key COLLATE "C") INTO v_key
      FROM access.role_permission rp
     WHERE rp.role_code = v_role AND rp.permission_key = ANY (v_keys);
    RAISE EXCEPTION 'Q115: role "%" may not hold the admin-wide permission "%": its all_projects is false (% such grant(s))',
      v_role, v_key, v_count
      USING ERRCODE = 'check_violation',
            DETAIL = format('The admin-wide keys %s show or change data of every project, so only a role with '
                            'access.role.all_projects = true may hold them '
                            '(docs/08 section 3, open question Q115, migration 0022).', v_keys),
            HINT = 'Set all_projects = true before the grant, or remove the grant before setting it to false. Both in '
                   'one transaction: SET CONSTRAINTS access.role_permission_admin_wide_chk, '
                   'access.role_admin_wide_chk DEFERRED.';
  END IF;
  -- The default role is given to every signed-in user without a role (ADR 0024, migration 0027).
  -- It may hold no admin right at all: no admin-wide key and no other admin.* key (admin.projects.manage).
  SELECT min(rp.role_code COLLATE "C"), min(rp.permission_key COLLATE "C") INTO v_role, v_key
    FROM access.role_permission rp
    JOIN access.role r ON r.code = rp.role_code
   WHERE (rp.permission_key = ANY (v_keys) OR starts_with(rp.permission_key, 'admin.')) AND r.is_default;
  IF v_role IS NOT NULL THEN
    RAISE EXCEPTION 'Q115: the default role "%" may not hold the admin permission "%"', v_role, v_key
      USING ERRCODE = 'check_violation',
            DETAIL = 'Every signed-in user without a role gets the role with access.role.is_default = true, so an '
                     'admin.* key or an admin-wide key on it would give every user that admin right '
                     '(ADR 0024, migration 0027).',
            HINT = 'Set is_default = false on the role before the grant, or remove the grant first.';
  END IF;
END $$;

CREATE FUNCTION access.admin_wide_role_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_keys text[] := access.admin_wide_permission_keys();
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Q115: change access reference data at READ COMMITTED (this transaction is %)',
      upper(current_setting('transaction_isolation'))
      USING ERRCODE = 'object_not_in_prerequisite_state',
            DETAIL = 'At a stricter level the admin-wide check reads an old snapshot, so two concurrent changes of '
                     'access.role and access.role_permission could both pass (migration 0022).';
  END IF;
  -- Nested IFs: a field of NEW or OLD exists only on its own table.
  IF TG_TABLE_NAME = 'permission' THEN
    IF OLD.key = ANY (v_keys) AND NEW.key IS DISTINCT FROM OLD.key THEN
      RAISE EXCEPTION 'Q115: the admin-wide permission key "%" cannot be renamed (to "%")', OLD.key, NEW.key
        USING ERRCODE = 'check_violation',
              HINT = 'Replace access.admin_wide_permission_keys() with the new key first, in the same migration '
                     '(docs/08 section 3, open question Q115, migration 0022).';
    END IF;
  ELSIF TG_TABLE_NAME = 'role_permission' THEN
    -- The role row is locked for every key the checks read: an admin-wide key (all_projects) and any admin.* key
    -- (is_default, ADR 0024). A concurrent change of the role then waits, and is checked after this grant commits.
    IF NEW.permission_key = ANY (v_keys) OR starts_with(NEW.permission_key, 'admin.') THEN
      PERFORM 1 FROM access.role r WHERE r.code = NEW.role_code FOR SHARE;
    END IF;
  END IF;
  PERFORM access.assert_admin_wide_roles();
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER role_permission_admin_wide_chk
  AFTER INSERT OR UPDATE ON access.role_permission
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION access.admin_wide_role_guard();
CREATE CONSTRAINT TRIGGER role_admin_wide_chk
  AFTER INSERT OR UPDATE ON access.role
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION access.admin_wide_role_guard();
CREATE CONSTRAINT TRIGGER permission_admin_wide_chk
  AFTER UPDATE ON access.permission
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION access.admin_wide_role_guard();
ALTER TABLE access.role_permission ENABLE ALWAYS TRIGGER role_permission_admin_wide_chk;
ALTER TABLE access.role ENABLE ALWAYS TRIGGER role_admin_wide_chk;
ALTER TABLE access.permission ENABLE ALWAYS TRIGGER permission_admin_wide_chk;

-- =====================================================================
-- TELEMETRY
-- =====================================================================

-- Parameter dictionary, one row per (source, source asset type, key) (docs/adr/0011). The same key can
-- have a different name and unit per source type (e.g. DATOMS 'mpow_r' = "Mains L1 Active Power" on a
-- DG Set, "L1 Active Power" on an AC Sub-Meter), so names are never stored per key alone.
-- Filled from the source: auto-discovered from packet keys by the live poll, plus the DATOMS parameter
-- list in db/seeds/datoms-parameters.sql. Admin may set display name/unit only if the source does not
-- provide them (source values win).
-- Lookup for an asset's values: source_system = asset.source_system AND source_type_name IS NOT DISTINCT
-- FROM asset.source_type_name AND key = <value key>. No row = show the raw key, no unit. Never fall back
-- to the same key of another source type.
CREATE TABLE telemetry.parameter (
  id               serial PRIMARY KEY,
  source_system    text NOT NULL REFERENCES core.source_system(code),
  source_type_name text,                     -- asset type/category exactly as the source names it; equals
                                             -- core.asset.source_type_name. NULL = type not known yet (Q22)
  key              text NOT NULL,            -- e.g. 'hz', 'rpm', 'fuel'
  display_name     text,                     -- from source when available
  unit             text,                     -- from source when available
  data_type        text NOT NULL DEFAULT 'number' CHECK (data_type IN ('number','text','boolean','json')),
                                             -- seeded rows keep the default; the live poll sets it from the
                                             -- first value it sees (docs/adr/0011)
  category         text,                     -- parameter group as reported, e.g. 'electrical', 'engine'
                                             -- (not the asset category)
  is_hidden        boolean NOT NULL DEFAULT false,
  first_seen_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  -- How a client SHOWS the value (migration 0017, Q84); the value itself is never changed. unix_seconds = Unix
  -- time in seconds (an Asia/Dubai date-time), duration_seconds = seconds (hours and minutes); 0 stays 0.
  -- NULL = show as reported. Data, never a key list in code.
  display_format   text CONSTRAINT parameter_display_format_chk
                     CHECK (display_format IN ('unix_seconds', 'duration_seconds')),
  -- Role of an approved energy parameter in the energy charts (migration 0017, Q72): 'load' or 'generation';
  -- NULL = no chart role. Data, so the charts name no key.
  energy_role      text CONSTRAINT parameter_energy_role_chk CHECK (energy_role IN ('load', 'generation')),
  CONSTRAINT parameter_source_type_key_uq UNIQUE NULLS NOT DISTINCT (source_system, source_type_name, key)
);

-- Which parameters each asset reports (filled automatically, used by explorer pickers).
-- parameter_id points at the dictionary row for the asset's own source type (docs/adr/0011).
-- Write rule (docs/06 section 4): INSERT only new (asset, parameter) pairs (the worker keeps the known
-- pairs in memory); refresh last_seen_at at most once a day. Never update it on every poll. Both times are device
-- times (DATOMS data.time) and only widen: a project sees a name only when the two reach into its time (Q70, docs/08).
CREATE TABLE telemetry.asset_parameter (
  asset_id      uuid NOT NULL REFERENCES core.asset(id) ON DELETE CASCADE,
  parameter_id  int  NOT NULL REFERENCES telemetry.parameter(id),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  first_seen_at timestamptz NOT NULL DEFAULT now(),  -- earliest reading with this key (migration 0024)
  PRIMARY KEY (asset_id, parameter_id)
);

-- Latest packet per asset (live screens read only this). Updated every poll for every asset:
-- fillfactor leaves room on each page so updates stay HOT (no index churn).
-- Q93 (migration 0019): a reading with values replaces `values` completely and sets `ts` and `values_ts`; a reading
-- with no values (empty or all-null, Q86/Q92) moves only `ts` and `received_at`, so the last real values stay with
-- their own time. Both only when the reading is newer than `ts`.
CREATE TABLE telemetry.latest_packet (
  asset_id     uuid PRIMARY KEY REFERENCES core.asset(id) ON DELETE CASCADE,
  ts           timestamptz NOT NULL,         -- newest reading of any kind ("last seen", drives freshness; DATOMS data.time)
  values       jsonb NOT NULL,               -- {"hz":50.0,"rpm":1500,...} exactly as reported by the reading at values_ts
  received_at  timestamptz NOT NULL DEFAULT now(),  -- when Nexus stored the reading at `ts`
  values_ts    timestamptz                   -- device time of the newest reading WITH values; NULL = none yet ({} values)
) WITH (fillfactor = 70);
ALTER TABLE telemetry.latest_packet ALTER COLUMN values SET COMPRESSION lz4;

-- Raw packets: one row per asset per device packet (~1/min). Daily partitions.
CREATE TABLE telemetry.packet (
  asset_id     uuid NOT NULL,                -- FK not enforced on partitioned hot table (worker guarantees)
  ts           timestamptz NOT NULL,
  values       jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, ts)
) PARTITION BY RANGE (ts);
ALTER TABLE telemetry.packet ALTER COLUMN values SET COMPRESSION lz4;
-- For the closed-bucket rollup scans by time (docs/adr/0007). Candidate for BRIN instead of B-tree:
-- switch only with EXPLAIN ANALYZE evidence from the S2/S3 re-benchmark with real fixtures (docs/06 section 7).
CREATE INDEX packet_ts_idx ON telemetry.packet (ts);
-- Packets stored more than 2 minutes after their own time, by when they arrived: the rollup job's hourly repair
-- (Q57, migration 0025). Packets that are on time are not in it.
CREATE INDEX packet_late_idx ON telemetry.packet (received_at) WHERE received_at - ts > interval '2 minutes';

-- Rollups. stats = {"<param key>": {"min":..,"max":..,"avg":..,"last":..,"n":..}, ...}
-- Only numeric parameters are rolled up. Computed by functions below (worker calls them once per
-- CLOSED bucket, docs/adr/0007). `packets` = samples Nexus stored in the bucket; the API reports it
-- as data coverage. A compact stats format is decided after the S2/S3 re-benchmark (docs/06 section 6a).
CREATE TABLE telemetry.rollup_5m (
  asset_id     uuid NOT NULL,
  bucket       timestamptz NOT NULL,
  stats        jsonb NOT NULL,
  packets      int NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, bucket)
) PARTITION BY RANGE (bucket);
ALTER TABLE telemetry.rollup_5m ALTER COLUMN stats SET COMPRESSION lz4;

CREATE TABLE telemetry.rollup_1h (
  asset_id     uuid NOT NULL,
  bucket       timestamptz NOT NULL,
  stats        jsonb NOT NULL,
  packets      int NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, bucket)
) PARTITION BY RANGE (bucket);
ALTER TABLE telemetry.rollup_1h ALTER COLUMN stats SET COMPRESSION lz4;

-- Daily buckets are LOCAL days of the project timezone (Asia/Dubai), stored as timestamptz.
-- Not partitioned: small (1 row per asset per day) and kept forever.
CREATE TABLE telemetry.rollup_1d (
  asset_id     uuid NOT NULL,
  bucket       timestamptz NOT NULL,
  stats        jsonb NOT NULL,
  packets      int NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, bucket)
);
ALTER TABLE telemetry.rollup_1d ALTER COLUMN stats SET COMPRESSION lz4;

-- Status as the source reports it, plus mapping to the 4 display colours.
-- status_map rows translate source labels (DATOMS 'running', 'connected', 'stopped', 'disconnected', 'offline';
-- seeded by migration 0014) to display buckets. Nexus never derives status from values.
CREATE TABLE telemetry.status_map (
  source_system   text NOT NULL REFERENCES core.source_system(code),
  source_value    text NOT NULL,
  display_status  text NOT NULL CHECK (display_status IN ('running','idle','maintenance','off','unknown')),
  PRIMARY KEY (source_system, source_value)
);

CREATE TABLE telemetry.asset_status_current (
  asset_id       uuid PRIMARY KEY REFERENCES core.asset(id) ON DELETE CASCADE,
  source_value   text NOT NULL,              -- exactly as reported
  since          timestamptz NOT NULL,       -- when this status started (source time if provided)
  observed_at    timestamptz NOT NULL,       -- when Nexus first observed this status. Written on CHANGE
                                             -- only, never every poll (latest_packet.received_at has the last poll)
  details        jsonb                       -- extra source status fields (fault codes, etc.)
) WITH (fillfactor = 80);

-- Status changes only, as OBSERVED BY NEXUS in polls (for "today's running timeline"; the UI labels it
-- "observed by Nexus", precision ~ one poll interval; docs/adr/0007)
CREATE TABLE telemetry.asset_status_history (
  asset_id      uuid NOT NULL,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz,
  source_value  text NOT NULL,
  PRIMARY KEY (asset_id, started_at)
) PARTITION BY RANGE (started_at);

-- Location (for assets the source locates: cranes fixed, vehicles moving)
CREATE TABLE telemetry.asset_location_current (
  asset_id     uuid PRIMARY KEY REFERENCES core.asset(id) ON DELETE CASCADE,
  latitude     numeric(9,6) NOT NULL,
  longitude    numeric(9,6) NOT NULL,
  altitude_m   numeric(8,2),
  heading_deg  numeric(5,2),
  observed_at  timestamptz NOT NULL
);
-- History only when position changes (worker skips identical points)
CREATE TABLE telemetry.asset_location_history (
  asset_id     uuid NOT NULL,
  observed_at  timestamptz NOT NULL,
  latitude     numeric(9,6) NOT NULL,
  longitude    numeric(9,6) NOT NULL,
  PRIMARY KEY (asset_id, observed_at)
) PARTITION BY RANGE (observed_at);

-- ---- Rollup functions (idempotent; safe to re-run for any window) ----
-- PHASE 1 PATH (docs/adr/0007, amends 0003): SQL only, no in-memory accumulators.
--   refresh_rollup_5m(bucket_start, bucket_end, p_assets) (window widened to whole buckets; p_assets = a batch of 1,000 assets, NULL = all) runs ONCE per CLOSED 5-minute bucket, at
--   bucket end + rollup.close_grace_intervals x the current poll interval (default 2 x 60 s).
--   Late packets: re-run for the affected closed buckets only. Never a sliding window, never every minute.
-- refresh_rollup_combine() runs once per closed hour (1h, after the hour's last 5-min bucket) and once
-- per closed Dubai day (1d). In-memory rollups are a scale trigger in docs/12 section 2 (new ADR).
-- Idempotent for any window. The window is widened to whole 5-minute buckets (a partial last bucket must
-- never overwrite a good row with a smaller one). `p_assets` limits the work to some assets so the worker
-- can run it in batches of 1,000 (docs/07 section 4); NULL = every asset. Only numeric values roll up and a
-- bucket without packets gets no row (absent, never zero). Buckets that begin before the oldest surviving
-- rollup_5m partition are skipped (the insert would have no partition; docs/06 section 6a). The parent is
-- locked ACCESS SHARE first, so a partition cannot be dropped between the check and the insert.
CREATE OR REPLACE FUNCTION telemetry.refresh_rollup_5m(
  p_from timestamptz, p_to timestamptz, p_assets uuid[] DEFAULT NULL
) RETURNS int LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_rows int;
  v_origin CONSTANT timestamptz := timestamptz '2000-01-01 00:00:00+00';
  v_from timestamptz;
  v_to timestamptz;
  v_oldest timestamptz;
  v_first timestamptz;
BEGIN
  IF p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION 'refresh_rollup_5m: p_from and p_to are required';
  END IF;
  IF p_to - p_from > interval '2 days' THEN
    RAISE EXCEPTION 'refresh_rollup_5m: the window is longer than 2 days';
  END IF;
  v_from := date_bin('5 minutes', p_from, v_origin);
  v_to := date_bin('5 minutes', p_to, v_origin);
  IF v_to < p_to THEN v_to := v_to + interval '5 minutes'; END IF;
  LOCK TABLE telemetry.rollup_5m IN ACCESS SHARE MODE;
  SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM \('([^']+)'\)$re$))::timestamptz)
    INTO v_oldest
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
   WHERE i.inhparent = 'telemetry.rollup_5m'::regclass;
  IF v_oldest IS NULL THEN RETURN 0; END IF;
  v_first := date_bin('5 minutes', v_oldest, v_origin);
  IF v_first < v_oldest THEN v_first := v_first + interval '5 minutes'; END IF;
  v_from := greatest(v_from, v_first);
  IF v_from >= v_to THEN RETURN 0; END IF;
  INSERT INTO telemetry.rollup_5m AS r (asset_id, bucket, stats, packets)
  SELECT asset_id, bucket,
         jsonb_object_agg(k, jsonb_build_object('min', mn, 'max', mx, 'avg', av, 'last', lst, 'n', n)),
         max(pk)
  FROM (
    SELECT p.asset_id,
           date_bin('5 minutes', p.ts, timestamptz '2000-01-01 00:00:00+00') AS bucket,
           e.key AS k,
           min((e.value)::numeric)  AS mn,
           max((e.value)::numeric)  AS mx,
           round(avg((e.value)::numeric), 6) AS av,
           (array_agg((e.value)::numeric ORDER BY p.ts DESC))[1] AS lst,
           count(*) AS n,
           count(DISTINCT p.ts) AS pk
    FROM telemetry.packet p
    CROSS JOIN LATERAL jsonb_each(p.values) e
    WHERE p.ts >= v_from AND p.ts < v_to
      AND (p_assets IS NULL OR p.asset_id = ANY (p_assets))
      AND jsonb_typeof(e.value) = 'number'
    GROUP BY 1, 2, 3
  ) s
  GROUP BY asset_id, bucket
  ON CONFLICT (asset_id, bucket) DO UPDATE
    SET stats = EXCLUDED.stats, packets = EXCLUDED.packets, refreshed_at = now();
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Combine finer rollups into coarser ones (weighted average by n). Exactly two pairs, each with its own
-- width and zone (anything else is refused):
--   p_source 'telemetry.rollup_5m' -> p_target 'telemetry.rollup_1h', p_width '1 hour', p_tz 'UTC'
--   p_source 'telemetry.rollup_1h' -> p_target 'telemetry.rollup_1d', p_width '1 day', p_tz 'Asia/Dubai'
-- A window longer than 2 days is refused. The window is widened to whole target buckets in p_tz.
-- Retention guard (docs/06 section 6a, review I6): target buckets that begin before the oldest surviving
-- partition of the source are skipped, because their source rows may have been dropped and the result would
-- overwrite a good row with a smaller one; so are buckets before the oldest partition of a partitioned target
-- (rollup_1h), which would have nowhere to go. The source is locked ACCESS SHARE first, so a partition cannot
-- be dropped between the check and the read. `p_assets` as above.
-- SECURITY INVOKER (the caller needs INSERT on the target; only nexus_worker has it). The tables are
-- regclass parameters checked against the two allowed pairs, so the dynamic SQL below can only touch them.
CREATE OR REPLACE FUNCTION telemetry.refresh_rollup_combine(
  p_source regclass, p_target regclass, p_width interval,
  p_from timestamptz, p_to timestamptz, p_tz text DEFAULT 'UTC', p_assets uuid[] DEFAULT NULL
) RETURNS int LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_rows int;
  v_origin CONSTANT timestamp := timestamp '2000-01-01';
  v_from timestamp;
  v_to timestamp;
  v_oldest timestamp;
  v_first timestamp;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_width IS NULL OR p_tz IS NULL THEN
    RAISE EXCEPTION 'refresh_rollup_combine: p_from, p_to, p_width and p_tz are required';
  END IF;
  IF (p_source, p_target) NOT IN (
       ('telemetry.rollup_5m'::regclass, 'telemetry.rollup_1h'::regclass),
       ('telemetry.rollup_1h'::regclass, 'telemetry.rollup_1d'::regclass)) THEN
    RAISE EXCEPTION 'refresh_rollup_combine: only rollup_5m to rollup_1h and rollup_1h to rollup_1d are allowed';
  END IF;
  IF p_source = 'telemetry.rollup_5m'::regclass THEN
    IF p_width <> interval '1 hour' OR p_tz <> 'UTC' THEN
      RAISE EXCEPTION 'refresh_rollup_combine: rollup_5m to rollup_1h needs p_width 1 hour and p_tz UTC';
    END IF;
  ELSIF p_width <> interval '1 day' OR p_tz <> 'Asia/Dubai' THEN
    RAISE EXCEPTION 'refresh_rollup_combine: rollup_1h to rollup_1d needs p_width 1 day and p_tz Asia/Dubai';
  END IF;
  IF p_to - p_from > interval '2 days' THEN
    RAISE EXCEPTION 'refresh_rollup_combine: the window is longer than 2 days';
  END IF;
  v_from := date_bin(p_width, p_from AT TIME ZONE p_tz, v_origin);
  v_to := date_bin(p_width, p_to AT TIME ZONE p_tz, v_origin);
  IF v_to < (p_to AT TIME ZONE p_tz) THEN v_to := v_to + p_width; END IF;
  EXECUTE format('LOCK TABLE %s IN ACCESS SHARE MODE', p_source);
  SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM \('([^']+)'\)$re$))::timestamptz AT TIME ZONE p_tz)
    INTO v_oldest
    FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
   WHERE i.inhparent = p_source;
  IF v_oldest IS NULL THEN RETURN 0; END IF;
  v_first := date_bin(p_width, v_oldest, v_origin);
  IF v_first < v_oldest THEN v_first := v_first + p_width; END IF;
  v_from := greatest(v_from, v_first);
  IF p_target = 'telemetry.rollup_1h'::regclass THEN
    EXECUTE format('LOCK TABLE %s IN ACCESS SHARE MODE', p_target);
    SELECT min((substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM \('([^']+)'\)$re$))::timestamptz AT TIME ZONE p_tz)
      INTO v_oldest
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = p_target;
    IF v_oldest IS NULL THEN RETURN 0; END IF;
    v_first := date_bin(p_width, v_oldest, v_origin);
    IF v_first < v_oldest THEN v_first := v_first + p_width; END IF;
    v_from := greatest(v_from, v_first);
  END IF;
  IF v_from >= v_to THEN RETURN 0; END IF;
  EXECUTE format($f$
    INSERT INTO %s AS r (asset_id, bucket, stats, packets)
    SELECT asset_id, bucket,
           jsonb_object_agg(k, jsonb_build_object('min', mn, 'max', mx, 'avg', av, 'last', lst, 'n', n)),
           sum_packets
    FROM (
      SELECT x.asset_id, x.bucket2 AS bucket, e.key AS k,
             min((e.value->>'min')::numeric) AS mn,
             max((e.value->>'max')::numeric) AS mx,
             round(sum((e.value->>'avg')::numeric * (e.value->>'n')::numeric)
                   / NULLIF(sum((e.value->>'n')::numeric), 0), 6) AS av,
             (array_agg((e.value->>'last')::numeric ORDER BY x.bucket DESC))[1] AS lst,
             sum((e.value->>'n')::numeric)::bigint AS n,
             max(x.sum_packets) AS sum_packets
      FROM (
        SELECT s.*,
               (date_bin($1, s.bucket AT TIME ZONE $4, timestamp '2000-01-01') AT TIME ZONE $4) AS bucket2,
               sum(s.packets) OVER (PARTITION BY s.asset_id,
                    date_bin($1, s.bucket AT TIME ZONE $4, timestamp '2000-01-01')) AS sum_packets
        FROM %s s
        WHERE s.bucket >= $2 AND s.bucket < $3
          AND ($5::uuid[] IS NULL OR s.asset_id = ANY ($5))
      ) x
      CROSS JOIN LATERAL jsonb_each(x.stats) e
      GROUP BY 1, 2, 3
    ) t
    GROUP BY asset_id, bucket, sum_packets
    ON CONFLICT (asset_id, bucket) DO UPDATE
      SET stats = EXCLUDED.stats, packets = EXCLUDED.packets, refreshed_at = now()
  $f$, p_target, p_source)
  USING p_width, (v_from AT TIME ZONE p_tz), (v_to AT TIME ZONE p_tz), p_tz, p_assets;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- =====================================================================
-- EVENTS (alerts / notifications exactly as the source raises them)
-- DATOMS: Customer Events, read by the worker's events-sync job (ADR 0015). An event never changes once stored:
-- the worker inserts it and may later fill an empty asset_id / project_id, nothing else (grant in db/roles.sql,
-- trigger event_guard_worker_update below). Asset events keep project_id NULL: their project is found at read time
-- through core.asset_project_period at occurred_at. Site events carry the project of the site's active link.
-- =====================================================================
CREATE TABLE events.event (
  id             uuid NOT NULL DEFAULT gen_random_uuid(),
  occurred_at    timestamptz NOT NULL,
  source_system  text NOT NULL,
  external_id    text NOT NULL,
  project_id     uuid,
  asset_id       uuid,
  building_id    uuid,                         -- BIM-ready (nullable)
  level_id       uuid,                         -- BIM-ready (nullable)
  zone_id        uuid,                         -- BIM-ready (nullable)
  category       text,                         -- as reported (DATOMS category; any value is kept)
  severity       text,                         -- never set for DATOMS (ADR 0015: DATOMS has no severity)
  title          text NOT NULL,                -- internal search column: the rule name, else '' (never the message: security review L5; never returned by the API)
  message        text,                         -- as reported ('' stays ''); NULL when withheld (ADR 0015 section 7)
  source_state   text,                         -- as reported (DATOMS trigger_type; any value is kept)
  cleared_at     timestamptz,                  -- never set for DATOMS (ADR 0015: no cleared state, no pairing)
  payload        jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, occurred_at),
  UNIQUE (source_system, external_id, occurred_at),
  -- An asset event links the asset only, a site event the project only (ADR 0015 section 4; migration 0015).
  CONSTRAINT event_one_link_check CHECK (asset_id IS NULL OR project_id IS NULL)
) PARTITION BY RANGE (occurred_at);
CREATE INDEX event_project_time_idx ON events.event (project_id, occurred_at DESC);
CREATE INDEX event_asset_time_idx   ON events.event (asset_id, occurred_at DESC);
-- Newest first across many assets (the event lists and their keyset; D21-04a, migration 0016, EXPLAIN in the migration).
CREATE INDEX event_time_idx         ON events.event (occurred_at, id);
-- The unread reads after "mark all read": events Nexus stored after the user's marker (Q89, migration 0018).
CREATE INDEX event_received_idx     ON events.event (received_at);
-- A category filter that matches few or no events is an index probe, not a walk of the window (migration 0018, L5).
CREATE INDEX event_category_time_idx ON events.event (category, occurred_at, id);
CREATE INDEX event_title_trgm_idx   ON events.event USING gin (title gin_trgm_ops);  -- notification search

-- Events never change (ADR 0015 section 3.3; migration 0015_customer_events). A worker session (role MEMBERSHIP of
-- current_user or session_user in nexus_worker, the 0011 pattern) may fill an empty link but never change a set one,
-- never set both links, nor change any other column. A session that is also a member of nexus_migrator passes. Cloned to every partition.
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

-- Per-user read state for the bell (docs/06 section 3, item 11).
-- "Mark all read" moves a read_marker; event_read holds only events read one by one AFTER the marker.
-- Unread = events in scope with occurred_at in the unread window, received_at (when Nexus stored them) > the
-- user's marker (global or per project, whichever is later; Q89, migration 0018: an event DATOMS records late
-- stays unread) and no event_read row. event_read is partitioned like events.event and dropped with it.
CREATE TABLE events.read_marker (
  user_id      uuid NOT NULL REFERENCES access.app_user(id) ON DELETE CASCADE,
  project_id   uuid REFERENCES core.project(id) ON DELETE CASCADE,  -- NULL = every project in the user's scope
  read_before  timestamptz NOT NULL,                                  -- compared with event.received_at (Q89)
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX read_marker_user_all_uq     ON events.read_marker (user_id) WHERE project_id IS NULL;
CREATE UNIQUE INDEX read_marker_user_project_uq ON events.read_marker (user_id, project_id) WHERE project_id IS NOT NULL;

CREATE TABLE events.event_read (
  user_id      uuid NOT NULL REFERENCES access.app_user(id) ON DELETE CASCADE,
  event_id     uuid NOT NULL,
  occurred_at  timestamptz NOT NULL,
  read_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, event_id, occurred_at)
) PARTITION BY RANGE (occurred_at);

-- Data issue reports (ADR 0016, migration 0021; Q64, Q95). A note written by a signed-in user about data they saw,
-- shown in-app to the holders of data_issue.read whose scope includes project_id. NOT a DATOMS event: never in
-- events.event, never counted by the events unread count, and it changes no data. Owned by the API module
-- data-issues. Never deleted (nobody has DELETE; no purge, as for Q74). Not partitioned (a few rows a day).
-- The API may insert the report columns (never id, reported_at, status or the resolution) and update only status,
-- resolved_by and resolution_note (resolved_at is stamped by the resolution guard below); the worker has no
-- privilege on either table (db/roles.sql).
CREATE TABLE events.data_issue (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES core.project(id),     -- checked in the reporter's scope at creation; never updated
  asset_id        uuid REFERENCES core.asset(id),                -- optional; never updated
  parameter_key   text,                                          -- optional, only with an asset; the key only, never a value
  data_from       timestamptz,                                   -- the reading time, or the start of the chart range
  data_to         timestamptz,                                   -- the end of the chart range
  context         text NOT NULL,                                 -- where it was sent from (shared zod enum dataIssueContextSchema)
  description     text NOT NULL,                                 -- user free text, cleaned by the API; never in logs or audit.log
  reported_by     uuid NOT NULL REFERENCES access.app_user(id),  -- from the token, never the body
  reported_at     timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'open',
  resolved_at     timestamptz,
  resolved_by     uuid REFERENCES access.app_user(id),
  resolution_note text,                                          -- user free text; never in logs or audit.log
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT data_issue_parameter_key_len_chk CHECK (char_length(parameter_key) BETWEEN 1 AND 128),
  CONSTRAINT data_issue_parameter_needs_asset_chk CHECK (parameter_key IS NULL OR asset_id IS NOT NULL),
  CONSTRAINT data_issue_data_range_chk CHECK (data_to IS NULL OR (data_from IS NOT NULL AND data_to > data_from)),
  CONSTRAINT data_issue_context_chk CHECK (context ~ '^[a-z_]{1,32}$'),
  CONSTRAINT data_issue_description_len_chk CHECK (char_length(description) BETWEEN 1 AND 1000),
  CONSTRAINT data_issue_status_chk CHECK (status IN ('open', 'resolved')),
  -- Open: no resolution at all. Resolved: who and when are set; the note is optional.
  CONSTRAINT data_issue_resolution_chk CHECK (
    (status = 'open' AND resolved_at IS NULL AND resolved_by IS NULL AND resolution_note IS NULL)
    OR (status = 'resolved' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
  ),
  CONSTRAINT data_issue_resolution_note_len_chk CHECK (char_length(resolution_note) BETWEEN 1 AND 1000),
  CONSTRAINT data_issue_resolved_after_report_chk CHECK (resolved_at IS NULL OR resolved_at >= reported_at),
  -- Free text content (security review L2): no C0 or C1 control but the line feed, no zero-width, line or paragraph
  -- separator, bidi embedding, override or isolate, word joiner or BOM, and not blank (only spaces and line feeds).
  -- A subset of what cleanDataIssueText (@nexus/shared) removes, so any cleaned text passes. A NULL note passes.
  CONSTRAINT data_issue_description_text_chk CHECK (
    description !~ '[\u0001-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]' AND description ~ '[^ \n]'
  ),
  CONSTRAINT data_issue_resolution_note_text_chk CHECK (
    resolution_note !~ '[\u0001-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]' AND resolution_note ~ '[^ \n]'
  )
);
CREATE INDEX data_issue_project_time_idx  ON events.data_issue (project_id, reported_at DESC);     -- recipients' list
CREATE INDEX data_issue_reporter_time_idx ON events.data_issue (reported_by, reported_at DESC);    -- "mine", per-user limits
CREATE INDEX data_issue_open_project_time_idx ON events.data_issue (project_id, reported_at DESC) WHERE status = 'open';  -- unread count
CREATE TRIGGER data_issue_touch BEFORE UPDATE ON events.data_issue
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

-- Resolution guard (security review L1; every session, the administrator too: a repair disables it in a migration).
-- Resolving (status to 'resolved') stamps resolved_at = now(), whatever was sent; resolved_by comes from the API
-- (the token). Reopening (status to 'open') clears resolved_at, resolved_by and resolution_note, which the CHECK
-- data_issue_resolution_chk requires anyway. With the status unchanged, any change of the resolution is refused
-- (42501), so who resolved, when and the note cannot be rewritten afterwards. Not SECURITY DEFINER.
CREATE FUNCTION events.data_issue_resolution_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status = 'resolved' AND OLD.status IS DISTINCT FROM 'resolved' THEN
    NEW.resolved_at := now();
  ELSIF NEW.status = 'open' AND OLD.status IS DISTINCT FROM 'open' THEN
    NEW.resolved_at := NULL;
    NEW.resolved_by := NULL;
    NEW.resolution_note := NULL;
  ELSIF NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
     OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by
     OR NEW.resolution_note IS DISTINCT FROM OLD.resolution_note THEN
    RAISE EXCEPTION 'events.data_issue %: the resolution changes only with the status (resolve or reopen)', OLD.id
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER data_issue_resolution_guard BEFORE UPDATE ON events.data_issue
  FOR EACH ROW EXECUTE FUNCTION events.data_issue_resolution_guard();

-- Per-user read state of data issue reports. Rows are never deleted. read_at is always now() (column grant).
CREATE TABLE events.data_issue_read (
  user_id        uuid NOT NULL REFERENCES access.app_user(id),
  data_issue_id  uuid NOT NULL REFERENCES events.data_issue(id),
  read_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, data_issue_id)
);

-- =====================================================================
-- INTEGRATION
-- =====================================================================
CREATE TABLE integration.sync_run (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system  text NOT NULL,
  job            text NOT NULL,                -- catalogue_sync, live_poll, asset_state, rollup, maintenance, events_sync
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running','ok','partial','failed','skipped')),
  items_read     int NOT NULL DEFAULT 0,
  items_written  int NOT NULL DEFAULT 0,
  api_calls      int NOT NULL DEFAULT 0,
  credits_used   bigint NOT NULL DEFAULT 0,
  lag_seconds    int,                          -- now() - newest packet time
  error          jsonb,                        -- failures only
  details        jsonb                         -- typed summary per job (packages/shared SyncRunDetails); added by the catalogue_sync_details migration
);
CREATE INDEX sync_run_job_time_idx ON integration.sync_run (source_system, job, started_at DESC);

-- Every call to an external API (rate/credit tracking, health page). Daily partitions, 30-day retention.
CREATE TABLE integration.api_call (
  at             timestamptz NOT NULL DEFAULT now(),
  source_system  text NOT NULL,
  endpoint       text NOT NULL,                -- logical name: assets.list, telemetry.bulk, asset.latest
  http_status    int,
  duration_ms    int,
  credits        int,
  rate_limit     jsonb,                        -- X-RateLimit-* headers as received
  correlation_id text,
  error_code     text
) PARTITION BY RANGE (at);
CREATE INDEX api_call_at_idx ON integration.api_call (source_system, at DESC);

-- New source sites/assets that could not be linked automatically
CREATE TABLE integration.link_todo (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_system         text NOT NULL,
  entity_type           text NOT NULL CHECK (entity_type IN ('site','asset','asset_type','status_value')),
  external_id           text NOT NULL,
  payload               jsonb NOT NULL,
  suggested_project_id  uuid REFERENCES core.project(id),
  status                text NOT NULL DEFAULT 'open' CHECK (status IN ('open','linked','ignored')),
  resolved_by           uuid REFERENCES access.app_user(id),
  resolved_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_system, entity_type, external_id)
);
-- The worker never sets who resolved an item (it may clear it when a retired project reopens an item).
CREATE FUNCTION core.link_todo_worker_resolver() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.resolved_by IS NOT NULL AND NEW.resolved_by IS DISTINCT FROM OLD.resolved_by
     AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
     AND pg_catalog.pg_has_role(current_user, 'nexus_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'the worker may not set resolved_by on a linking item'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER link_todo_worker_resolver BEFORE UPDATE OF resolved_by ON integration.link_todo
  FOR EACH ROW EXECUTE FUNCTION core.link_todo_worker_resolver();

-- Cursors / watermarks per job (e.g. last event time read)
CREATE TABLE integration.cursor (
  source_system  text NOT NULL,
  job            text NOT NULL,
  value          jsonb NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_system, job)
);

-- =====================================================================
-- AUDIT
-- =====================================================================
CREATE TABLE audit.log (
  id              bigint GENERATED ALWAYS AS IDENTITY,
  at              timestamptz NOT NULL DEFAULT now(),
  user_id         uuid,
  action          text NOT NULL,      -- auth.sign_in, admin.group_role.create, explorer.export_csv, …
  target_type     text,
  target_id       text,
  details         jsonb,
  ip              inet,
  user_agent      text,
  correlation_id  text,
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
CREATE INDEX audit_user_time_idx ON audit.log (user_id, at DESC);
CREATE INDEX audit_at_id_idx ON audit.log (at DESC, id DESC);                       -- GET /admin/audit, newest first
CREATE INDEX audit_action_time_idx ON audit.log (action, at DESC);                 -- filter by event
CREATE INDEX audit_target_time_idx ON audit.log (target_type, target_id, at DESC); -- filter by target

-- =====================================================================
-- READ VIEWS (used by API modules that own no tables: equipment, energy, portfolio tiles)
-- Equipment views include kind = 'physical' only (docs/adr/0009).
-- =====================================================================
CREATE OR REPLACE VIEW core.v_asset_live AS
SELECT a.id               AS asset_id,
       a.project_id,
       a.name,
       a.external_id,
       t.code             AS asset_type,
       t.category,
       t.icon,
       a.make, a.model, a.serial_no, a.ownership, a.asset_info,
       s.source_value     AS status_source_value,
       coalesce(m.display_status, 'unknown') AS status_display,
       s.since            AS status_since,
       lp.ts              AS last_packet_at,   -- newest reading ("last seen")
       lp.values          AS latest_values,    -- from the newest reading with values (latest_packet.values_ts, Q93)
       l.latitude, l.longitude, l.observed_at AS location_at
FROM core.asset a
LEFT JOIN core.asset_type t                 ON t.id = a.asset_type_id
LEFT JOIN telemetry.asset_status_current s  ON s.asset_id = a.id
LEFT JOIN telemetry.status_map m            ON m.source_system = a.source_system AND m.source_value = s.source_value
LEFT JOIN telemetry.latest_packet lp        ON lp.asset_id = a.id
LEFT JOIN telemetry.asset_location_current l ON l.asset_id = a.id
WHERE a.retired_at IS NULL
  AND a.kind = 'physical'
  AND a.project_id IS NOT NULL;   -- unlinked assets are not shown anywhere (admin linking reads core.asset)

-- Info box 2 / equipment counts per project, type and display status (equipment only, via v_asset_live)
CREATE OR REPLACE VIEW core.v_project_asset_counts AS
SELECT project_id, asset_type, category, status_display, count(*) AS assets
FROM core.v_asset_live
WHERE project_id IS NOT NULL
GROUP BY project_id, asset_type, category, status_display;

-- Site-level values as the source reports them (kind = 'site_metric'): energy site totals (R-25) now,
-- manpower / weather later. Never shown as equipment, never on the map.
CREATE OR REPLACE VIEW core.v_site_metric_live AS
SELECT a.id               AS asset_id,
       a.project_id,
       a.name,
       a.external_id,
       a.source_system,
       a.source_type_name,
       lp.ts              AS last_packet_at,
       lp.values          AS latest_values
FROM core.asset a
LEFT JOIN telemetry.latest_packet lp ON lp.asset_id = a.id
WHERE a.retired_at IS NULL
  AND a.kind = 'site_metric'
  AND a.project_id IS NOT NULL;

-- =====================================================================
-- BIM: the model registry (phase 2, migration 0029; docs/06 section 3 item 22)
-- =====================================================================
-- A read copy that the worker fills from Autodesk (ADR 0026): a model is one model file of the source, a version is
-- one version of it that the worker synced. The API only reads. Nexus converts nothing and stores no model bytes.
-- Rows are retired, never deleted.
-- status: syncing -> ready | failed | retired;  failed -> syncing | retired;  ready -> superseded | retired;
-- superseded -> ready | retired. 'ready' is the current version of its model (at most one).
-- delivery: 'aps_viewable' only, the Autodesk viewer (ADR 0025; migration 0031_bim_delivery). The kinds of 0029 are
-- gone: 'blob_glb' and 'none' by ADR 0026, 'arcgis_scene_layer' until route A1 is built (P2-21).
-- provider_ref is required: where Autodesk keeps the viewable, exactly {"urn", "region"} (apsProviderRefSchema of
-- @nexus/shared). Never a token or a secret: no other key is accepted.
-- The current version of a model is its one 'ready' version (model_version_current_uq); bim.model has no pointer.
-- The guards apply to service sessions only (members of nexus_api or nexus_worker that are not members of
-- nexus_migrator; current_user or session_user): only the worker writes a model or a version, a version only by the
-- steps above, and a failure_reason only on a failed version or one retired from failed. For every session, a
-- model's building is a building of the model (source system bim).

CREATE TABLE bim.model (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid NOT NULL REFERENCES core.project(id),
  building_id         uuid,
  kind                text NOT NULL CONSTRAINT model_kind_chk CHECK (kind IN ('building', 'site')),
  name                text NOT NULL CONSTRAINT model_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 300),
  source_system       text NOT NULL REFERENCES core.source_system(code),
  external_id         text NOT NULL CONSTRAINT model_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  retired_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_id_project_key UNIQUE (id, project_id),
  CONSTRAINT model_source_key UNIQUE (source_system, external_id),
  CONSTRAINT model_site_no_building_chk CHECK (kind <> 'site' OR building_id IS NULL),
  CONSTRAINT model_building_project_fk FOREIGN KEY (building_id, project_id) REFERENCES core.building (id, project_id)
);
CREATE INDEX model_live_project_idx ON bim.model (project_id) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX model_building_uq ON bim.model (building_id) WHERE building_id IS NOT NULL;
CREATE TRIGGER model_touch BEFORE UPDATE ON bim.model
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.model_version (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id           uuid NOT NULL,
  project_id         uuid NOT NULL,
  version_no         int NOT NULL CONSTRAINT model_version_no_chk CHECK (version_no > 0),
  source_version_id  text NOT NULL
                     CONSTRAINT model_version_source_version_len_chk CHECK (char_length(source_version_id) BETWEEN 1 AND 500),
  status             text NOT NULL DEFAULT 'syncing'
                     CONSTRAINT model_version_status_chk
                     CHECK (status IN ('syncing', 'ready', 'failed', 'superseded', 'retired')),
  delivery           text NOT NULL
                     CONSTRAINT model_version_delivery_chk CHECK (delivery IN ('aps_viewable')),
  provider_ref       jsonb,
  failure_reason     text CONSTRAINT model_version_failure_reason_chk CHECK (failure_reason ~ '^[a-z0-9_]{1,64}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  ready_at           timestamptz,
  retired_at         timestamptz,
  CONSTRAINT model_version_model_no_key UNIQUE (model_id, version_no),
  CONSTRAINT model_version_model_source_key UNIQUE (model_id, source_version_id),
  CONSTRAINT model_version_id_project_key UNIQUE (id, project_id),   -- target of core.building.shape_source_version_id
  CONSTRAINT model_version_model_project_fk FOREIGN KEY (model_id, project_id) REFERENCES bim.model (id, project_id),
  -- Where Autodesk keeps the viewable: exactly "urn" and "region" (apsProviderRefSchema of @nexus/shared). Required.
  -- urn: unpadded base64url, 1 to 2,000 characters. region: 1 to 20 characters of the same ASCII set.
  -- CASE: each step is reached only when the ones before it hold, and the ELSE is never NULL.
  CONSTRAINT model_version_provider_ref_chk CHECK (
    CASE
      WHEN provider_ref IS NULL OR jsonb_typeof(provider_ref) <> 'object' THEN false
      WHEN provider_ref - ARRAY['urn', 'region'] <> '{}'::jsonb THEN false
      WHEN jsonb_typeof(provider_ref -> 'urn') IS DISTINCT FROM 'string' THEN false
      WHEN jsonb_typeof(provider_ref -> 'region') IS DISTINCT FROM 'string' THEN false
      ELSE char_length(provider_ref ->> 'urn') BETWEEN 1 AND 2000
           AND (provider_ref ->> 'urn') ~ '^[A-Za-z0-9_-]+$'
           AND (provider_ref ->> 'region') ~ '^[A-Za-z0-9_-]{1,20}$'
    END
  ),
  CONSTRAINT model_version_ready_chk CHECK (status NOT IN ('ready', 'superseded') OR ready_at IS NOT NULL),
  CONSTRAINT model_version_retired_chk CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  -- Only a failed version has a reason, or one that was retired from failed (the guard checks the "from failed").
  CONSTRAINT model_version_failure_status_chk CHECK (failure_reason IS NULL OR status IN ('failed', 'retired'))
);
CREATE UNIQUE INDEX model_version_current_uq ON bim.model_version (model_id) WHERE status = 'ready';
CREATE INDEX model_version_syncing_idx ON bim.model_version (created_at) WHERE status = 'syncing';   -- the sync's open work
CREATE INDEX model_version_project_model_idx ON bim.model_version (project_id, model_id, version_no DESC);

ALTER TABLE core.building
  ADD CONSTRAINT building_shape_source_version_fk FOREIGN KEY (shape_source_version_id, project_id)
    REFERENCES bim.model_version (id, project_id);

CREATE FUNCTION bim.model_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
BEGIN
  -- For EVERY session: the building of a model is a building of the model (the composite foreign key already says
  -- it is in the model's project).
  IF NEW.building_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.building_id IS DISTINCT FROM OLD.building_id) THEN
    IF NOT EXISTS (SELECT 1 FROM core.building b WHERE b.id = NEW.building_id AND b.source_system = 'bim') THEN
      RAISE EXCEPTION 'bim.model: the building of a model is a building of the model (source system bim; docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  is_api := to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER'))));
  IF is_api THEN
    RAISE EXCEPTION 'bim.model: only the worker writes a model (ADR 0026; docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER model_guard BEFORE INSERT OR UPDATE ON bim.model
  FOR EACH ROW EXECUTE FUNCTION bim.model_guard();

CREATE FUNCTION bim.model_version_guard() RETURNS trigger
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

CREATE TRIGGER model_version_guard BEFORE INSERT OR UPDATE ON bim.model_version
  FOR EACH ROW EXECUTE FUNCTION bim.model_version_guard();

-- The source catalogue (migration 0032; ADR 0025 and 0026): a read copy of what the model source (Autodesk Forma)
-- lists. The worker fills it (job bim-source-sync and its steps); the API reads two of the six tables and the views bim.api_source_item and bim.api_source_view, and writes none.
-- source_project: a project the service account can see; project_id is the Nexus project it feeds (NULL = not linked).
-- source_item: a folder or a file; external_id is the lineage id, so a move changes parent_id and path only.
-- source_version: a version of a file; has_derivative and derivative_state say what the source already converted.
-- source_view, source_level: the sheets, views and levels of a tracked file. kind is NULL when the source does not say
-- sheet or view. elevation and height are exactly as reported, and elevation_unit is NULL when the source states none.
-- floor_plan: a link from a level to a 2D view; one live link per level; nothing is stored or drawn.
-- missed_reads counts the complete reads of the source in a row that did not list the row; the worker retires a row
-- at catalogue.retire_after_misses, and a row that is listed again is live again with 0. Rows are never deleted.
CREATE TABLE bim.source_project (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_system       text NOT NULL REFERENCES core.source_system(code),
  external_id         text NOT NULL
                      CONSTRAINT source_project_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  hub_external_id     text NOT NULL
                      CONSTRAINT source_project_hub_external_id_len_chk CHECK (char_length(hub_external_id) BETWEEN 1 AND 500),
  hub_name            text CONSTRAINT source_project_hub_name_len_chk CHECK (char_length(hub_name) BETWEEN 1 AND 500),
  name                text NOT NULL CONSTRAINT source_project_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  region              text CONSTRAINT source_project_region_len_chk CHECK (char_length(region) BETWEEN 1 AND 100),
  project_id          uuid REFERENCES core.project(id),
  walk_requested_at   timestamptz,
  last_walk_at        timestamptz,
  last_walk_complete  boolean,
  -- A walk that one run could not finish (H1): when it started, NULL when no walk is in progress. The next run goes
  -- on from the folders it finished (bim.source_item.walk_listed_at). last_walk_attempt_at is when a run last worked
  -- on this project's walk, finished or cut: the due list is ordered by it, so a cut project waits behind the others.
  walk_started_at       timestamptz,
  last_walk_attempt_at  timestamptz,
  -- Runs in a row in which the walk in progress FAILED on a passing fault (a timeout, a 5xx, the network). Its
  -- progress is kept until the third such run; a run that is cut or that finishes sets it back to 0 (N4).
  walk_failed_runs      smallint NOT NULL DEFAULT 0
                        CONSTRAINT source_project_walk_failed_runs_chk CHECK (walk_failed_runs >= 0),
  missed_reads        int NOT NULL DEFAULT 0 CONSTRAINT source_project_missed_reads_chk CHECK (missed_reads >= 0),
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  retired_at          timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- Migration 0035 (P2-50): the project's own code as the source reports it (Q490). The worker links a source project
  -- to the Nexus project whose core.project.code is exactly equal. NULL = the source reports none: not linked.
  job_number          text CONSTRAINT source_project_job_number_len_chk CHECK (char_length(job_number) BETWEEN 1 AND 100),
  -- Migration 0035 (review M2): complete project lists in a row that reported another valid code, or none. The stored
  -- code (and the link) is kept until catalogue.retire_after_misses of them; a read with the stored code resets it.
  job_number_misses   int NOT NULL DEFAULT 0 CONSTRAINT source_project_job_number_misses_chk CHECK (job_number_misses >= 0),
  CONSTRAINT source_project_source_key UNIQUE (source_system, external_id),
  CONSTRAINT source_project_walk_pair_chk CHECK ((last_walk_at IS NULL) = (last_walk_complete IS NULL))
);
CREATE INDEX source_project_live_idx ON bim.source_project (source_system, last_walk_at) WHERE retired_at IS NULL;
CREATE INDEX source_project_live_project_idx ON bim.source_project (project_id)
  WHERE project_id IS NOT NULL AND retired_at IS NULL;
-- The source projects of a Nexus project, live or not: what bim.api_source_item joins (migration 0036).
CREATE INDEX source_project_project_idx ON bim.source_project (project_id) WHERE project_id IS NOT NULL;
CREATE TRIGGER source_project_touch BEFORE UPDATE ON bim.source_project
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_item (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_project_id  uuid NOT NULL REFERENCES bim.source_project(id),
  external_id        text NOT NULL
                     CONSTRAINT source_item_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  parent_id          uuid,
  kind               text NOT NULL CONSTRAINT source_item_kind_chk CHECK (kind IN ('folder', 'file')),
  name               text NOT NULL CONSTRAINT source_item_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  path               text NOT NULL CONSTRAINT source_item_path_len_chk CHECK (char_length(path) BETWEEN 1 AND 4000),
  file_type          text CONSTRAINT source_item_file_type_len_chk CHECK (char_length(file_type) BETWEEN 1 AND 32),
  latest_version_no  int CONSTRAINT source_item_latest_version_no_chk CHECK (latest_version_no > 0),
  tracked            boolean NOT NULL DEFAULT false,
  -- Marks of a walk that takes more than one run (H1), written only when a run is cut: the start of the walk
  -- (bim.source_project.walk_started_at) that listed this item, and, for a folder, that read its own contents to the
  -- end. A mark of an older walk means nothing. A walk that one run finishes writes neither.
  walk_seen_at       timestamptz,
  walk_listed_at     timestamptz,
  missed_reads       int NOT NULL DEFAULT 0 CONSTRAINT source_item_missed_reads_chk CHECK (missed_reads >= 0),
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  retired_at         timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Migration 0035 (P2-50, review L4): when the model sync last failed on this file. Tried again 24 hours later.
  model_sync_failed_at timestamptz,
  CONSTRAINT source_item_project_external_key UNIQUE (source_project_id, external_id),
  CONSTRAINT source_item_id_project_key UNIQUE (id, source_project_id),   -- target of the parent foreign key
  CONSTRAINT source_item_parent_fk FOREIGN KEY (parent_id, source_project_id)
    REFERENCES bim.source_item (id, source_project_id),
  CONSTRAINT source_item_parent_not_self_chk CHECK (parent_id <> id),
  -- A folder has no file type and no version, and is never tracked.
  CONSTRAINT source_item_folder_chk
    CHECK (kind = 'file' OR (file_type IS NULL AND latest_version_no IS NULL AND NOT tracked))
);
CREATE INDEX source_item_live_parent_idx ON bim.source_item (source_project_id, parent_id) WHERE retired_at IS NULL;
CREATE INDEX source_item_tracked_idx ON bim.source_item (id) WHERE tracked AND retired_at IS NULL;   -- the version poll
CREATE TRIGGER source_item_touch BEFORE UPDATE ON bim.source_item
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_version (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id     uuid NOT NULL REFERENCES bim.source_item(id),
  external_id        text NOT NULL
                     CONSTRAINT source_version_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  version_no         int NOT NULL CONSTRAINT source_version_no_chk CHECK (version_no > 0),
  source_created_at  timestamptz,
  size_bytes         bigint CONSTRAINT source_version_size_chk CHECK (size_bytes >= 0),
  authoring_version  text CONSTRAINT source_version_authoring_len_chk CHECK (char_length(authoring_version) BETWEEN 1 AND 100),
  has_derivative     boolean,
  derivative_state   text CONSTRAINT source_version_derivative_state_len_chk CHECK (char_length(derivative_state) BETWEEN 1 AND 100),
  missed_reads       int NOT NULL DEFAULT 0 CONSTRAINT source_version_missed_reads_chk CHECK (missed_reads >= 0),
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  retired_at         timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Migration 0033 (P2-39): when the worker read this version's views and levels to the end. NULL = not read yet,
  -- not converted yet, or the last read dropped a row: the step reads the version again at its next run.
  detail_read_at     timestamptz,
  -- When the worker last tried that read and it did not end complete: tried again a day later (review L1).
  detail_tried_at    timestamptz,
  -- Migration 0041 (P2-OSS, ADR 0027): the model-translate step's bookkeeping of the conversion Nexus orders for a
  -- Forge bucket file (the one write-like call of phase 2). NULL (and 0 tries) on every Forma version. `ready` is set
  -- only from a manifest read in a later run than the order, and for a changed object only after an order the source
  -- took (`ordered`); `translate_source_state` is Autodesk's own word, shown as text; `translate_tries` counts the
  -- orders sent (the first, then at most 3 more, 1, 2 and 4 days apart).
  translate_requested_at timestamptz,
  translate_checked_at   timestamptz,
  translate_result       text CONSTRAINT source_version_translate_result_chk
                         CHECK (translate_result IN ('ordered', 'unconfirmed', 'refused', 'waiting', 'ready', 'failed')),
  translate_source_state text CONSTRAINT source_version_translate_source_state_chk
                         CHECK (translate_source_state ~ '^[A-Za-z0-9_.-]{1,100}$'),
  translate_tries        smallint NOT NULL DEFAULT 0
                         CONSTRAINT source_version_translate_tries_chk CHECK (translate_tries BETWEEN 0 AND 100),
  CONSTRAINT source_version_item_external_key UNIQUE (source_item_id, external_id),
  CONSTRAINT source_version_id_item_key UNIQUE (id, source_item_id)   -- target of the view and level foreign keys
);
CREATE INDEX source_version_live_item_idx ON bim.source_version (source_item_id, version_no DESC) WHERE retired_at IS NULL;
CREATE TRIGGER source_version_touch BEFORE UPDATE ON bim.source_version
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_view (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id         uuid NOT NULL REFERENCES bim.source_item(id),
  external_id            text NOT NULL
                         CONSTRAINT source_view_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  name                   text NOT NULL CONSTRAINT source_view_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  kind                   text CONSTRAINT source_view_kind_chk CHECK (kind IN ('sheet', 'view')),
  dimension              text NOT NULL CONSTRAINT source_view_dimension_chk CHECK (dimension IN ('2d', '3d')),
  first_seen_version_id  uuid NOT NULL,
  last_seen_version_id   uuid NOT NULL,
  retired_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_view_item_external_key UNIQUE (source_item_id, external_id),
  CONSTRAINT source_view_id_item_key UNIQUE (id, source_item_id),   -- target of bim.floor_plan's foreign key
  CONSTRAINT source_view_first_version_fk FOREIGN KEY (first_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id),
  CONSTRAINT source_view_last_version_fk FOREIGN KEY (last_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id)
);
CREATE INDEX source_view_live_item_idx ON bim.source_view (source_item_id) WHERE retired_at IS NULL;
CREATE TRIGGER source_view_touch BEFORE UPDATE ON bim.source_view
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.source_level (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_item_id         uuid NOT NULL REFERENCES bim.source_item(id),
  -- The level's unique id INSIDE its model, as the source gives it (AECModelData). NULL when the source gives none.
  level_guid             text CONSTRAINT source_level_level_guid_len_chk CHECK (char_length(level_guid) BETWEEN 1 AND 500),
  name                   text NOT NULL CONSTRAINT source_level_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 500),
  -- As the source reports them: no scale, no rounding, no conversion. The unit is the one the source states.
  elevation              numeric,
  elevation_unit         text CONSTRAINT source_level_elevation_unit_len_chk CHECK (char_length(elevation_unit) BETWEEN 1 AND 50),
  height                 numeric,
  building_story         boolean,
  first_seen_version_id  uuid NOT NULL,
  last_seen_version_id   uuid NOT NULL,
  retired_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- Migration 0033 (P2-39): the 2D view that the MODEL'S OWN DATA ties to this level (a viewport that names the
  -- level, never a name). NULL = the model ties none: the level has no plan. bim.floor_plan is written from it once
  -- the level's core.level row exists.
  plan_view_id           uuid,
  CONSTRAINT source_level_first_version_fk FOREIGN KEY (first_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id),
  CONSTRAINT source_level_last_version_fk FOREIGN KEY (last_seen_version_id, source_item_id)
    REFERENCES bim.source_version (id, source_item_id),
  CONSTRAINT source_level_plan_view_fk FOREIGN KEY (plan_view_id, source_item_id)
    REFERENCES bim.source_view (id, source_item_id)
);
-- Names are NOT unique (Q460: a sync never fails on a name; a model may hold two storeys with one name). The live
-- levels of a file are found by this index; a level with no guid is matched by name in the worker's code.
CREATE INDEX source_level_live_item_idx ON bim.source_level (source_item_id, name) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX source_level_live_guid_uq ON bim.source_level (source_item_id, level_guid)
  WHERE retired_at IS NULL AND level_guid IS NOT NULL;
CREATE INDEX source_level_plan_view_idx ON bim.source_level (plan_view_id) WHERE plan_view_id IS NOT NULL;
CREATE TRIGGER source_level_touch BEFORE UPDATE ON bim.source_level
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.floor_plan (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES core.project(id),
  level_id        uuid NOT NULL REFERENCES core.level(id),
  kind            text NOT NULL DEFAULT 'link' CONSTRAINT floor_plan_kind_chk CHECK (kind IN ('link')),
  source_view_id  uuid NOT NULL,
  source_item_id  uuid NOT NULL,
  retired_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT floor_plan_view_fk FOREIGN KEY (source_view_id, source_item_id)
    REFERENCES bim.source_view (id, source_item_id)
);
CREATE UNIQUE INDEX floor_plan_level_live_uq ON bim.floor_plan (level_id) WHERE retired_at IS NULL;
CREATE INDEX floor_plan_live_project_idx ON bim.floor_plan (project_id) WHERE retired_at IS NULL;
CREATE INDEX floor_plan_view_idx ON bim.floor_plan (source_view_id);
-- The live links of one file: bim.api_source_item's "has a live link" and the buildings answer (migration 0036).
CREATE INDEX floor_plan_live_item_idx ON bim.floor_plan (source_item_id) WHERE retired_at IS NULL;
CREATE TRIGGER floor_plan_touch BEFORE UPDATE ON bim.floor_plan
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE FUNCTION bim.source_catalogue_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
BEGIN
  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  IF to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))) THEN
    RAISE EXCEPTION 'bim.%: only the worker writes the source catalogue (ADR 0026; docs/06 section 3)', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER source_project_guard BEFORE INSERT OR UPDATE ON bim.source_project
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_item_guard BEFORE INSERT OR UPDATE ON bim.source_item
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_version_guard BEFORE INSERT OR UPDATE ON bim.source_version
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_view_guard BEFORE INSERT OR UPDATE ON bim.source_view
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();
CREATE TRIGGER source_level_guard BEFORE INSERT OR UPDATE ON bim.source_level
  FOR EACH ROW EXECUTE FUNCTION bim.source_catalogue_guard();

-- A folder tree has no cycle: the folders above an item never lead back to it. Checked for EVERY session, on INSERT
-- and when parent_id changes, by going up at most bim.source_max_depth folders (50 when the setting is missing or
-- not a number from 1 to 50). A chain longer than that is refused too: the walk never lists one (SQLSTATE 23514).
CREATE FUNCTION bim.source_item_cycle_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  bound int;
  above uuid := NEW.parent_id;
  steps int := 0;
BEGIN
  IF above IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT CASE WHEN jsonb_typeof(s.value) = 'number' AND (s.value #>> '{}')::numeric BETWEEN 1 AND 50
              THEN floor((s.value #>> '{}')::numeric)::int END
    INTO bound FROM core.setting s WHERE s.key = 'bim.source_max_depth';
  bound := coalesce(bound, 50);
  WHILE above IS NOT NULL LOOP
    IF above = NEW.id THEN
      RAISE EXCEPTION 'bim.source_item: a folder cannot be below itself (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
    steps := steps + 1;
    IF steps > bound THEN
      RAISE EXCEPTION 'bim.source_item: more than % folders above an item (bim.source_max_depth; docs/06 section 3)', bound
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT i.parent_id INTO above FROM bim.source_item i WHERE i.id = above;
  END LOOP;
  RETURN NEW;
END $$;

CREATE TRIGGER source_item_cycle_guard BEFORE INSERT OR UPDATE OF parent_id ON bim.source_item
  FOR EACH ROW EXECUTE FUNCTION bim.source_item_cycle_guard();

-- What the API may read of the catalogue's files (M4): ONLY a file that something shown names, a live floor plan
-- link or a live model of the same Nexus project, and only the columns a screen needs. No folder, no path, and no
-- file of a project that is not linked: the API role has no SELECT on bim.source_item itself. The view runs with
-- its owner's rights (not security_invoker), which is the point; security_barrier keeps a caller's function from
-- seeing a row before the filter. The model's project is compared with IS NOT DISTINCT FROM (both sides are NOT
-- NULL, so the rows are those of =): it keeps the planner from reading all of bim.model as a hashed subplan, so a
-- file is checked by model_source_key (migration 0036).
CREATE VIEW bim.api_source_item WITH (security_barrier = true) AS
  SELECT i.id, p.project_id, i.external_id, i.name, i.file_type, i.latest_version_no, i.retired_at
    FROM bim.source_item i
    JOIN bim.source_project p ON p.id = i.source_project_id
   WHERE i.kind = 'file'
     AND p.project_id IS NOT NULL
     AND (EXISTS (SELECT 1 FROM bim.floor_plan f WHERE f.source_item_id = i.id AND f.retired_at IS NULL)
          OR EXISTS (SELECT 1 FROM bim.model m
                      WHERE m.source_system = p.source_system AND m.external_id = i.external_id
                        AND m.project_id IS NOT DISTINCT FROM p.project_id AND m.retired_at IS NULL));

-- The sheets and views of those files, and of no other (N2): the API role has no SELECT on bim.source_view itself,
-- so the view names of a project that nothing shows stay unread. Joined to bim.api_source_item, so it opens and
-- closes with the file. project_id is the Nexus project, for the API's project scope.
CREATE VIEW bim.api_source_view WITH (security_barrier = true) AS
  SELECT v.id, v.source_item_id, i.project_id, v.external_id, v.name, v.kind, v.dimension, v.last_seen_version_id,
         v.retired_at
    FROM bim.source_view v
    JOIN bim.api_source_item i ON i.id = v.source_item_id;

CREATE FUNCTION bim.floor_plan_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  view_dimension text;
  view_project_id uuid;
BEGIN
  -- For EVERY session, on INSERT and when one of the four links changes:
  IF TG_OP = 'INSERT' OR NEW.level_id IS DISTINCT FROM OLD.level_id OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.source_view_id IS DISTINCT FROM OLD.source_view_id OR NEW.source_item_id IS DISTINCT FROM OLD.source_item_id THEN
    -- 1. the level is a level of a building of the plan's project,
    IF NOT EXISTS (SELECT 1 FROM core.level l JOIN core.building b ON b.id = l.building_id
                    WHERE l.id = NEW.level_id AND b.project_id = NEW.project_id) THEN
      RAISE EXCEPTION 'bim.floor_plan: the level of a plan is a level of the plan''s project (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
    -- 2. and a level that a model made (source_system ''bim''), never one typed by hand;
    IF NOT EXISTS (SELECT 1 FROM core.level l WHERE l.id = NEW.level_id AND l.source_system = 'bim') THEN
      RAISE EXCEPTION 'bim.floor_plan: the level of a plan is a level of a model (docs/06 section 3)'
        USING ERRCODE = 'check_violation';
    END IF;
    -- 3. the view is a 2D view, and 4. its file is in a source project that feeds the plan''s project. A view that
    --    does not exist, or is not a view of source_item_id, is left to the foreign key (23503).
    SELECT v.dimension, p.project_id INTO view_dimension, view_project_id
      FROM bim.source_view v
      JOIN bim.source_item i ON i.id = v.source_item_id
      JOIN bim.source_project p ON p.id = i.source_project_id
     WHERE v.id = NEW.source_view_id AND v.source_item_id = NEW.source_item_id;
    IF FOUND THEN
      IF view_dimension <> '2d' THEN
        RAISE EXCEPTION 'bim.floor_plan: the view of a plan is a 2D view (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
      IF view_project_id IS DISTINCT FROM NEW.project_id THEN
        RAISE EXCEPTION 'bim.floor_plan: the view of a plan is in a file of a source project of the plan''s project (docs/06 section 3)'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  -- Defence in depth: the API has no write grant. A login in both roles is treated as the API.
  IF to_regrole('nexus_api') IS NOT NULL AND (
    (pg_has_role(current_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(current_user, 'nexus_migrator', 'MEMBER')))
    OR
    (pg_has_role(session_user, 'nexus_api', 'MEMBER')
     AND NOT (has_migrator AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')))) THEN
    RAISE EXCEPTION 'bim.floor_plan: only the worker writes a floor plan link (ADR 0026; docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER floor_plan_guard BEFORE INSERT OR UPDATE ON bim.floor_plan
  FOR EACH ROW EXECUTE FUNCTION bim.floor_plan_guard();

-- =====================================================================
-- SEED DATA (reference values; environment-specific seeds live in db/seeds)
-- =====================================================================
INSERT INTO core.source_system (code, name) VALUES ('datoms', 'DATOMS IoT Platform');
-- The model registry of Nexus (schema bim): the source of the buildings, levels and zones a model version made, and of
-- the site_layout row of core.project_module (migration 0028). A source inside Nexus: no connector polls it.
INSERT INTO core.source_system (code, name) VALUES ('bim', 'BIM model registry');
-- The model source of the BIM team (migration 0032). Enabled since migration 0038 (Q717): the worker's five AUTODESK_*
-- variables are the real gate, and enabled = false is a deploy kill switch (bim-source-sync skips its runs).
INSERT INTO core.source_system (code, name, enabled) VALUES ('autodesk_forma', 'Autodesk Forma', true);
-- The second model source (migration 0041, P2-OSS, ADR 0027): Revit models uploaded to Forge (OSS) buckets. The
-- worker's AUTODESK_OSS_BUCKETS is the real gate; enabled = false is the deploy kill switch, as for autodesk_forma.
INSERT INTO core.source_system (code, name, enabled) VALUES ('autodesk_oss', 'Autodesk Forge buckets', true);

INSERT INTO core.setting (key, value, description) VALUES
  ('poll.interval_seconds',       '60',  'Default live poll interval. Budget tracker may slow it, never speed it beyond limits. Per-type override: asset_type.poll_interval_seconds (ADR 0006).'),
  ('poll.subset_external_ids',    'null','null = poll the full fleet (prod). A JSON array of DATOMS ids = poll only these in id mode (non-prod; ADR 0005). Set per environment in db/seeds.'),
  ('poll.asset_list_interval_seconds', '60', 'How often the Asset List is read to write asset status and location (on change only). Minimum 60. One walk is one request per 1,000 assets against the Asset List limit of 60 requests per rolling minute per API key and organisation; no bulk credits (docs/07 section 5; Q54: 60 s, Ahmed 2026-12-04).'),
  ('privacy.location_withheld_category_ids', '["67","132","98"]', 'DATOMS category ids (Car, Bus, Truck) whose position is never stored: the asset-list position and the lat/long parameters of the bulk rows are dropped. Applies on top of privacy.location_reviewed_category_ids: an empty list withholds nothing more, but a category still needs a review (Q71). Q55.'),
  ('privacy.location_reviewed_category_ids', '["18","71","79","93","133","135"]', 'DATOMS category ids (DG Set, Fuel Tank, AC Sub-Meter, Solar Inverter, Construction Equipment, Tower Crane) whose positions an admin has reviewed. A position is stored and shown only for a category in this list and not in privacy.location_withheld_category_ids; an unknown, unreviewed or missing category id, or an invalid list, hides it. Q71, Q55.'),
  ('budget.max_share',            '1.0', 'Share of every DATOMS credit/request cap this environment may use (ADR 0005). Prod 1.0; dev seed sets a small share.'),
  ('rollup.close_grace_intervals','2',   'A 5-minute bucket is rolled up once, this many poll intervals after it ends (ADR 0007).'),
  ('telemetry.expected_packets_per_minute','1','Used only to show data coverage on charts (packets / expected). INTERIM from the DATOMS PDF ("typically once per minute") until Q12.'),
  ('catalogue.interval_minutes',  '60',  'Catalogue sync interval'),
  ('catalogue.retire_after_misses','2',  'Retire an asset only after this many consecutive COMPLETE catalogue walks without it'),
  ('catalogue.retire_max_fraction','0.05','If one sync would retire more than this share of active assets, retire nothing and alert'),
  ('catalogue.sites_enabled', 'true', 'Read the source''s site list (DATOMS List Sites) with each catalogue sync (D21-06). false = sites come only from the asset list, as before. A 403 switches it off for that run by itself (sites_forbidden).'),
  ('catalogue.retire_max_sites_per_run', '1', 'The most sites one catalogue sync may retire. If more are due, none is retired and the run records site_retire_blocked. Deploy-only (prefix catalogue.retire_, the 0011 guard).'),
  ('retention.packet_days',       '90',  'Raw packets kept (days). Stays 90 until open question Q15 (archive) is answered.'),
  ('retention.rollup_5m_days',    '60',  '5-minute rollups kept (days). Decided 2026-10-08 (architecture review 1); older ranges use hourly rollups.'),
  ('retention.rollup_1h_days',    '1830','Hourly rollups kept (days)'),
  ('retention.api_call_days',     '30',  'External API call log kept (days)'),
  ('retention.sync_run_days',     '90',  'Job run history (integration.sync_run) kept (days). The newest catalogue.retire_after_misses complete catalogue runs are always kept, whatever their age.'),
  ('retention.audit_days',        '730', 'Audit log kept (days)'),
  ('access.admin_check_recent_days', '7', 'A user counts as an effective admin in the last-admin check (docs/08 section 2a) only if they were seen in a token within this many days: there is no sync of departed Entra users, so old group lists are not trusted forever. Lower = refuses more. Default 7.'),
  ('audit.sign_in_gap_minutes',   '60',  'A sign-in is audited (auth.sign_in) when the access cache misses and the user previous last_seen_at is older than this many minutes (docs/08 section 2 step 6). TODO: switch to the Entra sid claim if S0-04 confirms tokens carry it (Q38).'),
  ('retention.event_days',        '730', 'Nexus keeps its copy of source events this many days (ADR 0015; DATOMS keeps 365). Floor 730 in the database.'),
  ('retention.status_history_days','730','Status change history kept (days)'),
  ('retention.location_history_days','400','Location history kept (days)'),
  ('display.stale_after_seconds', '300', 'Asset stale label after this many seconds without a newer packet (ADR 0013). Never less than twice the asset type poll interval (ADR 0006). Freshness label only, never a status. Q8: follows DATOMS if it states its own rule.'),
  ('display.offline_after_seconds', '86400', 'Asset offline label after this many seconds without a newer packet (ADR 0013). Freshness label only, never a status.'),
  ('display.timezone',            '"Asia/Dubai"', 'Display timezone and local-day boundary'),
  ('archive.enabled',             'false', 'Export partitions to Blob (Parquet) before dropping. Deferred (ADR 0008) until Q15 is answered.'),
  ('linking.name_match', '"suggest"', 'How a DATOMS site is matched to an existing project by exact name (ADR 0012 section 4.1): off | suggest | auto. suggest (default): the worker only proposes the match in the linking to-do and an admin confirms it. auto: the worker links it (link_method auto_name, feeds_fields false); turn it on only after the existing projects were reviewed.'),
  ('linking.max_projects_created_per_run', '10', 'The most projects the worker creates from source sites in one catalogue run (linking.create_projects_for_new_sites). Sites above the cap stay in the linking to-do and the run records a creation_capped warning. Not editable through the settings API (ADR 0012).'),
  ('display.energy_parameter_category', '"energy"', 'telemetry.parameter.category value (a string or a list of strings) whose parameters the energy box returns (docs/10, Q60). Tagged by migration 0010 from docs/proposals/energy-parameters.md.'),
  ('linking.create_projects_for_new_sites', 'false', 'When true, the worker creates a project for a source site that has no exact-name candidate. Default false: new sites wait in the linking to-do until an admin links or creates them (ADR 0012 section 4.1).'),
  ('events.enabled',                 'true', 'Read DATOMS Customer Events (ADR 0015). The dev seed sets false. A 403 from the events endpoint switches the job off by itself (events_forbidden); stored events stay readable either way.'),
  ('events.poll_interval_seconds',   '60',   'Poll interval of the recent events window (ADR 0015 section 2), times the budget slow-down. Minimum 60.'),
  ('events.lookback_minutes',        '15',   'Each poll re-reads this many minutes before the end of the last complete window, for events DATOMS records late (recorded_at after generated_at). 1 to 1,440, and at most 48 polls per event with events.poll_interval_seconds (lookback * 60 / interval), or both fall back to their defaults. Q81 (d).'),
  ('events.sweep_interval_minutes',  '60',   'How often the last events.sweep_hours are read again. 0 = off; else 15 to 1,440. With events.sweep_hours, at most 48 sweeps may read an event again (sweep_hours * 60 / this), or both fall back to their defaults.'),
  ('events.sweep_hours',             '24',   'Length of the sweep window (hours). 1 to 168, and at most 48 sweeps per event with events.sweep_interval_minutes.'),
  ('events.backfill_days',           '7',    'Furthest catch-up after an outage or on the first run (days). 1 to 31.'),
  ('events.max_calls_per_tick',      '3',    'DATOMS events calls per tick: poll pages first, then catch-up, then sweep pages. 1 to 5.'),
  ('events.forbidden_retry_minutes', '60',   'After a 403 from the events endpoint (the key lacks events_read, Q77), try one call again this often. 15 to 1,440.'),
  ('events.unread_window_days',      '30',   'The bell and unread=true count only events this recent (days). 1 to 365. Read by the API.'),
  ('events.bell_categories',         '["fault","violation","maintenance"]', 'The DATOMS event categories the header bell counts as unread, matched exactly as stored (Q88, Ahmed 2026-12-04). The Notifications list always shows every category. A JSON array of 1 to 20 texts of 1 to 64 characters; anything else falls back to these three. Read by the API.'),
  ('data_issue.max_per_user_per_hour', '10', 'The most data issue reports one user may send in a rolling hour (429 above). 1 to 100. Deploy-only (ADR 0016).'),
  ('data_issue.max_per_user_per_day',  '30', 'The most data issue reports one user may send in a rolling 24 hours (429 above). 1 to 1,000, and at least data_issue.max_per_user_per_hour. Deploy-only (ADR 0016).'),
  ('data_issue.unread_window_days',    '30', 'Unread data issue counts include only open reports this recent (days). 1 to 365. Read by the API. Deploy-only (ADR 0016).'),
  ('bim.delivery_allowed', '["aps_viewable"]', 'The delivery kinds the model sync may make. Only aps_viewable (the Autodesk viewer, ADR 0025 and ADR 0026). Deploy-only.'),
  ('bim.autodesk_token_timeout_ms', '5000', 'How long the API waits for a viewer token from Autodesk before it answers 503 model_host_unavailable (milliseconds, 1000 to 10000; a value outside that range is ignored and 5000 is used). Deploy-only (ADR 0025).');

-- The documented DATOMS status labels (21 Oct 2026 reference) and their colour bucket (migration 0014, Q78 (a)).
-- The label is stored and shown exactly as reported; this only picks the colour. Never a label list in code.
INSERT INTO telemetry.status_map (source_system, source_value, display_status) VALUES
  ('datoms', 'running',      'running'),
  ('datoms', 'connected',    'running'),
  ('datoms', 'stopped',      'idle'),
  ('datoms', 'disconnected', 'unknown'),
  ('datoms', 'offline',      'off');

-- The model source sync (migration 0032, worker job bim-source-sync). Deploy-only.
INSERT INTO core.setting (key, value, description) VALUES
  ('bim.source_poll_minutes', '15', 'How often the worker job bim-source-sync runs, in minutes (1 to 1440): every run reads the versions of the tracked files. Deploy-only.'),
  ('bim.source_walk_hour_local', '3', 'The hour of the day (0 to 23, Asia/Dubai) from which the daily read of the model source''s project list and folder trees is due. Deploy-only.'),
  ('bim.source_file_types', '["rvt","ifc","nwd","dwg","pdf"]', 'The file types the folder walk of the model source keeps (lower case, no dot). Folders are always kept. Deploy-only.'),
  ('bim.source_max_depth', '12', 'How many folder levels below a project''s root the walk of the model source opens (1 to 50). A walk cut by it is not complete and retires nothing. Deploy-only.'),
  ('bim.source_budget_share', '0.5', 'The share of every request limit of the model source that Nexus may use (above 0, at most 1): the quota is for the whole organisation. Deploy-only.'),
  ('bim.source_linked_walk_hours', '2', 'How often the folder tree of a model source project that feeds a Nexus project is read again, in hours (1 to 168). A project that feeds none is read once a day. Deploy-only (Q524).'),
  ('job.bim-source-sync.max_run_seconds', '3000', 'The longest one run of the worker job bim-source-sync may take, in seconds (60 to 86400). At the limit it keeps what is complete and goes on at the next run. Deploy-only (Q382).');

INSERT INTO core.feature_flag (key, enabled, description) VALUES
  ('project.weather',     false, 'Weather box (phase 2)'),
  ('project.manpower',    false, 'Info box 1 manpower / HSE (phase 2)'),
  ('project.materials',   false, 'Info box 4 tracked materials (phase 2)'),
  ('project.gallery',     false, 'Gallery, drone library (phase 2)'),
  ('project.bim',         true,  'Site layout: model, floor plans, zones (phase 2)'),
  ('explorer.csv_export', true,  'CSV export in data explorer'),
  ('project.trips',       false, 'Trips: vehicle movement (phase 2)'),
  ('project.cctv',        false, 'CCTV: camera list and live view (phase 2)');

INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category) VALUES
  ('datoms', 'DG Set', 'watt',              'Generator Total Active Power',  'kW',   'energy'),
  ('datoms', 'DG Set', 'apow',              'Generator Total Apparent Power','kVA',  'energy'),
  ('datoms', 'DG Set', 'load_percentage',   'Load Percentage',               '%',    'energy'),
  ('datoms', 'DG Set', 'enrg',              'Generator Active Energy',       'kWh',  'energy'),
  ('datoms', 'DG Set', 'calculated_energy', 'Energy Generation',             'kWh',  'energy'),
  ('datoms', 'DG Set', 'pf',                'Generator Avg Power Factor',    NULL,   'energy'),
  ('datoms', 'DG Set', 'hz',                'Generator Avg Frequency',       'Hz',   'energy'),
  ('datoms', 'DG Set', 'volt',              'Generator Avg L-N Voltage',     'V',    'energy'),
  ('datoms', 'DG Set', 'curr',              'Load Avg Current',              'A',    'energy'),
  ('datoms', 'DG Set', 'fuel',              'Fuel Level',                    '%',    'energy'),
  ('datoms', 'DG Set', 'fuel_rate',         'Fuel Rate',                     'L/h',  'energy'),
  ('datoms', 'DG Set', 'fuel_consumption',  'Fuel Consumption',              'L',    'energy'),
  ('datoms', 'DG Set', 'rnhr',              'Run Hour',                      'Hr',   'energy'),
  ('datoms', 'DG Set', 'mt_power',          'Mains Total Active Power',      'kW',   'energy'),
  ('datoms', 'DG Set', 'mt_energy',         'Mains Active Energy',           'kWh',  'energy'),
  ('datoms', 'AC Sub-Meter', 'mt_power',    'Total Active Power',            'kW',   'energy'),
  ('datoms', 'AC Sub-Meter', 'mt_energy',   'Active Energy',                 'kWh',  'energy'),
  ('datoms', 'AC Sub-Meter', 'ma_power',    'Total Apparent Power',          'kVA',  'energy'),
  ('datoms', 'AC Sub-Meter', 'mt_pf',       'Avg Power Factor',              NULL,   'energy'),
  ('datoms', 'AC Sub-Meter', 'mfreq',       'Avg Frequency',                 'Hz',   'energy'),
  ('datoms', 'AC Sub-Meter', 'mvol',        'Avg L-N Voltage',               'V',    'energy'),
  ('datoms', 'AC Sub-Meter', 'mcurr',       'Average Phase Current',         'A',    'energy'),
  ('datoms', 'Solar Inverter', 'inv_power',           'Inverter Total Power',        'kW',  'energy'),
  ('datoms', 'Solar Inverter', 'sol_enrg',            'Solar Generation',            'kWh', 'energy'),
  ('datoms', 'Solar Inverter', 'calculated_sol_enrg', 'Solar Energy',                'kWh', 'energy'),
  ('datoms', 'Solar Inverter', 'freq',                'Inverter Frequency',          'Hz',  'energy'),
  ('datoms', 'Solar Inverter', 'mt_pf',               'AC Average Power Factor',     NULL,  'energy'),
  ('datoms', 'Fuel Tank', 'fuel',             'Fuel Level',                    '%',    'energy'),
  ('datoms', 'Fuel Tank', 'fuel_litre',       'Fuel (Litre)',                  'L',    'energy'),
  ('datoms', 'Fuel Tank', 'fuel_consumption', 'Fuel Consumption (Dispensed)',  'L',    'energy');

-- Display hints (migration 0017, Q84; 21 Oct 2026 reference, Appendix A): the fuel-event times are integer Unix
-- seconds and calculated_idle_hour is integer seconds. Names and units from docs/source/datoms-parameters.md.
INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, display_format) VALUES
  ('datoms', 'DG Set', 'fuel_filling_start_time', 'Fuel Filling Start Time', NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'fuel_filling_end_time',   'Fuel Filling End Time',   NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'fuel_drain_start_time',   'Fuel Drain Start Time',   NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'fuel_drain_end_time',     'Fuel Drain End Time',     NULL,  'unix_seconds'),
  ('datoms', 'DG Set', 'calculated_idle_hour',    'Idle Run Hour',           'Sec', 'duration_seconds');

-- Energy chart roles (migration 0017, Q72): the R-25 load and solar generation keys of the approved energy list.
UPDATE telemetry.parameter p
   SET energy_role = x.role
  FROM (VALUES
    ('DG Set',         'watt',      'load'),
    ('DG Set',         'mt_power',  'load'),
    ('AC Sub-Meter',   'mt_power',  'load'),
    ('Solar Inverter', 'inv_power', 'generation'),
    ('Solar Inverter', 'sol_enrg',  'generation')
  ) AS x(t, k, role)
 WHERE p.source_system = 'datoms' AND p.source_type_name = x.t AND p.key = x.k;

-- Nameplate labels and units (migration 0017, Q85; "Asset info by category" of the 21 Oct 2026 reference).
INSERT INTO core.nameplate_field (source_system, source_type_name, key, label, unit, unit_key) VALUES
  ('datoms', 'DG Set',                   'capacity',            'Fuel tank capacity',        'L',   NULL),
  ('datoms', 'DG Set',                   'battery_voltage',     NULL,                        'V',   NULL),
  ('datoms', 'Fuel Tank',                'capacity',            NULL,                        'L',   NULL),
  ('datoms', 'AC Sub-Meter',             'max_current',         NULL,                        'A',   NULL),
  ('datoms', 'Solar Inverter',           'capacity',            NULL,                        NULL,  'capacity_unit'),
  ('datoms', 'Solar Inverter',           'rated_current',       'Rated current (per phase)', 'A',   NULL),
  ('datoms', 'Solar Inverter',           'system_capacity_kwp', NULL,                        'kWp', NULL),
  ('datoms', 'Battery',                  'rated_capacity',      NULL,                        'Ah',  NULL),
  ('datoms', 'Battery',                  'rated_voltage',       NULL,                        'V',   NULL),
  ('datoms', 'Manhole Sensor',           'int_vbat_cap',        NULL,                        'mAh', NULL),
  ('datoms', 'Manhole Sensor',           'int_vbat_rvol',       NULL,                        'V',   NULL),
  ('datoms', 'Appliance (Single Phase)', 'power',               NULL,                        'kW',  NULL),
  ('datoms', 'Appliance (Single Phase)', 'current',             NULL,                        'A',   NULL);

INSERT INTO core.asset_type (code, display_name, category, icon) VALUES
  ('tower_crane',      'Tower crane',      'equipment', 'tower-crane'),
  ('hoist',            'Hoist',            'equipment', 'hoist'),
  ('diesel_generator', 'Diesel generator', 'energy',    'generator'),
  ('fuel_tank',        'Fuel tank',        'energy',    'fuel-tank'),
  ('solar',            'Solar',            'energy',    'solar'),
  ('mains',            'Mains',            'energy',    'mains'),
  ('forklift',         'Forklift',         'vehicle',   'forklift'),
  ('boom_lift',        'Boom lift',        'vehicle',   'boom-lift'),
  ('bus',              'Bus',              'vehicle',   'bus'),
  ('truck',            'Truck',            'vehicle',   'truck'),
  ('generic',          'Equipment',        'other',     'generic');

-- Open visibility (ADR 0024, migration 0027): every role sees all projects, and viewer is the default role of a
-- signed-in user without a role. Per-project access comes back by setting all_projects to false again.
INSERT INTO access.role (code, name, description, all_projects, is_default) VALUES
  ('admin',           'Administrator',   'Innovo Labs: full access incl. admin',                                        true, false),
  ('leadership',      'Leadership',      'All projects, read; receives and resolves data issue reports',                 true, false),
  ('project_manager', 'Project manager', 'All projects, read + explorer; receives and resolves data issue reports',      true, false),
  ('site_user',       'Site user',       'All projects, read',                                                          true, false),
  ('viewer',          'Viewer',          'All projects, limited read; also the role of a user without a role',          true, true);

INSERT INTO access.permission (key, description) VALUES
  ('portfolio.read',        'See the portfolio map and project list'),
  ('project.read',          'See a project page'),
  ('asset.read',            'See assets and live values'),
  ('telemetry.history',     'See trend charts and history'),
  ('events.read',           'See alerts and notifications'),
  ('explorer.use',          'Use the data explorer'),
  ('explorer.export',       'Export CSV from the explorer'),
  ('admin.users.manage',    'Manage group-role mappings and project access'),
  ('admin.projects.manage', 'Create projects and edit admin-held project fields; assign assets'),
  ('admin.integrations',    'See integration health and resolve linking to-do'),
  ('admin.settings',        'Change settings and feature flags'),
  ('audit.read',            'Read the audit log'),
  ('data_issue.report',     'Report a data issue about a project, asset or value you can see'),
  ('data_issue.read',       'Receive data issue reports for your projects'),
  ('data_issue.resolve',    'Mark data issue reports resolved or open'),
  -- reserved for later phases (no endpoints yet)
  ('cctv.view',             'View live CCTV (phase 2)'),
  ('media.read',            'View gallery and drone library (phase 2)'),
  ('bim.view',              'View BIM models (phase 3)');

INSERT INTO access.role_permission (role_code, permission_key)
SELECT 'admin', key FROM access.permission;
INSERT INTO access.role_permission (role_code, permission_key) VALUES
  ('leadership','portfolio.read'),('leadership','project.read'),('leadership','asset.read'),
  ('leadership','telemetry.history'),('leadership','events.read'),('leadership','explorer.use'),('leadership','explorer.export'),
  ('project_manager','portfolio.read'),('project_manager','project.read'),('project_manager','asset.read'),
  ('project_manager','telemetry.history'),('project_manager','events.read'),('project_manager','explorer.use'),('project_manager','explorer.export'),
  ('site_user','portfolio.read'),('site_user','project.read'),('site_user','asset.read'),
  ('site_user','telemetry.history'),('site_user','events.read'),
  ('viewer','portfolio.read'),('viewer','project.read'),('viewer','asset.read'),
  -- Data issue reports (ADR 0016, Q64, Q95): every role reports; admin, leadership and project managers receive and resolve.
  ('leadership','data_issue.report'),('leadership','data_issue.read'),('leadership','data_issue.resolve'),
  ('project_manager','data_issue.report'),('project_manager','data_issue.read'),('project_manager','data_issue.resolve'),
  ('site_user','data_issue.report'),
  ('viewer','data_issue.report');

-- =====================================================================
-- INITIAL PARTITIONS (the worker maintenance job keeps these rolling daily)
-- =====================================================================
SELECT core.create_range_partitions('telemetry.packet',                 'day',   current_date - 1, 9);
SELECT core.create_range_partitions('telemetry.rollup_5m',              'month', current_date, 3);
SELECT core.create_range_partitions('telemetry.rollup_1h',              'month', current_date, 3);
SELECT core.create_range_partitions('telemetry.asset_status_history',   'month', current_date, 3);
SELECT core.create_range_partitions('telemetry.asset_location_history', 'month', current_date, 3);
SELECT core.create_range_partitions('events.event',                     'month', current_date, 3);
SELECT core.create_range_partitions('events.event_read',                'month', current_date, 3);
SELECT core.create_range_partitions('integration.api_call',             'day',   current_date - 1, 9);
SELECT core.create_range_partitions('audit.log',                        'month', current_date, 3);

-- =====================================================================
-- FUTURE TABLES (do NOT create in phase 1 — shown so phase 1 leaves room)
-- =====================================================================
-- materials.material_package (id, project_id, serial_no, description, supplier, lpo_number,
--     order_date, required_on_site_date, source_state, last_update_at, source_system, external_id)
-- manpower.daily_count (project_id, day, direct, subcontractor, manhours, safe_manhours, ltifr, source_system)
-- media.item (id, project_id, kind photo|video|drone|cctv, blob_path, captured_at, uploaded_by)
-- (bim.model and bim.model_version exist since migration 0029, the source catalogue bim.source_* and bim.floor_plan
--  since migration 0032.)
