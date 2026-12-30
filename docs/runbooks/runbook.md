# Nexus runbook

- **For:** the people who run Nexus: backend, DevOps, on-call (backlog S9-01).
- **State:** written 2026-12-04, checked against the code on 2026-12-16. **Nexus is not deployed yet.** There is no Azure environment and no Entra app; the Bicep templates in `infra/` (S0-02, 2026-12-14) have not been deployed yet. Sections that depend on them are marked **[waiting for Azure]** or **[waiting for Entra]**. Everything else can be done on a developer machine today.
- **Rules that win over this file:** `CLAUDE.md` and `docs/`. If this runbook disagrees with them, they are right; fix this file.
- **Secrets:** this file holds no secret. Never paste a key, token or database URL into a chat, a log, a ticket or this file. Never open `.env` with an agent.

Related runbooks: `docs/runbooks/arcgis-key.md` (ArcGIS key: create, restrict, rotate, leak), `docs/runbooks/azure-environment.md` (build or change a dev or prod environment from the Bicep templates; Key Vault secret names). New team members start with `docs/runbooks/handover.md`.

---

## 1. The architecture in one page

```mermaid
flowchart LR
  U[Innovo staff] -->|HTTPS| WEB[apps/web<br/>React SPA]
  WEB -->|REST /v1 + Entra JWT| API[apps/api<br/>NestJS]
  WEB -->|tiles, 3D| ESRI[ArcGIS]
  WEB -. live push, deferred ADR 0017 .-> PUB[Azure Web PubSub]
  API --> DB[(PostgreSQL 16)]
  WK[apps/worker<br/>the only DATOMS caller] --> DB
  WK -->|read-only REST v4| DATOMS[DATOMS API]
  WK -. publish, deferred .-> PUB
```

- **Three apps, one database.** `apps/web` (static files), `apps/api` (stateless, scales out), `apps/worker` (exactly one replica runs the jobs, through a leader lock). One PostgreSQL 16 with native partitions and Nexus rollup tables. No TimescaleDB, Kafka, Redis or Kubernetes (ADRs 0001, 0003, 0004).
- **Only the worker calls DATOMS** (hard rules 2 and 4). The API and the browser read Nexus's database only. So 5 users and 5,000 users cause the same DATOMS traffic.
- **Telemetry comes only from the DATOMS bulk endpoint** (`POST /assets/telemetry/latest/query`, ADR 0010). **Status, position and the asset's site come from the Asset List** (`GET /assets`) every 60 s (`docs/07` §3.6). **Notifications come from DATOMS Customer Events** (`GET /events`, ADR 0015).
- **All DATOMS knowledge is in `packages/datoms-client`**, and every field name is in `packages/datoms-client/src/mapping.ts`. `packages/connectors/*` turns it into a source-neutral connector.
- **Data shown as reported.** Nexus stores DATOMS values and labels unchanged. Colours come from `telemetry.status_map` (data). "Stale" and "No data for 24 h" are freshness labels, never statuses (ADR 0013).
- **Access.** Every API endpoint has a permission check, and every project read is scoped (`withProjectScope`). An out-of-scope project answers 404 (`docs/08`).
- **Cloud plan (Azure UAE North) [waiting for Azure]:** Container Apps (api, worker), Static Web Apps (web), Flexible Server for PostgreSQL 16, Web PubSub, Key Vault, Application Insights, Container Registry. All defined in Bicep under `infra/`, deployed by GitHub Actions with OIDC (`docs/03` §6, `docs/04`).

**Built today:** the portfolio map, the project page, the equipment table, the device card, the energy page, the data explorer with CSV export, Notifications (DATOMS events, with the bell), "Report a data issue" with the recipients' list, and the admin screens for users, projects, linking and integration health. Open screens ask the API again every 60 s (ADR 0017), the device card and the equipment table too (S4-06b). The worker has seven jobs (section 4); the seventh, for Autodesk, runs only when the five `AUTODESK_*` variables are set, and `core.source_system.enabled` of `autodesk_forma` is its kill switch (Q717).

**Not built yet:**

- live push (S4-02, deferred by ADR 0017; the 60 s refresh of S4-06 replaces it in phase 1);
- a settings screen and its API route (section 10);
- Entra sign-in: the app registrations (S0-04) and the MSAL code in the web app (S0-08);
- anything in Azure: the Bicep is written (S0-02) but not deployed; S0-03 (deploy), S0-07, S7-02, S7-05 and S8-02 are to do.

Smaller gaps are in `docs/source/backlog.md`, "Open gaps found on 2026-12-16".

## 2. Environments

There are only two cloud environments, dev and prod. There is no test or staging environment (ADR 0008).

| | local | dev [waiting for Azure] | prod [waiting for Azure] |
|---|---|---|---|
| Purpose | A developer's machine | Shared integration | All users, and the pilot (only pilot users are assigned to the Entra app during S9) |
| Start | `pnpm dev:local` | Automatic deploy on merge to `main` (planned) | Manual approval (planned) |
| DATOMS data | Fixtures (`DATOMS_LIVE=false`) | Fixtures, or a small id-mode subset of live DATOMS | Live, **full fleet**. The only environment that polls the whole fleet (ADR 0005) |
| `budget.max_share` / `DATOMS_MAX_SHARE_CEILING` | 0.1 / 0.1 | 0.1 / 0.1 | 1.0 / 1 (set explicitly) |
| `poll.subset_external_ids` | Seeded list of fixture ids | A short list | `null` (full fleet) |
| Sign-in | `AUTH_MODE=dev` demo users (local only) | Entra, dev app registration | Entra, prod app registration |
| Live updates | 60 s refresh from the API | The same; no Web PubSub in phase 1 (ADR 0017) | The same |
| Database | Local PostgreSQL 16, marker `local` | Own Flexible Server, marker `dev` | Own Flexible Server, zone-redundant HA, marker `prod` |

- dev and prod must be **different PostgreSQL servers**, because database roles are server-wide (`docs/06` §9).
- The database has an environment marker, `public.nexus_environment`. The API, the worker and the dev seeds refuse a database whose marker does not match `APP_ENV` (`docs/06` §8 and §9).
- **Today's DATOMS key.** The provisional test key expired on 10 Nov 2026 (DATOMS now answers 401 `INVALID_TOKEN`). A new key with four permissions (assets read, `bulk_latest_telemetry_read`, sites read, `events_read`) has been requested (Q77). **Until it arrives, every environment runs on fixtures.**

## 3. Run Nexus locally

Prerequisites: Node.js 22 LTS, pnpm, the PostgreSQL 16 client tools (`pg_dump`, for `pnpm db:check`), and either Docker or the portable PostgreSQL of `scripts/pg-local.ps1`.

**One-time setup on Windows without Docker** (from `scripts/pg-local.ps1`):

1. Download the PostgreSQL 16 "zip binaries" from EDB and extract its `pgsql\` folder to `%LOCALAPPDATA%\Programs\pgsql-16`.
2. Create the data folder:
   `initdb -D %LOCALAPPDATA%\nexus\pgdata -U nexus --auth=trust --encoding=UTF8 --locale=en-US`
3. In `pg_hba.conf`, keep only the two loopback `trust` lines. In `postgresql.conf`, set `listen_addresses = 'localhost'`, `timezone = 'UTC'` and `log_timezone = 'UTC'`.
4. Start the server, then create the database:
   `psql -h localhost -U nexus -d postgres -c "CREATE DATABASE nexus"`

**Every session:**

```
powershell -ExecutionPolicy Bypass -File scripts\pg-local.ps1 start     # or: docker compose up -d
pnpm install
pnpm dev:local
```

`pnpm dev:local` (`scripts/dev-local.mjs`) does the following:

1. It checks that PostgreSQL answers on `localhost:5432`.
2. It builds the workspace packages.
3. It runs `db:migrate` and `db:seed` with `APP_ENV=local`.
4. It starts three processes:
   - the API on `http://localhost:3000` (`AUTH_MODE=dev`);
   - the worker, **always on fixtures** (`DATOMS_LIVE=false`, ceiling 0.1);
   - the web app on `http://localhost:5173`, with the mocks off.

Open `http://localhost:5173`, open the user menu and choose **Sign in as Admin** (or Leadership, Project manager, Site user, Viewer). Ctrl+C stops everything. Ports 3000 and 5173 must be free; the script stops with a message if they are not. Use `pg-local.ps1 stop` or `status` for the database.

**The ArcGIS key.**

- Create your own developer key with only the Basemaps and Elevation privileges.
- Restrict it by referrer to `http://localhost:5173/*` **only**. The referrer rule blocks other ports, so the real map works only on 5173.
- Put it in the git-ignored root `.env` as `ARCGIS_API_KEY`. `dev:local` passes it to the API, which serves it through `GET /v1/config`.
- Without a key the map says "Map key not configured", and the rest of the app works.
- Full steps: `docs/runbooks/arcgis-key.md` §4.

**Fixtures versus live DATOMS.**

- `DATOMS_LIVE=false` (the default, and always under `dev:local`): the worker reads recorded responses from `packages/datoms-client/fixtures/`. Nothing leaves the machine.
- `DATOMS_LIVE=true` calls DATOMS. Use it only when someone has approved a live run, and only with a key you are allowed to use (Q77). Rules:
  - The key is `DATOMS_TOKEN` in your git-ignored local `.env`. It is never in code, docs, fixtures, logs, prompts or commits.
  - **Outside prod, a live run needs `poll.subset_external_ids` to be a list.** The dev seed sets it. Otherwise each tick fails closed and reads nothing.
  - The ceiling is 0.1, so a local worker can never use more than a tenth of the organisation's quota.
  - To check a key, **run `pnpm keys:check datoms` first** (section 12b): one call per permission, no fixture.
  - Prefer the CLI for one-off checks. It makes one call per command:
    `DATOMS_LIVE=true pnpm --filter @nexus/datoms-client live -- --env-file <path-to-.env> list | latest <id> | bulk <id>...`
    Fleet mode needs `--fleet`. The CLI is the only code allowed to call `data/latest`.
- A live local worker: run `pnpm --filter @nexus/worker dev` with `DATOMS_LIVE=true` set on the command line, not through `dev:local` (which forces fixtures).

**Checks before any merge** (definition of done):

```
pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm build
```

Database tests run only when `TEST_DATABASE_ADMIN_URL` is set, for example `postgres://nexus@localhost:5432/postgres`. Browser tests against the real API: `E2E_PORT=5401 E2E_API_PORT=3401 pnpm --filter @nexus/web test:e2e:api`. Each run uses its own `nexus_e2e_api_<port>` database (`docs/14`).

## 4. Worker jobs and their cadence

All jobs run in `apps/worker`, **on the leader only**, and never overlap themselves: a tick that finds its job still running is skipped. Each run writes one row to `integration.sync_run` (`ok`, `partial`, `failed`, `skipped` or `running`), which the integration health page reads. Details: `docs/07` §5.

| Job (`sync_run.job`) | Cadence | What it does | Calls DATOMS? |
|---|---|---|---|
| `catalogue_sync` | On start, then every `catalogue.interval_minutes` (60). An early run when the poll sees unknown ids, at most once per 5 min | Walks List Sites first (D21-06; only when `catalogue.sites_enabled` is on), then `GET /assets?lifecycle_status=all`. Upserts names, nameplate, category, reported site and lifecycle label. Links sites and assets to projects (ADR 0012), writes linking to-dos, and retires assets safely (never deletes) | Yes, Asset List and List Sites: 1 request per 1,000 assets or sites. No bulk credits |
| `asset_state` | Every `poll.asset_list_interval_seconds` (**60 s**), and an early run after each catalogue sync | Walks the Asset List again. Writes status and position **on change only**. A new status label creates a `status_value` to-do | Yes, Asset List |
| `live_poll` | Every `poll.interval_seconds` (**60 s**), times the budget slow-down; per asset type if `asset_type.poll_interval_seconds` is set (ADR 0006) | Bulk endpoint: fleet mode when every asset is due, else id mode (or the subset). Writes `telemetry.packet` and `latest_packet` only for newer `data.time`. Unknown ids request an early catalogue sync | Yes, bulk credits |
| `rollup` | On start (catch-up), then every poll interval | SQL rollups once per **closed** 5-minute bucket (ADR 0007), then the hour, then the Dubai day. Re-runs closed buckets that got late packets. Catches up over several ticks after an outage. An idle tick writes no row | No |
| `maintenance` | On start, then daily at 02:00 Dubai | Creates partitions ahead (daily 7 days, monthly 2 months). Drops partitions past retention (clamped to safe minimums). Prunes `sync_run`. Then `ANALYZE` of the partitioned parents `events.event` and `events.event_read` (step `analyze`, Q734, migration 0039). Warns when tomorrow's partition is missing | No |
| `events_sync` (D21-03f) | Every `events.poll_interval_seconds` (60 s) for the recent window, plus an hourly 24 h sweep (ADR 0015) | Reads DATOMS Customer Events into `events.event`, as reported. A live worker outside prod reads them only with `DATOMS_EVENTS_NONPROD=true` | Yes, events quota |
| `bim_source_sync` (P2-28) | Only when the five `AUTODESK_*` variables are set. On start, then every `bim.source_poll_minutes` (15, migration 0032) | Reads the versions of the tracked model files from Autodesk (`apps/worker/src/jobs/bim-source-sync/bim-source-sync.job.ts`). Isolated: it never delays the DATOMS poll | No. It calls Autodesk |

- Retention defaults: raw packets 90 days, 5-minute rollups 60 days, hourly 5 years, daily forever, audit log and events 730 days, `sync_run` 90 days (`docs/02` N-10, `docs/06` §4). **Q15 must be answered before prod day 90**, when the first raw partition is dropped for good.
- A status change reaches the database within about 60 s (the `asset_state` cadence). A value reaches it within about one poll interval.

## 5. DATOMS limits and the budget tracker

The limits are in `docs/07` §1, §2 and §4, from the DATOMS reference of 21 Oct 2026. **Never raise a limit in code.**

**Bulk credits** are **organisation-wide**: every key and every environment in Innovo's org spends from the same caps. F is the fleet size rounded up to 500 (minimum 500). Today F = 500 (74 assets in the 2026-10-22 recording).

| Window | Credit cap | A 60 s full poll of N = F uses |
|---|---|---|
| 1 min | 4F | 25% |
| 5 min | 8F | 62.5% (the cap that binds) |
| 1 hour | 100F | 60% |
| 24 h | 2,500F | 58% |

There is no 30-day cap. A **monthly allowance** from Innovo's contract can be set as `DATOMS_MONTHLY_CREDIT_ALLOWANCE` (blank means no bound until Q5 is answered).

**Request limits** are **per API key and organisation** (not per IP). Every process that uses the same key shares them.

| Group | Limit |
|---|---|
| Bulk | 240 per minute |
| Asset List | 60 per minute |
| List Sites | 60 per minute |
| Customer Events | 30 per 5 min, 300 per hour, 4,000 per 24 h, at most 2 at once (Nexus uses 1) |
| `data/latest` (CLI only) | 8 per 5 min, 80 per hour and 1,500 per 24 h, per asset |

**What the budget tracker does** (`packages/datoms-client/src/budget.ts`):

1. Every cap is multiplied by the effective share, `min(budget.max_share, DATOMS_MAX_SHARE_CEILING)`. The ceiling is an environment variable on purpose, because the API role can write `core.setting`.
2. Before each call it estimates the cost. If the call would pass **90%** of any window, it **waits or skips** the tick (a `skipped` run).
3. Above **80%** of any window, every interval is multiplied by 2, then by 5 (60 s becomes 120 s, then 300 s). It returns to normal when the window clears.
4. After each call, the `X-RateLimit-*` headers from DATOMS are the truth. Nexus is never assumed to be the only consumer.
5. Every call is saved in `integration.api_call`, so a restart does not forget usage. The tracker restores the last 30 days at start.
6. Error handling:

   | Response | What the worker does |
   |---|---|
   | 422 from bulk | Halves the page (or splits the id list) and resumes. A smaller page size is remembered only after it worked (never below 50) |
   | 429 | Pauses **that request group only** until `Retry-After`. The pause is saved, so it survives a restart. A pause over 120 s skips the tick and logs `datoms_retry_after` |
   | 5xx and network errors | Back off with jitter (1, 2, 4, 8 s, at most 5 tries). A 503 with `Retry-After` waits the longer of the two (at most 15 minutes) |
   | 401, or 403 from the Asset List or bulk | Pauses **all** DATOMS jobs for 15 minutes (`DatomsAuthGate`, in memory) |
   | 403 from List Sites or Customer Events | Switches off only that feature |

## 6. The integration health page and its warnings

`/admin/integrations` needs `admin.integrations`. It reads Nexus's database only (`GET /v1/admin/integrations/health`) and refreshes every 60 s.

- **One card per job:** last run and status, duration, last success, 24 h counts, the last error, and the warning codes of the last 24 h. The live poll card also shows the lag (now minus the newest packet time). The rollup card shows the "done through" watermarks.
- **Red alert:** the live poll has no `ok` or `partial` run in the last 5 minutes, or has never completed (R-61). This is the only state the page works out itself.
- **Budget panel:** calls, credits, errors and 429s for 1 h, 24 h and 30 d, from `integration.api_call`, plus the configured `budget.max_share` and the newest rate-limit headers. The worker's ceiling is not visible here (Q61), so the page shows no percentage.
- **To-dos:** the open linking to-dos by kind (`site`, `asset`, `asset_type`, `status_value`), with links to `/admin/linking`.
- **Run history:** per card, with a drawer for each run's stored details.

A **warning** makes a run `partial`. It is also logged as the event `nexus.sync.warning` (metric attributes `code` and `job`). Warnings are Nexus operational messages; they are never shown to users as alerts.

| Job | Code | Meaning | What to do |
|---|---|---|---|
| catalogue | `incomplete_walk` | The asset walk did not see exactly `pagination.total` unique ids (DATOMS page order is not guaranteed). Nothing is retired from that walk | Nothing if it is rare. If it repeats, check DATOMS and `invalid_rows` |
| catalogue | `retire_blocked` | More than 5% of assets would be retired at once, so none were | Check DATOMS for a mass deletion or an outage. Ask DATOMS before you change `catalogue.retire_max_fraction` |
| catalogue | `duplicate_ids`, `invalid_rows`, `capped` | DATOMS sent repeated ids, rows that failed validation, or more than the row caps (page limit, 20,000 in total). The walk counts as incomplete | `capped` at fleet growth needs a code change and review. Otherwise report it to DATOMS |
| catalogue | `creation_capped` | More new projects from sites than `linking.max_projects_created_per_run` (10). The rest wait for the next run | None |
| catalogue | `site_retire_blocked` | Sites are missing from the DATOMS list, but a safety stop kept them all (`reason` in the run; `07` section 6). It repeats on every run while a replaced site id stays missing | Check in DATOMS that the site is really gone. Then an admin with all projects uses "Retire this site" under Linking, DATOMS sites, filter "Missing from the list" (the warning on integration health links there). Not for `empty_walk`: ask DATOMS |
| live poll | `unknown_ids` | Bulk rows for ids the catalogue does not know yet. An early catalogue sync was requested | Normal after DATOMS adds assets |
| live poll | `future_ts` | A packet time more than 10 minutes ahead of the server clock was rejected | A device clock problem at DATOMS. Report it if it persists |
| live poll | `history_skipped` | A packet older than the oldest partition: the latest value was written, the history row was not | Normal for "frozen" assets (Q49) |
| live poll | `invalid_rows` | Bulk rows that failed validation | Report it to DATOMS with the time |
| live poll | `parameter_flood` | Too many new parameter keys in one tick; some were skipped | Check what DATOMS started sending |
| live poll | `late_truncated` | More than 100 closed buckets got late packets in one tick. Only the oldest 100 are recorded, so the rollups miss the late packets of the others until the repair reaches them (Q57) | Nothing if it is rare. The rollup job repairs those buckets by itself: about once an hour it looks for late packets their rows miss and refreshes at most 24 buckets a run (`repairBuckets` in the rollup run; `07` section 5), so a large backlog takes several hours. It looks at most 7 days back in arrival time. Note the time and tell a backend developer if charts still miss values a day later, or if the rollup shows `step_failed` |
| live poll | `slow_poll` | The poll took longer than its interval, so the next tick was skipped | Check DATOMS latency (`duration_ms` in `api_call`) and database load |
| any DATOMS job | `budget_share_clamped` | `budget.max_share` is above the worker's ceiling; the ceiling was used | Fix the setting or the environment, whichever is wrong |
| any DATOMS job | `datoms_retry_after` | DATOMS asked for a pause longer than 120 s | See incident 7.2 |
| asset state | `setting_invalid` | A privacy list is missing or invalid. Positions are not stored (fail closed) | Fix `privacy.location_reviewed_category_ids` (section 11) |
| rollup | `backlog`, `slow_tick` | Catching up after an outage, over several ticks | Watch that it shrinks |
| rollup | `unit_parked` | A bucket failed repeatedly. It is retried about once an hour | Look at the run's error. A permanent SQL error needs a code fix |
| rollup | `retention_skipped`, `late_overflow`, `retry_overflow`, `cursor_invalid`, `step_failed` | Retention already dropped the source data, too many late buckets, too many retries, a damaged cursor (replaced), or a failed step | Read the run details. These are rare; investigate each one |
| maintenance | `partition_missing` | Tomorrow's (or next month's) partition does not exist. **Inserts will fail when the day starts** | **Urgent.** Check that the worker runs and is the leader, and read the maintenance error. Restart the worker to run maintenance at start |
| maintenance | `step_failed` | Creating, dropping, pruning or reading settings failed | Read the message (error name and SQLSTATE only) |
| events | `events_forbidden`, `events_disabled` | The key lacks `events_read`, or events are switched off. Only notifications stop | Get the key permission (Q77) |
| events | `unresolved_entities`, `total_capped`, `window_shrunk`, `invalid_events`, `event_time_changed`, `backfill_limited` | Event details (ADR 0015) | See `docs/sprints/D21-events.md` |

## 7. Common incidents

Read-only SQL can be run by anyone with read access. **Never write to the database by hand in prod** except where this runbook says so, and then as the administrator, with a second person watching.

```sql
-- The last runs of every job
SELECT job, status, started_at, finished_at, lag_seconds, api_calls, credits_used, error
FROM integration.sync_run ORDER BY started_at DESC LIMIT 30;

-- The last DATOMS calls (no token or body is ever stored)
SELECT at, endpoint, http_status, error_code, credits, duration_ms, rate_limit
FROM integration.api_call ORDER BY at DESC LIMIT 30;
```

### 7.1 DATOMS answers 401 or 403 (expired or wrong key)

- **Symptoms:**
  - The `live_poll`, `asset_state` and `catalogue_sync` runs are `failed`.
  - `api_call` shows 401 (for example `INVALID_TOKEN`) or 403.
  - All DATOMS jobs pause for 15 minutes, then try again.
  - The red alert appears after 5 minutes.
- **Causes:**
  - **401:** the key expired or was revoked (the provisional key expired on 10 Nov 2026).
  - **403 on every endpoint:** wrong `DATOMS_ORG_ID`. It must be Innovo's numeric org id, `20283`.
  - **403 on one endpoint only:** the key lacks that endpoint's permission (Q77).
- **What to do:**
  1. Do not retry in a loop. The worker already waits.
  2. Check `DATOMS_ORG_ID` and that the right secret version is in use.
  3. Get a valid key from DATOMS and rotate it (section 12).
  4. Restart the worker. The 15-minute pause is in memory, so a restart clears it.
  5. Check that the next runs are `ok`.

Users keep seeing the last values with their times while this is going on.

### 7.2 429s and pauses

- **Symptoms:** `api_call` rows with 429, `skipped` runs, warnings `datoms_retry_after`, intervals slowed down (×2, ×5), a growing lag on the live poll card.
- **Causes:** another consumer is using the same quota:
  - another environment, or a CLI run on the same key (request limits are per key);
  - another Innovo integration (credits are org-wide);
  - a fleet that grew past F.
- **What to do:**
  1. Stop any CLI or local live run.
  2. Check `budget.max_share` and `poll.subset_external_ids` in every non-prod environment (ADR 0005).
  3. Do not lower the waits or raise limits. The pause is per group, so a 429 on the Asset List never stops the bulk poll, and the reverse.
  4. If the fleet grew, re-check the credit maths (section 5) and Q5 and Q14 with the business owner.

### 7.3 Stale data

- **Symptoms:** users see "Stale" or "No data for 24 h" on many assets, or the red alert shows.
- **Steps:**
  1. **Is the worker running and leading?** Look for new `sync_run` rows. If there are none, see 7.4.
  2. **Is DATOMS up?** Look at `api_call` (5xx, timeouts, `http_status` 0). If DATOMS is down, the screens keep the last values with their times. Nothing to fix in Nexus. Tell users if it lasts.
  3. **Are only some assets stale?** That is usually the device or DATOMS. Some assets have been "frozen" since September or October 2026 (Q49). Nexus shows them as old and never hides them. Report new ones to DATOMS with the asset ids.
  4. **Is the poll being skipped?** Look for `skipped` runs (budget, see 7.2), `slow_poll`, or failures.
  5. A status change shows within about 60 s (the `asset_state` job). Values follow the 60 s poll. Open screens ask the API again every 60 s (ADR 0017), so a change shows within about two minutes. The device card and the equipment table refresh the same way (S4-06b).

**After an outage there is no history backfill** (ADR 0010; S3-04 is on hold). The gap stays a gap in charts, and coverage shows it. That is correct.

### 7.4 The worker leader lock

- **How it works:**
  - The worker takes `pg_try_advisory_lock(hashtext('nexus-worker-leader'))` on its own direct connection.
  - Only the holder runs jobs. Another replica checks again within a minute.
  - The lock ends with its session, so a crashed leader never blocks the next one.
  - After a database failover the leader drops the lock and takes it again.
- **Symptoms of trouble:** no `sync_run` rows at all, or a worker log saying it is not the leader.
- **Checks:**

  ```sql
  SELECT l.pid, a.usename, a.application_name, a.client_addr, a.backend_start, a.state
  FROM pg_locks l JOIN pg_stat_activity a USING (pid)
  WHERE l.locktype = 'advisory' AND l.granted;
  ```

  1. `WORKER_DATABASE_URL` must be a **direct** connection (port 5432). The worker refuses PgBouncer (6432), because a pooler could give two workers the lock.
  2. In Azure the worker Container App runs with min 1 and max 1 replica (`docs/03` §2).
  3. If a stuck session holds the lock and is not a running worker, end that session with `pg_terminate_backend(pid)`, as the administrator. The real worker takes the lock within a minute.
  4. Two workers by mistake are safe (only one leads), but fix the replica count.

### 7.5 Migrations

- **Rules:**
  - `db/migrations/0001_init.sql` is **frozen** (Ahmed, 2026-10-19).
  - Every schema change is a **new** migration (up and down) plus the matching `db/schema.sql` change, in the same PR.
  - **`pnpm db:check` must pass.** It applies every migration to one empty database, loads `schema.sql` into another, and compares them. It needs the PostgreSQL 16 `pg_dump`.
  - Never edit a merged migration.
- **Order:** node-pg-migrate refuses a migration whose number is lower than one already applied. Merge migrations in number order. **Never run `db:migrate`, `dev:local` or `test:e2e:api` from a branch with unmerged migrations against a shared database** (including your own `nexus` database), or that database will block the real order later.
- **Running:**
  - `pnpm db:migrate` needs `APP_ENV` (`local`, `dev`, `prod`) and connects with `DATABASE_ADMIN_URL`. Migrations run as `nexus_migrator`, then `db/roles.sql` is re-applied.
  - Rolling back with `down` or `redo` needs `--confirm-database=<name>`, except locally.
  - A first migration of an existing dev or prod database with no marker needs `--confirm-database=<name>` once.
- **If a migration fails in an environment [waiting for Azure]:**
  1. Stop. Do not edit the migration.
  2. Read the error. **A failed run can still have changed the database:** the migrations are committed before the environment marker and the grants are written. `docs/runbooks/release.md` section 5.1 shows how to find out. Until then the old worker stays stopped.
  3. Fix it forward with a new migration, or restore (7.7).
  4. Never "fix" `pgmigrations` by hand.

### 7.6 Rotating secrets in Key Vault [waiting for Azure]

These secrets are in Key Vault: the DATOMS token (prod) and the ArcGIS key. **Rotate every 90 days** (`docs/08` §6). **The database sign-in has no secret and nothing to rotate:** the api, the worker and the migrate job sign in to PostgreSQL with Entra tokens of their managed identities (Q103 (a), `database-entra-auth.md`). The secrets `database-url-api` and `database-url-worker` exist only in the password mode, the way back of that runbook (section 7).

Key Vault has no public endpoint, so the portal and a laptop cannot reach its secrets. **Never enable public network access on Key Vault or PostgreSQL to work around this.** Every write happens from the ops container: `docs/runbooks/azure-environment.md` section 4.1 steps 3 to 6: open the ops container (it signs in as the `ops` managed identity, the only identity that may write these secrets), write the value, delete the container in the same Cloud Shell session.

1. Add the new value as a **new version** of the secret, from the ops container. Never edit or reuse an old value. A database login has no secret to rotate (`database-entra-auth.md` section 8); only in the password mode, rotate it with `app-logins.sh` (`azure-environment.md` section 6).
2. Restart the app that reads it. A new Container App revision reads the new version.

   | Secret | Read by |
   |---|---|
   | DATOMS token | Worker only |
   | ArcGIS key | API only |
   | Database credentials | The app that uses them |

3. Check that it works:
   - DATOMS: `ok` runs on the health page.
   - ArcGIS: the maps load in 2D, Satellite and 3D.
   - Database: the API and the worker start (both check their database login at boot), and `GET /v1/me` answers for a signed-in user. `GET /health/ready` answers 200 (it asks the database; 503 means the API cannot reach it).
4. Disable the old version (from the ops container: `az keyvault secret set-attributes --vault-name $KV -n <name> --version <old version> --enabled false`), and revoke it at the issuer.
5. Write the date (never the value) in the team log.

ArcGIS has its own runbook: `docs/runbooks/arcgis-key.md` §5 and §6. For DATOMS see section 12.

### 7.7 Restoring a backup [waiting for Azure; to be proven by S8-02]

**Plan** (`docs/06` §9): prod uses point-in-time restore (PITR) with 35 days of backups, and a restore test every quarter (steps that touch nothing live: `docs/runbooks/alerts.md` section 5). S8-02 sets this up and does the first restore test. Until then, these steps are a plan, not a tested procedure.

1. Restore the Flexible Server to a **new server** at the chosen time (Azure portal or CLI). **Private network** (`docs/runbooks/azure-environment.md`; to be proven by S8-02):
   - Keep public network access **Disabled** on the new server and add no firewall rule, not even for the restore. Never enable public access to get in.
   - Give the new server a private endpoint in `snet-pe` (group id `postgresqlServer`) with a DNS zone group to `privatelink.postgres.database.azure.com`, as `infra/modules/privateEndpoint.bicep` does for the original.
   - The templates derive the server name (`psql-nexus-<env>`). S8-02 decides how they adopt the restored server: a template parameter for the server name, or a redeploy that moves the name back. Until then a redeploy still points the migrate job's `DATABASE_ADMIN_URL` at the old server.
2. Check the marker: `SELECT environment FROM public.nexus_environment;` must say `prod` for a prod restore. A restore carries the marker, so a copy of prod stays prod, and the dev seeds refuse it.
3. Check the roles and the logins of the API and worker principals (members of `nexus_api` and `nexus_worker` only). Both apps refuse to boot otherwise.
4. Point `DATABASE_URL` and `WORKER_DATABASE_URL` (and the migration step's `DATABASE_ADMIN_URL`) at the new server. They are plain settings written by the template (no password: the apps sign in with Entra, `database-entra-auth.md`), so this is the template adopting the restored server (item 1). The roles of the identities and their memberships come with the backup; the Entra administrators of the new server come from the template. Check with `PGFQDN=<new server fqdn> API_OBJECT_ID=<id> WORKER_OBJECT_ID=<id> bash /mnt/ops/db-entra-principals.sh <env> check` from the ops container. Restart the worker first, then the API.
5. Check:
   - the worker takes the leader lock;
   - `maintenance` creates any missing partitions;
   - `rollup` catches up.
6. **Expect a data gap** from the restore point to the restore time. Only the latest DATOMS value is fetched again; there is no history backfill (ADR 0010). Events re-read the last 24 h (sweep) and up to `events.backfill_days`.
7. Audit rows, user grants and admin changes made after the restore point are lost. Tell the admins what to redo.

**Locally**, use `pg_dump` / `pg_restore` of the `nexus` database. The marker in a local copy says `local`.

### 7.8 A role or access problem

| Symptom | Likely cause | Fix |
|---|---|---|
| Microsoft refuses the sign-in [waiting for Entra] | The user is not assigned to the Nexus enterprise app. Assignment is required, and only **direct** members of assigned groups count (Q16) | Innovo IT adds the user to a Nexus group that is assigned to the app |
| Signed in, but "No projects assigned to you" | No project grant for the user or their groups | Admin, Users screen: Project access tab |
| A group mapping shows "Not seen in any token" | The group is not assigned to the enterprise app, so tokens do not carry it (ADR 0008) | Innovo IT assigns the group to the `nexus-api` enterprise app |
| A role change does not apply | Nexus caches access for up to 5 min. Database changes clear it at once. Entra group changes apply with the user's next token | Ask the user to reload, or to sign out and in |
| 403 on everything | The user is deactivated, or the token has no `access_as_user` scope | Users screen: activate. Check the app registration |
| 404 on a project the user should see | Out of scope by design (404, not 403) | Grant the project |
| 409 "Nexus must keep an administrator" | The change would remove the last effective admin | Add the new admin group mapping first, then remove the old one |
| Locked out of admin completely | No effective admin left (should not happen; the API blocks it) | Break glass: the database administrator grants a direct `admin` role in `access.user_role` to a known active user, with a second person watching. Write it in the audit notes |

Every admin change is in the audit log (`GET /v1/admin/audit`, admin only; there is no screen yet).

## 8. Deploy (high level) [waiting for Azure and Entra]

**Today** the Bicep templates exist (`infra/`, S0-02; how to deploy them: `docs/runbooks/azure-environment.md`) but have never been deployed. The Dockerfiles and the release workflows exist since 2026-12-17 and have never run. **How to release, the first deploy and the way back: `docs/runbooks/release.md`.** `.github/workflows/ci.yml` runs lint, format, typecheck, tests, `db:check`, build and an OpenAPI drift check. Branches are pushed to GitHub and opened as pull requests, and `ci.yml` and `e2e.yml` run on each (handover, section 3).

**Planned** (`docs/03` §6, `docs/04`, `docs/12` §6, backlog S0-02, S0-03, S0-07, S7-05):

1. **Infra (S0-02, S7-05).** One set of Bicep templates in `infra/`, with one parameter file per environment (`dev`, `prod`), in UAE North. It creates:
   - Container Apps for the API (1 to 10 replicas) and the worker (exactly 1);
   - Static Web Apps;
   - a PostgreSQL 16 Flexible Server (zone-redundant HA in prod) and Key Vault, both only through private endpoints in a VNet, in dev and prod (Q104);
   - Web PubSub (hub `nexus`), Key Vault, Container Registry, Application Insights and Log Analytics;
   - managed identities.

   Front Door and WAF are deferred (Q20). Needs Q25 (subscription and rights).
2. **Entra (S0-04) [waiting for Entra].**
   - App registrations `nexus-api` (scope `access_as_user`, groups claim = "groups assigned to the application") and `nexus-web` (SPA, PKCE).
   - The Nexus security groups, assigned to the enterprise apps, with assignment required.
   - Needs Q16, Q17 and Q24.
3. **CI (S0-03).** On every PR: the checks above, plus `pnpm audit --audit-level high`.
4. **Deploy dev (S0-03, S0-07).** `deploy-dev.yml`, started by hand. It gets the trigger on merge to `main` only after three releases to dev by hand went well, one after the other (Q290, decided 2026-12-22; count them in the release log of `release.md`):
   1. Build the images (`pnpm --filter @nexus/api build` and the worker build). The API build fails if `dist/dev` exists.
   2. Push the images to the registry.
   3. **Stop the old worker first:** scale the worker Container App to 0 replicas (or deactivate its active revision) and wait until no replica runs. A worker built before a migration keeps writing in the old shape while the migration runs and after it, until its revision is replaced (for example migration 0019: an old worker writes `latest_packet.values` without `values_ts`, which leaves a wrong values time until the asset's next real reading, Q93). The worker is the only process that calls DATOMS, so a stop of a minute or two only delays the live poll; the catch-up on start covers the rollups.
   4. Run the migrate job: `migrate`, then `seed` (`db/docker/migrate-job.mjs`). If it does not succeed, the old worker stays stopped (`release.md` section 5.1).
   5. Deploy new revisions of the Container Apps (the worker back to 1 replica on its new revision).
   6. Build the web app with `pnpm --filter @nexus/web build` and deploy it to Static Web Apps.
5. **Deploy prod (S7-05).** `deploy-prod.yml` runs the same steps after a **manual approval**, with the image digests that ran in dev.
6. **Settings the pipeline must assert** (`docs/12` §6). `infra/scripts/release.mjs` checks the first five, that secrets come from Key Vault, that dev is on recorded answers, and that no setting is there that the templates do not write. It cannot see the last three rows, so check those by hand:

   | Setting | Value |
   |---|---|
   | `APP_ENV` | `dev` or `prod` |
   | `AUTH_MODE` | Unset |
   | `CORS_ALLOWED_ORIGINS` | The exact web origin |
   | `TRUST_PROXY` | `1` |
   | `DATOMS_MAX_SHARE_CEILING` | `0.1` in dev, `1` in prod |
   | Database URLs | TLS (`sslmode=verify-full`) and direct connections |
   | API and worker logins | Members of `nexus_api` and `nexus_worker` only |
   | PostgreSQL server parameter `default_transaction_isolation` | `read committed` (the default). **Never change it.** At any other level the Q115 guard refuses every write to the access reference data (SQLSTATE 55000), so later access migrations fail and block the deploy (fail-safe), and the API's last-admin check needs it too (`docs/06` §3 item 18). |

7. **First deploy checks:**
   - The `X-Forwarded-For: 203.0.113.77` test (Q46, `docs/08` §6).
   - The real Flexible Server check (`docs/12` §6).
   - `/docs` and `/openapi.json` answer 404 in prod.

## 9. Logs and metrics

- **Locally:** the console output of `pnpm dev:local`. The API and the worker use Nest's default logger (plain text lines, not JSON). Some of the named events below are JSON text inside such a line.
- **Database records** (all environments, the most useful place to look first):

  | Table | What it holds |
  |---|---|
  | `integration.sync_run` | Every job run, with its typed `details` and `error` |
  | `integration.api_call` | Every DATOMS call: endpoint, status, credits, rate-limit headers, correlation id. Never the token or body |
  | `integration.link_todo` | Linking to-dos |
  | `integration.cursor` | Rollup progress and the learned page size |
  | `audit.log` | Sign-ins, admin changes, CSV exports (`GET /v1/admin/audit`) |

- **Named log events:**
  - `nexus.sync.warning` (also a metric, attributes `code` and `job`);
  - `nexus.datoms.budget_share_clamped`;
  - `event=audit.write_failed` (a failed audit write, for example a missing partition);
  - `nexus.linking.settings_invalid`.
- **Application Insights [waiting for Azure].** Built (Q292): when `APPLICATIONINSIGHTS_CONNECTION_STRING` is set, the API sends one request record per call (method, route template, status, time, correlation id) with `@azure/monitor-opentelemetry`; without it nothing is loaded. Never seen against a real resource yet. The API also writes `nexus.api.requests` (count, 5xx count, p50, p95, p99, maximum) once a minute, and the worker writes `nexus.worker.heartbeat` once a minute with its leader state. DATOMS calls are not traced. The alert rules of S8-02 read the console lines in Log Analytics and the platform metrics. They are written, not deployed, and **off in every environment until the pilot** (Q294): `docs/runbooks/alerts.md` (meaning of each alert, how to switch them on, and the missing signals). They cover:
  - sync stopped (no `ok` or `partial` live poll for 10 min, `syncStoppedMinutes` in `infra/modules/alerts.bicep`);
  - error spike;
  - slow responses;
  - `partition_missing`;
  - `audit.write_failed`.

  Exclude the ArcGIS domains from dependency tracking and strip `token=` (S7-02).
- API errors are RFC 7807 problem+json with a `correlationId`. Users see the id; search the logs and `audit.log` with it.

## 10. Settings: who can change what

Settings are rows in `core.setting` (`docs/06` §8).

- **Meant for a settings screen:** `display.stale_after_seconds`, `display.offline_after_seconds`, `catalogue.interval_minutes`, `audit.sign_in_gap_minutes`. Each must be a whole number within bounds (`packages/shared/src/settings.ts`). The database lets the API role write these four, but **no API route or screen exists yet**. Until then, change them like the deploy-only keys below.
- **If `display.offline_after_seconds` changes,** change the fixed label "No data for 24 h" in `apps/web/src/components/data/labels.ts` and the user guide in the same change (Q98).
- **Deploy-only** (everything else): `budget.*`, `poll.*`, `retention.*`, `catalogue.retire_*`, `privacy.*`, `linking.*`, `events.*`, `display.energy_parameter_category`, `access.admin_check_recent_days`. The trigger `core.guard_setting_write` refuses them to the API role. **Change them with a new migration**, so every environment gets the same change and review. In an emergency, the database administrator can run an `UPDATE` with a second person watching, and then a migration must follow.
- `poll.subset_external_ids` and `budget.max_share` per environment come from `db/seeds/`, never code (ADR 0005).

## 11. Add a DATOMS category

A new DATOMS category, for example "Elevator", **appears by itself**. No code change is needed for the data to flow. What needs a decision:

1. **It appears.** The catalogue sync stores the assets with their `category_name` and `category_id`. The category is not mapped to a Nexus asset type yet, so the assets are `generic` (plain icon) and a linking to-do is created. The live poll stores whatever parameters the assets send, as raw keys with no name or unit.
2. **Map it to a Nexus asset type** (Ahmed decides, as in `docs/07` §3.4):
   - Add the category name to `core.asset_type.source_names` through `db/seeds/datoms-parameters.sql` (the seed for source data, ADR 0011).
   - If a new Nexus type is needed, add it in a migration, with `category` (`energy`, `equipment`, `vehicle`, `other`) and an icon.
   - The web picks the icon from the type code in `apps/web/src/components/map/icons.ts`; an unknown code is `generic`.
3. **Names and units.** When DATOMS sends the parameter list, add it to `docs/source/datoms-parameters.md` and the seed, per (source type, key) (ADR 0011). Until then the raw keys show.
4. **Location: "hide until reviewed"** (Q71, `docs/07` §3.6, `docs/08` §4):
   - A new category has **no position** until its id is in `privacy.location_reviewed_category_ids`.
   - A category in `privacy.location_withheld_category_ids` (seeded: Car 67, Bus 132, Truck 98) never gets one, even when it is reviewed.
   - Innovo decides (Q55). Then add the id to the reviewed list, or to the withheld list, **by migration** (both lists are deploy-only).
   - Until then no position is stored by the worker or returned by the API, and the position parameters are removed from the readings before they are written.
   - Positions stored earlier are never deleted (Q74: no purge).
5. **Status labels.**
   - If the category reports a `status`, every new label creates a `status_value` to-do and shows as `unknown` (neutral outline) until it is mapped.
   - Map it in `telemetry.status_map` (`display_status`: `running`, `idle`, `maintenance`, `off` or `unknown`) by a migration, like migration 0014 did for the five documented labels.
   - The bucket only picks a colour; the label text is always shown as DATOMS sent it. **Ahmed confirms each mapping** (as for Q78), because the colour must not suggest a meaning DATOMS did not give.
   - There is no admin screen for this yet.
6. **Energy.** If the type is in the `energy` category, its assets join the Energy box and page. Its values appear there only for parameters tagged `telemetry.parameter.category = 'energy'`, from an approved list (`docs/proposals/energy-parameters.md`, migration 0010).
7. **Poll cadence.** Leave `asset_type.poll_interval_seconds` as `null` (60 s), unless Q14 decides otherwise (ADR 0006).

## 12. Rotate the DATOMS key

**Who:** the backend owner, with the person who holds the DATOMS account.

1. Ask DATOMS for the new key with **all four permissions**: assets read, `bulk_latest_telemetry_read`, sites read, `events_read` (Q77). Ask for an IP restriction to Nexus's outbound addresses if Innovo wants one.
2. **Before** you install it, check it once from an approved machine: **run `pnpm keys:check datoms` first** (section 12b; four calls, one per permission, no fixture). For more detail, the CLI (`list`, then `bulk <one id>`). Do not record fixtures with it unless that was asked for.
3. **[waiting for Azure]** Add it as a new version of the Key Vault secret `datoms-token` of the environment (prod only for now; secret list in `azure-environment.md` section 5) from the ops container: `docs/runbooks/azure-environment.md` section 4.1 steps 3 to 6: open the ops container (it signs in as the `ops` managed identity, the only identity that may write these secrets), write the value, delete the container in the same Cloud Shell session. Key Vault has no public endpoint, so the portal and a laptop cannot reach its secrets. **Never enable public network access on Key Vault or PostgreSQL to work around this.** Then restart the **worker** (a new revision). The API does not read it, and only the worker's identity may read the secret.
4. Check the health page (`/admin/integrations`):
   - the cards "Catalogue sync", "Asset state" and "Live poll" show a last run of `ok` or `partial` (after a new key, `partial` with `creation_capped` or `unknown_ids` is expected for the first runs, section 6);
   - the budget panel counts calls, with errors and 429s at or near 0, and the share `budget.max_share` (1 in prod);
   - no `events_forbidden` or `sites_forbidden`.
5. Ask DATOMS to revoke the old key. Write the rotation date (never the key) in the team log.
6. **Locally:** the key is `DATOMS_TOKEN` in your git-ignored `.env`. Edit it yourself, never through an agent.

**Non-prod key note (ADR 0005, follow-up of 2026-12-04).**

- Since the 21 Oct 2026 reference, the **request limits and the events quota are per API key and organisation**. A dev worker or a CLI run on the **prod key** therefore spends prod's request limits, whatever its credit share.
- Bulk **credits** are organisation-wide anyway, so `budget.max_share` and the 0.1 ceiling still matter.
- **Ask DATOMS for a separate non-prod key** (Q77). Until there is one, keep dev on fixtures, and keep CLI runs on the prod key to a minimum.

## 12a. Rotate the Autodesk keys

The five `AUTODESK_*` values (`docs/04`, `docs/07b` section 8.2) are read once, when a process starts.

**Run `pnpm keys:check autodesk` first**, on a laptop with the new values in your `.env` (section 12b). Go on only when it has no `FAIL`.

1. **Azure is not wired yet:** no Key Vault item holds an `AUTODESK_*` value (P2-47, Q773). When it is, follow `docs/runbooks/activation-when-keys-arrive.md` section 1.8. Locally, change the value in your `.env`. Never write the value in a ticket, a chat or a log.
2. **Restart the API and the worker.** Until then both keep the old key and the tokens made with it. Model access (`POST /v1/projects/{id}/models/{id}/access`) keeps answering 200 with the token it holds until that token is too old to hand out (at most about 45 minutes), and then answers 503 `model_host_unavailable`, because the next token is asked for with the old key. So it looks fine at first and fails later: that is why the restart is needed.
3. Open a model in Nexus, then remove the old key at Autodesk.

**The spike P2-41a, the day the keys arrive:** the commands, in order, are in `tools/model-bench/README.md`, section "Day one with the APS keys: the spike" (P2-41a-PREP). They read with the same application pair (`AUTODESK_CLIENT_ID`, `AUTODESK_CLIENT_SECRET`) and write nothing at Autodesk.

## 12b. Check a key the minute it lands (`pnpm keys:check`)

**Who:** whoever holds the key (Ahmed), on the laptop, before anything is started or installed (P2-KEYS-CHECK, Q775, Q810). The command and every check are in `docs/04` ("Checking the keys").

1. Put the value into **your own** git-ignored root `.env` yourself, never through an agent. Write names only anywhere else.
2. Run the check of that key. It prints one `PASS`, `FAIL` or `SKIP` line per check, names what is missing or wrong, and never prints a value. Exit 0: nothing failed; 1: a check failed; 2: misuse.
3. Go on with the rest of the key's steps only when it has no `FAIL`.

| The key that landed | Run first | Then |
|---|---|---|
| The APS application and its service account | **Run `pnpm keys:check autodesk` first.** At most 24 requests, token exchanges and GETs only. Before Forma access (Q357) the projects are 0 and the manifest is `SKIP`: expected. With `AUTODESK_OSS_BUCKETS` set it also counts the objects of those buckets (Q815) | Section 12a; `docs/runbooks/activation-when-keys-arrive.md` section 1 |
| The DATOMS key (non-prod or contract) | **Run `pnpm keys:check datoms` first.** It asks you to type `DATOMS` (or give `--yes`), then sends four calls, one per permission of Q77. It cannot tell the non-prod key from the contract key outside `APP_ENV=prod` (Q811): a contract key on a laptop needs Ahmed's go (Q359), and its calls spend prod's per-key limits. Never run it in a loop | Section 12; `docs/runbooks/activation-when-keys-arrive.md` section 2 |
| The ArcGIS browser key | **Run `pnpm keys:check arcgis` first.** One style read of the 2D basemap, with the Referer of the local web app (`http://localhost:5173`) or of the first `CORS_ALLOWED_ORIGINS` origin. A FAIL with code 403 usually means the referrer list or the Basemaps privilege | `docs/runbooks/arcgis-key.md` |
| The Entra app registrations (tenant id, the two client ids, the audience) | **Run `pnpm keys:check entra` first.** The API's rules for the ids, then the tenant's discovery document and key set. No sign-in: whether the registrations exist shows only at the first sign-in | `docs/runbooks/entra-app-registration.md`; `docs/runbooks/activation-when-keys-arrive.md` section 7.5 |

`pnpm keys:check` (or `all`) runs the four. A source with none of its variables set is `SKIP` there, so it can be run at any time.

**In Git Bash (mintty) the `DATOMS` prompt cannot read what you type** (mintty is not a terminal to node, so the check answers no and sends nothing): run it from PowerShell or Windows Terminal, or give `--yes`.

**Go back:** nothing to undo. The check writes nothing (no fixture, no database row, no file) and starts nothing at the source.

## 13. Add a new data source (later phase)

Phase 1 reads only DATOMS (`docs/13`). A new source is a new package `packages/connectors/<name>` that implements the `SourceConnector` interface and writes to the same tables, with its own worker schedule (`docs/03` §5). The screens do not change. It needs an ADR first.

## 14. When DATOMS is down

1. Confirm it on the health page and in `api_call` (5xx, timeouts, `http_status` 0).
2. Nexus keeps showing the last values with their times. Nothing breaks, and nothing must be restarted. The worker backs off and retries by itself.
3. Tell the users who ask. The red alert on the health page is expected.
4. Contact DATOMS. **The DATOMS support contact and the escalation path are not recorded in the repo yet.** Innovo Labs should add them here (who, how, hours).
5. After it recovers, check that the runs are `ok` and that the rollups catch up (`backlog` shrinking). The gap in history stays (ADR 0010).

## 15. Pre-go-live checklist

**Access and identity**

- [ ] Entra app registrations, groups claim "groups assigned to the application", assignment required, groups assigned to both enterprise apps (S0-04; Q16, Q24).
- [ ] The role list is confirmed (Q17). Group-to-role mappings are made in Nexus, with at least two admins.
- [ ] Only pilot users are assigned during the pilot (S9-02).
- [ ] `AUTH_MODE` is unset, and the API image has no `dist/dev` (Q50).
- [ ] Permission tests for every role pass (S7-04). A non-tenant account is refused (R-01).

**DATOMS**

- [ ] The prod key has all four permissions (Q77). The org id is `20283`. A separate non-prod key exists, or dev stays on fixtures (ADR 0005).
- [ ] Prod: `budget.max_share = 1.0`, `DATOMS_MAX_SHARE_CEILING=1`, `poll.subset_external_ids = null`. Dev: 0.1, 0.1 and a short list.
- [ ] `DATOMS_MONTHLY_CREDIT_ALLOWANCE` is set if the contract has one (Q5). The credit maths is checked for the real fleet (Q14).
- [ ] No open `status_value` to-dos. Every reported label is mapped and confirmed.
- [ ] The privacy lists are reviewed with Innovo (Q55, Q87): reviewed and withheld category ids.
- [ ] The linking to-do list is reviewed. The pilot project GHAFWOODS has its DATOMS site link (Q43).

**Infrastructure and security**

- [ ] Bicep for dev and prod (S0-02 dev, S7-05 prod). Private endpoints for PostgreSQL and Key Vault in dev and prod, NSGs on every subnet, no firewall rule; checked by S7-02.
- [ ] `APP_ENV`, `CORS_ALLOWED_ORIGINS`, `TRUST_PROXY=1` and TLS database URLs are set. The database marker says `prod`. The real Flexible Server check is done (`docs/12` §6).
- [ ] The `X-Forwarded-For` audit check passes (Q46).
- [ ] The web CSP and security headers pass a header scan, and sign-in and the map still work (S7-02).
- [ ] ArcGIS: a prod key with minimal privileges, a referrer limited to the prod host, and a usage alert (`docs/runbooks/arcgis-key.md`). Q4 is decided.
- [ ] The penetration test has no high or critical findings open (S8-05). `pnpm audit --audit-level high` is clean or accepted.
- [ ] Network exposure is decided (Q20).

**Operations**

- [ ] PITR backups (35 days) and one restore test done (S8-02).
- [ ] Application Insights receives the request records of the API (the code is there, Q292; check it on dev), and the alerts are switched on for the pilot (`alerts.md` section 2, Q294): sync stopped, no worker leads, error spike, slow responses, `partition_missing`, `audit.write_failed` (S8-02).
- [ ] The load test at 100+ sites and 1,000 users passes, and the results are in `docs/12` §3 (S8-01).
- [ ] Azure cost alerts are set (S10-02).
- [ ] The retention decision (Q15) is made before prod day 90. The audit-log personal data decision (Q39) is made.
- [ ] The DATOMS support contact is written in section 14. The on-call owner is named.
- [ ] The user guide (`docs/guide/user-guide.md`) is checked against the deployed app and shared with the pilot users.
