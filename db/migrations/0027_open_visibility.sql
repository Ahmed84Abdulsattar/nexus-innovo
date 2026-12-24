-- open_visibility (ADR 0024; Ahmed 2026-12-23: "anyone signed in can see the models and all projects and everything").
--
-- It was written as "0033" and took its number, 0027, when it merged (db:migrate runs with checkOrder). It depends
-- on migrations 0001 (access.role, access.user_roles(), the seeded roles), 0021 (the role descriptions and
-- data_issue.report) and 0022 (the Q115 functions and triggers), and on nothing of 0026.
--
-- Every signed-in, active user sees every project, read-only except for one thing: reporting a data issue
-- (data_issue.report, POST /v1/data-issues), which every role holds, the default role included (decision Q495:
-- the phase 1 data issue reports stay). Who the users will be is not settled, so this changes
-- DATA only: the scope mechanism (access.role.all_projects, access.project_access, withProjectScope in the API,
-- the route decorators) stays as it is, and per-project access comes back by changing these rows again.
--
--   * access.role.all_projects = true on every role: set on project_manager, site_user and viewer, the only limited
--     roles that the migrations before this one create (roles are made by migrations only: the API cannot write
--     access.role). Up names them so that down puts back exactly what up changed, and up FAILS if another limited
--     role exists, instead of opening a role that down would not restore. The Q115 rule of migration 0022 (an admin-wide key needs a role
--     with all projects) still holds: only admin holds those keys. Permissions are NOT changed: a viewer still has
--     no admin key, so every admin screen, change and sync action stays admin-only. Rows without a project (unlinked
--     assets) stay with the all-projects admin, because that needs admin.projects.manage too.
--   * access.role.is_default (new column, false by default; at most one role, unique index role_default_uq): the
--     role of a signed-in user who has NO role (no direct role, no group of the token mapped to a role). Set on
--     viewer. Before this such a user got 403 on every data route. access.user_roles() returns the default role
--     only when the user has no other role; it is the one place, so the API's access context, GET /v1/me and the
--     admin users list all agree. Sign-in is still required, and a deactivated user is still refused (the API
--     checks is_active before it loads roles).
--   * access.assert_admin_wide_roles() also refuses (23514, message starting "Q115:") a DEFAULT role that holds an
--     admin-wide key or any other admin.* key (admin.projects.manage): that would give every Innovo account that
--     admin right. The three constraint triggers of 0022 run it on every write to access.role and
--     access.role_permission, as before.
--   * access.admin_wide_role_guard() (the trigger function of 0022) locks the role row FOR SHARE also when the
--     granted key is an admin.* key, so a grant of admin.projects.manage and a concurrent is_default = true on the
--     same role cannot both pass: the second waits and is refused.
--   * access.role.description of project_manager, site_user and viewer no longer says "Assigned projects".
--
-- To restore per-project access later (data only, no code): set all_projects back to false on the roles to limit
-- (and is_default to false if a user without a role must see nothing again), then grant projects in
-- access.project_access. An admin-wide key must be revoked from a role before the role is limited (0022).
--
-- access.project_access rows are kept: they do nothing while every role has all projects.
-- No grant changes: nexus_api already reads access.role and may execute access.user_roles(); it cannot write
-- access.role. The UPDATEs fire the 0022 triggers (they pass) and NOTIFY nexus_access, so API caches drop.
--
-- Down: puts all_projects back to false on the three roles that up opened (refused by 0022 if one of them was given
-- an admin-wide key since), puts their descriptions back, restores the three functions and drops the column.

-- Up Migration
SET LOCAL lock_timeout = '5s';

ALTER TABLE access.role ADD COLUMN is_default boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX role_default_uq ON access.role (is_default) WHERE is_default;

CREATE OR REPLACE FUNCTION access.assert_admin_wide_roles() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_keys  text[] := access.admin_wide_permission_keys();
  v_role  text;
  v_key   text;
  v_count bigint;
BEGIN
  SELECT min(rp.role_code COLLATE "C"), count(*) INTO v_role, v_count
    FROM access.role_permission rp
    JOIN access.role r ON r.code = rp.role_code
   WHERE rp.permission_key = ANY (v_keys) AND NOT r.all_projects;
  IF v_count > 0 THEN
    SELECT min(rp.permission_key COLLATE "C") INTO v_key
      FROM access.role_permission rp
     WHERE rp.role_code = v_role AND rp.permission_key = ANY (v_keys);
    RAISE EXCEPTION 'Q115: role "%" may not hold the admin-wide permission "%": its all_projects is false (% such grant(s))',
      v_role, v_key, v_count
      USING ERRCODE = 'check_violation',
            DETAIL = format('The admin-wide keys %s show or change data of every project, so only a role with '
                            'access.role.all_projects = true may hold them '
                            '(docs/08 section 3, open question Q115, migration 0022).', v_keys),
            HINT = 'Set all_projects = true before the grant, or remove the grant before setting it to false. Both in '
                   'one transaction: SET CONSTRAINTS access.role_permission_admin_wide_chk, '
                   'access.role_admin_wide_chk DEFERRED.';
  END IF;
  -- The default role is given to every signed-in user without a role (ADR 0024, migration 0027).
  -- It may hold no admin right at all: no admin-wide key and no other admin.* key (admin.projects.manage).
  SELECT min(rp.role_code COLLATE "C"), min(rp.permission_key COLLATE "C") INTO v_role, v_key
    FROM access.role_permission rp
    JOIN access.role r ON r.code = rp.role_code
   WHERE (rp.permission_key = ANY (v_keys) OR starts_with(rp.permission_key, 'admin.')) AND r.is_default;
  IF v_role IS NOT NULL THEN
    RAISE EXCEPTION 'Q115: the default role "%" may not hold the admin permission "%"', v_role, v_key
      USING ERRCODE = 'check_violation',
            DETAIL = 'Every signed-in user without a role gets the role with access.role.is_default = true, so an '
                     'admin.* key or an admin-wide key on it would give every user that admin right '
                     '(ADR 0024, migration 0027).',
            HINT = 'Set is_default = false on the role before the grant, or remove the grant first.';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION access.admin_wide_role_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_keys text[] := access.admin_wide_permission_keys();
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Q115: change access reference data at READ COMMITTED (this transaction is %)',
      upper(current_setting('transaction_isolation'))
      USING ERRCODE = 'object_not_in_prerequisite_state',
            DETAIL = 'At a stricter level the admin-wide check reads an old snapshot, so two concurrent changes of '
                     'access.role and access.role_permission could both pass (migration 0022).';
  END IF;
  -- Nested IFs: a field of NEW or OLD exists only on its own table.
  IF TG_TABLE_NAME = 'permission' THEN
    IF OLD.key = ANY (v_keys) AND NEW.key IS DISTINCT FROM OLD.key THEN
      RAISE EXCEPTION 'Q115: the admin-wide permission key "%" cannot be renamed (to "%")', OLD.key, NEW.key
        USING ERRCODE = 'check_violation',
              HINT = 'Replace access.admin_wide_permission_keys() with the new key first, in the same migration '
                     '(docs/08 section 3, open question Q115, migration 0022).';
    END IF;
  ELSIF TG_TABLE_NAME = 'role_permission' THEN
    -- The role row is locked for every key the checks read: an admin-wide key (all_projects) and any admin.* key
    -- (is_default, ADR 0024). A concurrent change of the role then waits, and is checked after this grant commits.
    IF NEW.permission_key = ANY (v_keys) OR starts_with(NEW.permission_key, 'admin.') THEN
      PERFORM 1 FROM access.role r WHERE r.code = NEW.role_code FOR SHARE;
    END IF;
  END IF;
  PERFORM access.assert_admin_wide_roles();
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION access.user_roles(p_user_id uuid, p_group_ids uuid[])
RETURNS SETOF text LANGUAGE sql STABLE AS $$
  WITH own AS (
    SELECT role_code FROM access.user_role WHERE user_id = p_user_id
    UNION
    SELECT role_code FROM access.group_role WHERE entra_group_id = ANY (p_group_ids)
  )
  SELECT role_code FROM own
  UNION ALL
  SELECT code FROM access.role WHERE is_default AND NOT EXISTS (SELECT 1 FROM own)
$$;

UPDATE access.role SET all_projects = true WHERE code IN ('project_manager', 'site_user', 'viewer');
DO $$
DECLARE
  v_left text;
BEGIN
  SELECT string_agg(code, ', ' ORDER BY code COLLATE "C") INTO v_left FROM access.role WHERE NOT all_projects;
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'open_visibility: role(s) % still have all_projects = false', v_left
      USING HINT = 'This migration opens project_manager, site_user and viewer only, so that its down restores '
                   'exactly those. If this migration has not run in any environment yet, add the other role(s) '
                   'to both of its lists (up and down). Once it has run in an environment it may not change: '
                   'the fix goes in a new migration.';
  END IF;
END $$;
UPDATE access.role SET is_default = true WHERE code = 'viewer';

UPDATE access.role SET description = 'All projects, read + explorer; receives and resolves data issue reports'
 WHERE code = 'project_manager';
UPDATE access.role SET description = 'All projects, read' WHERE code = 'site_user';
UPDATE access.role SET description = 'All projects, limited read; also the role of a user without a role'
 WHERE code = 'viewer';

SELECT access.assert_admin_wide_roles();
SET LOCAL lock_timeout = DEFAULT;

-- Down Migration
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION access.admin_wide_role_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_keys text[] := access.admin_wide_permission_keys();
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Q115: change access reference data at READ COMMITTED (this transaction is %)',
      upper(current_setting('transaction_isolation'))
      USING ERRCODE = 'object_not_in_prerequisite_state',
            DETAIL = 'At a stricter level the admin-wide check reads an old snapshot, so two concurrent changes of '
                     'access.role and access.role_permission could both pass (migration 0022).';
  END IF;
  -- Nested IFs: a field of NEW or OLD exists only on its own table.
  IF TG_TABLE_NAME = 'permission' THEN
    IF OLD.key = ANY (v_keys) AND NEW.key IS DISTINCT FROM OLD.key THEN
      RAISE EXCEPTION 'Q115: the admin-wide permission key "%" cannot be renamed (to "%")', OLD.key, NEW.key
        USING ERRCODE = 'check_violation',
              HINT = 'Replace access.admin_wide_permission_keys() with the new key first, in the same migration '
                     '(docs/08 section 3, open question Q115, migration 0022).';
    END IF;
  ELSIF TG_TABLE_NAME = 'role_permission' THEN
    IF NEW.permission_key = ANY (v_keys) THEN
      PERFORM 1 FROM access.role r WHERE r.code = NEW.role_code FOR SHARE;
    END IF;
  END IF;
  PERFORM access.assert_admin_wide_roles();
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION access.user_roles(p_user_id uuid, p_group_ids uuid[])
RETURNS SETOF text LANGUAGE sql STABLE AS $$
  SELECT role_code FROM access.user_role WHERE user_id = p_user_id
  UNION
  SELECT role_code FROM access.group_role WHERE entra_group_id = ANY (p_group_ids)
$$;

CREATE OR REPLACE FUNCTION access.assert_admin_wide_roles() RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_keys  text[] := access.admin_wide_permission_keys();
  v_role  text;
  v_key   text;
  v_count bigint;
BEGIN
  SELECT min(rp.role_code COLLATE "C"), count(*) INTO v_role, v_count
    FROM access.role_permission rp
    JOIN access.role r ON r.code = rp.role_code
   WHERE rp.permission_key = ANY (v_keys) AND NOT r.all_projects;
  IF v_count > 0 THEN
    SELECT min(rp.permission_key COLLATE "C") INTO v_key
      FROM access.role_permission rp
     WHERE rp.role_code = v_role AND rp.permission_key = ANY (v_keys);
    RAISE EXCEPTION 'Q115: role "%" may not hold the admin-wide permission "%": its all_projects is false (% such grant(s))',
      v_role, v_key, v_count
      USING ERRCODE = 'check_violation',
            DETAIL = format('The admin-wide keys %s show or change data of every project, so only a role with '
                            'access.role.all_projects = true may hold them '
                            '(docs/08 section 3, open question Q115, migration 0022).', v_keys),
            HINT = 'Set all_projects = true before the grant, or remove the grant before setting it to false. Both in '
                   'one transaction: SET CONSTRAINTS access.role_permission_admin_wide_chk, '
                   'access.role_admin_wide_chk DEFERRED.';
  END IF;
END $$;

UPDATE access.role SET all_projects = false WHERE code IN ('project_manager', 'site_user', 'viewer');
UPDATE access.role SET description = 'Assigned projects, read + explorer; receives and resolves data issue reports'
 WHERE code = 'project_manager';
UPDATE access.role SET description = 'Assigned projects, read' WHERE code = 'site_user';
UPDATE access.role SET description = 'Assigned projects, limited read' WHERE code = 'viewer';
DROP INDEX access.role_default_uq;
ALTER TABLE access.role DROP COLUMN is_default;
