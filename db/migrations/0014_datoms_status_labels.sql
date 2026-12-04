-- datoms_status_labels (D21-02; DATOMS reference of 21 Oct 2026, docs/source/datoms-api-v4.md "Status by category").
--   * core.setting poll.asset_list_interval_seconds: 300 -> 60 (Q54, answered by Ahmed on 2026-12-04: read the asset
--     status every 60 s). The Asset List now carries `status`, worked out by DATOMS at each call from the asset's
--     latest reading against its offline timeout (300 s by default), so a status that lasts under 5 minutes was never
--     seen at 300 s. Cost: one request per 1,000 assets per walk, against 60 requests per rolling minute per API key
--     and organisation (not per IP), and no bulk credits. At 20,000 assets that is 20 of 60 requests a minute (33%);
--     the hourly catalogue walk adds 20 once an hour (40 of 60 in that minute, under the 90% wait line of 54). Under
--     the 0.1 share of local runs (ADR 0005) the cap is 6 a minute: one walk a minute up to 5,000 assets. Only a value
--     still at the old default 300 is changed; a value set on purpose is kept. The description loses "per IP".
--   * telemetry.status_map: the five documented DATOMS labels, as DATA (CLAUDE.md rule 3: no label is named in code).
--     The worker stores the label exactly as reported (asset_status_current.source_value); this table only picks the
--     colour bucket (display_status CHECK: running, idle, maintenance, off, unknown; docs/11 "status-*" tokens). The
--     label text is always shown next to the colour. Q78 (a), following the proposal of
--     docs/scope/datoms-api-2026-10-21-gap.md section 4.3:
--       running      -> running  DG Set: a recent reading reports the engine on.
--       connected    -> running  Fuel Tank, AC Sub-Meter, Solar Inverter: a recent reading (the "ok" bucket; these
--                                categories have no engine state, so connected is their normal, working state).
--       stopped      -> idle     DG Set: a recent reading reports the engine off (reporting, not running).
--       disconnected -> unknown  No recent reading, but not every linked device is offline: DATOMS cannot say what the
--                                asset is doing. Its own bucket, apart from offline: the neutral "unknown" outline,
--                                never the off or maintenance colour.
--       offline      -> off      No recent reading and every linked device offline.
--     Every other category has status null, which stays "No status yet" (no row, no colour). Nothing here derives a
--     status: the bucket is a colour for a label DATOMS sent (hard rule 1). DATOMS `offline` (300 s) is not the
--     Nexus "Offline" freshness label (24 h, ADR 0013); renaming the UI label is Q78 (b), still open.
--     ON CONFLICT DO NOTHING: a mapping an admin already made for one of these labels wins.
--   * integration.link_todo: an open `status_value` to-do for one of these labels is now mapped, so it is closed
--     (`linked`, resolved_at now, resolved_by null: the migration, not a user). Other labels stay open.
-- Self-contained: needs core.setting, telemetry.status_map and integration.link_todo (0001), the 'datoms' source
-- system (0001 seed) and the setting row (0004). No table changes.

-- Up Migration
UPDATE core.setting
   SET value = '60'
 WHERE key = 'poll.asset_list_interval_seconds'
   AND value = '300'::jsonb;

UPDATE core.setting
   SET description = 'How often the Asset List is read to write asset status and location (on change only). Minimum 60. One walk is one request per 1,000 assets against the Asset List limit of 60 requests per rolling minute per API key and organisation; no bulk credits (docs/07 section 5; Q54: 60 s, Ahmed 2026-12-04).'
 WHERE key = 'poll.asset_list_interval_seconds';

INSERT INTO telemetry.status_map (source_system, source_value, display_status) VALUES
  ('datoms', 'running',      'running'),
  ('datoms', 'connected',    'running'),
  ('datoms', 'stopped',      'idle'),
  ('datoms', 'disconnected', 'unknown'),
  ('datoms', 'offline',      'off')
ON CONFLICT (source_system, source_value) DO NOTHING;

UPDATE integration.link_todo t
   SET status = 'linked', resolved_at = now()
  FROM telemetry.status_map m
 WHERE t.source_system = 'datoms'
   AND t.entity_type = 'status_value'
   AND t.status = 'open'
   AND m.source_system = t.source_system
   AND m.source_value = t.external_id
   AND t.external_id IN ('running', 'connected', 'stopped', 'disconnected', 'offline');

-- Down Migration
-- The closed to-do items stay closed (the worker opens a new one only for a label that has no mapping and no item).
DELETE FROM telemetry.status_map
 WHERE (source_system, source_value, display_status) IN (
   ('datoms', 'running',      'running'),
   ('datoms', 'connected',    'running'),
   ('datoms', 'stopped',      'idle'),
   ('datoms', 'disconnected', 'unknown'),
   ('datoms', 'offline',      'off'));

UPDATE core.setting
   SET description = 'How often the Asset List is read to write asset status and location (on change only). Minimum 60. The Asset List allows 60 requests per 60 s per IP (docs/07 section 5, Q54).'
 WHERE key = 'poll.asset_list_interval_seconds';

UPDATE core.setting
   SET value = '300'
 WHERE key = 'poll.asset_list_interval_seconds'
   AND value = '60'::jsonb;
