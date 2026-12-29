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

Comments and strings do not count, except strings PostgreSQL runs: `DO` blocks, function bodies, and the strings of a body that uses `EXECUTE` (also inside `format()` and joined with `||`). The allow-list is `db/src/admin/server-wide-allow-list.ts`: file, exact statement, reason. A changed statement needs a new entry, an entry that matches nothing fails too, and the reviewer of the PR approves every entry. The check catches mistakes, not a statement hidden on purpose; `db/src` (TypeScript, `migrate.ts`) is not read. Code: `db/src/admin/server-wide.ts`, tests: `db/test/server-wide.test.ts`.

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
The specs in `apps/web/e2e-api/` drive the web app against the **real** local API (`AUTH_MODE=dev`, `APP_ENV=local`, MSW mocks off) and a local PostgreSQL (`docker compose up -d` or `scripts/pg-local.ps1 start`). They are not part of `pnpm test` or CI. Config: `apps/web/playwright.api.config.ts`.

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
- **Without PostgreSQL**, the config prints one warning and every spec skips. Any other set-up failure (a migration or seed error) stops the run and prints the migrate or seed output.
- **Writing specs.** Assume the seeded database and nothing else. Tag every row you insert, and remove it again in `afterAll` (the specs in one run share the database, run one file at a time with `workers: 1`, and project-page counts the assets of sample project 01). Remove viewer grants you add. If a check depends on what earlier specs of the run did, such as the viewer group's "Seen in N users", read the expected value from the database (`users-roles.spec.ts`) instead of allowing any value.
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

## Response time tests (`apps/api/test/*-perf.test.ts`)
- They seed a large data set (events: 1,000,000) and compare the p95 of the real routes with the limits of N-04.
- **They run alone** (P1-FLAKE-FIX): `pnpm --filter @nexus/api test:perf` (or `pnpm test:perf`) runs them one file at a time (`apps/api/vitest.perf.config.ts`). `pnpm test` leaves them out (`apps/api/vitest.config.ts`). In CI they are the part `test (api-perf)` of `ci.yml`, with a runner and a PostgreSQL of their own. Reason: next to the other api test files, on the same cores and the same server, one statement with one plan gave a p95 from 134 to 357 ms.
- Run them before a PR that changes a query, an index or the event, history or data issue reads: `TEST_DATABASE_ADMIN_URL=postgres://nexus@localhost:5432/postgres pnpm --filter @nexus/api test:perf`.
- `events-perf.test.ts` also checks the plan of the heaviest statement (the unread count of a user who read every bell event one by one, with and without late events): the shared buffers it touches stay under a limit, and no plan scans `core.asset_project_period` once per event. These two checks do not depend on how busy the machine is (`test/helpers/plan-checks.ts`; `plan-checks.test.ts` proves them on a recorded bad plan, in the normal run).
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
- [ ] A route that answers a token or another credential has `@NoCompression()` (never compressed, `no-store`) and never `@ConditionalGet()` (`10` "Compression").
- [ ] Mobile layout checked.

## Site layout reads (P2-09)
- **Routes on PostgreSQL:** `apps/api/test/site-layout-db.test.ts`: what `GET …/buildings` and `GET …/models` list and in which order, the plan reasons, the current version, 404 for an unknown, retired or out-of-scope project and while the flag `project.bim` is off, the `ETag` with its 304 (a list of tags, `W/`, `*`, and `HEAD`), `no-store` and no tag on every error with the same body and headers for a 404 from the guard and one from the handler, a flag with no row, and the number of statements on the site layout tables (2 for the buildings and 1 for the models, plus the gate on `core.project`; the same for 1 building as for 12). The rows are written by `helpers/site-layout-fixture.ts` with an administrator connection; in the product only the worker writes them.
- **Zone sync (P2-51), no vendor:** `packages/shared/test/zone-boundary.test.ts` (what `cleanZoneBoundary` keeps, puts right and refuses), `apps/worker/test/p2-51-zone-plan.test.ts` (the plan, pure), `apps/worker/test/p2-51-zone-sync-db.test.ts` (as the role `nexus_worker`, with the synthetic room reader: new rooms, a renamed room, a room that is gone and one that is back, an unknown level, no rooms, with and without outlines, an incomplete list, a failed read, a budget cut, a retired level, 2,000 rooms in one run; the same version read again only when its inputs change (levels that arrive later, a level retired and revived, a project point that moves) and never while nothing changes; a failed write of one model of three; the 24-hour back-off of a failed read, no room list and too many rooms, and none after a budget cut; the net for a retired model and project; no project point; too many outline positions; the reader's read time limit; at 100,000 zones over 50 projects, EXPLAIN shows the read of a model and the three statements of the retire net use indexes and never scan `core.zone`), the order of the steps (`withZoneStep`), the turn given to the event loop and the count of positions (in the plan test); holes that overlap or nest and a part in an L-shaped hole (in the boundary test), `db/test/zone-boundary.test.ts` (the CHECK of migration 0034 and its down and up). **Size:** `apps/api/test/zones-perf.test.ts` (part `test (api-perf)`): a tower of 2,000 rooms with outlines beside 50 other projects of the same size; the read of one level must stay under 50 kB and 200 ms at the 95th percentile, and the read of the whole tower is measured, printed and held to a ceiling.
- **Size:** `apps/api/test/site-layout-perf.test.ts`: 20 buildings of 40 levels beside 250 other projects of the same size, the levels of a building written together as a sync writes them, p95 under 200 ms, and the plan of each statement the API sent (pages read, no scan of the whole level table, nothing scanned once per building; `helpers/plan-checks.ts`). Since P2-48a every building of the fixture has its stored shape (an outline of 50 points, a height, the version and the time), and the buildings read is measured a second time with outlines of 500 points, the contract's limit (10,000 points in one answer), under the same 200 ms, with the statement count and the page budget checked again. The size of the answer is checked too: under 300 kB with 50 points and under 600 kB with 500 (measured: 253 kB and 467 kB, before compression). **Deploy order:** the API before the web app (`docs/runbooks/release.md` section 1); `apps/web/test/api-client.test.ts` covers a config answer without `arcgis.buildingShapes`.
- **Pure parts:** `apps/api/test/site-layout-unit.test.ts` (the plan reasons, the stored shape of a building and its slices, the tag and `If-None-Match`). **The slice rule (P2-48a):** `packages/shared/test/spatial-shape.test.ts` runs the rows of `docs/sprints/P2.md` P2-48 "Tests, the slice function" through `workOutBuildingShape`, checks that every number is exactly `cents / 100`, and that the function is total. `site-layout-db.test.ts` has the four `display` values from stored rows and "a sync, then a read".
- **No conversion, no write at Autodesk (P2-40 part 2, ADR 0025 decision 2):** `packages/connectors/autodesk-forma/test/no-write.test.ts` (the connector builds read addresses only), `packages/config/test/no-conversion.guard.test.ts` (every file git knows: an Autodesk host only in the connector's source, no job or upload address, no write scope, no Autodesk SDK; it catches accidents, and the real barrier is the lint rules, which also keep `fetch` out of `apps/worker/src`, and the connector's `no-write.test.ts`; the one exception is the hand-run `tools/model-bench/`, which the same file keeps out of everything that ships, Q621) and the last test of `apps/api/test/model-access-db.test.ts` (the route sends Autodesk the token exchange for `viewables:read` and nothing else). `packages/connectors/autodesk-forma/test/viewer-acceptance.test.ts` runs the viewer fixtures through the connector: converted, converting, failed and no manifest. A new file that must name an Autodesk host (the web's viewer wrapper) is added to `HOST_ALLOWED` of the guard, one file, in the same change.
- **Model access (P2-38), against a fake Autodesk, never the real one:** `apps/api/test/model-host.test.ts` (the scope that is asked for, 100 viewers making one call, the 15-minute rule, the timeout, each failure as a fixed reason, the exchange budget, "not configured"), `apps/api/test/model-access-unit.test.ts` (the limit guard on a held clock: the 30th call passes and the 31st is refused with `Retry-After`, and the guard runs before the permission and scope checks; the timeout setting; the fixed 503 texts; the warn line of a bad `provider_ref`, once an hour per model) and `apps/api/test/model-access-db.test.ts` (the route on PostgreSQL: the scope, the flag, a model of another project, no current version, `no-store` with no ETag, no 304 and no compression on the 200 and on every error, the 429 at exactly the 31st call with scope 404s counted, a POST with a JSON content type and no body, and the 503). `apps/api/test/site-layout-perf.test.ts` holds the route's time: p95 under 100 ms over 100 calls by the five demo users, with one call to the fake Autodesk. **Every test of the route checks that nothing written to a log or a stream holds the token, the client secret or the private key.** The fake (`apps/api/test/helpers/fake-model-host.ts`) uses the P2-40 fixtures of the connector test kit; `packages/config/test/boundaries.test.ts` holds the lint rules (the sign-in entry only in `bim/autodesk/`, no HTTP client in `apps/api/src`). The fake proves what Nexus asks for, not what Autodesk allows (P2-41a, P2-41b).
- **Against the plan:** `apps/api/test/phase2-contract-openapi.test.ts` holds each built phase 2 operation in `apps/api/openapi.json` against `docs/proposals/phase2/openapi-phase2.yaml`. A task that builds a phase 2 route adds its path to `BUILT` there.
- **Zones (P2-31):** `apps/api/test/zones-db.test.ts`: what `GET …/zones` lists and in which order, the `levelId` and `scope` filters with their 422, the boundary as stored, a level of another project giving an empty list, the same 404 and `ETag` rules (`no-store` and no tag on a 404 and a 422), one statement on `core.zone` plus the gate, and that no route writes a zone.

## Response compression (P2-COMPRESS)
- **The rules, no database:** `apps/api/test/compression.test.ts`, on routes that exist only in that file. An answer of 50 kB and one of 500 kB with `br`, with `gzip` and with none, decoded to the same bytes; which encoding each `Accept-Encoding` gets (a browser's list, weights, `identity`, `deflate`, `zstd`, none); an answer under 1 kB and a small error left as they are; `Vary: Accept-Encoding` beside `Vary: Origin`, and the exposed CORS headers unchanged; a kept answer with one `ETag` for all three encodings, equal to the tag of the uncompressed bytes, its 304 (the tag, `W/`, a list) with no body and no encoding, and `HEAD`; a route marked `@NoCompression()` that holds a secret beside text the caller chose: never compressed, `no-store`, the same length whatever the guess, its errors too, and `GET /v1/config`; both decorators on one handler refused in either order; a streamed CSV; an event stream; an answer that already has a `Content-Encoding`; a compressed request body refused with a 400; text that starts with `x ` (it looks like a zlib stream) really compressed; a request with `x-no-compression` left alone; a `HEAD` with the headers of the uncompressed `GET`; over a real socket, the 50 kB answer with its `Content-Length` and the 500 kB one in chunks without it, a 304 and a `HEAD`; `RESPONSE_COMPRESSION` (default on, `off`, anything else refused); and the markers: model access (P2-38) keeps `@NoCompression()`, `@EmptyBodyAccepted()` and `@PerUserLimit` together, and no file of the API but `route-marker.ts` uses Nest's `@RouteConfig`.
- **The real routes on PostgreSQL:** `site-layout-db.test.ts` (the buildings with `br`, `gzip` and none, one tag, the 304 under each encoding, a 404 left alone, and `POST /v1/dev/token` never compressed), `model-access-db.test.ts` (model access asked with `Accept-Encoding: br, gzip` and a JSON content type with no body: no `Content-Encoding` and `no-store` on the 200, the 404 and the 503) and `explorer-export-abort-db.test.ts` (the CSV export of about 32,000 rows over a real socket: the same file through `br` and `gzip`, and both abort tests, mid-stream and before the headers, with no encoding, `br` and `gzip`, the export slot freed each time; its values are random digits so that the file is larger than the socket buffers also when compressed).
- **Sizes and cost:** `site-layout-perf.test.ts` (part `test (api-perf)`) sends the buildings (outlines of 50 points and of 500) and the models of the 20 x 40 project with each encoding in turn, 50 times each, with the settings the API runs, and prints the bytes, the p50 and p95 of the whole request, and the p95 of the compression alone on the same bytes (the processor time it adds). It fails when `br` or `gzip` sends more than a third of the bytes, when a compressed request is over the 200 ms limit, or when `br` is larger than `gzip` on the buildings (not held for the models: under 7 kB the two are within a few bytes).
- **Measured (indicative: the CI machine, 2026-12-29, 50 runs each, Brotli quality 4, gzip level 6; the times move from run to run, the bytes do not).** "Request p95" is the whole request through `inject`, the database read included; "compression alone" is the same bytes compressed with nothing else, which is the processor time compression adds.

  | Answer | Encoding | Bytes | Share | Request p95 | Compression alone, p95 |
  |---|---|---|---|---|---|
  | Buildings, 20 x 40, outlines of 50 points | none | 253,411 | 100% | 13.6 ms | — |
  | | gzip | 26,314 | 10.4% | 16.7 ms | 1.7 ms |
  | | br | 23,275 | 9.2% | 16.2 ms | 1.4 ms |
  | Buildings, outlines of 500 points (worst case) | none | 466,731 | 100% | 29.2 ms | — |
  | | gzip | 55,951 | 12.0% | 41.9 ms | 3.5 ms |
  | | br | 34,270 | 7.3% | 33.3 ms | 2.9 ms |
  | Models, 20 | none | 6,851 | 100% | 3.3 ms | — |
  | | gzip | 1,613 | 23.5% | 3.9 ms | 0.1 ms |
  | | br | 1,529 | 22.3% | 4.6 ms | 0.1 ms |

  **Why quality 4 (measured once, 2026-12-28, on the CI machine; indicative, not part of the CI run, because quality 11 alone took minutes of it).** Brotli on the worst case, compression alone: 4 gives 34,016 bytes in 2.5 ms, 5 gives 34,168 in 4.4 ms, 6 gives 34,584 in 5.4 ms, 11 gives 24,488 in 543 ms. So quality 4: the same bytes as 5 and 6 for half the time, and 11 is not for answers made per request. The request p95 of a large answer grows by more than the compression alone because an answer over 64 kB is compressed as a stream on the thread pool, not in one call (`10` "Compression").
- **Not tested here:** a proxy in front of the API (Q580). When one is added, check on the deployed environment that an answer has exactly one `Content-Encoding` and that `If-None-Match` still gets a 304 through it.

## CSV export send limit (P2-EXPORT-SENDLIMIT)
- **The timer, no database:** `apps/api/test/export-send-limit.test.ts`, with a response that is only an event emitter and a fake clock: cut at the limit and not before, once; one log line with the user id, the limit and the socket's bytes written (0 when the socket is gone) and nothing else; the timer cleared when the response is sent whole and when the client leaves; none started for a client that has left already; one timer an export; and `EXPORT_MAX_SEND_SECONDS` (230 by default, a whole number from 10 to 3600).
- **Over a real socket, on PostgreSQL:** `explorer-export-abort-db.test.ts` "the send limit": a client that stops reading is cut at a limit of 0.4 s with no encoding, `br` and `gzip`, its slot is freed, one line is logged that holds the user id and `sent_bytes` and nothing of the query, and the user can export again; a download that is read arrives whole under a limit of 2 s, and nothing is cut or logged after the limit has passed.
