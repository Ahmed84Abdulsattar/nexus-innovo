-- project_source (S3-09, ADR 0012).
--   * core.project becomes a Nexus-owned row with no source columns. Every source identity of a project is a
--     row in core.project_source (zero, one or many per project). An admin-created project has no row until
--     a source site is linked to it. Rows are never deleted: unlinking sets unlinked_at, a source that stops
--     reporting sets retired_at (worker).
--   * core.normalise_name(text): trim, collapse whitespace runs, lower-case. Nothing else (no fuzzy match).
--     The exact-name rule (ADR 0012 section 4.1) and the duplicate-name check of the admin API use it.
--   * Backfill: one 'created' link per existing project, from its old columns. Then the five source columns
--     (source_system, external_id, source_payload, first_seen_at, last_seen_at) are dropped from core.project.
--   * Settings linking.name_match ('suggest') and linking.create_projects_for_new_sites (false), read by S3-02.
--   * Grants are in db/roles.sql (applied after every run): the API inserts links and updates only
--     feeds_fields and the unlink columns; the worker inserts and updates only what the source reports.
-- The down migration refuses when a project has no active link or more than one (it cannot be expressed in
-- the old schema without inventing an identity). It is lossy for unlinked history rows.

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
  link_method    text NOT NULL CHECK (link_method IN ('created','auto_name','admin')),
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

-- The API may only insert admin links (column grants in db/roles.sql limit the rest).
CREATE FUNCTION core.project_source_api_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'nexus_api' AND NEW.link_method <> 'admin' THEN
    RAISE EXCEPTION 'nexus_api may only insert project links with link_method = admin'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER project_source_api_insert_guard BEFORE INSERT ON core.project_source
  FOR EACH ROW EXECUTE FUNCTION core.project_source_api_insert_guard();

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
DROP FUNCTION core.project_source_api_insert_guard();
DROP FUNCTION core.normalise_name(text);
