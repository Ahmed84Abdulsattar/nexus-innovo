-- linking_hardening (S3-02 security review, ADR 0012 section 4.1).
--   * core.project.name_changed_at: set by a trigger whenever the name changes. The worker links an existing
--     project by exact name on its own (linking.name_match = auto) only when the project was NOT renamed after
--     the site was first seen: a rename could otherwise point a project at a site on purpose. No audit access
--     is needed (the worker has none), and the rule does not depend on which code path renamed the project.
--   * core.asset_worker_keeps_project(): a BEFORE UPDATE trigger that stops the worker role from changing the
--     project of an asset that already has one (the source never overwrites an admin's assignment, ADR 0012
--     section 4.2). Superusers (migrations, tests, repairs) are not affected.
--   * core.normalise_name: also folds the Unicode space separators to one space and drops zero-width characters,
--     so two names that look the same match. Still no fuzzy matching.
--   * Setting linking.max_projects_created_per_run (10): the most projects the worker creates from sites in one run.
-- Grants (worker INSERT on core.project limited to name; worker UPDATE on link_todo limited to the columns the
-- linking writes) are in db/roles.sql.

-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE core.project ADD COLUMN name_changed_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE core.project DISABLE TRIGGER project_touch;
UPDATE core.project SET name_changed_at = created_at;
ALTER TABLE core.project ENABLE TRIGGER project_touch;

CREATE FUNCTION core.project_track_name_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name THEN
    NEW.name_changed_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER project_name_changed BEFORE UPDATE OF name ON core.project
  FOR EACH ROW EXECUTE FUNCTION core.project_track_name_change();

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

CREATE OR REPLACE FUNCTION core.normalise_name(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $$ SELECT lower(btrim(regexp_replace(
  regexp_replace($1, '[\x200b-\x200d\x2060\xfeff]', '', 'g'),
  '[\s\xa0\x2000-\x200a\x202f\x205f\x3000]+', ' ', 'g'))) $$;

INSERT INTO core.setting (key, value, description) VALUES
  ('linking.max_projects_created_per_run', '10', 'The most projects the worker creates from source sites in one catalogue run (linking.create_projects_for_new_sites). Sites above the cap stay in the linking to-do and the run records a creation_capped warning. Not editable through the settings API (ADR 0012).')
ON CONFLICT (key) DO NOTHING;

-- Down Migration
DELETE FROM core.setting WHERE key = 'linking.max_projects_created_per_run';

CREATE OR REPLACE FUNCTION core.normalise_name(text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
AS $$ SELECT lower(btrim(regexp_replace($1, '\s+', ' ', 'g'))) $$;

DROP TRIGGER asset_worker_keeps_project ON core.asset;
DROP FUNCTION core.asset_worker_keeps_project();
DROP TRIGGER project_name_changed ON core.project;
DROP FUNCTION core.project_track_name_change();
ALTER TABLE core.project DROP COLUMN name_changed_at;
