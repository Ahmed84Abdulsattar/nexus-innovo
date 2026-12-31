-- autodesk_oss_source (P2-OSS; ADR 0027; Q840-Q849; docs/06 section 3 item 29).
--
-- Number 0041: it follows 0040_building_no_project_point. If another branch takes 0041 before this one merges, this
-- file takes the next free number at the merge. It depends on 0032 (bim.source_version, core.source_system.enabled)
-- and 0033 (detail_read_at) only.
--
-- 1. core.source_system gains 'autodesk_oss', "Autodesk Forge buckets": the second model source, Revit models that
--    Innovo uploads to Autodesk Platform Services object storage (OSS) buckets. ENABLED: the real gate is the worker's
--    AUTODESK_OSS_BUCKETS (none set: no connector and no job), and enabled = false is the deploy kill switch, as for
--    autodesk_forma (Q717): bim-source-sync skips every run of this source before any call to Autodesk.
--
-- 2. bim.source_version gains the bookkeeping of the ONE write-like call of phase 2 (ADR 0027): the order of the
--    conversion of a bucket file, which the worker's model-translate step makes once per version, and again only
--    after a failure, a refusal or an unknown answer, with a growing wait (1, 2 and 4 days) and at most 3 times
--    more. Written by the worker only; NULL (and 0 tries) for every Forma version (Forma converts by itself).
--      translate_requested_at  when Nexus last ordered the conversion of this version (NULL: never)
--      translate_checked_at    when the step last looked at this version
--      translate_result        the step's own fixed word: ordered (the source took the order: a 2xx), unconfirmed
--                              (no known answer: a 5xx, a timeout, the network), refused (a 4xx), waiting (in
--                              progress, not ordered by Nexus), ready, failed
--      translate_source_state  Autodesk's own status word of a failure ('failed', 'timeout') or the HTTP status of a
--                              refused order ('http_403'): shown as text, never read as a Nexus state (rule 1)
--      translate_tries         how many orders Nexus sent for this version (0 to 4); a new upload is a new version
--    `ready` is set only from a manifest read in a LATER run than the order, and for a CHANGED object (an earlier
--    version is known) only after an order the source took: its converted copy may still be the old content's.
--
-- Grants (db/roles.sql): nexus_worker may UPDATE the five columns; no INSERT, no DELETE. The API reads
-- bim.source_version already and needs nothing new.
--
-- Down REFUSES (SQLSTATE 55000) while any source project, model, run or cursor row carries 'autodesk_oss', and
-- changes no row: a synced row is never deleted or rewritten by a migration (CLAUDE.md rule 8). With none, the source
-- row (reference data, not a synced row) and the five columns, NULL (and 0) on every row, go.
--
-- Lock: ALTER TABLE on bim.source_version (ACCESS EXCLUSIVE, brief: nullable columns with no default, a constant
-- default for the count (no rewrite since PostgreSQL 11) and checks that NULL and 0 pass). lock_timeout bounds the
-- wait.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO core.source_system (code, name, enabled) VALUES ('autodesk_oss', 'Autodesk Forge buckets', true);

ALTER TABLE bim.source_version
  ADD COLUMN translate_requested_at timestamptz,
  ADD COLUMN translate_checked_at timestamptz,
  ADD COLUMN translate_result text
    CONSTRAINT source_version_translate_result_chk
    CHECK (translate_result IN ('ordered', 'unconfirmed', 'refused', 'waiting', 'ready', 'failed')),
  ADD COLUMN translate_source_state text
    CONSTRAINT source_version_translate_source_state_chk
    CHECK (translate_source_state ~ '^[A-Za-z0-9_.-]{1,100}$'),
  ADD COLUMN translate_tries smallint NOT NULL DEFAULT 0
    CONSTRAINT source_version_translate_tries_chk CHECK (translate_tries BETWEEN 0 AND 100);

-- Down Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT (SELECT count(*) FROM bim.source_project WHERE source_system = 'autodesk_oss')
       + (SELECT count(*) FROM bim.model WHERE source_system = 'autodesk_oss')
       + (SELECT count(*) FROM integration.sync_run WHERE source_system = 'autodesk_oss')
       + (SELECT count(*) FROM integration.cursor WHERE source_system = 'autodesk_oss')
    INTO n;
  IF n > 0 THEN
    RAISE EXCEPTION 'autodesk_oss_source down: % row(s) carry the source autodesk_oss; the migration changes no row. Switch the source off (core.source_system.enabled = false) instead.', n
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

ALTER TABLE bim.source_version
  DROP COLUMN translate_tries,
  DROP COLUMN translate_source_state,
  DROP COLUMN translate_result,
  DROP COLUMN translate_checked_at,
  DROP COLUMN translate_requested_at;

DELETE FROM core.source_system WHERE code = 'autodesk_oss';
