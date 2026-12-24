-- bim (P2-05; docs/proposals/phase2/05-architecture.md sections 8.5a and 8.6; ADR 0018, 0025 and 0026).
--
-- Schema bim: the model registry. ADR 0026 (automation first): it is a read copy that the WORKER fills from Autodesk.
-- A model is one model file of the source that Nexus shows for a building or a site; a version is one version of that
-- file that the worker synced. Nobody creates, uploads or publishes anything: the API only reads. Nexus converts
-- nothing and stores no model bytes.
--
-- What this migration does NOT hold:
--   * bim.file and bim.element_link (ADR 0026): no uploaded files, and no hand-made links. bim.element_link returns
--     when a source gives the links (P2-43).
--   * the Autodesk route itself (ADR 0025): the delivery kind 'aps_viewable' and its provider_ref shape come with
--     P2-37, the tables bim.source_* and bim.floor_plan with P2-28. Until then model_version_delivery_chk knows
--     'arcgis_scene_layer', 'blob_glb' and 'none', as first built; P2-37 replaces it and model_version_provider_ref_chk.
--   * settings: none. Nothing here is read by the worker (ADR 0026: no new settings in the database).
--
-- Tables
--   * bim.model: stable over time. kind is 'building' or 'site' (a technical list, MODEL_KINDS of @nexus/shared). A
--     site model has no building. The building belongs to the model's project (composite foreign key) and to one
--     model only (model_building_uq). source_system and external_id are the key of the source file (CLAUDE.md rule
--     8), set together or not at all, unique as a pair. name is the name the source gives; it is NOT unique, because
--     a source can hold two files with one name and a sync must not fail on that. current_version_id is a version of
--     this same model (composite foreign key). A model is retired, never deleted.
--   * bim.model_version: project_id is copied from the model (composite foreign key) so every query can be scoped
--     without a join. source_version_id is the version id of the source (Autodesk), unique per model: the same
--     version is never synced twice. status is the worker's sync life cycle (below). provider_ref is set for a scene
--     layer version only, with the keys host, itemId, serviceUrl and credentialRef: a credential NAME, never a token
--     or a secret (an unknown key is refused). failure_reason is a fixed code (lower-case letters, digits and _),
--     never content of a file. ready_at is when the version became the current one. At most one 'ready' version per
--     model.
--   * core.building gains shape_source_version_id: the model version the shape columns of migration 0027 were read
--     from. A version of the building's own project (composite foreign key). NULL when no shape was read.
--   * No partitioning, no fillfactor (rows change a few times in their life), kept for ever. Rows are retired, never
--     deleted: nobody has DELETE or TRUNCATE.
--
-- Status of a version (the smallest set; ADR 0026 names none):
--     syncing     the worker made the row; the source's viewable is not confirmed yet
--     ready       the current version of its model, the only one that is shown
--     failed      the sync could not finish (failure_reason says why); never shown
--     superseded  a newer version became ready
--     retired     the file is gone from the source, or the model was retired
--   Steps: syncing -> ready | failed | retired;  failed -> syncing (try again) | retired;
--          ready -> superseded | retired;  superseded -> ready | retired. A new row is 'syncing'.
--   superseded -> ready: the newest version was retired at the source and the one before it is current again (Q461).
--   At most one version of a model is 'ready', so the worker supersedes or retires the other one first, in the same
--   transaction.
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration self-contained).
-- Both roles get USAGE on the schema and SELECT on the two tables.
--   * nexus_api: SELECT only.
--   * nexus_worker
--       bim.model          INSERT (id, project_id, building_id, kind, name, source_system, external_id)
--                          UPDATE (building_id, name, current_version_id, retired_at)
--       bim.model_version  INSERT (id, model_id, project_id, version_no, source_version_id, delivery, provider_ref)
--                          UPDATE (status, failure_reason, ready_at, retired_at)      -- never status at INSERT
--       core.building      UPDATE (shape_source_version_id)
--     Never a created_at or updated_at of its choice, and never the identity of a row after the insert.
--
-- Guard. A grant cannot say "only this change" and there is no row-level security (decided), so the trigger
-- bim.model_version_guard does, for service sessions only (membership of nexus_api or nexus_worker and not of
-- nexus_migrator, current_user or session_user: the 0011, 0020, 0023 and 0026 pattern; SECURITY INVOKER, pinned
-- search_path; SQLSTATE 42501). Migrator and superuser sessions pass untouched, so an administrator can still correct
-- a row. It refuses every write of a session that is not the worker's (defence in depth: the API has no grant), a new
-- row that is not 'syncing', and every step that is not in the list above.
--
-- Down: drops core.building.shape_source_version_id, the two tables, the guard function and the schema. Lossy: every
-- model and version row is gone. The buildings and levels a version made stay in core, with their source_system and
-- external_id.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE SCHEMA bim;

CREATE TABLE bim.model (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid NOT NULL REFERENCES core.project(id),
  building_id         uuid,
  kind                text NOT NULL CONSTRAINT model_kind_chk CHECK (kind IN ('building', 'site')),
  name                text NOT NULL CONSTRAINT model_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 300),
  source_system       text REFERENCES core.source_system(code),
  external_id         text CONSTRAINT model_external_id_len_chk CHECK (char_length(external_id) BETWEEN 1 AND 500),
  current_version_id  uuid,
  retired_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_id_project_key UNIQUE (id, project_id),
  CONSTRAINT model_source_key UNIQUE (source_system, external_id),
  CONSTRAINT model_source_pair_chk CHECK ((source_system IS NULL) = (external_id IS NULL)),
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
                     CONSTRAINT model_version_delivery_chk CHECK (delivery IN ('arcgis_scene_layer', 'blob_glb', 'none')),
  provider_ref       jsonb,
  failure_reason     text CONSTRAINT model_version_failure_reason_chk CHECK (failure_reason ~ '^[a-z0-9_]{1,64}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  ready_at           timestamptz,
  retired_at         timestamptz,
  CONSTRAINT model_version_model_no_key UNIQUE (model_id, version_no),
  CONSTRAINT model_version_model_source_key UNIQUE (model_id, source_version_id),
  CONSTRAINT model_version_id_model_key UNIQUE (id, model_id),       -- target of bim.model.current_version_id
  CONSTRAINT model_version_id_project_key UNIQUE (id, project_id),   -- target of core.building.shape_source_version_id
  CONSTRAINT model_version_model_project_fk FOREIGN KEY (model_id, project_id) REFERENCES bim.model (id, project_id),
  -- A scene layer version names where the layer is hosted, with these keys only; every other version has none.
  CONSTRAINT model_version_provider_ref_chk CHECK (
    CASE
      WHEN delivery <> 'arcgis_scene_layer' THEN provider_ref IS NULL
      WHEN provider_ref IS NULL OR jsonb_typeof(provider_ref) <> 'object' THEN false
      ELSE provider_ref - ARRAY['host', 'itemId', 'serviceUrl', 'credentialRef'] = '{}'::jsonb
    END
  ),
  CONSTRAINT model_version_ready_chk CHECK (status NOT IN ('ready', 'superseded') OR ready_at IS NOT NULL),
  CONSTRAINT model_version_retired_chk CHECK (status <> 'retired' OR retired_at IS NOT NULL)
);
CREATE UNIQUE INDEX model_version_current_uq ON bim.model_version (model_id) WHERE status = 'ready';
CREATE INDEX model_version_syncing_idx ON bim.model_version (created_at) WHERE status = 'syncing';   -- the sync's open work
CREATE INDEX model_version_project_model_idx ON bim.model_version (project_id, model_id, version_no DESC);

ALTER TABLE bim.model
  ADD CONSTRAINT model_current_version_fk FOREIGN KEY (current_version_id, id) REFERENCES bim.model_version (id, model_id);

ALTER TABLE core.building
  ADD COLUMN shape_source_version_id uuid,
  ADD CONSTRAINT building_shape_source_version_fk FOREIGN KEY (shape_source_version_id, project_id)
    REFERENCES bim.model_version (id, project_id);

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

CREATE TRIGGER model_version_guard BEFORE INSERT OR UPDATE ON bim.model_version
  FOR EACH ROW EXECUTE FUNCTION bim.model_version_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT USAGE ON SCHEMA bim TO nexus_api;
    GRANT SELECT ON bim.model, bim.model_version TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT USAGE ON SCHEMA bim TO nexus_worker;
    GRANT SELECT ON bim.model, bim.model_version TO nexus_worker;
    GRANT INSERT (id, project_id, building_id, kind, name, source_system, external_id) ON bim.model TO nexus_worker;
    GRANT UPDATE (building_id, name, current_version_id, retired_at) ON bim.model TO nexus_worker;
    GRANT INSERT (id, model_id, project_id, version_no, source_version_id, delivery, provider_ref)
      ON bim.model_version TO nexus_worker;
    GRANT UPDATE (status, failure_reason, ready_at, retired_at) ON bim.model_version TO nexus_worker;
    GRANT UPDATE (shape_source_version_id) ON core.building TO nexus_worker;
  END IF;
END $$;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE core.building DROP COLUMN shape_source_version_id;
ALTER TABLE bim.model DROP CONSTRAINT model_current_version_fk;
DROP TABLE bim.model_version;
DROP TABLE bim.model;
DROP FUNCTION bim.model_version_guard();
DROP SCHEMA bim;
