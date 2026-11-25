-- live_poll_settings (S3-03).
--   * core.setting poll.asset_list_interval_seconds: how often the worker reads the DATOMS Asset List
--     to write asset status and location (on change only). The bulk rows carry neither (docs/07 section 3.2).
--     The asset list allows 60 requests per 60 s per IP, and one page holds up to 1,000 assets, so 300 s
--     costs one to twenty requests per five minutes at any fleet size. Q54 asks Ahmed to confirm it.
--   * core.setting privacy.location_withheld_category_ids: DATOMS category ids whose position is never stored
--     (the asset-list position and the `lat`/`long` parameters of the bulk rows). Seeded with Car (67),
--     Bus (132) and Truck (98) from the 2026-10-22 recording. Data, not code (CLAUDE.md rule 3); Q55.
--   * core.asset.source_type_id: the DATOMS category id as the Asset List gives it (written by the asset-state job),
--     so the poll can apply the privacy setting per asset.
--   * Grants (also in db/roles.sql, which is re-applied after every migration run): the worker never updates
--     integration.api_call (append-only log) and may update only data_type and last_seen_at of telemetry.parameter.
-- Data and one nullable column: no existing row changes. ON CONFLICT keeps an admin's value if the key already exists.

-- Up Migration
INSERT INTO core.setting (key, value, description) VALUES
  ('poll.asset_list_interval_seconds', '300', 'How often the Asset List is read to write asset status and location (on change only). Minimum 60. The Asset List allows 60 requests per 60 s per IP (docs/07 section 5, Q54).'),
  ('privacy.location_withheld_category_ids', '["67","132","98"]', 'DATOMS category ids (Car, Bus, Truck) whose position is never stored: the asset-list position and the lat/long parameters of the bulk rows are dropped. Empty list = nothing withheld. Q55.')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE core.asset ADD COLUMN source_type_id text;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    REVOKE UPDATE ON integration.api_call FROM nexus_worker;
    REVOKE UPDATE ON telemetry.parameter FROM nexus_worker;
    GRANT UPDATE (data_type, last_seen_at) ON telemetry.parameter TO nexus_worker;
  END IF;
END $$;

-- Down Migration
ALTER TABLE core.asset DROP COLUMN source_type_id;
DELETE FROM core.setting WHERE key IN ('poll.asset_list_interval_seconds', 'privacy.location_withheld_category_ids');
