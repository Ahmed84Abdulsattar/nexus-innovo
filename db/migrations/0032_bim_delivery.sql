-- bim_delivery (P2-37 part 2; ADR 0025, ADR 0026; docs/06 section 3 item 23).
--
-- The number is provisional: a migration takes its number when it merges (db:migrate runs with checkOrder). It was
-- written as 0031 because P2-52 holds 0030. It depends on 0029_bim only.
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
--     region: 1 to 20 characters. Nothing else is accepted, so it can never hold a token or a secret.
--     db/test/bim.test.ts compares the check with the shared schema, value by value.
--   * core.setting, both deploy-only (the 0011 guard refuses them to the API role; DEPLOY_ONLY_SETTING_KEYS):
--       bim.delivery_allowed          = ["aps_viewable"]   the delivery kinds the model sync may make
--       bim.autodesk_token_timeout_ms = 5000               how long the API waits for a viewer token from Autodesk
--                                                          before it answers 503 model_host_unavailable (P2-38)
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

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM bim.model_version WHERE delivery <> 'aps_viewable';
  IF n > 0 THEN
    RAISE EXCEPTION '0031_bim_delivery: % model version(s) have a delivery other than aps_viewable; the migration changes no row. Retire or correct them first.', n
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

ALTER TABLE bim.model_version
  DROP CONSTRAINT model_version_delivery_chk,
  DROP CONSTRAINT model_version_provider_ref_chk;

ALTER TABLE bim.model_version
  ADD CONSTRAINT model_version_delivery_chk CHECK (delivery IN ('aps_viewable')),
  -- The shape of apsProviderRefSchema. coalesce: a missing key gives NULL, which a CHECK would let through.
  ADD CONSTRAINT model_version_provider_ref_chk CHECK (
    coalesce(
      jsonb_typeof(provider_ref) = 'object'
      AND provider_ref - ARRAY['urn', 'region'] = '{}'::jsonb
      AND jsonb_typeof(provider_ref -> 'urn') = 'string'
      AND jsonb_typeof(provider_ref -> 'region') = 'string'
      AND char_length(provider_ref ->> 'urn') BETWEEN 1 AND 2000
      AND (provider_ref ->> 'urn') ~ '^[A-Za-z0-9_-]+$'
      AND char_length(provider_ref ->> 'region') BETWEEN 1 AND 20,
      false
    )
  );

INSERT INTO core.setting (key, value, description) VALUES
  ('bim.delivery_allowed', '["aps_viewable"]', 'The delivery kinds the model sync may make. Only aps_viewable (the Autodesk viewer, ADR 0025 and ADR 0026). Deploy-only.')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description;

INSERT INTO core.setting (key, value, description) VALUES
  ('bim.autodesk_token_timeout_ms', '5000', 'How long the API waits for a viewer token from Autodesk before it answers 503 model_host_unavailable (milliseconds). Deploy-only (ADR 0025).')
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
