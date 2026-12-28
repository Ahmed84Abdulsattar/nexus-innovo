-- bim_delivery (P2-37 part 2; ADR 0025, ADR 0026; docs/06 section 3 item 23).
--
-- The number is provisional: a migration takes its number when it merges (db:migrate runs with checkOrder). It was
-- written as 0031 and renamed to 0032 (P2-52 holds 0030, P2-28 takes 0031). It depends on 0029_bim only.
--
-- The Autodesk route in the database: a model version is delivered by the Autodesk viewer, and by nothing else.
--
--   * bim.model_version.delivery: model_version_delivery_chk now accepts 'aps_viewable' only. The three kinds of
--     0029 are gone: 'blob_glb' (nobody uploads a GLB file) and 'none' (a version is made only for a viewable) by
--     ADR 0026, and 'arcgis_scene_layer' because route A1 is not built (P2-21 adds it back with its own migration,
--     its own provider_ref shape and its own review). It mirrors what the worker may write; MODEL_DELIVERIES of
--     @nexus/shared still names 'arcgis_scene_layer' as "not built" in the API contract.
--     Up REFUSES (SQLSTATE 55000) while any version has another delivery: no such row should exist, because nothing
--     writes model versions before P2-50, and a row is never deleted or rewritten by a migration (CLAUDE.md rule 8).
--   * bim.model_version.provider_ref: model_version_provider_ref_chk now is the shape of apsProviderRefSchema
--     (@nexus/shared, packages/shared/src/schemas/bim.ts): REQUIRED, a JSON object with exactly the keys "urn" and
--     "region", both text. urn: 1 to 2,000 characters of unpadded base64url (^[A-Za-z0-9_-]+$, MODEL_URN_PATTERN).
--     region: 1 to 20 characters of the same ASCII set (^[A-Za-z0-9_-]{1,20}$, MODEL_REGION_PATTERN). Nothing else
--     is accepted, so it can never hold a token or a secret.
--     db/test/fixtures/provider-ref-cases.json is one list of values that db/test/bim.test.ts runs through the CHECK
--     and packages/shared/test/phase2-contract.test.ts through the shared schema.
--   * core.setting, both deploy-only (the 0011 guard refuses them to the API role; DEPLOY_ONLY_SETTING_KEYS):
--       bim.delivery_allowed          = ["aps_viewable"]   the delivery kinds the model sync may make
--       bim.autodesk_token_timeout_ms = 5000               how long the API waits for a viewer token from Autodesk
--                                                          before it answers 503 model_host_unavailable (P2-38).
--                                                          1,000 to 10,000 ms; outside that the code uses 5,000
--                                                          (AUTODESK_TOKEN_TIMEOUT_MS_* of @nexus/shared)
--     delivery_allowed is SET (a row that exists gets this value); the timeout is only seeded (a value an operator
--     chose is kept).
--
-- No grant changes: the worker already has INSERT on delivery and provider_ref (0029), and the API reads.
-- Locks: two ALTER TABLE on bim.model_version (ACCESS EXCLUSIVE, short: the table is empty or tiny; the new checks
-- are validated against its rows). lock_timeout bounds the wait.
--
-- Down: puts back the two checks of 0029 and deletes the two settings. A version that is 'aps_viewable' cannot pass
-- the checks of 0029, and a row is never deleted or rewritten, so the old checks come back NOT VALID: they hold for
-- every new and changed row, and the versions that exist stay as they are. Up again validates the new checks.
--   * When no 'aps_viewable' version exists, the down VALIDATES the two checks, so the database is exactly as 0029
--     left it.
--   * When one exists, the checks stay NOT VALID, and such a version CANNOT BE UPDATED until the up runs again: any
--     UPDATE of the row, of any column, is checked against the old rules and refused (23514). It can still be read.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM bim.model_version WHERE delivery <> 'aps_viewable';
  IF n > 0 THEN
    RAISE EXCEPTION 'bim_delivery up: % model version(s) have a delivery other than aps_viewable; the migration changes no row. Retire or correct them first.', n
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

ALTER TABLE bim.model_version
  DROP CONSTRAINT model_version_delivery_chk,
  DROP CONSTRAINT model_version_provider_ref_chk;

ALTER TABLE bim.model_version
  ADD CONSTRAINT model_version_delivery_chk CHECK (delivery IN ('aps_viewable')),
  -- The shape of apsProviderRefSchema. CASE, as 0029 does: each step is reached only when the ones before it hold,
  -- so no step sees a NULL or a value of the wrong type, and the ELSE is never NULL (a CHECK lets NULL through).
  ADD CONSTRAINT model_version_provider_ref_chk CHECK (
    CASE
      WHEN provider_ref IS NULL OR jsonb_typeof(provider_ref) <> 'object' THEN false
      WHEN provider_ref - ARRAY['urn', 'region'] <> '{}'::jsonb THEN false
      WHEN jsonb_typeof(provider_ref -> 'urn') IS DISTINCT FROM 'string' THEN false
      WHEN jsonb_typeof(provider_ref -> 'region') IS DISTINCT FROM 'string' THEN false
      ELSE char_length(provider_ref ->> 'urn') BETWEEN 1 AND 2000
           AND (provider_ref ->> 'urn') ~ '^[A-Za-z0-9_-]+$'
           AND (provider_ref ->> 'region') ~ '^[A-Za-z0-9_-]{1,20}$'
    END
  );

INSERT INTO core.setting (key, value, description) VALUES
  ('bim.delivery_allowed', '["aps_viewable"]', 'The delivery kinds the model sync may make. Only aps_viewable (the Autodesk viewer, ADR 0025 and ADR 0026). Deploy-only.')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description;

INSERT INTO core.setting (key, value, description) VALUES
  ('bim.autodesk_token_timeout_ms', '5000', 'How long the API waits for a viewer token from Autodesk before it answers 503 model_host_unavailable (milliseconds, 1000 to 10000; a value outside that range is ignored and 5000 is used). Deploy-only (ADR 0025).')
ON CONFLICT (key) DO NOTHING;

-- Back to the session values, so later migrations of the same run (one transaction) do not inherit these limits.
SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

DELETE FROM core.setting WHERE key IN ('bim.delivery_allowed', 'bim.autodesk_token_timeout_ms');

ALTER TABLE bim.model_version
  DROP CONSTRAINT model_version_delivery_chk,
  DROP CONSTRAINT model_version_provider_ref_chk;

-- NOT VALID: the checks of 0029 for every new and changed row; an 'aps_viewable' version that exists is kept (header).
ALTER TABLE bim.model_version
  ADD CONSTRAINT model_version_delivery_chk CHECK (delivery IN ('arcgis_scene_layer', 'blob_glb', 'none')) NOT VALID,
  ADD CONSTRAINT model_version_provider_ref_chk CHECK (
    CASE
      WHEN delivery <> 'arcgis_scene_layer' THEN provider_ref IS NULL
      WHEN provider_ref IS NULL OR jsonb_typeof(provider_ref) <> 'object' THEN false
      ELSE provider_ref - ARRAY['host', 'itemId', 'serviceUrl', 'credentialRef'] = '{}'::jsonb
    END
  ) NOT VALID;

-- With no 'aps_viewable' version every row passes the old checks: validate them, as 0029 left them (header).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bim.model_version WHERE delivery = 'aps_viewable') THEN
    ALTER TABLE bim.model_version VALIDATE CONSTRAINT model_version_delivery_chk;
    ALTER TABLE bim.model_version VALIDATE CONSTRAINT model_version_provider_ref_chk;
  END IF;
END $$;
