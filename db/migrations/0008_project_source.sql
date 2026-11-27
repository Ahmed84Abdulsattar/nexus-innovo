-- project_source (S3-09, ADR 0012).
--   * core.project becomes a Nexus-owned row with no source columns. Every source identity of a project is a
--     row in core.project_source (zero, one or many per project). An admin-created project has no row until
--     a source site is linked to it. Rows are never deleted: unlinking sets unlinked_at, a source that stops
--     reporting sets retired_at (worker).
--   * core.normalise_name(text): trim, collapse whitespace runs, lower-case. Nothing else (no fuzzy match).
--     The exact-name rule (ADR 0012 section 4.1) and the duplicate-name check of the admin API use it.
--   * Backfill: one 'created' link per existing project, from its old columns. Then the five source columns
--     (source_system, external_id, source_payload, first_seen_at, last_seen_at) are dropped from core.project.
--   * core.asset_project_period + core.asset_project_at(): which project an asset belonged to, and when (history stays
--     with its project). A trigger on core.asset keeps it true; one open period is backfilled per assigned asset.
--   * Settings linking.name_match ('suggest') and linking.create_projects_for_new_sites (false), read by S3-02.
--   * Grants are in db/roles.sql (applied after every run): the API inserts links and updates only
--     feeds_fields and the unlink columns; the worker inserts and updates only what the source reports.
-- The down migration refuses when a project has no active link or more than one (it cannot be expressed in
-- the old schema without inventing an identity). It is lossy: unlinked link rows and the asset project periods
-- (which project an asset belonged to, and when) are dropped, so the history scoping they carry is lost.

-- Up Migration
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM core.project WHERE external_id <> btrim(external_id) OR external_id = '') THEN
    RAISE EXCEPTION 'Cannot apply 0008: a project has an empty external_id or one with surrounding spaces. Fix those rows first (the link table refuses them).';
  END IF;
END $$;

CREATE FUNCTION core.normalise_name(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $$ SELECT lower(btrim(regexp_replace($1, '\s+', ' ', 'g'))) $$;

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

INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields,
                                 source_name, source_payload, first_seen_at, last_seen_at, retired_at, linked_at)
SELECT id, source_system, external_id, 'created', true, name, source_payload, first_seen_at, last_seen_at, retired_at, created_at
FROM core.project;

ALTER TABLE core.project
  DROP COLUMN source_system,
  DROP COLUMN external_id,
  DROP COLUMN source_payload,
  DROP COLUMN first_seen_at,
  DROP COLUMN last_seen_at;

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

INSERT INTO core.asset_project_period (asset_id, project_id, valid_from)
SELECT id, project_id, least(created_at, first_seen_at) FROM core.asset WHERE project_id IS NOT NULL;

INSERT INTO core.setting (key, value, description) VALUES
  ('linking.name_match', '"suggest"', 'How a DATOMS site is matched to an existing project by exact name (ADR 0012 section 4.1): off | suggest | auto. suggest (default): the worker only proposes the match in the linking to-do and an admin confirms it. auto: the worker links it (link_method auto_name, feeds_fields false); turn it on only after the existing projects were reviewed.'),
  ('linking.create_projects_for_new_sites', 'false', 'When true, the worker creates a project for a source site that has no exact-name candidate. Default false: new sites wait in the linking to-do until an admin links or creates them (ADR 0012 section 4.1).')
ON CONFLICT (key) DO NOTHING;

-- Down Migration
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM core.project p
    WHERE (SELECT count(*) FROM core.project_source s WHERE s.project_id = p.id AND s.unlinked_at IS NULL) <> 1
  ) THEN
    RAISE EXCEPTION 'Cannot revert 0008: a project has no active source link or more than one, so the old single identity (source_system, external_id) cannot be restored without inventing one.';
  END IF;
END $$;

DROP TRIGGER asset_project_period_track_ins ON core.asset;
DROP TRIGGER asset_project_period_track_upd ON core.asset;
DROP FUNCTION core.asset_project_at(uuid, timestamptz);
DROP TABLE core.asset_project_period;
DROP FUNCTION core.asset_project_period_track();
DROP FUNCTION core.asset_project_period_no_overlap();

DELETE FROM core.setting WHERE key IN ('linking.name_match', 'linking.create_projects_for_new_sites');

ALTER TABLE core.project
  ADD COLUMN source_system text REFERENCES core.source_system(code),
  ADD COLUMN external_id text,
  ADD COLUMN source_payload jsonb,
  ADD COLUMN first_seen_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT now();

UPDATE core.project p
   SET source_system = s.source_system,
       external_id = s.external_id,
       source_payload = s.source_payload,
       first_seen_at = coalesce(s.first_seen_at, p.first_seen_at),
       last_seen_at = coalesce(s.last_seen_at, p.last_seen_at)
  FROM core.project_source s
 WHERE s.project_id = p.id AND s.unlinked_at IS NULL;

ALTER TABLE core.project
  ALTER COLUMN source_system SET NOT NULL,
  ALTER COLUMN external_id SET NOT NULL,
  ADD UNIQUE (source_system, external_id);

DROP TABLE core.project_source;
DROP FUNCTION core.normalise_name(text);
