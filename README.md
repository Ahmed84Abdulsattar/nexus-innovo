# Nexus by Innovo

Internal, read-only monitoring platform for construction sites across the UAE. Start with
[`CLAUDE.md`](CLAUDE.md) and [`docs/00-README.md`](docs/00-README.md).

## Requirements

- Node.js 22 LTS (`.nvmrc`)
- pnpm (version pinned in `package.json`, `corepack enable` or `npm i -g pnpm`)
- A local PostgreSQL 16: Docker (`docker compose up -d`) or, on Windows without Docker, `scripts/pg-local.ps1`
- For `pnpm db:check`: the PostgreSQL 16 client tools (`pg_dump`)

## Run locally

**One command, no Azure and no Entra** (local sign-in as a demo user, real local API, worker on fixtures):

Command Prompt (`cmd.exe`), from the repository folder:

```
cd C:\path\to\Nexus
pnpm install
powershell -ExecutionPolicy Bypass -File scripts\pg-local.ps1 start
pnpm dev:local
```

(`docker compose up -d` replaces the second command if you use Docker.) Then open http://localhost:5173, open the
user menu (top right) and choose "Sign in as Admin" (or Leadership, Project manager, Site user, Viewer). Ctrl+C stops
everything. `pnpm dev:local` checks PostgreSQL, builds the workspace packages, runs `db:migrate` and `db:seed` (the DATOMS
parameter list, the small local DATOMS scope, demo group roles, ten fictional sample projects and passwordless local logins), then starts the API (`AUTH_MODE=dev APP_ENV=local`, http://localhost:3000), the worker
(`DATOMS_LIVE=false`, fixtures) and the web app (`VITE_AUTH_MODE=dev VITE_USE_MOCKS=false`). It uses only the passwordless
local database URLs of `docs/04`. The ten sample projects (`db/seeds/dev-sample-projects.sql`) show in the portfolio at
once; projects that the catalogue sync links appear after the worker's first run. Local sign-in is described in `docs/08` section 7 and exists in no deployed environment.

Notes:

- Ports 3000 (API) and 5173 (web) must be free; `dev:local` checks and stops with a message if not.
- The first open of http://localhost:5173 can take a minute (Vite's cold start).
- **ArcGIS map:** set `ARCGIS_API_KEY` in the git-ignored `.env` (your own key, limited to `http://localhost:5173/*`, `docs/runbooks/arcgis-key.md` §4). `dev:local` passes it to the
  local API, which serves it through `/v1/config`; the web app has no key setting of its own. An old `VITE_DEV_ARCGIS_API_KEY` line in `.env` still works under `dev:local` (it prints one line asking you to rename it to `ARCGIS_API_KEY`).
  Without a key the map says "Map key not configured". The key is never printed.
- **Mocks only:** `pnpm --filter @nexus/web dev` (no API, MSW mocks on) serves sample projects and a config without a key, so the map there always says "Map key not configured". Use `pnpm dev:local` for the real map.
- The project list shows what `GET /v1/projects` returns for the signed-in user. The seeded database has the ten sample projects, and every role holds `all_projects` (ADR 0024), so every demo user sees all of them.
- `pnpm dev` is the root `turbo run dev` (web, API and worker together, no local sign-in; the web app keeps its MSW mocks).
  Use `pnpm dev:local` for the real API with local sign-in.

Manual steps (what `dev:local` does):

```
pnpm install
pnpm db:migrate # create the schema, then the passwordless local login users:
pnpm db:seed
pnpm dev        # web http://localhost:5173, api http://localhost:3000/health/live, worker (its jobs, on fixtures)
```

Copy `.env.example` to `.env` for local values (never commit it). `DATOMS_LIVE` defaults to false (fixtures).
`docker compose up -d` starts PostgreSQL 16 on `127.0.0.1:5432`.

## Database

Three logins, three variables (`docs/04-tech-stack.md`): `DATABASE_ADMIN_URL` for `pnpm db:migrate`,
`db:seed` and `db:check`; `DATABASE_URL` for the API; `WORKER_DATABASE_URL` for the worker. With
`APP_ENV=local` the first and last fall back to `DATABASE_URL`; elsewhere they are required. `pnpm db:migrate` also
writes `APP_ENV` into the database as an environment marker, and every dev seed refuses unless the marker says `local`
or `dev`, so a prod database cannot be seeded with demo data (`docs/06` section 8).
Migrations are in `db/migrations`, the target schema in `db/schema.sql`, and everything else (commands,
how to write a migration, the 100-site benchmark) in [`db/README.md`](db/README.md).
Integration tests that need PostgreSQL run when `TEST_DATABASE_ADMIN_URL` is set (CI does) and are
skipped with a warning otherwise.

## Azure

The dev and prod environments are Bicep in [`infra/`](infra/) (one template, one parameter file per environment).
How to deploy, the Key Vault secrets and the checks: [`docs/runbooks/azure-environment.md`](docs/runbooks/azure-environment.md).

## Checks (definition of done)

```
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

`pnpm format` rewrites formatting; CI also runs `pnpm format:check`.

Browser tests against the real local API and PostgreSQL (CI runs them too, in `e2e.yml`): `E2E_PORT=5401 E2E_API_PORT=3401 pnpm --filter
@nexus/web test:e2e:api`. Each run creates its own database `nexus_e2e_api_<API port>` and drops it at the end, so
runs with different ports can go in parallel, from several worktrees too. See `docs/14-testing-quality.md`,
"Real-API browser tests".

## Layout

See [`docs/05-file-structure.md`](docs/05-file-structure.md). Shared tsconfig, ESLint and Vitest presets
are in `packages/config`; the import-boundary lint rules (ArcGIS, DATOMS client, connectors) and their
tests are there too.

## Commits and PRs

Conventional Commits (checked by commitlint). Branch and PR title start with the backlog ID, for
example `S0-01 monorepo skeleton`. Merge with merge commits, not squash.
