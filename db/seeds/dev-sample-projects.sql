-- =====================================================================
-- Ten fictional sample projects, for APP_ENV=local and APP_ENV=dev ONLY (docs/sprints/S2.md D1)
-- ---------------------------------------------------------------------
-- Until DATOMS provides site fields (Q21, Q22) or an admin creates projects (R-63), the portfolio
-- would be empty in local and dev, and the map would show nothing. These rows let the web and the
-- API be built and tested against real tables. They mirror apps/web/src/test/sampleProjects.ts (the
-- MSW mock): the same names, states and UAE locations. The names are not real sites. Production
-- never runs this file: the runner skips it for APP_ENV=prod, and the file refuses any other
-- environment: it checks the database's own marker (public.nexus_environment, written by db:migrate). Production starts empty.
--
-- Own source system 'sample' (disabled, so no connector ever syncs it); one link per project except sample 10. Fixed ids
-- 00000000-0000-4000-8000-00000000e0NN, so project_access rows can name them and a re-run changes
-- nothing. A row an admin later edits is never overwritten (ON CONFLICT DO NOTHING).
--
-- Visibility: since ADR 0024 (migration 0027) every role holds all_projects, so every signed-in user, the
-- demo viewer included, sees all ten. The project_access grants below are kept for when per-project access
-- comes back; today they change nothing:
--   Demo: Nexus-ProjectManagers  (a003)  ->  samples 01, 02, 03, 04
--   Demo: Nexus-SiteUsers        (a004)  ->  samples 02, 05
--   Demo: Nexus-Viewers          (a005)  ->  no grant (sees all ten through all_projects)
-- Sample 10 has no code, type or district on purpose: the UI must show "—" for missing data.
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
    RAISE EXCEPTION 'db/seeds/dev-sample-projects.sql is for APP_ENV=local or dev only (the database environment marker is %)',
      coalesce(env, 'unset');
  END IF;
END $$;

INSERT INTO core.source_system (code, name, enabled)
VALUES ('sample', 'Sample data (local and dev only)', false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO core.district (name, emirate) VALUES
  ('Abu Dhabi City',  'Abu Dhabi'),
  ('Al Ain',          'Abu Dhabi'),
  ('Al Dhafra',       'Abu Dhabi'),
  ('Dubai',           'Dubai'),
  ('Sharjah',         'Sharjah'),
  ('Ajman',           'Ajman'),
  ('Umm Al Quwain',   'Umm Al Quwain'),
  ('Ras Al Khaimah',  'Ras Al Khaimah'),
  ('Fujairah',        'Fujairah')
ON CONFLICT (name, emirate) DO NOTHING;

INSERT INTO core.project (id, name, code, state, state_origin, project_type, district_id,
                          latitude, longitude)
SELECT v.id::uuid, v.name, v.code, v.state, 'admin', v.project_type,
       (SELECT d.id FROM core.district d WHERE d.name = v.district), v.lat, v.lon
FROM (VALUES
  ('00000000-0000-4000-8000-00000000e001', 'Sample project 01', 'SMP-01', 'active',        'residential',    'Abu Dhabi City', 24.45, 54.38),
  ('00000000-0000-4000-8000-00000000e002', 'Sample project 02', 'SMP-02', 'active',        'commercial',     'Dubai',          25.20, 55.27),
  ('00000000-0000-4000-8000-00000000e003', 'Sample project 03', 'SMP-03', 'active',        'infrastructure', 'Sharjah',        25.35, 55.40),
  ('00000000-0000-4000-8000-00000000e004', 'Sample project 04', 'SMP-04', 'central_store', 'industrial',     'Ajman',          25.41, 55.44),
  ('00000000-0000-4000-8000-00000000e005', 'Sample project 05', 'SMP-05', 'finished',      'residential',    'Ras Al Khaimah', 25.79, 55.95),
  ('00000000-0000-4000-8000-00000000e006', 'Sample project 06', 'SMP-06', 'in_bid',        'commercial',     'Fujairah',       25.12, 56.33),
  ('00000000-0000-4000-8000-00000000e007', 'Sample project 07', 'SMP-07', 'active',        'infrastructure', 'Al Ain',         24.21, 55.76),
  ('00000000-0000-4000-8000-00000000e008', 'Sample project 08', 'SMP-08', 'central_store', 'industrial',     'Umm Al Quwain',  25.56, 55.55),
  ('00000000-0000-4000-8000-00000000e009', 'Sample project 09', 'SMP-09', 'finished',      'residential',    'Al Dhafra',      24.11, 52.73),
  ('00000000-0000-4000-8000-00000000e010', 'Sample project 10', NULL,     'unknown',       NULL,             NULL,             23.13, 53.77)
) AS v(id, name, code, state, project_type, district, lat, lon)
ON CONFLICT (id) DO NOTHING;

-- Source links (docs/adr/0012): samples 01 to 09 each have one 'created' link to the 'sample' source.
-- Sample 10 has NO link on purpose: it stands in for an admin-created project that is still awaiting a
-- source (the admin projects screen lists it under "awaiting a source"; the S3-09 tests link it).
INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, source_name)
SELECT p.id, 'sample', 'sample-' || right(p.code, 2), 'created', true, p.name
FROM core.project p
WHERE p.id::text LIKE '00000000-0000-4000-8000-00000000e0%' AND p.code LIKE 'SMP-%'
ON CONFLICT DO NOTHING;

INSERT INTO access.project_access (project_id, entra_group_id) VALUES
  ('00000000-0000-4000-8000-00000000e001', '00000000-0000-4000-8000-00000000a003'),
  ('00000000-0000-4000-8000-00000000e002', '00000000-0000-4000-8000-00000000a003'),
  ('00000000-0000-4000-8000-00000000e003', '00000000-0000-4000-8000-00000000a003'),
  ('00000000-0000-4000-8000-00000000e004', '00000000-0000-4000-8000-00000000a003'),
  ('00000000-0000-4000-8000-00000000e002', '00000000-0000-4000-8000-00000000a004'),
  ('00000000-0000-4000-8000-00000000e005', '00000000-0000-4000-8000-00000000a004')
ON CONFLICT DO NOTHING;
