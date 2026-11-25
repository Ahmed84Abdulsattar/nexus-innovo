-- user_groups_seen (S2-06, decision D5 in docs/sprints/S2.md).
--   * access.app_user.last_group_ids: the Entra group ids in the user's last access token (the groups
--     assigned to the application, ADR 0008), lower-case, sorted, without duplicates. Nexus never calls
--     Microsoft Graph, so this is the only way the admin screen can show a user's roles (access.user_roles
--     over these groups) and warn about a mapped group that no token has carried.
--   * access.app_user.groups_seen_at: when that set of groups was first seen (it changes only when the set
--     changes). Written by the API on an access-cache miss, only when the set changed. Display only: it is
--     never used for an access decision, which always uses the groups of the current token.
--   * core.setting access.admin_check_recent_days (default 7): how recently a user must have been seen for their
--     stored groups to count in the last-admin check (S2-06 re-check N2).
--   * A GIN index on last_group_ids for "which users carried this group" (admin group-role list, signal).
--   * Least privilege (S2-06 security review L5): nexus_api could update every column of access.app_user,
--     including entra_oid and tenant_id (the identity a token is matched on). It now has INSERT and an UPDATE
--     limited to the columns the API writes. db/roles.sql carries the same grant (re-applied after each run).
-- Additive columns with defaults, no ADR needed. The app_user triggers fire only for is_active, so no
-- notification changes. last_group_ids is kept for a deactivated user (display only, see docs/06).

-- Up Migration
INSERT INTO core.setting (key, value, description) VALUES
  ('access.admin_check_recent_days', '7', 'A user counts as an effective admin in the last-admin check (docs/08 section 2a) only if they were seen in a token within this many days: there is no sync of departed Entra users, so old group lists are not trusted forever. Lower = refuses more. Default 7.')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE access.app_user
  ADD COLUMN last_group_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN groups_seen_at timestamptz;

CREATE INDEX app_user_last_groups_idx ON access.app_user USING gin (last_group_ids);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE UPDATE ON access.app_user FROM nexus_api;
    GRANT INSERT ON access.app_user TO nexus_api;
    GRANT UPDATE (email, display_name, job_title, last_seen_at, is_active, last_group_ids, groups_seen_at)
      ON access.app_user TO nexus_api;
  END IF;
END $$;

-- Down Migration
DELETE FROM core.setting WHERE key = 'access.admin_check_recent_days';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api') THEN
    REVOKE UPDATE (email, display_name, job_title, last_seen_at, is_active, last_group_ids, groups_seen_at)
      ON access.app_user FROM nexus_api;
    GRANT UPDATE ON access.app_user TO nexus_api;
  END IF;
END $$;
DROP INDEX access.app_user_last_groups_idx;
ALTER TABLE access.app_user
  DROP COLUMN groups_seen_at,
  DROP COLUMN last_group_ids;
