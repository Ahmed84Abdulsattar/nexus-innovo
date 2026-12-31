# 05 · File structure

Put new code where this file says. If something has no place yet, ask the architect agent. Do not invent a new top-level folder.

```
nexus/
├── CLAUDE.md                         # rules for every agent (short); points to docs/
├── README.md                         # how to run locally
├── package.json                      # root scripts: dev, build, lint, test, typecheck, db:*
├── pnpm-workspace.yaml               # apps/*, packages/*, packages/connectors/*, db (never tools/)
├── turbo.json
├── tsconfig.base.json                # strict TS settings shared by all packages
├── eslint.config.js
├── .prettierrc
├── .editorconfig
├── .nvmrc                            # Node 22
├── .env.example                      # every env var, no real values
├── docker-compose.yml                # local PostgreSQL 16 (+ Azurite / Web PubSub emulator later)
├── GETTING-STARTED.md                # VS Code + Claude Code setup and first steps
├── PROMPTS.md                        # prompts for each step of the build
├── .gitignore
├── .dockerignore                     # keeps secrets, tools, tests, infra and the web app out of image builds (Q295)
├── .gitleaks.toml                    # secret scan rules for the repository (the jobs `secrets` of ci.yml and weekly-scan.yml)
├── .gitleaks-lockfiles.toml          # secret scan rules for every pnpm-lock.yaml, without gitleaks' default config (the jobs `secrets` of ci.yml and weekly-scan.yml; Q790)
├── .husky/                           # git hooks: lint-staged (pre-commit), commitlint (commit-msg)
├── commitlint.config.js              # Conventional Commits
├── renovate.json                     # dependency update rules (Renovate)
├── .claude/
│   ├── settings.json                 # shared Claude Code permissions (allows pnpm checks, blocks .env reads)
│   └── agents/                       # role agents (architect, datoms-integration, …)
├── .github/
│   ├── workflows/
│   │   ├── ci.yml                    # lint, typecheck, test, build, contract tests on every PR; secret scan, `pnpm audit`, actionlint
│   │   ├── e2e.yml                   # the three Playwright suites of apps/web on every PR and push to main (mock, nav, real API in three shards; docs/14)
│   │   ├── perf.yml                  # P2-36a: `pnpm perf:full` (the loading measurement in Chromium), by the PR label perf-full or by hand; reads only, no secret
│   │   ├── model-bench.yml           # P2-60: route B smoke of tools/model-bench on PRs that touch it; the measurement by hand. No secret
│   │   ├── deploy-dev.yml            # build, scan and release to dev (by hand until three releases by hand went well, Q290)
│   │   ├── deploy-prod.yml           # promotes the digests of a dev release; manual approval (ADR 0008)
│   │   ├── build-web.yml             # reusable: web build for one environment, no Azure rights
│   │   ├── release.yml               # reusable: the only job that signs in to Azure (OIDC)
│   │   └── weekly-scan.yml           # every Monday: `pnpm audit`, and a scan of the released images by digest; every day while the repository is public: the secret scan of every branch
│   ├── trivy-secret.yaml             # extra secret rules for the image scan (DATOMS token)
│   ├── pull_request_template.md
│   └── CODEOWNERS                    # apps/web → frontend dev; apps/api, apps/worker, db → backend dev
│
├── docs/
│   ├── 01-product-vision.md … 14-testing-quality.md
│   ├── adr/                          # NNNN-title.md decision records
│   ├── sprints/                      # S0.md, S1.md … (task breakdowns by the architect agent)
│   ├── scope/                        # api-availability.md: what the DATOMS API can supply, per requirement
│   │                                 # and backlog task (Build / Build partly / Do not build / Ask; ADR 0014)
│   ├── runbooks/                     # on-call: DATOMS down, poll lag, DB full, key rotation; runbook.md (operations), handover.md (first day, S9-01),
│   │                                 # release.md (deploy and way back), alerts.md (what each alert means, restore test)
│   │                                 # setup: entra-setup.md, ArcGIS key, Azure deploy (no secret values)
│   ├── guide/                        # user-guide.md: plain-English guide for Innovo staff (S8-06)
│   └── source/                       # client docs, DATOMS PDF, DATOMS parameter list, sprint sheet (read-only inputs)
│                                     # + markdown copies: brief.md, structure.md, datoms-parameters.md, backlog.md
│                                     # (agents read these)
│
├── scripts/                          # repo tools, not app code
│   ├── check-doc-links.mjs           # pnpm docs:links: every relative link and backticked repo path in docs/ exists (P2-DOCS)
│   ├── check-doc-links.allow.json    # paths the docs name on purpose that do not exist, each with its reason
│   ├── check-doc-links.test.mjs      # pnpm docs:links:test (node --test; a step of the ci job): the rules, then the real docs
│   ├── check-api-dist.mjs            # run by the API build: fails if the local sign-in code (apps/api/dist/dev) is in the build (Q50)
│   ├── dev-local.mjs                 # pnpm dev:local: local PostgreSQL check, build, migrate, seed, then api + worker + web
│   ├── gen-backlog.py                # regenerates docs/source/backlog.md from the sprint sheet
│   ├── pg-local.ps1                  # start/stop a portable PostgreSQL 16 on Windows (no Docker, no admin)
│   ├── demo/                         # P2-24: the laptop demo (docs/runbooks/laptop-demo.md). Node scripts, the same in PowerShell and Git Bash
│   │   ├── start.mjs, stop.mjs       # pnpm demo:start | demo:stop: nexus_demo, the API (dev sign-in), the worker (fixtures) and the web app on 3710 / 5710
│   │   ├── check.mjs, reset.mjs      # pnpm demo:check (PASS/FAIL list of the running demo) | demo:reset (drops and remakes nexus_demo only)
│   │   ├── lib.mjs                   # every safety rule: the database name guard, the secret refusals, .env.demo's allow-list, ports, child environments,
│   │   │                             #   the three-way process check (ours, not ours, unknown), the state file's shape, the lock (.demo/lock)
│   │   ├── lib.test.mjs              # pnpm demo:test (node --test, CI): the rules, nothing started
│   │   └── process.test.mjs          # pnpm demo:test: the process control on real processes (CI on Linux, and on Windows in job demo-windows)
│   ├── keys/                         # P2-KEYS-CHECK (Q775, Q810): pnpm keys:check, the read-only check of the keys in .env (docs/04)
│   │   ├── check.mjs                 # the command: node --env-file-if-exists=.env, the typed confirmation, the exit code
│   │   ├── lib.mjs                   # arguments, the redactor, the guarded and counted transport (CALL_CAPS), the report
│   │   ├── autodesk.mjs, datoms.mjs  # through the source packages' own code (their dist/, built by pnpm keys:build first)
│   │   ├── arcgis.mjs, entra.mjs     # one basemap style read; the tenant's discovery document and key set
│   │   └── keys.test.mjs             # pnpm keys:test (node --test, CI job ci): every path on a mocked fetch
│   └── mock-api/                     # P2-34: the phase 2 mock API for the frontend (Stoplight Prism). A developer tool only:
│       │                             # never started by pnpm dev, dev:local, a demo script, an image or a deployment (docs/11)
│       ├── start.mjs                 # pnpm mock:api: serves docs/proposals/phase2/openapi-phase2.yaml on 127.0.0.1:4010
│       ├── smoke.mjs                 # pnpm mock:api:smoke: starts the mock, calls every operation, checks each answer against the file
│       ├── lint.mjs, redocly.yaml    # pnpm mock:api:lint: the Redocly CLI check of the file (CI) and its rules
│       ├── known-issues.json         # problems of the file already reported to the architect: the smoke script expects them
│       ├── .redocly.lint-ignore.yaml # the same for the lint. Remove an entry in the change that fixes the file (docs/11)
│       ├── lib.mjs                   # shared: the port rules, the served copy of the file, starting and stopping Prism
│       └── lib.test.mjs              # pnpm mock:api:test (node --test): the port and environment rules, known-issue matching
│
├── db/
│   ├── package.json                  # workspace package @nexus/db (runtime: urls + createDatabase + types; admin tools; test databases)
│   ├── schema.sql                    # reference schema: the target state, kept in sync with migrations
│   ├── roles.sql                     # database roles and grants (applied by `pnpm db:migrate` after every run, as nexus_migrator)
│   ├── Dockerfile                    # image of the migrate job; docker/migrate-job.mjs is its entry point (forward only)
│   ├── migrations/                   # 0001_init.sql … 0040_building_no_project_point.sql on 2026-12-30 (node-pg-migrate, SQL, up + down)
│   ├── src/                          # @nexus/db source
│   │   ├── index.ts                  # what api and worker import: resolveDatabaseUrl, createDatabase, table types
│   │   ├── types.ts                  # GENERATED by kysely-codegen from the migrated schema (do not edit; `pnpm db:check` fails if stale)
│   │   ├── urls.ts, kysely.ts        # which URL a process uses (+ TLS rule); the typed query builder
│   │   ├── entra-auth.ts             # DATABASE_AUTH: sign-in with a managed identity token (Azure, Q103)
│   │   ├── site-retire.ts            # the miss rule of a site record, shared by the worker and the admin action (D21-06j)
│   │   ├── admin/                    # migrate, role-bootstrap (the server-wide role steps of a migrate run), bootstrap-admin (first admin group), seed, check, codegen, guards (used by scripts and tests only)
│   │   │   ├── server-wide.ts        # refuses SQL that changes the whole server (roles, databases, settings; Q73), before migrate up, db:check and a test database
│   │   │   └── server-wide-allow-list.ts # the statements it accepts, each with its reason (a reviewer approves every new entry)
│   │   └── testing.ts                # @nexus/db/testing: createTestDatabase() for integration tests
│   ├── scripts/                      # entry points of pnpm db:migrate | db:seed | db:check | codegen
│   ├── test/                         # database tests (need TEST_DATABASE_ADMIN_URL; skipped locally without it, an error in CI)
│   ├── bench/                        # screens.ts: the main-screen queries and N-04 targets of the benchmark
│   ├── seeds/
│   │   ├── dev-roles.sql             # roles, permissions, demo group mappings
│   │   ├── dev-sample-projects.sql   # ten fictional sample projects + demo project access (local, dev)
│   │   ├── dev-login-roles.sql       # APP_ENV=local only: passwordless LOGIN users nexus_api_local / nexus_worker_local
│   │   ├── dev-datoms-scope.sql      # local and dev only: poll.subset_external_ids, small budget.max_share (ADR 0005)
│   │   ├── datoms-parameters.sql     # every env: DATOMS parameter list per source type + category → asset type names (ADR 0011)
│   │   └── scale-100-sites.ts        # generates 100 sites / 5,000 assets from fixtures
│   └── README.md
│
├── apps/
│   ├── web/                          # React SPA (frontend developer owns this)
│   │   ├── index.html
│   │   ├── vite.config.ts
│   │   ├── public/                   # static files: staticwebapp.config.json (SPA fallback, headers), auth-redirect.html
│   │   ├── plugins/                  # Vite build plugins: checkDist.ts (checks on the written bundle: no dev sign-in code, sizes),
│   │   │                             #   envGuards.ts (the only VITE_ variables allowed in the bundle)
│   │   ├── scripts/                  # measure-map-load.mjs: the JavaScript downloaded when a page opens vs. when the map opens
│   │   ├── src/
│   │   │   ├── main.tsx
│   │   │   ├── app/
│   │   │   │   ├── App.tsx
│   │   │   │   ├── router.tsx        # all routes (see table below), each behind the permission of navigation.ts
│   │   │   │   ├── navigation.ts     # the nav items and admin screens with their permission keys (one table for nav and routes)
│   │   │   │   ├── RequirePermission.tsx # the route guard: a deep link without the permission is the not-found page
│   │   │   │   ├── providers.tsx     # QueryClient (LiveProvider deferred, ADR 0017)
│   │   │   │   └── layout/           # AppShell, Header, MainNav, UserMenu, NotificationBell, GlobalSearch, PageLayout
│   │   │   │                         # (the bell: two counts, never added: DATOMS events, events.read, ADR 0015;
│   │   │   │                         #  data issue reports, data_issue.read, ADR 0016, DI-07)
│   │   │   ├── auth/                 # useCurrentUser (GET /v1/me), access.ts (the permission keys /v1/me returned),
│   │   │   │                         #   devAuth.ts + DevSignInItems.tsx (local dev sign-in only). The MSAL sign-in (S0-08) is not built yet
│   │   │   ├── api/
│   │   │   │   ├── client.ts         # openapi-fetch instance + auth header + error mapping (errors.ts)
│   │   │   │   ├── schema.d.ts       # GENERATED from apps/api openapi.json (do not edit)
│   │   │   │   └── queries/          # TanStack Query hooks per resource (useProjects, useDeviceCard…); refresh.ts = the 60 s refresh (ADR 0017)
│   │   │   ├── components/
│   │   │   │   ├── ui/               # Button (+ useBusyAction, Spinner), GlassPanel (+ GlassBackdropContext), Card, Tag, Table, Tabs, SidePanel, ConfirmDialog, InfoBox… (Radix + Tailwind)
│   │   │   │   ├── brand/            # InnovoLogo, BrandRings (Innovo brand)
│   │   │   │   ├── icons/            # Material Symbols Outlined (UI-01, gate 2): one SVG file per icon from @material-symbols/svg-400
│   │   │   │   ├── map/              # provider-neutral map wrapper (pages import only from here)
│   │   │   │   │   ├── MapView.tsx           # the wrapper used by pages; lazy-loads the adapter
│   │   │   │   │   ├── types.ts, adapter.ts  # MapMarker, MapMode (2d|satellite|3d); what an adapter receives
│   │   │   │   │   ├── icons.ts              # asset type code → icon key (missing or unknown → generic)
│   │   │   │   │   └── arcgis/               # the ONLY place @arcgis/* is imported: view setup, layers, symbols, camera;
│   │   │   │   │                             #   basemapTint.ts (the Slate tint of the dark 2D basemap, pure)
│   │   │   │   ├── data/             # ReportedValue, Freshness, StatusTag, Missing, ReadMark, ValuesAsOf, unreadCount, ClockIcon; labels.ts (freshness words, one place)
│   │   │   │   ├── feedback/         # LoadingState, EmptyState, ErrorState, RefreshFailed, NotFound, RouteError; the loading family (Skeleton, Loaders, Toast, loadingCue)
│   │   │   │   ├── motion/           # the motion layer (UI-01): motion.ts (keyframes, reduced motion), PageTransition, viewTransitions, LiveText, Crossfade
│   │   │   │   └── model-viewer/     # NOT BUILT. Phase 2, ADR 0025 (planned, frontend package F-3b): <ModelViewer>, the model panel of the
│   │   │   │       │                 #   project page; pages import only from here, never a viewer library
│   │   │   │       └── aps/          # the ONLY place that loads the Autodesk viewer script or uses Autodesk.* (twin of map/arcgis/)
│   │   │   ├── features/             # one folder per screen area: an index.ts with its routes, its pages, components/
│   │   │   │   ├── portfolio/        # top-level map, project list, summary tiles, filters
│   │   │   │   ├── project/          # project page: site map, info boxes, asset side panel
│   │   │   │   ├── equipment/        # equipment detail table, device card
│   │   │   │   ├── energy/           # energy page: components/, table/, charts/ (ECharts, loaded lazily)
│   │   │   │   ├── notifications/    # Notifications list, EventItem, RuleParamsTable, RecentEvents (DATOMS Customer Events, ADR 0015; D21-04c to 04e)
│   │   │   │   ├── data-issues/      # "Report a data issue" dialog and button, My reports, and the recipients' tab (people's notes, not DATOMS events, ADR 0016; DI-05, DI-06)
│   │   │   │   ├── explorer/         # data explorer; chart/ (ECharts, loaded lazily)
│   │   │   │   ├── admin/            # AdminPage (landing), users/ (users, group mappings, project access), projects/ (S3-09),
│   │   │   │   │                     #   integrations/ (integration health), linking/ (linking to-do, DATOMS sites)
│   │   │   │   └── dev/              # components and states pages (dev builds only, S0-06); never in the production bundle
│   │   │   ├── assets/brand/         # Innovo logo SVGs
│   │   │   ├── styles/               # tailwind.css, tokens.css + tokens.ts (colours incl. status/state colours), motion.ts (motion tokens for script)
│   │   │   ├── lib/                  # format-dubai, format-reported, dubai-days, bucket-line, useUrlFilters, return-focus, light-layer (chart glow)
│   │   │   └── test/                 # MSW handlers and sample data (also the mock API of `pnpm --filter @nexus/web dev`)
│   │   ├── test/                     # Vitest component and unit tests (setup.ts), incl. the boundary checks (ArcGIS, ECharts)
│   │   ├── e2e/                      # Playwright specs with mocked APIs (playwright.config.ts); settle.ts (wait for motion before axe)
│   │   ├── e2e-nav/                  # Playwright: navigation by role against the dev sign-in picker, API mocked (playwright.nav.config.ts)
│   │   └── e2e-api/                  # Playwright specs against the real local API (playwright.api.config.ts, docs/14):
│   │                                 # db.ts (the database guard and withDb, the only way specs reach PostgreSQL),
│   │                                 # run-database.ts (creates and drops the run's database), global-teardown.ts
│   │
│   ├── api/                          # NestJS REST API (backend developer owns this)
│   │   ├── src/
│   │   │   ├── main.ts               # Fastify adapter, helmet, CORS, swagger (/docs, not in prod); Nest's logger (no pino; OpenTelemetry to App Insights, Q292)
│   │   │   ├── openapi/              # setup.ts (document + /docs mount), generate.ts (writes openapi.json on build)
│   │   │   ├── app.module.ts         # every module below; loads dev/ only when AUTH_MODE=dev
│   │   │   ├── config/               # env.ts (zod env schema; Key Vault values arrive as env vars), dev-mode-guards.ts
│   │   │   ├── dev/                  # local sign-in (POST /v1/dev/token), AUTH_MODE=dev only; excluded from the build and checked
│   │   │   │                         #   by scripts/check-api-dist.mjs (Q50)
│   │   │   ├── common/
│   │   │   │   ├── auth/             # entra-jwt.guard.ts, access-context.ts (AccessContext), postgres-access-directory.ts (+ cache),
│   │   │   │   │                     # decorators.ts (@RequirePermission, @AnySignedIn, @Public), permission.guard.ts, project-scope.guard.ts,
│   │   │   │   │                     # project-scope.ts (withProjectScope for Kysely queries)
│   │   │   │   ├── db/               # Nest DatabaseModule (DB token: the Kysely provider). The table types are generated into db/src/types.ts (@nexus/db), not here.
│   │   │   │   │                     # project-gate.ts: the first read of a phase 2 module route (project in scope and feature flag on, else 404)
│   │   │   │   ├── http/             # problem+json filter (problem-json.filter.ts), field-error.ts (a 422 that names its field, Q114), ProblemDetails DTO,
│   │   │   │   │                     # configure-app.ts (the /v1 prefix, shared by main, generator and tests),
│   │   │   │   │                     # conditional-get.ts (@ConditionalGet: ETag, 304, private no-cache; P2-09),
│   │   │   │   │                     # compression.ts (Brotli or gzip on answers of 1 kB or more; @NoCompression for a route that answers a secret; P2-COMPRESS),
│   │   │   │   │                     # route-marker.ts (the route config keys of the marker decorators, merged; refuses a kept and a secret answer on one handler; the only user of Nest's @RouteConfig),
│   │   │   │   │                     # shutdown.ts (SIGTERM: finish running requests, then close; Q291)
│   │   │   │   ├── observability/    # request times: one log line a minute (nexus.api.requests, with the p95) and, only when
│   │   │   │   │                     #   APPLICATIONINSIGHTS_CONNECTION_STRING is set, request records to Application Insights (telemetry.ts)
│   │   │   │   ├── audit/            # AuditWriter (the one writer of audit.log, used by auth and modules), typed events, secret redaction; the read endpoint is modules/audit/
│   │   │   │   ├── logging/          # once-per-interval.ts: "at most once per key per hour" for a warn line that many requests would repeat (P2-48a, P2-38)
│   │   │   │   ├── rate-limit/       # the flood guards (per address, per user) and per-user-limit.ts: a route's own limit per user, counted before the permission and scope checks (@PerUserLimit, P2-38)
│   │   │   │   └── text/             # clip-text.ts (P2-03): cut stored text to an answer's bound, never half a surrogate pair
│   │   │   └── modules/              # what each one owns: docs/03 section 3
│   │   │       ├── access/           # GET /v1/me; current-auth.ts (@CurrentAuth: the verified caller, used by the other modules)
│   │   │       ├── admin-access/     # admin users, group-role mappings, project assignment (S2-06), AccessChangedBus
│   │   │       ├── admin-projects/   # /v1/admin/projects, /sources, /assets, /admin/assets, /admin/districts (S3-09, ADR 0012)
│   │   │       ├── admin-link-todos/ # /v1/admin/link-todo: list, confirm a suggestion, dismiss (S3-02, ADR 0012), and /admin/source-sites (D21-06g; retire a site, D21-06j)
│   │   │       ├── admin-integrations/ # /v1/admin/integrations/health, /sources, /runs: integration health per source system (S3-06, P2-50b)
│   │   │       ├── audit/            # GET /v1/admin/audit
│   │   │       ├── config/           # /v1/config: feature flags, ArcGIS settings, enums
│   │   │       ├── health/           # /health/live, /health/ready (database check); outside /v1
│   │   │       ├── projects/         # GET /v1/projects, /projects/summary, /projects/{id}: the portfolio, with the phase 2 live fields
│   │   │       ├── project-summary/  # live project state (S4-03): equipment and energy summaries, project asset list, freshness and location-privacy settings
│   │   │       ├── equipment/        # equipment table of a project (S6-01)
│   │   │       ├── device-card/      # GET /v1/assets/{id}: device card with values, position and observed status timeline (S6-02)
│   │   │       ├── trends/           # S5-03: GET /assets/{id}/trend and HistoryReader (period-scoped rollup reads, shared with explorer/)
│   │   │       ├── explorer/         # any asset/parameter/range + CSV export
│   │   │       ├── events/           # DATOMS Customer Events (ADR 0015, D21-04a/b): GET /v1/events, /events/unread-count, POST /events/read, GET /assets/{id}/events
│   │   │       ├── data-issues/      # "Report a data issue" (ADR 0016): POST /v1/data-issues, GET /v1/data-issues/mine (DI-03);
│   │   │       │                     #   recipients (DI-04, data-issue-recipients.*): GET /v1/data-issues, /unread-count,
│   │   │       │                     #   POST /read, PATCH /{id}; data-issue-paging.ts (cursor, window);
│   │   │       │                     #   data-issue-scope.ts is the one scope rule; never touches the DATOMS events tables
│   │   │       ├── modules/          # phase 2 (P2-03): GET /projects/{id}/modules and /overview; freshness.ts is the one copy of the
│   │   │       │                     #   stale and live rule; module-summaries.ts is the provider interface each feature module fills
│   │   │       ├── spatial/          # buildings, levels, zones: the read side of the site layout (P2-09: GET /v1/projects/{id}/buildings; P2-31: GET /v1/projects/{id}/zones).
│   │   │       │                     #   level-plan.ts is the seam for the 2D plan links (P2-28, P2-50), building-shape.ts reads the stored shape and works out the slices with workOutBuildingShape of packages/shared (schemas/spatial-shape.ts, P2-48a), its warn line is kept to once per building per hour (common/logging/once-per-interval.ts)
│   │   │       ├── bim/              # phase 2: the model registry, read only (P2-09: GET /v1/projects/{id}/models; current-version.ts says which version is current)
│   │   │       │   │                 #   and model access (P2-38: POST …/models/{id}/access; model-access.controller.ts, model-access.service.ts: the 404 and the 503; the per-user limit is the guard of common/rate-limit/per-user-limit.ts).
│   │   │       │   └── autodesk/     # ADR 0025 (built, P2-38): model-host.ts, the ONLY API code that reaches Autodesk, through the connector's sign-in client
│   │   │       │                     #   (`@nexus/connectors-autodesk-forma/sign-in`): the timeout, the 15-minute rule, "not configured". No cache here: the
│   │   │       │                     #   connector's sign-in client keeps the token. viewer-token-choices.ts: the start-up check of AUTODESK_VIEWER_TOKEN_CHOICE.
│   │   │       │                     #   The second bounded outbound call of the API. No address or scope of its own; a lint rule keeps HTTP clients out of the rest of apps/api/src
│   │   │       └── client-timings/   # P2-36a: POST /v1/client-timings (@AnySignedIn), the viewer's timing marks as metric lines
│   │   │                             #   (client-timings.sink.ts); nothing stored, nothing about the caller written
│   │   │       # each module: <name>.module.ts, <name>.controller.ts, <name>.repository.ts (Kysely),
│   │   │       #              <name>.service.ts where there is logic beyond a query; tests are in apps/api/test/
│   │   │       # not built: live/ (the Web PubSub client token, DEFERRED by ADR 0017)
│   │   ├── test/                     # integration and unit tests (a throw-away PostgreSQL 16 through TEST_DATABASE_ADMIN_URL, docs/14); helpers/, fixtures/
│   │   │   └── perf/                 # P2-36a, the loading measurement (docs/14 "Loading performance"): the made-up large site
│   │   │                             #   (site-layout-data.ts, a fixed seed), budgets.ts (06 section 2), report.ts, perf-lib.test.ts
│   │   │                             #   (pure, in `pnpm test`); site-layout.perf-check.ts (`pnpm perf:check`, CI job perf-check) and
│   │   │                             #   site-layout.perf-full.ts (`pnpm perf:full`, Chromium, on demand; .github/workflows/perf.yml). Reports go to out/ (git-ignored)
│   │   ├── openapi.json              # GENERATED by `pnpm build` (committed; CI checks it is current)
│   │   └── Dockerfile                # image for Container Apps (non-root)
│   │
│   └── worker/                       # NestJS standalone: the ONLY process that calls DATOMS
│       ├── Dockerfile                # image for Container Apps (non-root, exactly 1 replica)
│       ├── test/                     # unit and database tests of the jobs
│       ├── test/demo/                # P2-24 (Q750): synthetic-demo-content.ts, the laptop demo's made-up phase 2 content as ONE run of
│       │                             #   runBimSourceSync with the production steps and the test kit's tree and readers; seed-demo.ts, its
│       │                             #   entry point (pnpm demo:start | demo:reset, nexus_demo only). A test folder: never in an image or an app.
│       │                             #   The one import across apps: apps/api/test/p2-24-demo-content-db.test.ts imports synthetic-demo-content.ts
│       │                             #   from here (a test importing a test helper, so the DB test runs the same content the demo loads)
│       │                             #   P2-25-PREP (Q834): real-run-summary.ts and its entry real-run-report.ts, the call count demo:start --real
│       │                             #   prints. Their DB test (test/p2-25-prep-real-demo-db.test.ts) imports the Autodesk test kit's fake HTTP
│       │                             #   from packages/connectors/autodesk-forma/test/fake-autodesk.ts (a test importing a test helper)
│       └── src/
│           ├── main.ts
│           ├── worker.module.ts
│           ├── config/               # env.ts: the zod env schema, checked at start (incl. the five AUTODESK_*, all or none)
│           ├── db/                   # Nest DatabaseModule; tx.ts: shortTx, one short transaction with its own limits
│           ├── common/               # job-runner.ts (P2-04): isolatedJob() for the phase 2 sources: own schedule, no overlap,
│           │                         #   per-call timeout, maximum run time; a hanging job never delays another (docs/07b section 5).
│           │                         #   The DATOMS jobs do not use it.
│           ├── leader/               # pg advisory-lock leader election (dedicated connection, re-checked before each job)
│           ├── scheduler/            # in-process scheduler: no overlap, leader check per run, early-run rule
│           ├── catalogue/            # catalogue: assets and sites. Kysely CatalogueRepository (batched; site records in
│           │                         #   core.source_site, D21-06e), catalogue settings from core.setting
│           ├── linking/              # SiteLinker (S3-02): site identity / exact-name / create under the shared admin advisory lock, asset placement + periods
│           ├── poll/                 # live poll (S3-03): live-poller (tick: scope, due groups, page loop), poll-rules (pure rules),
│           │                         #   poll-settings (core.setting + guards), poll-store (writes, parameter dictionary caches)
│           ├── rollup/               # rollups (S4-01): rollup-runner (one tick: closed windows, asset batches, late buckets, hourly repair, retention floors),
│           │                         #   rollup-store (SQL), rollup-state (progress in integration.cursor), rollup-time (Dubai days)
│           ├── state/                # asset-state sync (S3-03): status and location from the Asset List, on change only
│           ├── events/               # DATOMS Customer Events (ADR 0015, D21-03e/f): events-rules (pure redaction + row),
│           │                         #   event-resolver (privacy lists, asset/site links), events-store (insert-only, fill-once
│           │                         #   links, resolve pass), events-settings, events-state (cursor in integration.cursor),
│           │                         #   events-windows (pure planner), events-runner (one tick: windows, sweep, sync_run)
│           ├── maintenance/          # run-maintenance.ts: partition create and drop through the SECURITY DEFINER functions (S3-08), then ANALYZE of events.event / event_read (step analyze, Q734)
│           ├── budget/               # api-call-store: integration.api_call as the budget's memory, learned page size in integration.cursor
│           ├── observability/        # metrics.ts: metrics as log lines (nexus.sync.warning; nothing sent to Application Insights, Q292)
│           │                         #   and heartbeat.ts: the health signal of the worker, one line a minute with the leader state (nexus.worker.heartbeat)
│           └── jobs/
│               ├── jobs.module.ts          # wires every job; the bim-source-sync job only when the five AUTODESK_* are set
│               ├── worker-connector.ts     # the DATOMS connector of the jobs, built on first use; keeps budget.max_share current (ADR 0005)
│               ├── catalogue-sync.job.ts   # hourly (+ early on unknown ids): site list first, then assets, nameplate; safe retire
│               ├── scoped-connector.ts     # non-prod live runs: the asset and site walks limited to poll.subset_external_ids
│               ├── live-poll.job.ts        # 60 s default, per asset type: BULK endpoint only (ADR 0010) →
│               │                           #   packets, latest values, parameters (events: events-sync)
│               ├── asset-state.job.ts      # 60 s + after each catalogue sync: status and location from the Asset List
│               ├── module-freshness.step.ts # P2-03: after each poll and catalogue sync, ONE statement keeps the equipment and
│               │                           #   energy rows of core.project_module (no DATOMS call)
│               ├── events-sync.job.ts      # 60 s x the events slow-down: Customer Events (ADR 0015), own 403 switch-off
│               ├── datoms-auth-gate.ts     # one 15-minute pause for all DATOMS jobs after a 401, or a 403 of the Asset List / bulk
│               │                           #   (an events 403 stops only events-sync)
│               ├── rollup.job.ts           # SQL once per CLOSED 5-min bucket (+2 poll intervals), then 1h, 1d (ADR 0007)
│               ├── bim-source-sync/        # P2-28: the model source's catalogue job (bim-source-sync.job.ts, the run in
│               │                           #   bim-source-sync.ts, settings, store, the MODEL_SOURCE seam in bim-source-steps.ts)
│               │                           #   and P2-39's levels-plans-step.ts (levels, 2D sheets and views of a version).
│               │                           #   bim-source-sync-steps.factory.ts: the production list of steps; autodesk-model-source.ts:
│               │                           #   the connector from the five AUTODESK_* (Q706). Wired 2026-12-30 (Q706); never run: waits for
│               │                           #   the APS account and its Key Vault entries (DevOps), Q527 open until the first real run
│               ├── bim-model-sync/         # P2-50: steps of bim-source-sync that read only the catalogue: link-track-step.ts
│               │                           #   (link a source project, track its model files), model-sync-step.ts (models,
│               │                           #   versions, core.building, core.level, plan links) and model-rules.ts (the two
│               │                           #   rules that replace an admin, ADR 0026). Wired, never run, as above
│               ├── bim-shape-fill/         # P2-48b: the building's outline and height from the current model version. A step of
│               │                           #   bim-source-sync (bim-shape-fill.step.ts), the pure plan (bim-shape-plan.ts) and the
│               │                           #   store. NOT WIRED: no shape reader exists until the spike (Q678, Q681); the factory adds it after model-sync only with one
│               ├── bim-zone-sync/          # P2-51: the model's rooms and areas become core.zone rows. A step of bim-source-sync
│               │                           #   (bim-zone-sync.step.ts), the pure plan (bim-zone-plan.ts) and the store. NOT WIRED: no
│               │                           #   room reader exists (Q506); the factory adds it only with one
│               └── maintenance.job.ts      # daily: create future partitions (and the back months of events.event /
│                                           #   event_read for the events backfill), drop old ones (archive deferred, ADR 0008), ANALYZE the events parents (Q734)
│               # history-backfill: ON HOLD until a DATOMS history feed is decided by ADR (ADR 0010)
│               # not built: a Web PubSub publisher (DEFERRED by ADR 0017)
│
├── packages/
│   ├── shared/                       # used by web, api, worker
│   │   └── src/                      # no types/ folder: the types are inferred from the zod schemas
│   │       ├── schemas/              # zod schemas (DTOs) shared by API and web, one file per area (projects, equipment,
│   │       │   │                     #   device-card, history, explorer, events, data-issues, me, admin-*, client-timings …)
│   │       │   ├── modules.ts        # phase 2: module keys, live fields, modules list, overview
│   │       │   ├── spatial.ts        # phase 2: buildings, levels, zones (zone boundary shape rules)
│   │       │   ├── zone-boundary.ts  # P2-51: cleanZoneBoundary, the check of a zone outline before the worker stores it
│   │       │   ├── bim.ts            # phase 2: model registry, model access, floor plans, source catalogue
│   │       │   ├── daily-facts.ts    # phase 2: trips and manpower (counts only, dimension allow-lists)
│   │       │   ├── materials.ts      # phase 2: materials table, import, column map, status tones
│   │       │   ├── media.ts          # phase 2: cameras, stream tickets, the internal gateway routes
│   │       │   ├── phase2-common.ts  # internal helpers of the six phase 2 files (orNull, lowerUuid, webUrl …)
│   │       │   ├── problem-codes.ts  # PROBLEM_CODES (phase 1 and PHASE2_PROBLEM_CODES)
│   │       │   └── audit.ts          # AUDIT_ACTIONS (phase 1 and PHASE2_AUDIT_ACTIONS), audit list DTOs
│   │       ├── sync-run.ts           # integration.sync_run.details: SyncRunDetails (zod union per job), sync warnings
│   │       ├── events-settings.ts    # events.* settings (ADR 0015): parseEventsSettings, ranges, safe fallbacks
│   │       ├── event-redaction.ts    # redactEventPositions: position rule_params and messages of events (ADR 0015 §7)
│   │       ├── permissions.ts        # permission keys (single source of truth)
│   │       ├── settings.ts           # which core.setting keys an admin screen or endpoint may write (Q53)
│   │       ├── linking-settings.ts   # the linking.* settings (ADR 0012 section 4.1)
│   │       ├── location-keys.ts      # location privacy (Q55, Q71): which keys carry a position, whose may be shown
│   │       ├── redact.ts             # redaction of secrets in free text (error messages)
│   │       ├── safe-text.ts          # control-character checks
│   │       ├── secret-env.ts         # P2-SEC (Q795): a config whose secrets never print when logged
│   │       ├── problem.ts            # the problem+json body and its field errors (docs/10)
│   │       ├── paging.ts             # cursor paging, default 50, maximum 500 (docs/10)
│   │       ├── health.ts             # GET /health/live and /health/ready
│   │       ├── log-level.ts          # LOG_LEVEL of the api and the worker (docs/04)
│   │       └── index.ts
│   ├── datoms-client/                # ALL DATOMS knowledge lives here
│   │   ├── src/
│   │   │   ├── api.ts                # DatomsApi, what the product uses: budget, retries, the page walks (422 halving,
│   │   │   │                         #   the learned page size), the events and sites walks, DatomsApiError, BudgetSkippedError
│   │   │   ├── client.ts             # DatomsClient: single requests, no retry, no budget; the per-asset latest call = CLI only
│   │   │   ├── http.ts               # DatomsHttp: fetch, response size cap, rate-limit headers, token redaction
│   │   │   ├── retry.ts              # withRetry, backoff, Retry-After
│   │   │   ├── budget.ts             # rate + credit budget tracker × budget.max_share (07 section 4, ADR 0005)
│   │   │   ├── config.ts             # DatomsConfig: base URL allow-list, org id, the token (never printed), assertLive
│   │   │   ├── mapping.ts            # THE ONLY place DATOMS field names live: DATOMS JSON → Source* types
│   │   │   │                         #   (assets, bulk rows, events, sites, positions and their redaction)
│   │   │   ├── fixtures.ts           # DATOMS_LIVE=false: a fetch that answers from fixtures/ (no network, no token)
│   │   │   ├── safe-text.ts          # this package's own error-text sanitiser (L2)
│   │   │   └── index.ts
│   │   ├── fixtures/                 # recorded real responses (tokens/headers removed), incl. the DATOMS sample bulk response (Q21)
│   │   ├── scripts/                  # live.ts: the live CLI (`pnpm --filter @nexus/datoms-client live -- …`: list, latest
│   │   │                             #   (data/latest: CLI only), bulk, fleet-watch, events, sites; DATOMS_LIVE=true only);
│   │   │                             #   guards.ts (its input checks), fleet-analysis.ts (the fleet-watch report),
│   │   │                             #   record.ts (fixture recorder), redact-fixtures.ts (`fixtures:redact`)
│   │   └── test/
│   ├── connectors/
│   │   ├── core/                     # the connector interfaces + Source* types (docs/07b)
│   │   │   ├── src/
│   │   │   │   ├── connector.ts              # SourceConnector (assets and packets; DATOMS). Not changed by phase 2.
│   │   │   │   ├── daily-fact-connector.ts   # DailyFactConnector: counts per day with dimensions (trips, manpower).
│   │   │   │   │                             #   COUNTS ONLY: no field can hold a person or a plate (ADR 0020)
│   │   │   │   ├── camera-connector.ts       # CameraConnector: the camera list; streamRef = recorder + channel, no address
│   │   │   │   ├── model-source-connector.ts # ModelSourceConnector: projects, folders, versions, download. Read-only (ADR 0018)
│   │   │   │   ├── model-zone-reader.ts      # ModelZoneReader: the rooms and areas of one model version (P2-51). No source has one yet
│   │   │   │   ├── model-shape-reader.ts     # ModelShapeReader: the outline and heights of one model version (P2-48b). None is real yet (Q681)
│   │   │   │   ├── connector-health.ts       # ConnectorHealth, ConnectorCallOptions (shared by the interfaces above)
│   │   │   │   ├── request-budget.ts         # RequestBudget: per endpoint class, per-minute rate, daily limit, 429 Retry-After
│   │   │   │   ├── safe-error.ts             # THE sanitiser for error text that is logged or stored (L2)
│   │   │   │   ├── types.ts                  # the source-neutral Source* shapes every connector produces
│   │   │   │   ├── catalogue/                # the catalogue sync, source-neutral: sync.ts (the asset walk and retire rules),
│   │   │   │   │                             #   linking.ts (site linking, ADR 0012 section 4.1, one pure function), types.ts
│   │   │   │   │                             #   (settings and repository ports), memory-repository.ts (in-memory, for tests)
│   │   │   │   └── index.ts
│   │   │   ├── testing/              # THE TEST-ONLY KIT, entry `@nexus/connectors-core/testing` (TypeScript source, not built,
│   │   │   │   │                     #   not shipped). Lint forbids it in every src and script folder. Everything in it is made up.
│   │   │   │   ├── contract/         # describe…ConnectorContract(): the same checks for any connector, incl. the dims allow-list
│   │   │   │   ├── synthetic-*.ts    # scripted connectors and readers, one per interface (no network)
│   │   │   │   └── fixtures/         # synthetic answers: trips, manpower, cameras, Autodesk-shaped model source
│   │   │   └── test/                 # incl. daily-fact-page.guard.test.ts (the type-level guard) and contract-synthetic.test.ts
│   │   ├── datoms/                   # DatomsConnector implements SourceConnector using datoms-client; createDatomsConnector (live or fixtures)
│   │   └── autodesk-forma/           # phase 2 (P2-29, docs/07b section 8): ALL Autodesk knowledge lives here. Read-only: every
│   │       │                         #   request is a GET except the token exchange; no call can start a conversion.
│   │       ├── src/
│   │       │   ├── endpoints.ts      # every Autodesk address, header name, scope and limit, each with its Autodesk page
│   │       │   ├── sign-in.ts        # AutodeskSignInClient: Secure Service Account, signed assertion, tokens in memory.
│   │       │   │                     #   Also the entry `@nexus/connectors-autodesk-forma/sign-in`, which
│   │       │   │                     #   apps/api/src/modules/bim/autodesk/ imports (ADR 0025, P2-38)
│   │       │   ├── http.ts           # the one GET transport: request budget, region header, 429 Retry-After, retries,
│   │       │   │                     #   no redirects, signed addresses only on Autodesk's storage hosts
│   │       │   ├── body.ts           # reads a body up to a cap
│   │       │   ├── zip.ts            # a small, strict, read-only zip reader (node:zlib): one named entry of the .svf pack
│   │       │   ├── mapping.ts        # Autodesk's answers -> Source* types, the manifest, AECModelData, the .svf metadata.
│   │       │   │                     #   Drops every person field
│   │       │   ├── connector.ts      # AutodeskFormaConnector implements ModelSourceConnector; readManifest, readLevelData,
│   │       │   │                     #   readGeoreference, readOutline, readRooms
│   │       │   ├── factory.ts        # createAutodeskFormaConnector(env): start-up fails when no service account is configured
│   │       │   ├── shape-reader.ts   # P2-48c: the real ModelShapeReader over the connector (WGS 84 and metres out, Q679)
│   │       │   ├── shape-transform.ts # P2-48c: THE one place of every unconfirmed assumption of the shape reader (Q681, Q761);
│   │       │   │                     #   pure. Used only when AUTODESK_SHAPE_READER_ENABLED=true (Q764)
│   │       │   ├── errors.ts         # fixed messages and codes, never Autodesk's text
│   │       │   └── index.ts
│   │       └── test/                 # contract tests on synthetic fixtures (no network), no-write.test.ts (the read-only guard)
│   ├── config/                       # shared eslint/tsconfig/vitest presets; eslint/boundaries.js holds the import bans
│   │                                 #   (ArcGIS, datoms-client, connectors, and the connector test kit outside tests;
│   │                                 #   the connector bans also cover import() and require())
│   └── testing/                      # fake-connector.ts only: a scripted SourceConnector for worker tests (no fixture loaders, no generators)
│
├── infra/                            # Bicep (deploy: docs/runbooks/azure-environment.md)
│   ├── main.bicep                    # one environment in one resource group; same file for dev and prod
│   ├── roles.bicep                   # custom role Nexus Secret Writer (subscription scope, once per tenant)
│   ├── bicepconfig.json              # linter levels (CI job `bicep` builds and lints, never deploys)
│   ├── scripts/                      # deploy-with-placeholders.sh (Cloud Shell), db-entra-principals.sh (ops
│   │                                 # container: database roles of the identities), app-logins.sh (way back),
│   │                                 # release.mjs (the release order), release-checks.mjs
│   │                                 # (checks around a release), fill-web-config.mjs (addresses in the web
│   │                                 # headers), audit-accepted.mjs (CI job `audit`: an accepted advisory is
│   │                                 # reached only by its accepted path), *.test.mjs (CI job `bicep`)
│   ├── modules/                      # network (VNet, NSGs, NAT gateway, private DNS), privateEndpoint,
│   │                                 # appInsights (+ Log Analytics), identities (api, worker, migrate,
│   │                                 # ops), keyVault, keyVaultGeneratedSecrets, keyVaultPlaceholders,
│   │                                 # keyVaultSecretReaders (per-secret read/write), acr, postgres,
│   │                                 # webPubSub, storage, staticWebApp, containerAppsEnvironment,
│   │                                 # containerApps (api, worker), migrateJob, alerts, shared (helpers);
│   │                                 # later: frontDoor (only after Q20)
│   └── env/                          # dev.bicepparam, prod.bicepparam (two cloud environments, ADR 0008)
│
├── tests/
│   ├── load/                         # k6 scripts: api-1000-users.js, worker-5000-assets
│   └── contract/                     # DATOMS contract checks (run against live API in CI on schedule)
│
└── tools/                            # developer tools. Each is a project of its own, OUTSIDE the pnpm workspace, with its own lockfile.
    │                                 # NEVER deployed, in no image, and nothing in apps/, packages/ or db/ may depend on one
    └── model-bench/                  # P2-60, @nexus/model-bench: the model route bake-off (docs/proposals/phase2/model-route-bakeoff.md).
        │                             # Shows one building through the Autodesk viewer (route A) and through That Open Fragments
        │                             # (route B) and measures both the same way. Port 8790. models/ and out/ are git-ignored
        ├── src/lib/                  # samples.ts (public samples and their licences), ifc-index.ts (the floor list), convert.ts (IFC to
        │                             # Fragments), aps.ts (route A's one-time step: THE ONLY CODE WITH AN AUTODESK WRITE SCOPE, ADR 0025
        │                             # decision 2, and the RVT to IFC spike), cert.ts (the HTTPS certificate, made at start, never written),
        │                             # server.ts, proxy.ts (the link of every run, and its byte count per host), pixels.ts (the times read
        │                             # from the screen), runner.ts, stats.ts, report.ts
        ├── src/cli/                  # models:fetch, convert, aps:prepare, serve, bench, smoke (one file each)
        ├── web/                      # the bench page: main.ts (shared controls), cut.ts (the floor cut rule of both routes),
        │                             # route-a.ts (Autodesk viewer 7, the only file that uses Autodesk.*), route-b.ts (That Open Components)
        └── test/                     # unit tests; fake-aps.ts (a fake Autodesk); dev-only.test.ts (nothing deployed depends on the bench)
```

## Frontend routes
| Route | Screen | Requirement |
|---|---|---|
| `/` | Portfolio map | R-10–R-13 |
| `/projects/:projectId` | Project page (site map + info boxes) | R-20–R-27 |
| `/assets/:assetId` | Asset/device card (the project page also shows an asset in a side panel) | R-23, R-33 |
| `/projects/:projectId/equipment` | Equipment detail | R-30 |
| `/projects/:projectId/energy` | Energy detail | R-31, R-32 |
| `/notifications` | Notifications: DATOMS Customer Events as reported, behind `events.read` (ADR 0015, D21-04c/04d) | R-40, R-41 |
| `/notifications/data-issues` | Data issue reports: the second tab of Notifications, the reports a recipient gets, behind `data_issue.read` (ADR 0016, DI-06) | S8-04 |
| `/data-issues/mine` | My reports: the data issue reports the user sent, behind `data_issue.report` (ADR 0016, DI-05); no nav item | S8-04 |
| `/explorer` | Data explorer | R-50 |
| `/admin` | Landing page: the admin screens this person may open | R-60–R-63 |
| `/admin/users` · `/admin/integrations` · `/admin/linking` | Admin: users and roles (with the group mappings and project access tabs), integration health, linking to-do and DATOMS sites | R-60–R-62 |
| `/admin/projects` · `/admin/projects/new` · `/admin/projects/:projectId` | Admin projects: the list, a new project, one project (fields, DATOMS sites, equipment, retire and restore), behind `admin.projects.manage` (S3-09) | R-63 |
| `/dev/components` · `/dev/states` | Components and states pages, dev builds only (S0-06) | — |
| reserved: `/projects/:id/manpower`, `/materials`, `/gallery`, `/bim` | Future | 13-roadmap |

## Naming
- Files `kebab-case.ts`; React components `PascalCase.tsx`; hooks `useThing.ts`.
- DB: `snake_case`, plural table names are **not** used (singular: `asset`, `project`).
- API paths: `/v1/<plural-resource>`; JSON fields `camelCase`.
- Permission keys: `area.action` (e.g. `project.read`, `admin.users.manage`).
- Branches: `S2-03-portfolio-map`; PR title starts with the backlog ID.

## Ownership
| Path | Owner | Agent |
|---|---|---|
| `apps/web/**` | Frontend developer | frontend |
| `apps/api/**` | Backend developer | backend-api |
| `apps/worker/**`, `packages/datoms-client/**`, `packages/connectors/**` | Backend developer | datoms-integration |
| `db/**` | Backend developer | database |
| `infra/**`, `.github/**` | Backend developer (until DevOps hire) | devops |
| `packages/shared/**` | Both (PR needs both reviews) | any, with architect review |
| `tools/**` | Backend developer (developer tools, never deployed) | general agent, with devops review |
| `docs/**` | Both | architect |
