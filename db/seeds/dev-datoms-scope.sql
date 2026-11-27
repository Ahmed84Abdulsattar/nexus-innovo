-- =====================================================================
-- DATOMS scope for APP_ENV=local and APP_ENV=dev ONLY (ADR 0005)
-- ---------------------------------------------------------------------
-- The DATOMS quota is shared with every other consumer of the organisation, so a non-production
-- Nexus must use a small part of it and poll only a few assets:
--   * budget.max_share          1.0  ->  0.1
--   * poll.subset_external_ids  null ->  the four fixture assets, one per DATOMS category:
--       43644 Fuel Tank, 43514 Solar Inverter, 43512 DG Set, 42426 AC Sub-Meter
-- Each value is changed only while it still holds its production default, so an admin's later change
-- is never overwritten by a repeated seed. Production never runs this file: the file refuses unless the
-- database's own environment marker (nexus.environment, set by db:migrate) says local or dev.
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
    RAISE EXCEPTION 'db/seeds/dev-datoms-scope.sql is for APP_ENV=local or dev only (the database environment marker is %)',
      coalesce(env, 'unset');
  END IF;
END $$;

UPDATE core.setting SET value = '0.1'::jsonb, updated_at = now()
 WHERE key = 'budget.max_share' AND value = '1.0'::jsonb;

UPDATE core.setting SET value = '["43644","43514","43512","42426"]'::jsonb, updated_at = now()
 WHERE key = 'poll.subset_external_ids' AND value = 'null'::jsonb;
