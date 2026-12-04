-- events_read_api (D21-04a): the time index of the event lists.
--   * Index event_time_idx ON events.event (occurred_at, id) (D21-04a, D21-04b; docs/06 section 7: added with EXPLAIN
--     evidence). The event lists are "newest first" across many assets, and the scope join is on the time range
--     (ADR 0015 section 5), so without it every page sorted the whole window: on 1 M events (100 projects x 50
--     assets, 180 days; apps/api/test/events-perf.test.ts) the leadership page took 470 ms for 7 days and 600 ms for
--     92 days (warm, parallel query off: 60 ms and 450 ms). With it the planner walks the partitions newest first and
--     stops at the page: 5 ms and 3 ms. It also serves the keyset `(occurred_at, id) < (...)` of the next page. The
--     table has no rows yet in any environment (nothing writes it before D21-03e), so the build is instant; on a
--     partitioned table the index is created on every partition, present and future.
-- Self-contained: needs only events.event (0001).

-- Up Migration
CREATE INDEX event_time_idx ON events.event (occurred_at, id);

-- Down Migration
DROP INDEX events.event_time_idx;
