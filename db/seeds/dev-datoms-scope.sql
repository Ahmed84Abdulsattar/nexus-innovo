-- =====================================================================
-- DATOMS scope for APP_ENV=local and APP_ENV=dev ONLY (ADR 0005)
-- ---------------------------------------------------------------------
-- The DATOMS quota is shared with every other consumer of the organisation, so a non-production
-- Nexus must use a small part of it and poll only a few assets:
--   * budget.max_share          1.0  ->  0.1
--   * poll.subset_external_ids  null ->  the four fixture assets, one per DATOMS category:
--       43644 Fuel Tank, 43514 Solar Inverter, 43512 DG Set, 42426 AC Sub-Meter
--   * DATOMS Customer Events (ADR 0015 section 2): at share 0.1 the events caps are 3 / 30 / 400 calls per
--     5 min / 1 h / 24 h, so the 60 s production poll (1,440 calls a day) does not fit:
--       events.enabled                 true ->  false (off; the events list has no id mode, so the poll subset
--                                                cannot limit it)
--     and, for a developer who turns it on for a live check (about 150 calls a day, 38 % of 400):
--       events.poll_interval_seconds   60   ->  600
--       events.sweep_interval_minutes  60   ->  360
--       events.max_calls_per_tick      3    ->  1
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

UPDATE core.setting SET value = 'false'::jsonb, updated_at = now()
 WHERE key = 'events.enabled' AND value = 'true'::jsonb;

UPDATE core.setting SET value = '600'::jsonb, updated_at = now()
 WHERE key = 'events.poll_interval_seconds' AND value = '60'::jsonb;

UPDATE core.setting SET value = '360'::jsonb, updated_at = now()
 WHERE key = 'events.sweep_interval_minutes' AND value = '60'::jsonb;

UPDATE core.setting SET value = '1'::jsonb, updated_at = now()
 WHERE key = 'events.max_calls_per_tick' AND value = '3'::jsonb;
