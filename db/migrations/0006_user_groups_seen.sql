-- user_groups_seen (S2-06, decision D5 in docs/sprints/S2.md).
--   * access.app_user.last_group_ids: the Entra group ids in the user's last access token (the groups
--     assigned to the application, ADR 0008), lower-case, sorted, without duplicates. Nexus never calls
--     Microsoft Graph, so this is the only way the admin screen can show a user's roles (access.user_roles
--     over these groups) and warn about a mapped group that no token has carried.
--   * access.app_user.groups_seen_at: when that set of groups was first seen (it changes only when the set
--     changes). Written by the API on an access-cache miss, only when the set changed. Display only: it is
--     never used for an access decision, which always uses the groups of the current token.
-- Additive columns with defaults, no ADR needed. The nexus_api role already has INSERT and UPDATE on
-- access.app_user, and the app_user triggers fire only for is_active, so no grant and no notification changes.

-- Up Migration
ALTER TABLE access.app_user
  ADD COLUMN last_group_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN groups_seen_at timestamptz;

-- Down Migration
ALTER TABLE access.app_user
  DROP COLUMN groups_seen_at,
  DROP COLUMN last_group_ids;
