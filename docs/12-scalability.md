# 12 · Scalability

**Now:** fewer than 500 users, and a small DATOMS demo fleet of under 500 assets (generators and tower cranes), with 1 pilot site growing to all DATOMS sites.
**Design target without redesign:** 5,000 users, 500 sites, 20,000 assets. Storage and DATOMS credits grow through the **planned** steps in section 2 (N-02).
**Rule:** build for now, but never make a choice that blocks the target. Scale by turning knobs, not by rewriting.

> **Credits are not a constraint for the pilot.** DATOMS sizes its caps by F, the fleet rounded up to 500 with a **minimum of 500**. With under 500 assets, F = 500, and one full-fleet 60 s poll uses at most 62.5% of the 5-minute cap, the tightest one (less while the fleet is below 500; the 30-day cap was dropped by the DATOMS reference of 21 Oct 2026). Credits become a planning item when the fleet grows (monthly allowance Q5, growth policy Q14) or if a second environment polls the full fleet (ADR 0005 prevents this).

## 1. Why this design scales
| Pressure | Why it doesn't break |
|---|---|
| More users | Users read only Nexus's DB, through the API (phase 1 refreshes open screens every 60 s, ADR 0017; Web PubSub push is deferred). DATOMS calls stay the same for 1 user or 5,000. The API is stateless, so add replicas. |
| More sites / assets | One bulk call covers 500 assets (ADR 0010: the bulk endpoint is the only telemetry source). Pages grow linearly (20,000 assets = 40 calls per minute, under the 240/min limit). **Credits grow linearly too:** 43,200 per asset per month at 60 s, which is 864 M at 20,000 assets. The levers are the monthly allowance (Q5, Q14) and per-type poll intervals (ADR 0006). Catalogue sync is automatic. |
| More data | Daily partitions, rollups and retention by partition drop (5-minute rollups kept 60 days). Charts read rollups, never raw packets, for ranges over 6 h. Raw packets need the planned storage step from about 5,600 assets (section 2). |
| More sensor types | Generic parameter model (jsonb), auto-discovered dictionary, generic UI rendering |
| More data sources | Connector interface; `source_system` + `external_id` on every row |
| More features | Modules with their own tables and permissions; feature flags; reserved routes |
| More developers | Monorepo with clear ownership (CODEOWNERS), shared types, OpenAPI contract, ADRs, agents that read the same docs |

## 2. Capacity plan: what to turn up, and when
| Trigger (measured) | Action | Effort |
|---|---|---|
| API p95 > 300 ms or CPU > 70% | Raise Container Apps max replicas (already autoscaling) | config |
| DB CPU > 60% sustained | Scale up the Postgres SKU (General Purpose → Memory Optimised) | config |
| Mostly read load on the DB | Add a **read replica**; route history and explorer queries to it | small (a second Kysely pool) |
| Front Door or App Gateway added in front of the API | Change `TRUST_PROXY` from `1` to `2`, **only with the conditions in docs/08 section 6**: the ingress must accept traffic from the front proxy alone (Front Door: `AzureFrontDoor.Backend` service tag restriction plus an `X-Azure-FDID` check; App Gateway: internal-only Container Apps environment). It is a network-exposure change and needs its own security review (Q20, ADR 0008). Otherwise the audit IP and the per-address limit see the front proxy's address | config + review |
| More than 3 API replicas, or auth/lookup cache misses | Add **Azure Cache for Redis** for AccessContext, `latest_packet` and summaries | small |
| 60 s refresh load (ADR 0017) above what the API replicas or the DB serve within N-04, or a project whose asset list is many pages | Build push (`docs/proposals/live-push-plan.md`, ADR 0017 "How to reverse"); before that, scale the API out and check the refreshed queries use their indexes | medium |
| (After push is built) more than ~800 concurrent live connections (1 Standard unit = 1,000) | Raise Web PubSub units (1 unit per 1,000 connections) | config |
| (After push is built) Web PubSub outbound message units above the included daily quota | Check the messages are still slim (`10-api-design.md`); join project groups only while a project page is open | small |
| Poll takes more than 30 s (≈ 10k+ assets; DATOMS page latency still to be measured, Q13) | Process pages in parallel (2–4 at a time, within the 240/min limit); keep one leader. Record the measured page latency here after the S2 CLI run. | small |
| 422 halving keeps pages below 500 rows (learned page size in `integration.cursor`) | Check the request count stays under 240/min (125-row pages need 160 requests at 20,000 assets); ask DATOMS for the size bound (Q13) | small |
| Monthly credit use > 80% of the allowance, or fleet growth above what the allowance covers at 60 s | Set a longer `asset_type.poll_interval_seconds` for the types Innovo chooses (ADR 0006, Q14), or buy a higher tier | config |
| 5-minute closed-bucket refresh takes more than 30 s (≈ 10,000+ assets; ~45 s estimated at 20,000), or rollups use more than 30% of DB CPU | Build 5-minute stats **in the worker's memory** from the packets it writes, keeping the SQL function as the recovery path (new ADR; reverses part of ADR 0007) | medium |
| Hourly rollup close takes more than 5 min | Smaller batches spread over the hour, or compute 1 h in memory as well (same ADR) | small |
| Raw packets > 1 TB (≈ 5,600 assets at 90 days with the benchmark's row size), or long scans | Lower raw retention (Innovo decides, Q15); turn on the archive to Blob Parquet (deferred, ADR 0008); query the archive through a separate analytics path | medium |
| Rollup storage keeps growing after the S2/S3 re-benchmark with real fixtures | Decide on a more compact rollup `stats` format (ADR) | medium |
| 20,000 assets, or second-level data | Move raw telemetry to Azure Data Explorer, or self-managed TimescaleDB / Tiger Cloud (ADR). Keep rollups and latest in Postgres. The API repository interface hides the change. | medium |
| ArcGIS usage (basemap sessions / tiles, elevation, 3D scene layers) > 80% of the plan from Q4 | Check the map only loads on map routes and views aren't re-created; move to a higher ArcGIS plan. Estimate before rollout: about 1,000 daily users × 3 map loads ≈ 3,000 map loads a day (~90,000 a month) at 5,000 users. Measure view loads in App Insights. | config / licence |
| Innovo needs edge security or a custom domain (Q20) | Add Azure Front Door + WAF (deferred, ADR 0008) | small |
| DATOMS streaming / webhooks | Add an ingest endpoint or subscriber plus Azure Service Bus, with consumers writing the same tables (ADR) | medium |
| A team owns one module full-time | Split that module into its own service (its tables are already separate) | medium |

## 3. Load and scale tests (must exist before go-live)
- **API:** k6 with 1,000 virtual users (2× the current users, all online) doing the realistic mix (portfolio, project page, asset panel, trend). Targets in `02-requirements-phase1.md` N-04.
- **Worker:** the fixture replay generator at 100 sites / 5,000 assets, then 500 / 20,000. Targets per job:
  - poll plus writes: under 30 s per poll;
  - 5-minute closed-bucket refresh: under 30 s per bucket;
  - hourly close: under 5 min;
  - daily close: under 15 min.

  Missing a target hits the matching trigger in section 2.
- **Refresh (ADR 0017; Web PubSub clients only once push is built):** the k6 mix includes the 60 s refresh of open screens, with the tab visible. Per open **project page** and minute: the project (header), the equipment and energy summaries, one request per loaded page of the asset list (500 assets a page), and with `events.read` the project's recent events plus, with the asset panel open, that asset's events: about 4 to 6 requests for a typical site. Per open **portfolio**: the summary plus one request per loaded page of the project list (100 projects a page): 2 for up to 100 projects, 6 at 500. On every screen, the header bell adds `GET /v1/events/unread-count` once per user per minute for users with `events.read`. Hidden tabs ask nothing. 1,000 users on project pages are therefore about 83 to 117 requests per second (5 to 7 a minute each, bell included); the k6 mix includes the bell.
  - **Every loaded page is asked again.** A refresh of the asset list re-asks each page it has loaded (TanStack Query refetches an infinite query page by page), so the largest project costs most: 20,000 assets in one project would be 40 pages a minute per open page (`MAX_AUTO_PAGES`). Chosen deliberately: re-asking only the first page would leave every pin after the first 500 as it was, with no sign that it is older than the rest, which hard rule 1 and "nothing looks more current than it is" forbid. Real sites are far smaller (20,000 assets over 500 sites is about 40 per site; a large site of 2,000 is 4 pages), so the cost is small in phase 1. If one project grows past a few thousand assets, the fix is push or a "changed since" read, not a partial refresh (trigger row in section 2).
- **State of the k6 script (2026-12-16):** `tests/load/api-1000-users.js` does not do this mix yet. Only `/health/live` is on, two calls use routes that do not exist (`/assets/{id}/history`, `/projects/{id}/energy/trends`), and the events, the data issue reports and the 60 s refresh are missing (backlog S5-04b). Fix it before S8-01.
- **Proof of independence:** while load-testing the API with 1,000 users, the worker's DATOMS calls per minute must not change.
- Run these again at every major release and after any schema change on telemetry tables.
- **How to run:** scripts, thresholds and the fleet generator are in `tests/load/README.md` (S5-04).

### Load test results
Add one row per run (k6 summary kept with the PR or release notes).

| Date | Commit | Environment | Script and settings | Peak VUs | p95 latest / page / chart | Errors | Result |
|---|---|---|---|---|---|---|---|
| 2026-10-14 | S5-04 branch | local API | `api-1000-users.js`, `/health/live` only, smoke | 50 | 21 ms / n/a / n/a | 0% | pass (harness check only) |

## 4. Things that would break scalability (do not do them)
- Calling DATOMS from the API or the browser.
- Per-user DATOMS calls, or per-asset `data/latest` anywhere except the CLI (ADR 0010).
- A second environment polling the full fleet (ADR 0005).
- Putting parameter values in live push messages (ADR 0008).
- Charts over long ranges that read `telemetry.packet`.
- `SELECT *` on partitioned tables without a time filter.
- Storing one row per parameter per minute.
- Sticky sessions or in-memory state that must be shared across API replicas (beyond caches).
- Hard-coding sites, asset types or parameters.
- Running more than one poller without the leader lock.

## 5. Cost-aware defaults (for <500 users)
| Component | Start | Grow to |
|---|---|---|
| Container Apps API | 1–3 replicas, 0.5 vCPU / 1 GiB | 10 replicas |
| Worker | 1 replica, 1 vCPU / 2 GiB | 2 vCPU / 4 GiB |
| Postgres | General Purpose 2–4 vCores, 256 GB storage autogrow, HA in prod | Memory Optimised 8+ vCores + replica |
| Web PubSub | Standard, 1 unit (1,000 connections) | N units |
| Static Web Apps | Standard | — |

## 6. Deployment assertions for the infra (S0-02, S8-01)
The apps refuse unsafe settings at start-up, but the Bicep and the pipeline must also state these, so a mistake is caught at deploy time and not at 02:00:
- **`APP_ENV` is `dev` or `prod`** on every Container App (never `local`, never unset), and **`AUTH_MODE` is unset** (never `dev`). The API image is built with `pnpm --filter @nexus/api build`, which runs `scripts/check-api-dist.mjs` and fails if `apps/api/dist/dev` exists: the local sign-in code is not in the image at all (Q50). With `AUTH_MODE=dev` set anyway, the API stops with "the local sign-in module (src/dev) is not in this build".
- **`CORS_ALLOWED_ORIGINS`** is the exact web origin (the API refuses to start in dev or prod without it) and **`TRUST_PROXY`** is set (`1` behind the Container Apps ingress).
- **`DATOMS_MAX_SHARE_CEILING`** is set on the worker in every environment: `0.1` in dev, `1` in prod, explicitly (the worker refuses to start without it).
- **Database environment marker:** `pnpm db:migrate` runs with `APP_ENV=dev` or `prod` and writes it to the one-row table `public.nexus_environment` (`06` section 8; no superuser needed, the migration step runs as the database owner). For an existing database that has no marker yet the pipeline must pass `--confirm-database=<name>` once. The `dev-*.sql` seeds refuse unless it says `local` or `dev`; the API and the worker refuse to boot on a missing or different marker in dev and prod. A restore of a dump carries the marker.
- **Database principals (S8-01 L3; Q103 (a), `docs/runbooks/database-entra-auth.md`):** the API logs in as an Entra principal (its managed identity) that is a **member of `nexus_api` only**, and the worker as one that is a **member of `nexus_worker` only**. Neither may be a superuser, a member of `nexus_migrator`, a server administrator (`azure_pg_admin`), or hold `CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS`: both processes check this at boot in dev and prod and stop otherwise. Only the migration step uses an administrator: the migrate job's own managed identity.
- **Database sign-in without passwords:** `DATABASE_AUTH=entra` on the api, the worker and the migrate job; `DATABASE_URL`, `WORKER_DATABASE_URL` and `DATABASE_ADMIN_URL` are plain settings with an Azure PostgreSQL host, a role name, `sslmode=verify-full` once, **no password** and no query parameter outside `application_name` and `connect_timeout`; no `PGPASSWORD`; `AZURE_CLIENT_ID` is the app's own identity. `infra/scripts/release.mjs` checks this before every release, and the apps refuse a URL that breaks these rules. **Prod:** the release check also requires `DATABASE_AUTH=entra` on all three (one mode for all three in every environment) and reads that the server has password logins **off** (`postgresLocalLogins = false` from the first deploy); only `ALLOW_DATABASE_PASSWORD_MODE=true` lifts the prod rules, for the emergency way back, and it is printed loudly. **The logins the migrate job grants to:** with `DATABASE_AUTH=entra`, `DATABASE_API_LOGIN` and `DATABASE_WORKER_LOGIN` of the job are plain names, differ, and are exactly the logins in `DATABASE_URL` of the api and `WORKER_DATABASE_URL` of the worker; without it they are not set. `DATABASE_PASSWORD_ADMIN_LOGIN` (the login the job gives ADMIN OPTION on the Nexus roles) is set only with `DATABASE_AUTH=entra`, is never a login of an app, must equal the `administratorLogin` Azure reports for the server of `DATABASE_ADMIN_URL` with password logins on (asked in dev and prod; never lifted), and is refused in prod outside the way back. `NEXUS_BOOTSTRAP_ADMIN_GROUP_ID` is a plain group id, never a Key Vault reference. The template itself refuses `databaseAuth = 'password'` while `postgresLocalLogins` is `false`. A trigger keeps `core.setting` closed to any member of `nexus_api` except four editable keys (`06` section 8).
- **Real Flexible Server check (S0-02 / S8 checklist):** the Azure behaviour could not be tested here, so once, on the first real Flexible Server, run `pnpm db:migrate` and `pnpm db:seed` (the migrate job, signed in as its managed identity, an Entra administrator of the server; `APP_ENV=dev`) and confirm that (1) the migrations, `roles.sql` and the marker insert succeed, (2) `public.nexus_environment` is owned by `nexus_migrator`, (3) the API and worker Entra logins pass the boot check (and the other points of `database-entra-auth.md` section 10), and (4) `db/test/environment-marker.test.ts` ("non-superuser database owner") matches what the server does.
- **Image build:** the API Dockerfile must build from a context that honours the repository `.dockerignore` (`apps/api/src/dev` is listed there), run `pnpm --filter @nexus/api build` (it fails if `dist/dev` exists), and copy only `dist` into the final stage. Never `COPY src`, and never copy a `.env`. The entrypoint of every image (api, worker, and above all the migrate job, which signs in as an administrator) must **never run `env`, `printenv` or `set -x`**, nor log its environment or its database URL: Container Apps sends console output to Log Analytics.
