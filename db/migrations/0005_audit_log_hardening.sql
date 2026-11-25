-- audit_log_hardening (S1-04 security review).
--   * Indexes for GET /v1/admin/audit: newest first over a time range, by action, by target. Created on
--     the partitioned parent, so every existing monthly partition gets one and future partitions
--     (core.create_range_partitions) inherit it.
--   * The nexus_api role may fill only the eight columns an audit writer chooses. It can no longer set
--     `at` (backdating a row) or `id` (OVERRIDING SYSTEM VALUE). db/roles.sql carries the same grant,
--     because it is re-applied after every migration run.
-- Independent of 0004 (live poll settings): applies in either order.

-- Up Migration
CREATE INDEX IF NOT EXISTS audit_at_id_idx ON audit.log (at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_action_time_idx ON audit.log (action, at DESC);
CREATE INDEX IF NOT EXISTS audit_target_time_idx ON audit.log (target_type, target_id, at DESC);

REVOKE INSERT ON audit.log FROM nexus_api;
GRANT INSERT (user_id, action, target_type, target_id, details, ip, user_agent, correlation_id)
  ON audit.log TO nexus_api;

-- Down Migration
REVOKE INSERT (user_id, action, target_type, target_id, details, ip, user_agent, correlation_id)
  ON audit.log FROM nexus_api;
GRANT INSERT ON audit.log TO nexus_api;
DROP INDEX IF EXISTS audit_target_time_idx;
DROP INDEX IF EXISTS audit_action_time_idx;
DROP INDEX IF EXISTS audit_at_id_idx;
