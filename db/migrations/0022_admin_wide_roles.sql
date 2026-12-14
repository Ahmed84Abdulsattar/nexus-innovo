-- admin_wide_roles (Q115 answered by Ahmed on 2026-12-14: "(a) + (c), a database rule plus the S7-04 test").
--
-- The rule: an ADMIN-WIDE permission key may be held only by a role with access.role.all_projects = true.
--
--   Admin-wide keys (docs/08 section 3, docs/10; Q115 security review M1 and L4):
--     admin.integrations  /admin/integrations/health and /runs return sync_run.details unchanged, including
--                         details.linking.links (site and project ids of every project); /admin/link-todo* lists
--                         sites of every project; the Web PubSub `admins` group is gated on it too (docs/08 section 4);
--     admin.settings      /admin/settings and /admin/feature-flags change behaviour for every project;
--     admin.users.manage  /admin/users*, /admin/group-roles*, /admin/project-access*: every project's grants, and
--                         it can grant any project (there is no separate project-access permission);
--     audit.read          /admin/audit: audit.log has no project column, so every project's audit rows.
--   These routes are not project-scoped: they assume that whoever may call them already sees every project. Today
--   only admin holds the four keys, and admin has all_projects. admin.projects.manage is NOT in the list: its routes
--   are scoped, and its global ones (POST /admin/projects, POST .../sources) check all projects in the handler.
--   The same list is ADMIN_WIDE_PERMISSION_KEYS in packages/shared (a test compares them); the API drops these keys
--   from the access context of a user without all projects, as a runtime backstop (docs/08 section 3).
--
--   * access.admin_wide_permission_keys(): the list, in one place (STABLE SQL). A new admin-wide key, or a rename
--     of one, is a migration that replaces this function and then calls access.assert_admin_wide_roles().
--   * access.assert_admin_wide_roles(): raises check_violation (23514) when any role with all_projects = false
--     holds a listed key, naming Q115, the first such role and key (by code, "C" order) and how many grants break the
--     rule. Called at the end of this up (the seed passes: only admin holds the keys) and by the guard.
--   * access.admin_wide_role_guard(): the trigger function (not SECURITY DEFINER, pinned search_path).
--       - It first refuses (55000) any write at an isolation level other than READ COMMITTED (review L1): under
--         REPEATABLE READ or SERIALIZABLE the check reads the transaction's old snapshot, and FOR SHARE on a row
--         that another transaction updated does not raise 40001 here, so a grant and a concurrent
--         "all_projects = false" could both commit (write skew). Change access reference data at READ COMMITTED.
--       - On access.permission it refuses a rename AWAY from a listed key (the rule would silently stop covering a
--         key the code still names).
--       - On access.role_permission with a listed key it takes FOR SHARE on the role row, so a concurrent
--         "all_projects = false" on that role waits for this transaction and then sees its row (and the other
--         way round: a grant waits for an uncommitted all_projects change, then sees it).
--       - Then it runs the whole-table check above (reference data: 5 roles, under 100 rows).
--   * Three constraint triggers, FOR EACH ROW, DEFERRABLE INITIALLY IMMEDIATE, ENABLE ALWAYS (review L2: they fire
--     in session_replication_role = replica too, where the foreign keys do not):
--       access.role_permission_admin_wide_chk  AFTER INSERT OR UPDATE ON access.role_permission
--       access.role_admin_wide_chk             AFTER INSERT OR UPDATE ON access.role (all_projects, code changes,
--                                              and a role inserted after its grants when the foreign keys are off)
--       access.permission_admin_wide_chk       AFTER UPDATE ON access.permission (key renames)
--     A DELETE (or a cascade) can only remove a grant, so it cannot break the rule.
--     IMMEDIATE by default, checked at the end of each statement: an INITIALLY DEFERRED constraint trigger leaves a
--     pending trigger event, and db:migrate runs every migration in ONE transaction, so a later migration's
--     ALTER TABLE on the same table would fail with 55006 "cannot ALTER TABLE ... because it has pending trigger
--     events" (tried on PostgreSQL 16). The natural order passes immediately (set all_projects = true, then grant;
--     revoke, then set all_projects = false). A migration that needs the other order runs
--       SET CONSTRAINTS access.role_permission_admin_wide_chk, access.role_admin_wide_chk DEFERRED;
--     and the check runs at commit.
--   * Grants: none. nexus_api and nexus_worker have no INSERT, UPDATE, DELETE or TRUNCATE on access.role,
--     access.permission or access.role_permission (db/roles.sql; reference data changed only by migrations), and
--     no EXECUTE on the three functions (roles.sql revokes EXECUTE on every function from PUBLIC). The triggers
--     run for every writer, the owner and a superuser included, and in replica mode. Only the table owner or a
--     superuser can disable them (ALTER TABLE ... DISABLE TRIGGER); the API's runtime backstop covers that case.
--
-- Down: drops the three triggers and the three functions. No data is touched, so the down is not guarded.
-- SET LOCAL lock_timeout: CREATE TRIGGER takes a SHARE ROW EXCLUSIVE lock on the three access tables; fail the run
-- after 5 s rather than queue the API's access-cache reads behind it.

-- Up Migration
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION access.admin_wide_permission_keys() RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$ SELECT ARRAY['admin.integrations', 'admin.settings', 'admin.users.manage', 'audit.read']::text[] $$;

CREATE FUNCTION access.assert_admin_wide_roles() RETURNS void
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

CREATE FUNCTION access.admin_wide_role_guard() RETURNS trigger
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

CREATE CONSTRAINT TRIGGER role_permission_admin_wide_chk
  AFTER INSERT OR UPDATE ON access.role_permission
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION access.admin_wide_role_guard();
CREATE CONSTRAINT TRIGGER role_admin_wide_chk
  AFTER INSERT OR UPDATE ON access.role
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION access.admin_wide_role_guard();
CREATE CONSTRAINT TRIGGER permission_admin_wide_chk
  AFTER UPDATE ON access.permission
  DEFERRABLE INITIALLY IMMEDIATE
  FOR EACH ROW EXECUTE FUNCTION access.admin_wide_role_guard();
ALTER TABLE access.role_permission ENABLE ALWAYS TRIGGER role_permission_admin_wide_chk;
ALTER TABLE access.role ENABLE ALWAYS TRIGGER role_admin_wide_chk;
ALTER TABLE access.permission ENABLE ALWAYS TRIGGER permission_admin_wide_chk;

-- The data of every existing database must already follow the rule (the seed does: only admin holds the keys).
SELECT access.assert_admin_wide_roles();

-- Down Migration
DROP TRIGGER permission_admin_wide_chk ON access.permission;
DROP TRIGGER role_admin_wide_chk ON access.role;
DROP TRIGGER role_permission_admin_wide_chk ON access.role_permission;
DROP FUNCTION access.admin_wide_role_guard();
DROP FUNCTION access.assert_admin_wide_roles();
DROP FUNCTION access.admin_wide_permission_keys();
