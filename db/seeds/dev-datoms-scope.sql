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
-- database's own environment marker (public.nexus_environment, set by db:migrate) says local or dev.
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
    RAISE EXCEPTION 'db/seeds/dev-datoms-scope.sql is for APP_ENV=local or dev only (the database environment marker is %)',
      coalesce(env, 'unset');
  END IF;
END $$;

UPDATE core.setting SET value = '0.1'::jsonb, updated_at = now()
 WHERE key = 'budget.max_share' AND value = '1.0'::jsonb;

UPDATE core.setting SET value = '["43644","43514","43512","42426"]'::jsonb, updated_at = now()
 WHERE key = 'poll.subset_external_ids' AND value = 'null'::jsonb;
