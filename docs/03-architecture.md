# 03 · Architecture

**Style:** a modular monolith in a TypeScript monorepo. There are three deployable apps (web, api, worker) and one PostgreSQL 16 database (native partitioning + Nexus rollup tables). It runs on Azure UAE North.

**Why:** two developers today, one data source, and fewer than 500 users. The fewest moving parts wins. Every module keeps its routes and queries in its own folder (section 3), so a module can be moved out later. The tables are shared by schema, not owned by one module. Decision record: `adr/0001-modular-monolith.md`.

## 1. System context
```mermaid
flowchart LR
  U[Innovo employees<br/>desktop · tablet · mobile] -->|HTTPS| WEB[Nexus Web<br/>React SPA]
  WEB -->|REST + JWT| API[Nexus API<br/>NestJS]
  WEB -.->|WebSocket, deferred ADR 0017| PUB[Azure Web PubSub]
  WEB -->|tiles, basemaps, 3D| ESRI[ArcGIS Location Platform]
  U -->|sign-in| ENTRA[Microsoft Entra ID]
  WEB -->|MSAL tokens| ENTRA
  API -->|validate JWT, read groups| ENTRA
  API --> DB[(PostgreSQL 16<br/>partitioned telemetry)]
  WK[Nexus Worker<br/>DATOMS sync] --> DB
  WK -.->|publish changes, deferred| PUB
  WK -->|REST v4 bulk endpoint, Bearer token<br/>read-only| DATOMS[DATOMS Public API]
  API --> KV[Key Vault]
  WK --> KV
  API & WK & WEB --> AI[App Insights]
```

Key rules shown by the diagram:
- **Only the worker talks to DATOMS.** The API and the browser never call DATOMS. Telemetry comes **only** from the bulk endpoint (ADR 0010); status and location from the Asset List (the asset-state job); events from DATOMS Customer Events, read by the worker's `events-sync` job (ADR 0015).
- **Users read only from Nexus's own database.** So 5 users and 5,000 users cause the same DATOMS traffic.
- **The browser gets changes by refreshing its reads from the Nexus API every 60 s** while a screen is open and visible (ADR 0017), never by polling DATOMS. Web PubSub push (dashed above) is deferred; its design stays in `docs/proposals/live-push-plan.md`.

## 2. Containers (deployables)
| App | Tech | Hosting | Scales by | Notes |
|---|---|---|---|---|
| `apps/web` | React 19 + Vite + TypeScript, ArcGIS Maps SDK for JS | Azure Static Web Apps (or Container App with nginx if private networking is required) | CDN, no servers | Static files only. No secrets except public client IDs. |
| `apps/api` | NestJS 11 (Fastify) on Node 22 LTS | Azure Container Apps | 1→N replicas on HTTP load | Stateless. Any replica can serve any request. |
| `apps/worker` | NestJS standalone application, same codebase | Azure Container Apps (min 1, max 1 for the poller) | Leader lock; split jobs later | The only DATOMS caller. Scheduled jobs plus a job runner. |
| Database | Azure Database for PostgreSQL Flexible Server 16 | Managed, zone-redundant HA in prod | Vertical first, then read replica | Schemas: `core`, `access`, `telemetry`, `events`, `integration`, `audit`, and `bim` in phase 2 (see `06-database.md`) |
| Live push | Azure Web PubSub | Managed | Units | **Not used in phase 1 (ADR 0017):** the resource may exist (S0-02) but nothing connects to it. When push is built: one hub `nexus`, one group per project, slim messages, joins done on the server after a scope check (ADR 0008). |
| Files (later) | Azure Blob Storage | Managed | — | Private. Short-lived SAS links only. |

## 3. Modules inside the API and worker
Each API module is a folder of `apps/api/src/modules/`: a Nest module, its controllers and its Kysely repositories. The tables belong to the database schemas of `06-database.md`, not to a module, so several modules read the same tables. Sign-in, permissions and project scope are not a module: they live in `apps/api/src/common/auth/`. All routes are under `/v1` except health.

| API module | Owns | Phase |
|---|---|---|
| `access` | `GET /v1/me`: the signed-in user, roles and permissions | 1 |
| `admin-access` | admin users and their roles, group-role mappings, project access (S2-06); tells the access cache when access changes | 1 |
| `admin-projects` | `/v1/admin/projects` with their DATOMS sites and equipment; the lookups `/admin/assets` and `/admin/districts` (S3-09, ADR 0012) | 1 |
| `admin-link-todos` | the linking to-do: list, confirm, dismiss (S3-02); `/admin/source-sites`, with retire (D21-06g, D21-06j) | 1 |
| `admin-integrations` | integration health per source system: job runs, lag, warnings, budget use (S3-06) | 1 |
| `audit` | `GET /v1/admin/audit`: reads the audit log. The writer is `apps/api/src/common/audit/` | 1 |
| `config` | `GET /v1/config`: feature flags, ArcGIS settings, display enums | 1 |
| `health` | `/health/live`, `/health/ready` (database check) | 1 |
| `projects` | the portfolio: project list, summary tiles, one project; each item carries the live fields of phase 2 | 1 (live fields: 2) |
| `project-summary` | the live state of a project: equipment and energy summaries, energy assets, the project asset list (S4-03) | 1 |
| `equipment` | the equipment table of a project (S6-01) | 1 |
| `device-card` | `GET /v1/assets/{id}`: values, position and observed status timeline (S6-02) | 1 |
| `trends` | `GET /v1/assets/{id}/trend` and the period-scoped rollup reader shared with `explorer` (S5-03) | 1 |
| `explorer` | an asset's parameters, the explorer query and its CSV export (S7-01) | 1 |
| `events` | DATOMS Customer Events as reported, unread count, per-user read state (ADR 0015) | 1 |
| `data-issues` | "Report a data issue": the sender's reports and the recipients' list (ADR 0016) | 1 |
| `modules` | `GET /v1/projects/{id}/modules` and `/overview`; the one stale and live rule (P2-03) | 2 |
| `spatial` | buildings, levels and zones of a project, read only (P2-09, P2-31, P2-48a) | 2 (tables since 1) |
| `bim` | the model registry, read only, and model access through Autodesk (P2-09, P2-38; ADR 0018, ADR 0025, ADR 0026) | 2 |
| `client-timings` | `POST /v1/client-timings`: the viewer's timing marks as log lines; nothing stored (P2-36a) | 2 |
| future: `live`, `materials`, `manpower`, `media`, `weather`, `reporting` | not built. `live` is the Web PubSub token, deferred by ADR 0017 | 2+ |

`apps/api/src/dev/` is not a module of the app: the local sign-in, loaded only when `AUTH_MODE=dev` and never in a build (Q50).

The worker has folders, not feature modules. The jobs are in `apps/worker/src/jobs/`; each job calls the code of its folder.

| Worker folder | Owns | Phase |
|---|---|---|
| `leader`, `scheduler` | the advisory-lock leader election; the in-process scheduler (no overlap, leader check per run) | 1 |
| `catalogue`, `linking` | the hourly catalogue sync of assets and sites; site linking and asset placement (S3-02) | 1 |
| `poll`, `state` | the 60 s bulk poll (S3-03); status and location from the Asset List | 1 |
| `rollup` | 5-minute, hourly and daily rollups by SQL, Dubai days (S4-01, ADR 0007) | 1 |
| `events` | the DATOMS Customer Events sync (ADR 0015) | 1 |
| `maintenance` | daily partition create and drop (S3-08), `sync_run` prune, then the step `analyze`: `ANALYZE` of the partitioned parents `events.event` and `events.event_read` (Q734, migration 0039) | 1 |
| `budget` | the budget's memory of DATOMS calls (`integration.api_call`) | 1 |
| `config`, `db`, `observability` | env check at start; database module and short transactions; metric log lines and the heartbeat | 1 |
| `common` | `isolatedJob()` for the phase 2 sources (P2-04) | 2 |
| `jobs/module-freshness.step.ts` | keeps `core.project_module` after each poll and catalogue sync (P2-03) | 2 |
| `jobs/bim-*` | the model source sync of Autodesk (P2-28, P2-50); the shape fill (P2-48b) and zone sync (P2-51) are built but not wired | 2 |

**Module rules:**
- A module that needs another module's rule imports that file, never a copy of it. For example `device-card` uses the equipment repository, and `projects` uses `modules/freshness.ts`.
- Every project-data query goes through `withProjectScope` (hard rule 6), whatever module it is in.
- Shared types live in `packages/shared`.

## 4. Data flows

### 4.1 Catalogue sync (hourly, and on worker start)
```mermaid
sequenceDiagram
  participant W as Worker (catalogue job)
  participant C as datoms-client
  participant D as DATOMS API
  participant DB as PostgreSQL
  W->>C: listAllAssets()
  loop each page (limit 1000)
    C->>D: GET /assets?page=n&limit=1000
    D-->>C: assets page
  end
  C-->>W: SourceAsset[] (Nexus types)
  W->>DB: upsert assets (names, nameplate, category, lifecycle label) by (source_system, external_id); set last_seen_at
  Note over W,DB: the asset TYPE comes from this catalogue (category_name, matched to asset_type.source_names). Bulk rows carry no type. Sites, status, location and parameter keys come from the bulk rows in the live poll (ADR 0010)
  W->>DB: if the walk was complete: retire assets missing from 2 complete walks (never delete; retire nothing if > 5%)
  W->>DB: new unmatched items → integration.link_todo
  W->>DB: insert integration.sync_run (counts, duration, errors; details jsonb with the typed summary and warnings)
```

### 4.2 Live poll (every 60 s by default; per asset type, ADR 0006)
```mermaid
sequenceDiagram
  participant W as Worker (poll job, leader only)
  participant B as Budget tracker
  participant C as datoms-client
  participant D as DATOMS API
  participant DB as PostgreSQL
  W->>W: which assets are due? (per-type interval; env subset, ADR 0005)
  W->>B: can spend credits (× budget.max_share)?
  B-->>W: yes / wait
  loop fleet pages of 500 (all due) or id-mode chunks of 500 (some due)
    C->>D: POST /assets/telemetry/latest/query
    D-->>C: rows (asset_id, success, data.time, parameters)
    Note over C: 422 → halve page and resume<br/>429 → wait Retry-After<br/>5xx → backoff + jitter
  end
  W->>DB: for each row: skip if data.time ≤ stored time
  W->>DB: upsert telemetry.latest_packet (only if newer time)
  W->>DB: insert telemetry.packet (one row per asset packet, daily partition)
  W->>DB: insert integration.sync_run
```
Phase 1 publishes nothing (ADR 0017): open screens pick the new rows up at their next 60 s refresh. When push is built, the worker also publishes slim messages to `project:{id}` here (`docs/proposals/live-push-plan.md`).

Rollups are built separately, once per closed 5-minute bucket, by SQL (ADR 0007). Status and location come from the Asset List (the `asset-state` job). Events are not in the bulk rows: the `events-sync` job reads DATOMS Customer Events on its own schedule and budget group (ADR 0015, `07` §5), redacts them and stores them insert-only in `events.event`.

Phase 2 (P2-03): after every poll tick and every catalogue sync the worker runs the `module-freshness` step, one SQL statement that keeps `core.project_module` (when each module of a project last had data). It calls no source. The API reads that table for the blinking pin and the tab list and works out stale and live when it answers (`10` "Modules and freshness", `06` section 3 item 20).

### 4.3 User reads a screen
```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API
  participant DB as PostgreSQL
  B->>A: GET /v1/projects/{projectId}/equipment/summary (Bearer Entra JWT)
  A->>A: validate JWT → load user, roles, project scope (5-min cache)
  A->>A: guard: permission 'project.read' and projectId in scope (else 404)
  A->>DB: read latest_packet + rollups
  A-->>B: JSON
  loop every 60 s while the screen is open and the tab visible (ADR 0017)
    B->>A: the same reads again (same guard, so removed access ends at the next refresh)
    A-->>B: JSON (pins and boxes update in place)
  end
```
The token and subscription steps of the deferred push design are in `docs/proposals/live-push-plan.md`.

### 4.4 Failure behaviour
| Failure | What happens |
|---|---|
| DATOMS down or 5xx | The worker backs off and retries. Screens keep showing the last values with their timestamps. The health page turns red after 5 min. An App Insights alert fires. |
| DATOMS 429 or limit near | The budget tracker slows polling (every interval × 2, then × 5; 60 s → 120 s → 300 s by default) and logs a warning. It never breaks the limits. |
| Worker crash | Container Apps restarts it. The leader lock is released when the session ends. On the next poll, time-based dedupe stops duplicates. Rollups have no in-memory state; any missed closed buckets are refreshed on start. |
| Access removed by an admin | The next 60 s refresh goes through the scope check and answers 403/404; the page stops drawing the cached data (at most 60 s plus the 5-minute access cache, ADR 0017). |
| Database failover | Zone-redundant HA (prod). Apps reconnect through the pool with retry. |
| API down or a refresh fails | Phase 1 has no Web PubSub. A screen keeps the data it has, with its "as of" times and a "Could not refresh; showing data as of hh:mm" note, and tries again at the next 60 s refresh. |
| Entra down | Already signed-in users keep working until their tokens expire. Nothing else can be done about it. |

### 4.5 Events sync (every 60 s by default; ADR 0015, details in `07` §5)
```mermaid
sequenceDiagram
  participant W as Worker (events-sync job, leader only)
  participant C as datoms-client (budget group "events")
  participant D as DATOMS API
  participant DB as PostgreSQL
  W->>DB: read events.* settings and the cursor (readThrough, span, sweep)
  loop forward windows (catch-up of at most 24 h, then the poll), oldest first, at most max_calls_per_tick calls
    C->>D: GET /events (window, newest first, paged)
    D-->>C: events page
    W->>DB: redact and insert the page (insert-only, fill-once links), one short transaction per page
  end
  Note over W: readThrough moves only after a complete window
  opt sweep due (hourly re-read of the last sweep_hours; one call kept for it)
    C->>D: GET /events (sweep chunk, paced over ticks)
    W->>DB: insert the page (one short transaction)
  end
  W->>DB: hourly resolve pass (links stored events whose asset or site is now known)
  W->>DB: save the cursor, insert integration.sync_run (job = events_sync)
```
A 403 from the events endpoint stops only this job (it retries now and then); a 401 trips the shared pause of every DATOMS job. The worker does not push events yet (a slim `event.created` to `project-events:{id}` comes later, ADR 0015); the bell reads them from the API.

## 5. Connector pattern (for future data sources)
```
packages/connectors/
  core/          → SourceConnector interface + shared types (SourceSite, SourceAsset, SourceReading, SourceEvent)
  datoms/        → DATOMS implementation (wraps packages/datoms-client)
  autodesk-forma/ → Autodesk Forma / APS model source (phase 2, ADR 0025, ADR 0026); core/ also has the phase 2 interfaces (ADR 0020)
  <future>/      → e.g. hse-system, materials, weather
```
```ts
interface SourceConnector {
  readonly sourceSystem: string;                  // 'datoms'
  // the complete catalogue walk; `complete` is true only when seen == the source's total (safe retire)
  listAssets(options?: { signal?: AbortSignal }): Promise<SourceCatalogue>;
  // batches; a reading carries values (and kind) when the source has them
  readLatest(scope: ReadScope, options?: { signal?: AbortSignal }): AsyncIterable<SourceReadingBatch>;
  // only sources with a site list (DATOMS: List Sites, D21-06); `complete` decides whether a site may retire
  listSites?(options?: { signal?: AbortSignal }): Promise<SourceSiteCatalogue>;
  // DATOMS Customer Events (ADR 0015)
  readEvents?(window: SourceEventWindow, options?: { signal?: AbortSignal; maxPages?: number; startPage?: number }): AsyncIterable<SourceEventPage>;
}
```
The real interface is `packages/connectors/core/src/connector.ts` (the options are named types there). It has no history read: a DATOMS history feed is on hold (ADR 0010).
The worker runs each registered connector on its own schedule, and every connector writes to the same tables. Adding a source adds a package and a schedule. The screens do not change.

## 6. Environments and deployment
Two cloud environments only (ADR 0008):

| Env | Purpose | Data | Deploy |
|---|---|---|---|
| local | developer machines | fixtures (recorded DATOMS responses), docker-compose PostgreSQL 16 | `pnpm dev` |
| dev | shared integration | fixtures, or a small id-mode subset of live DATOMS with a small `budget.max_share` (ADR 0005); a DATOMS test org if provided (Q7, Q10). The provisional test key expired on 10 Nov 2026 (Q77 asks for a new one), so cloud dev stays on fixtures for now (`07` §3.1) | automatic on merge to `main` |
| prod | all users, and the pilot (S9: only pilot users are assigned to the Entra app) | live DATOMS, full fleet; the only environment that polls the full fleet | manual approval |

- All infrastructure is defined in Bicep (`infra/`). The same templates are used for every environment, with different parameter files (`dev`, `prod`).
- Deferred until there is a decision: Azure Front Door + WAF (Q20) and the Blob/Parquet archive (Q15).
- Private networking in dev and prod (Q104, answered 2026-12-14): the API and worker run in a VNet-integrated Container Apps environment, and Postgres and Key Vault are reachable only through private endpoints (no public endpoint, no firewall rule). Every subnet has an NSG, and outbound traffic leaves through a NAT gateway with one fixed IP. Built in `infra/modules/network.bicep` (S0-02), checked by S7-02.
- Managed identities for app → Key Vault and app → Postgres (Entra auth for Postgres where possible).

## 7. Cross-cutting
- **Config:** env vars validated at start-up (zod). Secrets are read from Key Vault through the managed identity.
- **Logging:** the API and the worker use Nest's logger on the console; pino is not used. Only the API sends OpenTelemetry request records to Application Insights, and only when `APPLICATIONINSIGHTS_CONNECTION_STRING` is set (`apps/api/src/common/observability/telemetry.ts`). The worker sends nothing there: its metrics are log lines, and it writes a heartbeat line once a minute (`nexus.worker.heartbeat`, `apps/worker/src/observability/heartbeat.ts`). Both are in Q292 and `04` "Logging / telemetry". Every request and DATOMS call has a correlation ID.
- **Errors:** RFC 7807 problem+json from the API. Users never see stack traces.
- **Time:** everything is stored in UTC (`timestamptz`). Display uses Asia/Dubai.
- **IDs:** internal `uuid` (v7 where available). External IDs are kept as text in `external_id`.
- **Feature flags:** the `core.feature_flag` table, readable through `/v1/config`, controls the future slots.
