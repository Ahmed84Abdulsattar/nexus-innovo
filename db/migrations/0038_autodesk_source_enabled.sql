-- autodesk_source_enabled (P2-INTEG-W; Q717; docs/06 section 3 item 24).
--
-- Number 0038 for now: numbers are set again at the merge if another branch took it. It depends on 0032 only.
--
-- core.source_system.enabled of 'autodesk_forma' becomes TRUE. This SUPERSEDES the "NOT enabled: no connector is
-- wired yet" note of 0032: the worker is wired since P2-INTEG-W (Q706), and the real gate is the five AUTODESK_*
-- variables of the worker (none set: no connector and no job; some but not all: the worker refuses to start).
-- The flag stays as a deploy kill switch (Q717): set to false, bim-source-sync skips every run before any call to
-- Autodesk, with one info log line and no sync_run row; set back to true, the next run goes on where it was.
--
-- Down: the flag is false again, as 0032 made it. No row is lost.

-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

UPDATE core.source_system SET enabled = true WHERE code = 'autodesk_forma';

-- Down Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

UPDATE core.source_system SET enabled = false WHERE code = 'autodesk_forma';
