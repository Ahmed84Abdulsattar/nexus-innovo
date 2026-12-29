# 14 · Testing and quality

## Definition of done (every task / PR)
1. The acceptance check from the backlog row or requirement is met and shown in the PR (screenshot, test or query output).
2. `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass.
3. New code has tests (see the pyramid below). Coverage of changed lines is ≥ 80% for backend logic.
4. A security-sensitive change (auth, access, secrets, infra, DATOMS credentials) was reviewed by the **security-reviewer** agent and a human.
5. Docs are updated if behaviour, API, schema or structure changed (`docs/`, `db/schema.sql`, OpenAPI).
6. There is no `TODO` without a backlog ID.

## Tooling decisions
- **Node version.** CI runs Node 22 LTS (from `.nvmrc`); that result is the one that counts. Developers may run a newer Node locally (e.g. 24); `engines` is `>=22`. If something passes locally but fails in CI, CI wins.
- **Commit messages.** commitlint uses `@commitlint/config-conventional` with the `subject-case` rule turned off, because subjects start with a backlog ID (e.g. `feat: S2-03 portfolio map`). All other Conventional Commits rules apply. Config: `commitlint.config.js`.

## Test pyramid
| Level | Tool | What |
|---|---|---|
| Unit | Vitest | datoms-client (paging, 422 halving, 429 Retry-After, budget windows, mapping), access logic, formatting, map marker mapping |
| Integration | Vitest + Testcontainers (Postgres 16) + supertest | Every API endpoint, including a **403/404 out-of-scope test for every endpoint**; live subscriptions refuse out-of-scope projects and connections are closed on revocation; worker pipeline writing fixtures to the DB; closed-bucket rollups and late packets; safe catalogue retire; partition maintenance |
| Contract | zod schemas vs live DATOMS (nightly, read-only) and vs fixtures (every PR) | DATOMS response shapes |
| API contract | CI regenerates `apps/api/openapi.json` and `apps/web/src/api/schema.d.ts` (`pnpm openapi:generate`) and fails on `git diff --exit-code`; web `typecheck` fails when a call site no longer matches | Frontend and backend agree (S1-03) |
| Component | Vitest + Testing Library + MSW | Info boxes, tables, side panel, states (loading, empty, error, stale) |
| End-to-end | Playwright (desktop + phone viewports) | Sign in (test tenant or mocked MSAL), portfolio → project → asset, equipment table, energy page, notifications, admin access change |
| Load | k6 + fixture replay | See `12-scalability.md`; scripts and how to run: `tests/load/README.md`. Record each run in the results table in `12-scalability.md` section 3. |
| Security | `pnpm audit`, Renovate, OWASP ZAP baseline in CI on dev, penetration test before go-live | |

## Database integration tests (S1-01)
- They need a PostgreSQL 16 server and the variable `TEST_DATABASE_ADMIN_URL`, an administrator login on any database of a throw-away server (docs/04). Each test file creates its own database (`@nexus/db/testing`, `createTestDatabase()`), runs the real migrations, and drops it at the end, so files run in parallel and never touch your data. Point the URL at the `postgres` database, as the examples below do: template builds take `SERVER_ROLE_LOCK` on that connection, and an advisory lock only serialises sessions on the same database (the real-API e2e set-up takes the same lock in `postgres`).
- **Locally:** start Postgres (`docker compose up -d` or `scripts/pg-local.ps1 start`), then `TEST_DATABASE_ADMIN_URL=postgres://nexus@localhost:5432/postgres pnpm test`. Without the variable the database tests are skipped with a warning.
- **In CI:** `.github/workflows/ci.yml` starts a `postgres:16` service and sets the variable. The tests run in five parallel jobs (web, db, api, api-perf, rest), each with its own service; api-perf is the response time tests of the API, alone (see "Response time tests"). When `CI` is set and the variable is missing, `@nexus/db/testing` throws, so these tests can never skip silently in CI. `turbo.json` passes both variables through to `pnpm test`. CI also runs `pnpm db:check` (needs `pg_dump`).
- Role behaviour is tested by connecting as the administrator and running `SET ROLE nexus_api` (or `nexus_worker`), so a missing grant fails exactly as it would in Azure.

## Server-wide statements (Q73)
Roles, role memberships, server settings and databases belong to the whole PostgreSQL server. Test runs apply `db/migrations/`, `db/roles.sql`, `db/schema.sql` and `db/seeds/` to the developer's own server, so one such statement on a branch would change every database there before review. `pnpm db:check`, `pnpm db:migrate` (up, before it connects), `pnpm db:seed` (before it connects) and the template of the test databases of every package therefore read those files first, before they run anything, and fail with file and line on:
- `CREATE` / `ALTER` / `DROP` of a `ROLE`, `USER`, `GROUP`, `DATABASE` or `TABLESPACE`, and `ALTER SYSTEM`;
- `GRANT` / `REVOKE` of a role to or from a role (no `ON`), and of rights `ON DATABASE`, `TABLESPACE` or `PARAMETER`;
- `DROP OWNED BY` and `REASSIGN OWNED BY`;
- `ALTER DEFAULT PRIVILEGES FOR ROLE` (or `USER`);
- in `migrations/`, `roles.sql` and `schema.sql` (not in the seeds), `SET ROLE`, `RESET ROLE` and `SET` / `RESET SESSION AUTHORIZATION`: these files run as `nexus_migrator` on an administrator's connection, so leaving that role gives them the administrator's rights;
- a file in `migrations/` that is not `.sql`, or in `seeds/` that is neither `.sql` nor `.ts`: it could run and would not be read.

Comments and strings do not count, except strings PostgreSQL runs: `DO` blocks, function bodies, and the strings of a body that uses `EXECUTE` (also inside `format()` and joined with `||`). The allow-list is `db/src/admin/server-wide-allow-list.ts`: file, exact statement, reason. A changed statement needs a new entry, an entry that matches nothing fails too, and the reviewer of the PR approves every entry. The check catches mistakes, not a statement hidden on purpose; `db/src` (TypeScript: `migrate.ts`, `role-bootstrap.ts`) is not read. Code: `db/src/admin/server-wide.ts`, tests: `db/test/server-wide.test.ts`.

## Open visibility and the scope tests (ADR 0024)
Every signed-in user currently sees every project (the `open_visibility` migration: every role has `all_projects`, and a user without a role is a viewer). The tests are in two groups:
- **The seed as it is.** `apps/api/test/open-visibility-db.test.ts` signs in one user per seeded role, a user with no role and a user with no `groups` claim, none with a project grant, and asserts that each lists and opens every project and its assets; that every route needing an admin or audit key is 403 for everyone who does not hold it; that every route is 401 without a token; and that unassigned assets and retired projects stay with the all-projects admin. `db/test/open-visibility.test.ts` covers the migration, the default role and its guard. Endpoint tests that do not ask for per-project access run on this seed too.
- **Both in one endpoint test.** `projects-db`, `equipment-db`, `energy-roles-db`, `nameplate-units-db`, `display-format-db` and `qa-data-1204-db` assert what open visibility shows, and end with a `describe('per-project access …')` that limits the roles on the running app (`setAccessMode` in `apps/api/test/helpers/per-project-access.ts`, which waits until `GET /v1/me` shows the change) and proves the 404, "never the value", the scoped summary, filters and cursor, and the null `siteName`.
- **The scope mechanism, kept and proven.** Suites about project scope (the permission matrix below, history by period, the data issue and event scopes, the access directory, the Q115 rule) first put their test database back to per-project access **by data**, exactly as ADR 0024 "How to reverse" says: `usePerProjectAccess()` in `apps/api/test/helpers/per-project-access.ts`, or `{ perProjectAccess: true }` on a fixture; `usePerProjectAccess()` on `InMemoryAccessDirectory` in the tests without a database. A new test about "another project's data is hidden" belongs in this group and must call it; without it the test runs with all projects.

## Modules and freshness (P2-03)
- `apps/api/test/modules-freshness.test.ts` (no database): the stale rule `max(display.stale_after_seconds, 2 × poll interval)` at its edges (the limit exactly, just after it, no interval known, a static feed, no data yet, a time ahead of the clock), the live fields, which feeds a caller sees, the service with one failing summary, that one overview loads the rules once and counts the assets once, and the text clip helper (surrogate pairs).
- `apps/api/test/modules-db.test.ts` (PostgreSQL): the live fields of the list and the detail for a fresh, a stale and an empty project; the flags, one by one and with no row; `cctv.view`; the overview with a failing summary; 404 for an unknown, a retired and an out-of-scope project in open mode and with per-project access switched back on; 500 projects in one request; the number of statements of one overview (one more than the modules list); the same clipped names on the detail and the overview; that the API changes no row of `core.project_module`; and **the plan check**: `EXPLAIN (ANALYZE, VERBOSE)` of the list query names no relation of the `telemetry` schema and reads `core.project_module` through its primary key.
- `apps/worker/test/module-freshness-db.test.ts` (PostgreSQL, as `nexus_worker`): the step's rows, the forward-only time, the period rule after a move, retire and return, a time too far ahead, the poll interval, `last_checked_at` per source system, that only changed rows are written, and **the design target in one run**: 500 projects with 20,000 assets under 3 s, with a plan check (`EXPLAIN`: `latest_packet_pkey` and an index on the periods' `asset_id` are used, `telemetry.packet` is not read). `module-freshness-wiring.test.ts` (no database): the poll job runs the step after every tick, also a paused one and one whose poll throws.
- The two routes are in the permission matrix below (`ROUTE_SPECS`, `ROUTE_ACCESS`, `SCOPE_CASES`).

## Permission matrix (S7-04)
The matrix runs with per-project access (see above), so it still proves every scoped branch.
Every role's allowed and denied paths, for every API route. Files in `apps/api/test/`:
- `helpers/route-matrix.ts`, the tables:
  - `ROUTE_SPECS`: how to call each route with valid input, keyed `METHOD path` as Nest registers it (without `/v1`). `scoped: true` when it takes a project or asset id. `outOfScope` for a list filter that answers an empty 200. `adminWide` for the routes `10` calls admin-wide. `allProjectsOnly` when the handler also needs all projects.
  - `ROUTE_ACCESS`: every route by hand, with its decorator and permission keys as `10` lists them, and the roles `08` §3 gives it.
  - `SEEDED_ROLES`: the role seed of `08` §3.
  - `SCOPE_CASES`: every way to name project B's data (path, query, body).
  - `expectedOutcome`: what a caller should get, derived from the decorator and the caller's roles.
- `helpers/role-users.ts`: the app is built as `main.ts` builds it (`createAppModule`, `mountDocs`) with `AUTH_MODE=entra`. Callers sign in through the **real Entra path**, with a local test key pair instead of the Entra JWKS and the fake tenant ids of `helpers/auth.ts`. The callers are:
  - one user per role read from `access.role`, each with a made-up group in `access.group_role`;
  - a deactivated user per role;
  - a token whose group maps to no role, and a token with no `groups` claim;
  - a user holding a role directly (`access.user_role`, with per-user project grants);
  - a user holding two roles (their union);
  - no token.
  Callers limited to their projects are granted project A only.
- `permission-matrix-db.test.ts` (needs `TEST_DATABASE_ADMIN_URL`):
  - **Route list.** The routes are read from the running app (`scanHandlers`, array paths expanded) and compared with Fastify's own route table; only `/docs`, `/openapi.json` and the CORS `OPTIONS *` are extra. The role seed must equal `SEEDED_ROLES`, the derived roles of each route must equal `ROUTE_ACCESS`, and every route `10` calls admin-wide must be reachable only by roles that see all projects.
  - **Every route × every caller.** Allowed is the route's 2xx, and the body holds nothing the caller may not see. That set is read from the database right before the request: projects not granted or retired, their assets and events, unassigned assets. A missing permission is 403, a deactivated user 403, no token 401 (except `@Public`).
  - **Out of scope.** For scoped routes, out of scope gets exactly the answer an unknown id gets (status, body without `correlationId`, headers), so nothing tells a project exists. A caller without the permission gets 403 for any id, because the permission guard runs before the scope guard.
  - **Project B cases.** Each `SCOPE_CASES` entry runs for every scoped caller, plus retired projects, unassigned assets (only an all-projects admin, Q66; also `/trend` and `/parameters`, Q112, and the explorer's query and export, Q160) and aggregates: the project list, the summary total and the bell count equal the caller's own projects.
  - **Scoped admin.** A test-only role `s7_04_scoped_admin` (admin's permissions, not all projects) is created in the test database only, to cover the scoped branches of the admin routes.
- `permission-matrix.test.ts` (no database):
  - both tables cover exactly the registered routes, and every decorator matches `ROUTE_ACCESS`;
  - path ids are only `:projectId` / `:assetId`;
  - every path, query or body parameter that can carry a project, asset, event or site id (read from the OpenAPI document) is on a scoped route with a project-B case;
  - every scoped route has a case;
  - the coverage check reports an untested or undecorated route.

**A new endpoint** fails both files until it is covered:
1. Add its `ROUTE_SPECS` entry (a valid request).
2. Add its `ROUTE_ACCESS` row (decorator and roles from `08` §3 and `10`).
3. If it takes a project, asset, event or site id anywhere, mark it `scoped` and add a `SCOPE_CASES` entry for each such parameter.

A route without exactly one access decorator fails here and in `default-deny.test.ts`. A role added by a migration gets test users automatically, and fails the seed and role-set checks until `SEEDED_ROLES` and `ROUTE_ACCESS` say what it may do.

Run it alone: `TEST_DATABASE_ADMIN_URL=postgres://nexus@localhost:5432/postgres pnpm --filter @nexus/api exec vitest run test/permission-matrix --maxWorkers=1`.

## Real-API browser tests (`test:e2e:api`)
The specs in `apps/web/e2e-api/` drive the web app against the **real** local API (`AUTH_MODE=dev`, `APP_ENV=local`, MSW mocks off) and a local PostgreSQL (`docker compose up -d` or `scripts/pg-local.ps1 start`). They are not part of `pnpm test`; CI runs them in `e2e.yml` (see "Browser tests in CI"). Config: `apps/web/playwright.api.config.ts`.

```
pnpm exec turbo run build --filter=@nexus/web^... --filter=@nexus/api^...   # once: the API and web read the built packages
E2E_PORT=5401 E2E_API_PORT=3401 pnpm --filter @nexus/web test:e2e:api      # all specs
E2E_PORT=5401 E2E_API_PORT=3401 pnpm --filter @nexus/web test:e2e:api users-roles   # one spec file
```

- **Ports.** `E2E_PORT` is the web (Vite) port, default 5273; `E2E_API_PORT` the API port, default 3300. Both must be plain numbers from 1 to 65535. Never use 3000 or 5173 on a shared machine. Before it drops anything, the config checks both ports on localhost and stops if either is already in use (most likely another run with the same ports). A running server is never reused.
- **A database per run.** Each run has its own database, `nexus_e2e_api_<suffix>`. The suffix is `E2E_DB_SUFFIX` (1 to 32 lower-case letters or digits) or, by default, the API port, so `E2E_API_PORT=3401` uses `nexus_e2e_api_3401`. Before the servers start, the config takes a run lock for that database name (`pg_try_advisory_lock(hashtext(name))`, held on a `postgres` connection until teardown) and stops if another run holds it. It then drops the database if it exists, creates it, and runs `pnpm db:migrate` with `APP_ENV=local` and `pnpm db:seed` from this checkout's root. Each run therefore starts from the seed alone, whatever an earlier or a parallel run did. At the end, `e2e-api/global-teardown.ts` drops the database and releases the run lock. The API is still connected at that point, so it logs a few `terminating connection due to administrator command` lines; they are expected. To look at the data after a failure, set `E2E_KEEP_DB=1`. The next run with the same suffix drops and recreates the database anyway.
- **What a run shares with `nexus`.** The data and schema of `nexus` are never touched; cluster roles are shared. Roles and role memberships belong to the whole PostgreSQL server, and every run executes the migrate bootstrap, `db/roles.sql`, the migrations and `db/seeds/dev-login-roles.sql`. A branch that alters or drops a role or a role membership therefore changes it for `nexus` (and every other database on the server) too (open question Q73). Set-ups that start at the same time take turns on `SERVER_ROLE_LOCK` (`@nexus/db`), the lock the test-database template builds also take. Advisory locks belong to one database, so this lock serialises only holders connected to the same database: all of them use the `postgres` database. A set-up waits at most 10 minutes for it, then stops with a message.
- **The guard.** Specs reach PostgreSQL only through `withDb` in `apps/web/e2e-api/db.ts`, with `$n` bindings for every value. The config passes the run's URL in `E2E_DATABASE_ADMIN_URL` and always sets it itself (`runDatabaseUrl`), so a value from your shell is never used. Before any connection, the guard requires all of these: the host is exactly `localhost` or `127.0.0.1`; the port is 5432; the database name matches `^nexus_e2e_api_[a-z0-9]{1,32}$` exactly; and the URL has no query string or fragment. It therefore refuses `nexus`, `nexus_preview`, the old shared `nexus_e2e_api` and every other database, as well as `?host=...` overrides. Creating and dropping the database (`e2e-api/run-database.ts`) go through the same guard, and the name is checked again and quoted with `pg`'s `escapeIdentifier` right before it enters SQL. `test/e2e-api-db-guard.test.ts` covers it in `pnpm test`.
- **The API process.** For e2e, the API runs as one plain process: `node --import @swc-node/register/esm-register src/main.ts` in `apps/api`. It runs without `--watch`, which restarted the API during runs (`ECONNREFUSED`, `EADDRINUSE`, sign-in timeouts), and without the `.env` file. It does not pick up code changes during a run, so start the run again after an API change. Vite runs with `--strictPort`.
- **Without PostgreSQL**, the config prints one warning and every spec skips. When `CI` is set it throws instead, so a CI run never passes by skipping. Any other set-up failure (a migration or seed error) stops the run and prints the migrate or seed output.
- **Writing specs.** Assume the seeded database and nothing else. Tag every row you insert, and remove it again in `afterAll` (the specs in one run share the database, run one file at a time with `workers: 1`, and project-page counts the assets of sample project 01). Remove viewer grants you add. If a check depends on what earlier specs of the run did, such as the viewer group's "Seen in N users", read the expected value from the database (`users-roles.spec.ts`) instead of allowing any value.
- **Open visibility and project scope (ADR 0024).** With the seed as it is, every role sees every project. A spec file that tests project scope (a project outside the caller's grants is "not found", a project manager sees only their own projects, history stays with the old project) calls `withPerProjectAccess()` from `e2e-api/access-mode.ts` once at its top. Its tests then run with per-project access, the way back that ADR 0024 keeps, set by data only (the same two columns of `access.role` as `apps/api/test/helpers/per-project-access.ts`), and the file puts open visibility back at its end. The helper waits until the running API shows the change (`GET /v1/me` of the sample viewer), so no test starts on a stale access cache. Twelve files do this (2026-12-29); the others run with open visibility. No spec yet asserts in the browser what open visibility itself shows; the API tests do (`open-visibility-db.test.ts`).
- **Leave the worktree alone during a run.** Vite reloads the open page when a file under `apps/web` is created, and a commit that the pre-commit hook refuses does that too (lint-staged puts the files back). The page then loses an open dialog or a half-filled form, and the spec fails for no reason of its own.
- **Results** go to `apps/web/e2e-api/results/<suffix>/` (git-ignored). Each run has its own folder, because Playwright empties the folder when a run starts. `E2E_SHOTS_DIR=<folder>` also saves the screenshots the specs take.

**Two suites in parallel** (several worktrees, or one checkout in two terminals): give each run its own pair of ports. The runs share only the PostgreSQL server and its roles.

```
# terminal 1
E2E_PORT=5401 E2E_API_PORT=3401 pnpm --filter @nexus/web test:e2e:api
# terminal 2
E2E_PORT=5402 E2E_API_PORT=3402 pnpm --filter @nexus/web test:e2e:api
```

PowerShell: `$env:E2E_PORT=5401; $env:E2E_API_PORT=3401; pnpm --filter @nexus/web test:e2e:api`. To see which run databases exist: `SELECT datname FROM pg_database WHERE datname LIKE 'nexus_e2e_api%';`. The old shared database `nexus_e2e_api` (no suffix) is no longer used. Once no worktree runs an older branch, drop it with `DROP DATABASE nexus_e2e_api;`.

## Browser tests in CI (`.github/workflows/e2e.yml`)
The three Playwright suites of `apps/web` run on every pull request and on every push to `main`, next to `ci.yml`. One job definition, five parallel jobs:

| Job | Script | Folder | What it starts | Tests (2026-12-25) | Whole job |
|---|---|---|---|---|---|
| `e2e (mock)` | `test:e2e` | `e2e/` | Vite; the app answers from its MSW mocks or `page.route` | 69 passed, 8 skipped | about 7–9 min |
| `e2e (nav)` | `test:e2e:nav` | `e2e-nav/` | Vite with the dev sign-in picker; `page.route` answers the API | 41 passed | about 4 min |
| `e2e (api-1)` to `e2e (api-3)` | `test:e2e:api --shard=n/3` | `e2e-api/` | the real API (`AUTH_MODE=dev`, `APP_ENV=local`), Vite and a seeded database | 62 + 62 + 59 = 183 passed | about 6.5–9.5 min each |

- **What a job does.** The same pnpm and Node steps as `ci.yml`; a build of the workspace packages the web app and the API import; Chromium (the download is cached by the Playwright version; it is started once, and `playwright install-deps` runs only if it does not start, see below); then the suite's own script. The configs start the servers themselves (`webServer`). For the api suite the config also creates the run's database, `nexus_e2e_api_3300`, and runs `pnpm db:migrate` and `pnpm db:seed` on it, exactly as on a laptop ("Real-API browser tests" above).
- **PostgreSQL.** A `postgres:16` service with the superuser `nexus` and trust authentication, as in `docker-compose.yml`: the guard in `e2e-api/db.ts` accepts only `postgres://nexus@localhost:5432`, and the API signs in as `nexus_api_local`, which the seed creates without a password. The container lives for one job. On a laptop the api suite skips when PostgreSQL does not answer. In CI it cannot: a step checks the connection first, and `playwright.api.config.ts` throws when the database is not ready and `CI` is set.
- **No secrets, no DATOMS.** The workflow holds no secret and reads none. No suite starts the worker, and `DATOMS_LIVE` is never set. There is no ArcGIS key, so the eight real-basemap tests of `e2e/map.spec.ts` skip (they need a key, Q4 and Q23) and the keyless and stand-in ones run.
- **Shards.** On one runner the api suite takes 23 minutes: its 183 tests run one at a time because they share a database. CI runs it as three shards, each with a runner and a PostgreSQL of its own. Playwright deals whole spec files to the shards, so a spec file must not depend on rows another file left behind (it never could: "Writing specs" above). The slowest tests of the mock suite are the stand-in map tests (about a minute each, software WebGL). Most of a job is the suite itself; everything before it takes about a minute.
- **Nothing run is not a pass.** Each job also writes Playwright's JSON report, and a step after the run checks its `stats` with jq: the api shards need `skipped == 0` and `expected >= 50`, mock `skipped <= 8` and `expected >= 60`, nav `expected >= 35`. The floors are in the matrix of `e2e.yml`; raise them when a suite grows a lot, and change the mock limit when the map tests get a key.
- **No ArcGIS key, checked.** The Playwright step looks first, in the same environment the tests get, and fails the job if `ARCGIS_API_KEY`, `VITE_ARCGIS_API_KEY` or `VITE_DEV_ARCGIS_API_KEY` is set, because the traces are uploaded. It looks only at whether one is set, never at the value. Whoever adds a key must turn the traces off first.
- **Cancelling.** In `e2e.yml` and in `ci.yml`, the concurrency group of a pull request is its ref, so a newer commit cancels the run of the older one. Every push to `main` has a group of its own (its commit SHA), so it is never cancelled, running or pending, and never waits for another push: `release-checks.mjs` needs a green `ci.yml` for every released SHA. In `ci.yml`, runs by hand and by the schedule also have a group per commit, with the `scale-` prefix, apart from the push of the same commit.
- **System libraries.** The runner image already has the libraries Chromium needs, so CI does not run `playwright install-deps` as a rule. That command would only add fonts for other scripts (22 MB), and the apt download took 6 and 9 minutes in two of the first four runs. The pages use the bundled Poppins font and no spec compares screenshots, so the fonts change nothing. If Chromium does not start (a new runner image lacks a library, or the cache entry is broken), the job installs the browser again, then the libraries, and checks again. The cache key holds the runner's OS and architecture and the Playwright version.
- **On failure** the job uploads the artifact `playwright-<job>` (kept 7 days): the HTML report and, for each failed test, its trace and `error-context.md`. Open a trace with `pnpm --filter @nexus/web exec playwright show-trace <trace.zip>`. The configs keep traces off, because with a real ArcGIS key the key is in the tile URLs; CI has no key and turns them on from the command line (`--trace=retain-on-failure`). A trace of the api suite holds the token of the dev sign-in. That token is for a sample user, and only the API of that job accepted it (its key pair is made in memory at start).
- **Other options CI adds:** `--forbid-only` (a `test.only` left behind fails the run) and the `list`, `github`, `html` and `json` reporters (the count check reads the JSON report). There are no retries: a test that passes only the second time is reported as a failure.
- **Not a release gate yet.** `release-checks.mjs` asks for a green `ci.yml` on `main` only, and `main` has no branch protection yet. To block a merge on these suites, a branch protection rule for `main` would have to be created with the `e2e` jobs as required checks. That is a repository setting, so it is Ahmed's decision.
- **When the repository is private again**, CI minutes cost money. The review's advice for then: run the api shards on a pull request only when it changes `apps/`, `packages/` or `db/` (a `paths` filter), and on every push to `main`. A job with a path filter must never be a required check: on a pull request that the filter leaves out, the check never reports, and the pull request can never be merged.

## Response time tests (`apps/api/test/*-perf.test.ts`)
- They seed a large data set (events: 1,000,000) and compare the p95 of the real routes with the limits of N-04.
- **They run alone** (P1-FLAKE-FIX): `pnpm --filter @nexus/api test:perf` (or `pnpm test:perf`) runs them one file at a time (`apps/api/vitest.perf.config.ts`). `pnpm test` leaves them out (`apps/api/vitest.config.ts`). In CI they are the part `test (api-perf)` of `ci.yml`, with a runner and a PostgreSQL of their own. Reason: next to the other api test files, on the same cores and the same server, one statement with one plan gave a p95 from 134 to 357 ms.
- Run them before a PR that changes a query, an index or the event, history or data issue reads: `TEST_DATABASE_ADMIN_URL=postgres://nexus@localhost:5432/postgres pnpm --filter @nexus/api test:perf`.
- `events-perf.test.ts` also checks the plan of the heaviest statement (the unread count of a user who read every bell event one by one, with and without late events): the shared buffers it touches stay under a limit, and no plan scans `core.asset_project_period` or `core.project` once per event. Its last case adds 3,000 unread events of a retired project inside the 7 days of the list: the list and the count must answer as before. These two checks do not depend on how busy the machine is (`test/helpers/plan-checks.ts`; `plan-checks.test.ts` proves them on a recorded bad plan, in the normal run).
- **The design target** (P1-PERF-20K): `events-20k-perf.test.ts` runs the bell (unread count and unread list) on 500 projects, 20,000 assets and as many project periods, 1,000,000 events, for leadership and for a project manager with 20 projects. It runs only with `PERF_SCALE_20K=true`. CI sets it in the api-perf part of a run started by hand (`gh workflow run ci.yml --ref <branch>`) and of the weekly run (Sunday 02:00 UTC, default branch); both need `ci.yml` with these triggers on the default branch, and they have a concurrency group of their own, so they never cancel the run of a push: with it the part took 4 min 53 s and 6 min 29 s, too long for every pull request. Run it before a PR that changes the event reads, the read state or their indexes. Cases: nothing read, everything read one by one, 2,000 unread events of a retired project (never counted, never shown), 60 late events, the last two without `ANALYZE`. It checks the p95 of both routes, that no plan scans the periods or the projects once per event, and that the count stays under a quarter of the 5 s statement timeout when the planner is kept from hash and merge joins. Figures: `06` §6.
- **Reading a red api-perf part.** The p95 of one statement varies about 1.5 times between GitHub runners (145 to 245 ms in 4 runs on 2026-12-25; the report prints the runner's processor). Red on a time only, with both plan checks passing: re-run the part once. Red twice, or a plan check failing: a real regression.
- A single user on one machine is not a load test: the p95 of N-04 with many users is for the load test below ("Not done").

## Data issue reports (DI-08)
- **End to end:** `apps/web/e2e-api/{data-issues-report,data-issues-received,qa-di-05,qa-di-06}.spec.ts`, on the real API. `qa-di-06` holds the whole story (a viewer reports from the device card; who receives it and who does not; read, resolved, followed in "My reports", reopened) and checks that the assets, their values and the DATOMS events with their counts are unchanged.
- **Count polling, small local check only** (`qa-di-06.spec.ts`, "DI-08", 2026-12-16). One visible tab asks, per minute: `events/unread-count` once, `data-issues/unread-count` once, plus its own list: once for "My reports", once **per loaded page** on the reports tab (3 with three pages loaded). A hidden tab asks nothing; shown again, it asks for the two counts at once. Tabs share nothing, so N open tabs ask N times as much. All of it reads Nexus's database; none of it reaches DATOMS.
- **Not done:** the load test of plan §7 item 6 (k6, 1,000 users polling `/v1/data-issues/unread-count` every 60 s, p95 under 300 ms). It needs a deployed environment; run it with S8-01 and record it in `12-scalability.md` section 3. Until then the only figures are the single-user ones of `apps/api/test/data-issues-perf.test.ts` (100,000 reports).

## Retire a site by hand (D21-06j)
- **API and worker together:** `apps/api/test/qa-d21-06j-*-db.test.ts` run the real route and the real catalogue sync on one throwaway database (`qa-d21-06j-fixture.ts`). The sync helper is `apps/worker/test/qa-d21-06j-sync.ts`, because only `apps/worker` may import the connectors. Use this pair for any rule that the API and the worker must both follow.
  - `story`: a replaced id blocks the runs, the admin retires it, the next run is `ok`, the project follows, a site comes back, unlink / restore / link again.
  - `retirable`: 60 generated histories (seeded, so a failure repeats). The list, the answer of the POST, a model of the written rule and what the worker calls due must agree. The test fails when the generator stops reaching a case.
  - `races`: a retire before every store step of a run, and against every other admin change of a link, in both orders. Locks held by the test decide the order, never a sleep.
  - `users`: every screen per role before and after; input, reason, audit, `data_busy`.
- **Web:** `apps/web/test/retire-site.test.tsx` (on the stateful fake `src/test/sourceSites.ts`) and `apps/web/e2e-api/retire-site.spec.ts` (real API, 1440 and 390 px; the sites and the two complete catalogue runs are seeded).
- **Direct SQL as the API:** `db/test/qa-d21-06j-retire-grant.test.ts` (as the role and as a login that is a member of it), and migration 0023 down and up on a database with data.
- **The web action:** `apps/api/test/qa-d21-06j-sentences-db.test.ts` checks each sentence of the confirm against the real API and worker, so change it together with `RetireSite.tsx`. `apps/web/test/qa-d21-06j-web.test.tsx` and `apps/web/e2e-api/qa-d21-06j-web.spec.ts` cover the wrong site, two tabs, a lost answer, hostile names and phones. The browser spec also checks the shared `ConfirmDialog` on phones (390 x 664, 360 x 640): what is in view when it opens, the reason field above the button row, and the focus after a refusal (Q331).
- **Times of the site list:** `NEXUS_MEASURE=1` runs `apps/api/test/qa-d21-06j-measure-db.test.ts` (500 and 5,000 sites, 20,000 assets, 90 days of runs). On 2026-12-17 the largest p95 was 58 ms, on a laptop 65 to 87% busy.

## Fixtures and fake data
- `packages/datoms-client/fixtures/` holds real recorded responses, cleaned of tokens and headers.
- `packages/testing` has generators to scale fixtures to N sites / M assets with realistic timing (1 packet per minute, some offline, some status changes).
- Never use production data in tests.

## Code review checklist
- [ ] Nothing outside `datoms-client` / `connectors/datoms` knows DATOMS details. DATOMS field names appear only in `packages/datoms-client/src/mapping.ts`.
- [ ] Telemetry comes only from the bulk endpoint; `data/latest` only in CLI scripts (ADR 0010).
- [ ] Equipment lists, counts, map layers and views filter `kind = 'physical'` (ADR 0009).
- [ ] Parameter names and units are looked up per `(source_system, source_type_name, key)`, never by key alone (ADR 0011).
- [ ] Live push messages carry no parameter values, and nothing project-specific goes to `portfolio` (ADR 0008).
- [ ] No per-poll writes beyond packets, latest values and real changes (`06` §4).
- [ ] No hard-coded sites, asset types, parameters or statuses.
- [ ] Every endpoint has `@RequirePermission`, and project data goes through `withProjectScope`.
- [ ] Event endpoints scope asset events by `asset_project_period` at `occurred_at`, site events by their project, and never return unresolved events; event text and positions go through `redactEventPositions` on write and on read (ADR 0015 §5, §7).
- [ ] Data issue reports never touch `events.event` or its count; recipients are the holders of `data_issue.read` whose scope has the report's project, never a role name (ADR 0016).
- [ ] No status, threshold or alert invented by Nexus.
- [ ] Time handled as UTC in storage, Asia/Dubai in display.
- [ ] Queries on partitioned tables have a time filter.
- [ ] No secrets in code, logs or fixtures.
- [ ] Mobile layout checked.

## Site layout reads (P2-09)
- **Routes on PostgreSQL:** `apps/api/test/site-layout-db.test.ts`: what `GET …/buildings` and `GET …/models` list and in which order, the plan reasons, the current version, 404 for an unknown, retired or out-of-scope project and while the flag `project.bim` is off, the `ETag` with its 304 (a list of tags, `W/`, `*`, and `HEAD`), `no-store` and no tag on every error with the same body and headers for a 404 from the guard and one from the handler, a flag with no row, and the number of statements on the site layout tables (2 for the buildings and 1 for the models, plus the gate on `core.project`; the same for 1 building as for 12). The rows are written by `helpers/site-layout-fixture.ts` with an administrator connection; in the product only the worker writes them.
- **Size:** `apps/api/test/site-layout-perf.test.ts`: 20 buildings of 40 levels beside 250 other projects of the same size, the levels of a building written together as a sync writes them, p95 under 200 ms, and the plan of each statement the API sent (pages read, no scan of the whole level table, nothing scanned once per building; `helpers/plan-checks.ts`). Since P2-48a every building of the fixture has its stored shape (an outline of 50 points, a height, the version and the time), and the buildings read is measured a second time with outlines of 500 points, the contract's limit (10,000 points in one answer), under the same 200 ms, with the statement count and the page budget checked again. The size of the answer is checked too: under 300 kB with 50 points and under 600 kB with 500 (measured: 253 kB and 467 kB, before compression). **Deploy order:** the API before the web app (`docs/runbooks/release.md` section 1); `apps/web/test/api-client.test.ts` covers a config answer without `arcgis.buildingShapes`.
- **Pure parts:** `apps/api/test/site-layout-unit.test.ts` (the plan reasons, the stored shape of a building and its slices, the tag and `If-None-Match`). **The slice rule (P2-48a):** `packages/shared/test/spatial-shape.test.ts` runs the rows of `docs/sprints/P2.md` P2-48 "Tests, the slice function" through `workOutBuildingShape`, checks that every number is exactly `cents / 100`, and that the function is total. `site-layout-db.test.ts` has the four `display` values from stored rows and "a sync, then a read".
- **Against the plan:** `apps/api/test/phase2-contract-openapi.test.ts` holds each built phase 2 operation in `apps/api/openapi.json` against `docs/proposals/phase2/openapi-phase2.yaml`. A task that builds a phase 2 route adds its path to `BUILT` there.
- **Zones (P2-31):** `apps/api/test/zones-db.test.ts`: what `GET …/zones` lists and in which order, the `levelId` and `scope` filters with their 422, the boundary as stored, a level of another project giving an empty list, the same 404 and `ETag` rules (`no-store` and no tag on a 404 and a 422), one statement on `core.zone` plus the gate, and that no route writes a zone.
