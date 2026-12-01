-- asset_source_site (Q67, ADR 0014: what the DATOMS API gives is shown).
--   * core.asset.source_site_id, source_site_name: the asset's own site exactly as the source reports it
--     (DATOMS Asset List `site_id`, `site_name`; the field names stay in packages/datoms-client/src/mapping.ts).
--     Written by the catalogue sync; null when the source sends none, and cleared to null when it stops
--     sending them (never a guessed site). DISPLAY ONLY: an asset's project still comes from the site link
--     (core.project_source, ADR 0012), never from these columns, and the name of the project an admin
--     assigned is not the asset's own site.
--   * Length checks are upper bounds, so a broken response cannot fill the row: a site id is at most 128
--     characters, a name at most 512 (the mapping keeps names to 500, the API's text limit). No existing
--     column changes.
-- Grants: none needed. nexus_worker has table-level INSERT and UPDATE on core.asset, both roles have
-- table-level SELECT (db/roles.sql), and the column-limited UPDATE of nexus_api (link columns only) does not
-- include the new columns, so the API cannot write them. 0011's setting write guard is untouched.
-- db:migrate runs every migration in one transaction (singleTransaction), so SET LOCAL lock_timeout in the up and
-- down parts makes a busy core.asset fail the run after 5 s instead of queueing every reader behind the ALTER.
-- Both columns are nullable with no default, so the change is instant. They are the last columns of
-- core.asset, in db/schema.sql too (pg_dump lists columns in creation order).

-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE core.asset
  ADD COLUMN source_site_id text
    CONSTRAINT asset_source_site_id_len_chk CHECK (char_length(source_site_id) BETWEEN 1 AND 128),
  ADD COLUMN source_site_name text
    CONSTRAINT asset_source_site_name_len_chk CHECK (char_length(source_site_name) BETWEEN 1 AND 512);

-- Down Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE core.asset
  DROP COLUMN IF EXISTS source_site_name,
  DROP COLUMN IF EXISTS source_site_id;
