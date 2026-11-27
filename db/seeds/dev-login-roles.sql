-- =====================================================================
-- Local-only LOGIN users for the app roles in db/roles.sql
-- ---------------------------------------------------------------------
-- APP_ENV=local ONLY. `pnpm db:seed` runs this file only when APP_ENV=local, and the file also refuses
-- to run anywhere else: the database's own marker (nexus.environment, written by db:migrate) must be exactly
-- 'local' (an unset marker is refused too), or it raises before a role is touched. In dev and prod the apps sign in with Entra
-- (managed identity) principals mapped to these roles (docs/06 section 9); there are no such users there.
-- The runner also refuses a remote database host (localhost, loopback and unix sockets only).
--
-- Creates (or re-asserts):
--   nexus_api_local     LOGIN, member of nexus_api     -> the api's DATABASE_URL locally (docs/04)
--   nexus_worker_local  LOGIN, member of nexus_worker  -> the worker's DATABASE_URL locally
-- No password: local Postgres trusts loopback connections only (docker-compose.yml, scripts/pg-local.ps1).
-- Each user has exactly its role's grants and nothing else, so a missing grant fails locally the same
-- way it would in Azure, instead of being hidden by a superuser connection.
--
-- Run after db/roles.sql (the roles must exist), as a role that can create roles (locally the
-- superuser `nexus`). Safe to run again.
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
  IF env IS DISTINCT FROM 'local' THEN
    RAISE EXCEPTION 'db/seeds/dev-login-roles.sql is for APP_ENV=local only (the database environment marker is %)',
      coalesce(env, 'unset');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker') THEN
    RAISE EXCEPTION 'nexus_api / nexus_worker not found: run db/roles.sql first';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_api_local')    THEN CREATE ROLE nexus_api_local; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_worker_local') THEN CREATE ROLE nexus_worker_local; END IF;

  -- Re-asserted on every run, in case someone changed them by hand.
  ALTER ROLE nexus_api_local    LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;
  ALTER ROLE nexus_worker_local LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;
  GRANT nexus_api    TO nexus_api_local;
  GRANT nexus_worker TO nexus_worker_local;
END $$;
