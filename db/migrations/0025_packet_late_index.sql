-- packet_late_index (Q57: late packets the live poll did not list must still reach the rollups).
--   * packet_late_idx ON telemetry.packet (received_at), only for packets Nexus stored more than 2 minutes after their
--     own time. The rollup job's hourly repair (docs/07 section 5) reads the late packets received since its last
--     check, whatever their age, so it needs an index on received_at; without one it would scan every packet kept.
--   * Partial: a bucket is refreshed at the earliest rollup.close_grace_intervals (2) x 60 s after it ended, so a
--     packet that missed the refresh is always more than 2 minutes late. Packets that are on time are not in the index
--     and cost nothing but the test of the condition. The worker's query repeats the condition word for word.
--   * A plain CREATE INDEX (CONCURRENTLY is not possible on a partitioned table, and db:migrate runs in one
--     transaction): telemetry.packet has no production rows yet. New partitions get the index by themselves.
-- EXPLAIN ANALYZE at 20,000 assets: docs/06 section 7.

-- Up Migration
SET LOCAL lock_timeout = '5s';
CREATE INDEX packet_late_idx ON telemetry.packet (received_at) WHERE received_at - ts > interval '2 minutes';
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';
DROP INDEX telemetry.packet_late_idx;
