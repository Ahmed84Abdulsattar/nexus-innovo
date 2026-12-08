-- event_read_marker_received (D21-04h; Q89, answered by Ahmed on 2026-12-07: an event DATOMS records late stays unread
-- after "Mark all read").
--   * The rule changes in the API only (apps/api events module): a "mark all read" marker (events.read_marker.read_before)
--     is compared with events.event.received_at (when Nexus stored the event), no longer with occurred_at. An event
--     that happened at 10:00 and was stored at 10:20 is unread for a user who marked all read at 10:10. The unread
--     window (events.unread_window_days) still applies to occurred_at; one-by-one reads (events.event_read) are
--     unchanged. No column changes: read_before keeps its name and type, only its meaning ("everything Nexus had
--     stored by then") is now exact.
--   * Existing markers: every marker so far was written as the time of the click (the web sent no `before`), so it
--     reads as "everything Nexus had stored when the user clicked is read". Events stored after a marker that happened
--     before it become unread again, which is the decision. Nothing to convert.
--   * Index event_received_idx ON events.event (received_at) (docs/06 section 7: added with measured evidence, see
--     apps/api/test/events-perf.test.ts and the D21-04h report). After "mark all read" the unread reads look for the
--     few events stored after the marker: with the index the planner reads only those (a range on received_at in each
--     partition of the 30-day window) instead of every event of the window. On 1 M events (100 projects x 50 assets,
--     180 days, received_at up to 2 minutes after occurred_at and 1 in 100 up to 6 hours late), p95 without -> with
--     the index: the project manager's bell after marking each of 20 projects read 129 -> 13 ms; the leadership bell
--     after a global mark with 10 late events 99 -> 12 ms (the 0016 occurred_at rule measured 12 ms for the first on
--     the same machine). The table has no rows yet in any environment (nothing writes it before
--     D21-03e), so the build is instant; on a partitioned table the index is created on every partition, present and
--     future.
--   * Index event_category_time_idx ON events.event (category, occurred_at, id) (D21-04h security review L5). A
--     `category` filter that matches few or no events (any text up to 64 characters, a cheap request) made the list walk
--     the whole window through event_time_idx and drop every row: on 1 M events the leadership 92-day request with a
--     category that matches nothing took 470 ms to over 2 s (p95, the 5 s statement timeout once on a busy machine).
--     With the index each partition is one index probe per category value (p95 9.6 ms; EXPLAIN in the D21-04h fix commit), and
--     the bell's `category = ANY(bell_categories)` can use it too.
-- Self-contained: needs only events.event (0001).

-- Up Migration
CREATE INDEX event_received_idx ON events.event (received_at);
CREATE INDEX event_category_time_idx ON events.event (category, occurred_at, id);

-- Down Migration
DROP INDEX events.event_category_time_idx;
DROP INDEX events.event_received_idx;
