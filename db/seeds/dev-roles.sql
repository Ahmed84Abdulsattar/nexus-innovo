-- =====================================================================
-- Demo Entra group -> Nexus role mappings, for APP_ENV=local and APP_ENV=dev ONLY
-- ---------------------------------------------------------------------
-- The roles and permissions themselves are reference data in db/schema.sql (a migration changes them).
-- This file only adds access.group_role rows so a developer can sign in as each role without Admin
-- screens. The group ids are made-up demo GUIDs (obviously fake: 00000000-0000-4000-8000-00000000a00N),
-- NOT real Entra groups. Real groups are mapped by an admin in the Admin screen (R-60).
-- `pnpm db:seed` runs this file only when APP_ENV is local or dev, and the file refuses to run unless the
-- database's own environment marker (nexus.environment, written by db:migrate) says local or dev.
-- No project_access rows here: the sample projects and the demo project access for the project manager
-- and site user groups are in dev-sample-projects.sql; real projects arrive from the source or an admin.
-- Safe to run again.
-- =====================================================================
DO $$
DECLARE
  env text;
BEGIN
  -- The environment marker `pnpm db:migrate` wrote with ALTER DATABASE ... SET nexus.environment (docs/06
  -- section 8). Read from the catalogue, NOT with current_setting(): a session can SET nexus.environment
  -- to anything, but it cannot change what is stored for the database.
  SELECT substr(s, length('nexus.environment=') + 1) INTO env
    FROM pg_db_role_setting r, unnest(r.setconfig) AS s
   WHERE r.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
     AND r.setrole = 0
     AND s LIKE 'nexus.environment=%';
  IF env IS NULL OR env NOT IN ('local', 'dev') THEN
    RAISE EXCEPTION 'db/seeds/dev-roles.sql is for APP_ENV=local or dev only (the database environment marker is %)',
      coalesce(env, 'unset');
  END IF;
END $$;

INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES
  ('00000000-0000-4000-8000-00000000a001', 'admin',           'Demo: Nexus-Admins'),
  ('00000000-0000-4000-8000-00000000a002', 'leadership',      'Demo: Nexus-Leadership'),
  ('00000000-0000-4000-8000-00000000a003', 'project_manager', 'Demo: Nexus-ProjectManagers'),
  ('00000000-0000-4000-8000-00000000a004', 'site_user',       'Demo: Nexus-SiteUsers'),
  ('00000000-0000-4000-8000-00000000a005', 'viewer',          'Demo: Nexus-Viewers')
ON CONFLICT (entra_group_id, role_code) DO NOTHING;
