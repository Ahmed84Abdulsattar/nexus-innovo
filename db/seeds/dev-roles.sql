-- =====================================================================
-- Demo Entra group -> Nexus role mappings, for APP_ENV=local and APP_ENV=dev ONLY (the demo admin group: local ONLY)
-- ---------------------------------------------------------------------
-- The roles and permissions themselves are reference data in db/schema.sql (a migration changes them).
-- This file only adds access.group_role rows so a developer can sign in as each role without Admin
-- screens. The group ids are made-up demo GUIDs (obviously fake: 00000000-0000-4000-8000-00000000a00N),
-- NOT real Entra groups. Real groups are mapped by an admin in the Admin screen (R-60).
-- `pnpm db:seed` runs this file only when APP_ENV is local or dev, and the file refuses to run unless the
-- database's own environment marker (public.nexus_environment, written by db:migrate) says local or dev.
-- The demo ADMIN group is added only where the marker says local (review OPS-1222 M1). On dev the first admin
-- group is the real Entra group, mapped once by the migrate job (NEXUS_BOOTSTRAP_ADMIN_GROUP_ID, Q340,
-- db/src/admin/bootstrap-admin.ts). A demo admin row there would be a second admin mapping in the read-back, or,
-- seeded first, would make the job ignore the real group. "Admin" is not a role name here: it is every role that
-- holds admin.users.manage, the same rule as the job and the read-back query of the runbook.
-- No project_access rows here: the sample projects and the demo project access for the project manager
-- and site user groups are in dev-sample-projects.sql; real projects arrive from the source or an admin.
-- Safe to run again.
-- =====================================================================
DO $$
DECLARE
  env text;
BEGIN
  -- The environment marker `pnpm db:migrate` wrote to public.nexus_environment (docs/06 section 8): a table
  -- row only nexus_migrator can change, not a session setting. It travels with a dump or restore, so a copy
  -- of prod stays prod. No table or no row reads as unset, which is refused.
  -- Only a table owned by nexus_migrator counts; anything else reads as unset (fails closed).
  IF to_regclass('public.nexus_environment') IS NOT NULL
     AND coalesce((SELECT relowner = to_regrole('nexus_migrator') FROM pg_class WHERE oid = to_regclass('public.nexus_environment')), false) THEN
    EXECUTE 'SELECT environment FROM public.nexus_environment' INTO env;
  END IF;
  IF env IS NULL OR env NOT IN ('local', 'dev') THEN
    RAISE EXCEPTION 'db/seeds/dev-roles.sql is for APP_ENV=local or dev only (the database environment marker is %)',
      coalesce(env, 'unset');
  END IF;
END $$;

INSERT INTO access.group_role (entra_group_id, role_code, group_name)
SELECT demo.entra_group_id::uuid, demo.role_code, demo.group_name
FROM (VALUES
  ('00000000-0000-4000-8000-00000000a001', 'admin',           'Demo: Nexus-Admins'),
  ('00000000-0000-4000-8000-00000000a002', 'leadership',      'Demo: Nexus-Leadership'),
  ('00000000-0000-4000-8000-00000000a003', 'project_manager', 'Demo: Nexus-ProjectManagers'),
  ('00000000-0000-4000-8000-00000000a004', 'site_user',       'Demo: Nexus-SiteUsers'),
  ('00000000-0000-4000-8000-00000000a005', 'viewer',          'Demo: Nexus-Viewers')
) AS demo(entra_group_id, role_code, group_name)
-- A role that may manage users gets its demo group only in a database marked local (the block above has
-- already refused everything but local and dev, and a table nexus_migrator does not own).
WHERE (SELECT environment FROM public.nexus_environment) = 'local'
   OR NOT EXISTS (SELECT 1 FROM access.role_permission rp
                  WHERE rp.role_code = demo.role_code AND rp.permission_key = 'admin.users.manage')
ON CONFLICT (entra_group_id, role_code) DO NOTHING;
