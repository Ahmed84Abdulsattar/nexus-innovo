-- bim (P2-05; docs/proposals/phase2/05-architecture.md sections 7.2, 8.3, 8.6, 8.11, 10.1 and 11.3; ADR 0018, 0023, 0025).
--
-- Schema bim: the model registry. A model is what Nexus shows for a building or a site; a version is what an admin
-- made of it; a file is one GLB file of a version that Nexus serves itself; an element link ties a model element to a
-- level, a zone or an asset. Nexus converts nothing and never opens a model file in the API.
--
-- What this migration does NOT hold (other tasks own it; P2.md of 2026-12-23):
--   * the Autodesk route (ADR 0025, route D, the default): the delivery kind 'aps_viewable', its provider_ref shape,
--     bim.model_version.source_version_id, the tables bim.source_* and bim.floor_plan, and the settings
--     bim.autodesk_token_timeout_ms and the new bim.delivery_allowed. They come with P2-28 (0030) and P2-37 (0034).
--     Until then the registry knows 'arcgis_scene_layer' (route A1, optional per project after the demo), 'blob_glb'
--     (route B, the fallback when Autodesk cannot be reached) and 'none'. P2-37 replaces model_version_delivery_chk
--     and model_version_provider_ref_chk. The setting bim.delivery_allowed starts as ["blob_glb"] only: the CHECK
--     says what the table can hold, the setting what an admin may choose (Q450).
--
-- Tables
--   * bim.model: stable over time. kind is 'building' or 'site' (a technical list, MODEL_KINDS of @nexus/shared). A
--     site model has no building. The building belongs to the model's project (composite foreign key) and to one
--     model only (model_building_uq: core.building.external_id is the model id, 05 section 8.5). Names are unique
--     among live models of a project. current_version_id is a version of this same model (composite foreign key).
--     No separate index on project_id: model_live_name_uq starts with it and has the same WHERE.
--   * bim.model_version: project_id is copied from the model (composite foreign key) so every query can be scoped
--     without a join. status is the job queue of the check (05 section 11.3). provider_ref is set for a scene layer
--     version only, and holds only the keys host, itemId, serviceUrl and credentialRef: a credential NAME, never a
--     token or a secret (an unknown key is refused, so a token cannot arrive under another name). georeference is for
--     a GLB version only. manifest is what the admin submitted, at most 1 MB as text. At most one published version
--     per model. A version that was submitted, published or retired carries the matching time.
--   * bim.file: the GLB files of a blob_glb version. relative_path: letters, digits, - _ . and / only, no empty, '.'
--     or '..' segment (the rule of modelRelativePathSchema). sha256 is 64 lower-case hex digits. reject_reason is a
--     fixed code (lower-case letters, digits and _), never file content; the codes live in @nexus/shared.
--   * bim.element_link: keyed by model and a stable element key, so a link survives a new version. At least one of
--     level, zone and asset is set. The zone belongs to the link's project (composite foreign key). The asset is a
--     plain foreign key: an asset can move to another project (S3-09) and its link must not block that.
--   * No partitioning, no fillfactor (rows change a few times in their life), kept for ever. Rows are retired, never
--     deleted: nobody has DELETE or TRUNCATE.
--
-- Grants (db/roles.sql carries the same, re-applied after every `up`; the DO block keeps this migration self-contained).
-- Both roles get USAGE on the schema and SELECT on the four tables.
--   * nexus_api
--       bim.model          INSERT (id, project_id, building_id, kind, name, created_by)
--                          UPDATE (building_id, name, current_version_id, retired_at, retired_by)
--       bim.model_version  INSERT (id, model_id, project_id, version_no, delivery, provider_ref, georeference,
--                                  manifest, note, created_by)            -- never status: a new version is a draft
--                          UPDATE (status, submitted_at, published_by, published_at, retired_by, retired_at)
--       bim.file           INSERT (id, model_version_id, project_id, role, relative_path, level_ref, content_type,
--                                  size_bytes, sha256, blob_container, blob_path)   -- never state: it starts pending
--                          UPDATE (state, blob_container, blob_path, uploaded_at)
--       bim.element_link   INSERT (id, model_id, project_id, element_key, key_kind, category, level_id, zone_id,
--                                  asset_id, first_version_id, last_seen_version_id, created_by)
--                          UPDATE (category, level_id, zone_id, asset_id, last_seen_version_id, retired_at)
--     Never a created_at, updated_at or checked_at of its choice (no backdating), never the identity of a row,
--     never what the admin declared (manifest, delivery, declared size and hash) after the insert, and never the
--     worker's check results.
--   * nexus_worker: no INSERT anywhere (the worker never makes a version).
--       bim.model_version  UPDATE (status, check_report, check_claimed_at, check_attempts, checked_at)
--       bim.file           UPDATE (state, reject_reason, blob_container, blob_path)
--
-- Guards. A grant cannot say "only these rows" or "only this change" and there is no row-level security (decided), so
-- two triggers do, for service sessions only (membership of nexus_api or nexus_worker and not of nexus_migrator,
-- current_user or session_user: the 0011, 0020, 0023 and 0026 pattern; SECURITY INVOKER, pinned search_path;
-- SQLSTATE 42501). Migrator and superuser sessions pass untouched, so an administrator can still correct a row.
-- A login must not be a member of both app roles: the triggers would treat it as the API.
--   * bim.model_version_guard: the state diagram of 05 section 10.1, split by who may take each step.
--       API:    draft -> submitted;  ready -> published | retired;  published -> superseded | retired;
--               superseded -> published | retired;  failed -> retired (an admin clears a failed check).
--               A new version is a draft.
--       Worker: submitted -> checking;  checking -> ready | failed | submitted;  draft -> expired (the maintenance
--               job; the API cannot expire a draft);  and any change of
--               its own columns that keeps a version 'checking' (renewing the claim, writing the report).
--     So only the worker's check can make a version 'ready', and only a 'ready' or 'superseded' version can be
--     published: an API session cannot publish a file nobody checked.
--   * bim.file_guard: "nothing after submitted can change its files".
--       API:    inserts a file, and marks it pending -> uploaded, only while its version is a draft.
--       Worker: marks a file uploaded -> clean | rejected, and moves it, only while its version is 'checking'.
--     The trigger reads the version FOR SHARE, so a submit and a late upload cannot pass each other.
--
-- Settings bim.* (05 section 8.6). All deploy-only: core.guard_setting_write (0011) refuses every key that is not on
-- its allow-list to the API role.
--
-- Down: drops the schema's four tables, the two guard functions and the schema, and deletes the ten settings. Lossy:
-- every model, version, file row and element link is gone (the blobs are not touched). The buildings and levels a
-- published version made stay in core, with their source_system and external_id.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE SCHEMA bim;

CREATE TABLE bim.model (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          uuid NOT NULL REFERENCES core.project(id),
  building_id         uuid,
  kind                text NOT NULL CONSTRAINT model_kind_chk CHECK (kind IN ('building', 'site')),
  name                text NOT NULL CONSTRAINT model_name_len_chk CHECK (char_length(name) BETWEEN 1 AND 120),
  current_version_id  uuid,
  retired_at          timestamptz,
  retired_by          uuid REFERENCES access.app_user(id),
  created_by          uuid NOT NULL REFERENCES access.app_user(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_id_project_key UNIQUE (id, project_id),
  CONSTRAINT model_site_no_building_chk CHECK (kind <> 'site' OR building_id IS NULL),
  CONSTRAINT model_retired_by_chk CHECK (retired_by IS NULL OR retired_at IS NOT NULL),
  CONSTRAINT model_building_project_fk FOREIGN KEY (building_id, project_id) REFERENCES core.building (id, project_id)
);
CREATE UNIQUE INDEX model_live_name_uq ON bim.model (project_id, name) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX model_building_uq ON bim.model (building_id) WHERE building_id IS NOT NULL;
CREATE TRIGGER model_touch BEFORE UPDATE ON bim.model
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE TABLE bim.model_version (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id          uuid NOT NULL,
  project_id        uuid NOT NULL,
  version_no        int NOT NULL CONSTRAINT model_version_no_chk CHECK (version_no > 0),
  status            text NOT NULL DEFAULT 'draft'
                    CONSTRAINT model_version_status_chk
                    CHECK (status IN ('draft', 'submitted', 'checking', 'ready', 'failed', 'published', 'superseded', 'retired', 'expired')),
  delivery          text NOT NULL
                    CONSTRAINT model_version_delivery_chk CHECK (delivery IN ('arcgis_scene_layer', 'blob_glb', 'none')),
  provider_ref      jsonb,
  georeference      jsonb,
  manifest          jsonb NOT NULL,
  check_report      jsonb,
  check_claimed_at  timestamptz,
  check_attempts    int NOT NULL DEFAULT 0 CONSTRAINT model_version_check_attempts_chk CHECK (check_attempts >= 0),
  note              text CONSTRAINT model_version_note_len_chk CHECK (char_length(note) <= 500),
  created_by        uuid NOT NULL REFERENCES access.app_user(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  submitted_at      timestamptz,
  checked_at        timestamptz,
  published_by      uuid REFERENCES access.app_user(id),
  published_at      timestamptz,
  retired_by        uuid REFERENCES access.app_user(id),
  retired_at        timestamptz,
  CONSTRAINT model_version_model_no_key UNIQUE (model_id, version_no),
  CONSTRAINT model_version_id_model_key UNIQUE (id, model_id),       -- target of bim.model.current_version_id and bim.element_link
  CONSTRAINT model_version_id_project_key UNIQUE (id, project_id),   -- target of bim.file
  CONSTRAINT model_version_model_project_fk FOREIGN KEY (model_id, project_id) REFERENCES bim.model (id, project_id),
  -- A scene layer version names where the layer is hosted, with these keys only; every other version has none.
  CONSTRAINT model_version_provider_ref_chk CHECK (
    CASE
      WHEN delivery <> 'arcgis_scene_layer' THEN provider_ref IS NULL
      WHEN provider_ref IS NULL OR jsonb_typeof(provider_ref) <> 'object' THEN false
      ELSE provider_ref - ARRAY['host', 'itemId', 'serviceUrl', 'credentialRef'] = '{}'::jsonb
    END
  ),
  CONSTRAINT model_version_georeference_chk
    CHECK (georeference IS NULL OR (delivery = 'blob_glb' AND jsonb_typeof(georeference) = 'object')),
  CONSTRAINT model_version_manifest_chk
    CHECK (jsonb_typeof(manifest) = 'object' AND octet_length(manifest::text) <= 1048576),
  CONSTRAINT model_version_check_report_chk CHECK (check_report IS NULL OR jsonb_typeof(check_report) = 'object'),
  CONSTRAINT model_version_submitted_chk
    CHECK (status NOT IN ('submitted', 'checking', 'ready', 'failed', 'published', 'superseded') OR submitted_at IS NOT NULL),
  CONSTRAINT model_version_published_chk CHECK (status NOT IN ('published', 'superseded') OR published_at IS NOT NULL),
  CONSTRAINT model_version_retired_chk CHECK (status <> 'retired' OR retired_at IS NOT NULL)
);
CREATE UNIQUE INDEX model_version_published_uq ON bim.model_version (model_id) WHERE status = 'published';
CREATE INDEX model_version_check_queue_idx ON bim.model_version (status, submitted_at)
  WHERE status IN ('submitted', 'checking');                                                   -- the check job's claim
CREATE INDEX model_version_draft_idx ON bim.model_version (status, created_at) WHERE status = 'draft';   -- draft expiry
CREATE INDEX model_version_project_model_idx ON bim.model_version (project_id, model_id, version_no DESC);

ALTER TABLE bim.model
  ADD CONSTRAINT model_current_version_fk FOREIGN KEY (current_version_id, id) REFERENCES bim.model_version (id, model_id);

CREATE TABLE bim.file (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_version_id  uuid NOT NULL,
  project_id        uuid NOT NULL,
  role              text NOT NULL CONSTRAINT file_role_chk CHECK (role IN ('model_3d')),
  relative_path     text NOT NULL
                    CONSTRAINT file_relative_path_chk CHECK (
                      char_length(relative_path) BETWEEN 1 AND 300
                      AND relative_path ~ '^[A-Za-z0-9_./-]+$'
                      AND relative_path !~ '(^|/)\.{0,2}(/|$)'
                    ),
  level_ref         text,
  content_type      text NOT NULL CONSTRAINT file_content_type_len_chk CHECK (char_length(content_type) BETWEEN 1 AND 100),
  size_bytes        bigint NOT NULL CONSTRAINT file_size_chk CHECK (size_bytes > 0),
  sha256            text NOT NULL CONSTRAINT file_sha256_chk CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  state             text NOT NULL DEFAULT 'pending'
                    CONSTRAINT file_state_chk CHECK (state IN ('pending', 'uploaded', 'clean', 'rejected')),
  reject_reason     text CONSTRAINT file_reject_reason_chk CHECK (reject_reason ~ '^[a-z0-9_]{1,64}$'),
  blob_container    text,
  blob_path         text,
  uploaded_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT file_version_path_key UNIQUE (model_version_id, relative_path),
  CONSTRAINT file_version_project_fk FOREIGN KEY (model_version_id, project_id) REFERENCES bim.model_version (id, project_id)
);

CREATE TABLE bim.element_link (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id              uuid NOT NULL,
  project_id            uuid NOT NULL,
  element_key           text NOT NULL CONSTRAINT element_link_key_len_chk CHECK (char_length(element_key) BETWEEN 1 AND 200),
  key_kind              text NOT NULL
                        CONSTRAINT element_link_key_kind_chk CHECK (key_kind IN ('revit_unique_id', 'ifc_guid', 'source_element_id')),
  category              text,
  level_id              uuid REFERENCES core.level(id),
  zone_id               uuid,
  asset_id              uuid REFERENCES core.asset(id),
  first_version_id      uuid,
  last_seen_version_id  uuid,
  retired_at            timestamptz,
  created_by            uuid NOT NULL REFERENCES access.app_user(id),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT element_link_model_key UNIQUE (model_id, key_kind, element_key),
  CONSTRAINT element_link_target_chk CHECK (num_nonnulls(level_id, zone_id, asset_id) >= 1),
  CONSTRAINT element_link_model_project_fk FOREIGN KEY (model_id, project_id) REFERENCES bim.model (id, project_id),
  CONSTRAINT element_link_zone_project_fk FOREIGN KEY (zone_id, project_id) REFERENCES core.zone (id, project_id),
  CONSTRAINT element_link_first_version_fk FOREIGN KEY (first_version_id, model_id) REFERENCES bim.model_version (id, model_id),
  CONSTRAINT element_link_last_seen_version_fk FOREIGN KEY (last_seen_version_id, model_id) REFERENCES bim.model_version (id, model_id)
);
CREATE INDEX element_link_asset_idx ON bim.element_link (asset_id) WHERE asset_id IS NOT NULL;
CREATE INDEX element_link_zone_idx  ON bim.element_link (zone_id) WHERE zone_id IS NOT NULL;
CREATE TRIGGER element_link_touch BEFORE UPDATE ON bim.element_link
  FOR EACH ROW EXECUTE FUNCTION core.touch_updated_at();

CREATE FUNCTION bim.model_version_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
  allowed boolean;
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

  IF TG_OP = 'INSERT' THEN
    -- Defence in depth: the worker has no INSERT grant and the API's does not include status.
    IF NOT is_api THEN
      RAISE EXCEPTION 'bim.model_version: the worker never makes a version (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'bim.model_version: a new version is a draft (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = OLD.status THEN
    -- The worker changes a version only while it is checking it (the claim, the attempts, the report).
    IF is_api OR OLD.status = 'checking' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'bim.model_version: the worker changes only a version it is checking (status "%"; docs/06 section 3)', OLD.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF is_api THEN
    allowed := (OLD.status, NEW.status) IN (
      ('draft', 'submitted'),
      ('ready', 'published'), ('ready', 'retired'),
      ('failed', 'retired'),
      ('published', 'superseded'), ('published', 'retired'),
      ('superseded', 'published'), ('superseded', 'retired'));
  ELSE
    allowed := (OLD.status, NEW.status) IN (
      ('submitted', 'checking'),
      ('checking', 'ready'), ('checking', 'failed'), ('checking', 'submitted'),
      ('draft', 'expired'));
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'bim.model_version: status "%" to "%" is not a step this service may take (docs/06 section 3)', OLD.status, NEW.status
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER model_version_guard BEFORE INSERT OR UPDATE ON bim.model_version
  FOR EACH ROW EXECUTE FUNCTION bim.model_version_guard();

CREATE FUNCTION bim.file_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_migrator boolean := to_regrole('nexus_migrator') IS NOT NULL;
  is_api boolean;
  is_worker boolean;
  version_status text;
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

  -- FOR SHARE: a submit (or the worker's claim) waits for this write, and this write sees the status they commit.
  SELECT v.status INTO version_status FROM bim.model_version v WHERE v.id = NEW.model_version_id FOR SHARE;

  IF is_api THEN
    IF version_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'bim.file: the files of a version change only while it is a draft (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF (TG_OP = 'INSERT' AND NEW.state <> 'pending')
       OR (TG_OP = 'UPDATE' AND NEW.state <> OLD.state AND (OLD.state, NEW.state) <> ('pending', 'uploaded')) THEN
      RAISE EXCEPTION 'bim.file: the API only marks a pending file uploaded; the check job decides clean or rejected (docs/06 section 3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'bim.file: the worker never adds a file (docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF version_status IS DISTINCT FROM 'checking' THEN
    RAISE EXCEPTION 'bim.file: the worker changes a file only while it is checking its version (docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.state <> OLD.state AND (OLD.state, NEW.state) NOT IN (('uploaded', 'clean'), ('uploaded', 'rejected')) THEN
    RAISE EXCEPTION 'bim.file: the worker only marks an uploaded file clean or rejected (docs/06 section 3)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER file_guard BEFORE INSERT OR UPDATE ON bim.file
  FOR EACH ROW EXECUTE FUNCTION bim.file_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    GRANT USAGE ON SCHEMA bim TO nexus_api;
    GRANT SELECT ON bim.model, bim.model_version, bim.file, bim.element_link TO nexus_api;
    GRANT INSERT (id, project_id, building_id, kind, name, created_by) ON bim.model TO nexus_api;
    GRANT UPDATE (building_id, name, current_version_id, retired_at, retired_by) ON bim.model TO nexus_api;
    GRANT INSERT (id, model_id, project_id, version_no, delivery, provider_ref, georeference, manifest, note, created_by)
      ON bim.model_version TO nexus_api;
    GRANT UPDATE (status, submitted_at, published_by, published_at, retired_by, retired_at) ON bim.model_version TO nexus_api;
    GRANT INSERT (id, model_version_id, project_id, role, relative_path, level_ref, content_type, size_bytes, sha256,
                  blob_container, blob_path) ON bim.file TO nexus_api;
    GRANT UPDATE (state, blob_container, blob_path, uploaded_at) ON bim.file TO nexus_api;
    GRANT INSERT (id, model_id, project_id, element_key, key_kind, category, level_id, zone_id, asset_id,
                  first_version_id, last_seen_version_id, created_by) ON bim.element_link TO nexus_api;
    GRANT UPDATE (category, level_id, zone_id, asset_id, last_seen_version_id, retired_at) ON bim.element_link TO nexus_api;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    GRANT USAGE ON SCHEMA bim TO nexus_worker;
    GRANT SELECT ON bim.model, bim.model_version, bim.file, bim.element_link TO nexus_worker;
    GRANT UPDATE (status, check_report, check_claimed_at, check_attempts, checked_at) ON bim.model_version TO nexus_worker;
    GRANT UPDATE (state, reject_reason, blob_container, blob_path) ON bim.file TO nexus_worker;
  END IF;
END $$;

INSERT INTO core.setting (key, value, description) VALUES
  ('bim.delivery_allowed',        '["blob_glb"]', 'The delivery kinds an admin may choose for a new model version (422 model_delivery_not_allowed for any other). Seeded with the GLB fallback only: the Autodesk viewer kind is added with its migration (ADR 0025), a scene layer when a project asks for one. Remove a kind to stop new versions of it; versions that exist are not touched. Deploy-only.'),
  ('bim.max_file_bytes',          '524288000',  'The largest single file of a model version, as declared and as uploaded (bytes). Deploy-only.'),
  ('bim.max_version_bytes',       '2147483648', 'The largest sum of the declared file sizes of one model version (bytes). Deploy-only.'),
  ('bim.max_files_per_version',   '200',        'The most files one model version may declare. Deploy-only.'),
  ('bim.upload_block_bytes',      '8388608',    'The size of one upload block of a model file (bytes); the block route has this as its body limit. Deploy-only.'),
  ('bim.model_ticket_seconds',    '600',        'How long a model ticket is valid (seconds). Deploy-only.'),
  ('bim.arcgis_host',             '"online"',   'Where scene layers are hosted: online (ArcGIS Online) or enterprise. Deploy-only.'),
  ('bim.arcgis_token_timeout_ms', '5000',       'Time limit of one call that gets an ArcGIS token for a scene layer (milliseconds). Deploy-only.'),
  ('bim.draft_expiry_days',       '7',          'A draft model version that is not submitted within this many days becomes expired, and its incoming files are purged. Deploy-only.'),
  ('bim.max_plan_bytes',          '52428800',   'The largest floor plan file Nexus stores a copy of (bytes). Used only by the stored PDF copies, built when asked (P2-32). Deploy-only.')
ON CONFLICT (key) DO NOTHING;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE bim.model DROP CONSTRAINT model_current_version_fk;
DROP TABLE bim.element_link;
DROP TABLE bim.file;
DROP TABLE bim.model_version;
DROP TABLE bim.model;
DROP FUNCTION bim.file_guard();
DROP FUNCTION bim.model_version_guard();
DROP SCHEMA bim;
DELETE FROM core.setting WHERE key IN (
  'bim.delivery_allowed', 'bim.max_file_bytes', 'bim.max_version_bytes', 'bim.max_files_per_version',
  'bim.upload_block_bytes', 'bim.model_ticket_seconds', 'bim.arcgis_host', 'bim.arcgis_token_timeout_ms',
  'bim.draft_expiry_days', 'bim.max_plan_bytes');
