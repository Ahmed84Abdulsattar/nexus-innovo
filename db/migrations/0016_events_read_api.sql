-- events_read_api (D21-04a, D21-04b): the bell's categories (Q88, answered by Ahmed on 2026-12-04: the bell counts
-- fault, violation and maintenance) and the time index of the event lists.
--   * core.setting events.bell_categories = ["fault","violation","maintenance"]: the DATOMS event categories the header
--     bell's unread count (GET /v1/events/unread-count) counts, matched exactly against events.event.category as
--     stored. DATOMS `activity` events (a DG turning on or off, an asset going offline and back) are frequent and would
--     dominate the badge. The Notifications list and `unread=true` still return every category; this only narrows the
--     badge. Data, never code (CLAUDE.md rule 3): a new category is counted by changing this value.
--   * Deploy-only (packages/shared/src/settings.ts, DEPLOY_ONLY_SETTING_KEYS): the 0011 trigger core.guard_setting_write()
--     refuses every member of nexus_api any key outside the four admin-editable numbers, so the API role cannot write
--     it and the guard needs no change (db/test/events-read-api.test.ts checks it).
--   * The reader (apps/api events-settings.ts) accepts a JSON array of 1 to 20 texts of 1 to 64 characters; anything
--     else falls back to the same three categories (Ahmed's decision), never to "every category", and the key name is
--     logged once.
--   * Index event_time_idx ON events.event (occurred_at, id) (D21-04a, D21-04b; docs/06 section 7: added with EXPLAIN
--     evidence). The event lists are "newest first" across many assets, and the scope join is on the time range
--     (ADR 0015 section 5), so without it every page sorted the whole window: on 1 M events (100 projects x 50
--     assets, 180 days; apps/api/test/events-perf.test.ts) the leadership page took 470 ms for 7 days and 600 ms for
--     92 days (warm, parallel query off: 60 ms and 450 ms). With it the planner walks the partitions newest first and
--     stops at the page: 5 ms and 3 ms. It also serves the keyset `(occurred_at, id) < (...)` of the next page. The
--     table has no rows yet in any environment (nothing writes it before D21-03e), so the build is instant; on a
--     partitioned table the index is created on every partition, present and future.
-- Self-contained: needs only core.setting and events.event (0001).

-- Up Migration
INSERT INTO core.setting (key, value, description) VALUES
  ('events.bell_categories', '["fault","violation","maintenance"]', 'The DATOMS event categories the header bell counts as unread, matched exactly as stored (Q88, Ahmed 2026-12-04). The Notifications list always shows every category. A JSON array of 1 to 20 texts of 1 to 64 characters; anything else falls back to these three. Read by the API.')
ON CONFLICT (key) DO NOTHING;

CREATE INDEX event_time_idx ON events.event (occurred_at, id);

-- Down Migration
DROP INDEX events.event_time_idx;
DELETE FROM core.setting WHERE key = 'events.bell_categories';
