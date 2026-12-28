# Phase 2 · 05 · Architecture, database, API and build plan

- **Status:** proposal for review, 2026-12-22. Nothing here is built. Nothing here changes `docs/01` to `docs/14` or `CLAUDE.md` until the ADRs in section 15 are accepted.
- **Revised:** 2026-12-22, after the Autodesk API research and the plan review. The orchestrator's answers are in section 18.2. **Revised 2026-12-23, on the acceptance of ADR 0025:** the Autodesk viewer (route D) is the default for models and floor plans. The changed places are sections 5.1, 7.2, 8.3, 8.6, 8.6a, 9.6, 9.8a, 12.4, 13, 14, 15 and 16, each marked "ADR 0025". Where an older sentence in this file still says that route A1 is the built route, or that a floor plan is a stored PDF, ADR 0025 wins.
- **ADR 0026 (accepted 2026-12-24): automation first.** Nobody draws, types or uploads data in phase 2, and Nexus records nothing of its own: it keeps a read copy of what each source gives. **Where this file still describes an admin who links, tracks, creates, publishes, draws, types or uploads, ADR 0026 wins.** Sections 7.2a and 8.5a are already written the new way. The rest of this file is brought in line by P2-27; until then `docs/sprints/P2.md` section 0 and the table in ADR 0026 say what goes.
- **Scope:** all Innovo projects. Ghaf Woods is only the demo example.
- **Author:** lead architect of the phase 2 planning team.
- **Inputs:** `01-benchmark-and-design-brief.md`, `02-3d-bim-autodesk-arcgis.md`, `03-data-sources-skadai-hikvision-biometric-materials.md`, `04-security-and-privacy.md` (this folder), `docs/00` to `docs/14`, ADRs 0001 to 0017, `db/schema.sql`, `packages/connectors/core`.
- **Goes with:** `openapi-phase2.yaml` (this folder), ADR drafts 0018 to 0022 and the accepted ADRs 0023 and 0025 (`docs/adr/`), `06-model-loading-performance.md`, `08-autodesk-viewer-drawings-captures.md`, the task plan `docs/sprints/P2.md`.
- **Who reads what:** Ahmed and new hires: sections 1 to 4 and 16 to 18. Builders: everything. Frontend engineers: sections 1, 2, 12 and the OpenAPI file.

Contents

1. What phase 2 adds
2. The rules that shape the design
3. System context
4. Containers
5. Components
6. Deployment
7. The modules, one by one
8. Database design
9. Sequences
10. States
11. Design patterns
12. API guide for the frontend team
13. Security and privacy must-haves
14. What is not verified yet
15. ADR drafts
16. Changes needed to CLAUDE.md and docs
17. Questions and items to buy
18. Decisions made

---

## 1. What phase 2 adds

Management asked for a mid-January demo, built as production work. This is each item, the module that serves it, and what it needs.

| # | Asked for | Nexus module | Data comes from | Needs from outside |
|---|---|---|---|---|
| 1 | UAE map with blinking pins | `modules` (new), `portfolio` (built) | Nexus's own database | Nothing |
| 2 | Project level view (Ghaf Woods is the demo example) | `modules` (new) and the built modules | Nexus's own database | Nothing |
| 3 | 3D site layout, zoning, floor plans, model | `bim` (new), `spatial` (tables exist, now filled) | The BIM team's own storage, Autodesk Forma, read by a bim connector. The 3D model is shown as an ArcGIS building scene layer. Zones are drawn by an admin. | Read access for our service account in Forma. An ArcGIS Pro seat, an ArcGIS Online organisation and a named person who publishes. |
| 4 | Live equipment | `equipment` (built) | DATOMS | Nothing |
| 5 | Live energy | `energy` (built) | DATOMS | Nothing |
| 6 | Trips: day, week, month | `trips` (new) | SkadAI, through the worker | SkadAI documents and a key. No tab until a real connector runs. |
| 7 | CCTV | `media` (new) and the media gateway (new deployable) | Hikvision, through the gateway | A private network path from the site recorder to the gateway, and a view-only recorder account |
| 8 | Manpower | `manpower` (new) | The biometric system, through the worker | The product name and an account. No tab until a real connector runs. |
| 9 | Long-lead materials | `materials` (new) | The site store's list, uploaded by an admin | The store's list and an owner |

Phase 2 adds **seven API modules, four worker jobs and one freshness step, three connector interfaces, five database schemas and one new deployable** (the media gateway). It adds no new database technology, no queue product and no new language.

Every part works per project, for all Innovo projects. A part is shown only when its real source is connected. There is no sample data anywhere.

---

## 2. The rules that shape the design

These are the existing hard rules, applied to the new sources.

1. **Show data as the source reports it.** Labels (company, trade, vehicle class, gate, camera status, material status, zone type, level name) are stored and shown as received. Missing is "—" with a time, never zero.
2. **Only the worker calls a data source.** The API and the browser never call Autodesk Forma, SkadAI, the biometric system or Hikvision's API. Two paths are new. Video: the browser gets it from the Nexus media gateway, never from a camera. Scene layers: the browser loads them from ArcGIS with a short token that the API fetched, once per credential (the one written exception, ADR 0018).
3. **Each source's details live in its own package** under `packages/connectors/<source>`.
4. **User count never changes source call volume.** Screens read the Nexus database. For video, the gateway pulls each camera once however many people watch.
5. **Every endpoint has a permission and every project query uses `withProjectScope`.** Out of scope is 404.
6. **Never delete synced rows.** Set `retired_at`. Keep `source_system` and `external_id`.
7. **UTC in the database, Asia/Dubai on screen.** A "day" in a daily fact is a Dubai day.
8. **Two roles for the new parts.** Viewer means any role with `project.read`, inside its project scope. Admin means the admin role. No new permission keys. CCTV uses the existing key `cctv.view`, now granted to the viewer roles (ADR 0022).
9. **Counting is allowed, guessing is not.** Nexus may count rows a source reported and must say so (`valueOrigin: "counted"`). It never makes a ratio, a score, a status or man-hours of its own.
10. **Nexus stores no personal data from the new sources.** No plates, no drivers, no worker ids, no punches, no video, no snapshots.
11. **No sample or made-up data in any running environment.** A module with no real source has no tab. Synthetic fixtures exist only in tests.
12. **Nothing names a project.** No site, project or folder name in code, configuration or a migration. A source's site or project is mapped to a Nexus project by an admin.
13. **One connector cannot hold up another.** Each job has its own schedule, timeouts and no-overlap guard.

---

## 3. System context

```mermaid
flowchart LR
  USER["Innovo staff<br/>admin or viewer"]
  STORE["Site store<br/>materials sheet"]

  subgraph NEXUS["Nexus by Innovo"]
    WEB["Web app"]
    API["API"]
    WORKER["Worker"]
    GATEWAY["Media gateway<br/>new in phase 2"]
    DB[("PostgreSQL 16")]
    BLOB[("Blob Storage<br/>models and plans")]
  end

  ENTRA["Microsoft Entra ID"]
  ESRI["Esri ArcGIS Online<br/>basemaps, scene layer hosting"]
  FORMA["Autodesk Forma<br/>the BIM team's models and drawings"]
  DATOMS["DATOMS API v4"]
  SKADAI["SkadAI<br/>trip reporting"]
  BIO["Biometric system<br/>attendance"]
  HIK["Hikvision NVR or HikCentral<br/>on the site network"]

  USER -->|"HTTPS"| WEB
  USER -->|"sign in"| ENTRA
  STORE -.->|"list handed to an admin"| USER
  WEB -->|"REST and Entra token"| API
  WEB -->|"video with a ticket"| GATEWAY
  WEB -->|"basemaps, scene layers with a short token"| ESRI
  API -.->|"scene layer token, once per credential"| ESRI
  WORKER -->|"read only, 15 min and daily"| FORMA
  API --> DB
  API --> BLOB
  WORKER --> DB
  WORKER --> BLOB
  WORKER -->|"60 s poll"| DATOMS
  WORKER -->|"hourly, daily counts"| SKADAI
  WORKER -->|"15 min, counted in memory"| BIO
  WORKER -->|"hourly, camera list"| HIK
  GATEWAY ==>|"RTSP on a private path"| HIK
  GATEWAY -->|"checks each ticket"| API
```

What the picture says:

- Data reaches Nexus in two ways only: from sources through the worker, and from an admin (a materials list, a drawn zone, a ready GLB file).
- The BIM team does nothing for Nexus. The worker reads their models and drawings where they keep them.
- The browser talks to three things only: the API, the media gateway and Esri (basemaps and scene layers).
- The thick arrow is video. It is the only data that does not pass through the database.

---

## 4. Containers

```mermaid
flowchart TB
  subgraph CLIENT["User device"]
    SPA["apps/web<br/>React, ArcGIS SceneView, hls.js player"]
  end

  subgraph AZ["Azure UAE North, private network"]
    API["apps/api<br/>NestJS, REST /v1<br/>auth, scope, tickets, uploads"]
    WK["apps/worker<br/>NestJS standalone, one leader<br/>connectors and checks"]
    GW["apps/media-gateway<br/>MediaMTX container, no database access"]
    PG[("PostgreSQL 16<br/>core, bim, media, trips,<br/>manpower, materials")]
    BL[("Blob Storage<br/>bim-incoming, bim-served")]
    KV["Key Vault<br/>vendor secrets, ticket and hook secrets"]
  end

  subgraph OUT["Outside Nexus"]
    SRC["DATOMS, Autodesk Forma, SkadAI,<br/>biometric system, Hikvision API"]
    NVR["NVR on the site network"]
    AGOL["ArcGIS Online<br/>scene layers, one credential per project"]
  end

  SPA -->|"REST, Entra JWT"| API
  SPA -->|"HLS over HTTPS, stream ticket"| GW
  SPA -.->|"scene layer with a short-lived token"| AGOL
  API --> PG
  API -->|"write bim-incoming, read bim-served"| BL
  API -->|"ticket secret, ArcGIS credentials"| KV
  API -.->|"app token per credential, cached"| AGOL
  WK -.->|"checks a published layer"| AGOL
  WK --> PG
  WK -->|"move checked files to bim-served"| BL
  WK -->|"read vendor secrets"| KV
  WK -->|"outbound only"| SRC
  GW -->|"auth hook, private listener, shared secret"| API
  GW -->|"NVR credentials"| KV
  GW ==>|"RTSP, private path"| NVR
```

| Container | New or changed | What changes |
|---|---|---|
| `apps/web` | changed by the frontend team | New screens from the design brief. No code from us. |
| `apps/api` | changed | Seven new modules. Two internal routes for the gateway on a private listener. A larger body limit on the block upload route only. One outbound call: the ArcGIS token, cached per credential (ADR 0018). |
| `apps/worker` | changed | Four new jobs and one freshness step. Still one leader. Still the only caller of data sources. Each job is isolated (section 5.2). |
| `apps/media-gateway` | **new deployable** | A pinned MediaMTX image and its settings. Holds no user data. ADR 0019. |
| PostgreSQL | changed | Five new schemas, one new `core` table. Section 8. |
| Blob Storage | first use | Two private containers. The account exists in `infra/modules/storage.bicep`. |
| Key Vault | changed | New secrets: one set per vendor, the Autodesk service account key, one ArcGIS credential per project, the recorder accounts, the ticket secret and the gateway hook secret. No signing key. |

---

## 5. Components

### 5.1 API

```mermaid
flowchart TB
  subgraph COMMON["apps/api/src/common"]
    GUARD["EntraJwtGuard, RequirePermission,<br/>ProjectScopeGuard, withProjectScope"]
    AUDIT["AuditService<br/>same transaction as the change"]
    TICKET["Tickets<br/>new, HMAC model ticket, opaque stream ticket"]
    ARC["ArcGisTokenBroker<br/>new, one cached token per credential"]
    BLOBC["BlobStore<br/>new, managed identity only"]
    FLAGS["FeatureFlags<br/>core.feature_flag"]
  end

  subgraph MODS["apps/api/src/modules, new in phase 2"]
    M1["modules<br/>live flag, modules list, overview"]
    M2["spatial<br/>buildings, levels, zones"]
    M3["bim<br/>registry, versions, source catalogue, plans, access"]
    M4["trips<br/>summary, series, dimensions"]
    M5["manpower<br/>summary, series, dimensions"]
    M6["materials<br/>list, summary, import"]
    M7["media<br/>cameras, stream tickets, gateway hook"]
  end

  subgraph BUILT["Built modules, small changes"]
    P1["projects<br/>list item gains live fields"]
    P2["admin-integrations<br/>health per source system"]
    P3["equipment, energy, events<br/>give their summary to modules"]
  end

  M1 --> P3
  M1 --> M4
  M1 --> M5
  M1 --> M6
  M1 --> M7
  M1 --> M3
  M3 --> M2
  M3 --> BLOBC
  M3 --> TICKET
  M3 --> ARC
  M7 --> TICKET
  M6 --> AUDIT
  M3 --> AUDIT
  M7 --> AUDIT
  MODS --> GUARD
  MODS --> FLAGS
  P1 --> M1
```

Rules for these modules:

- A module reads another module's data only through its exported service (`docs/03` section 3). The `modules` module calls a `summary()` method on each feature module. It never queries their tables.
- `spatial` owns `core.building`, `core.level` and `core.zone`. `bim` writes buildings and levels only through `spatial`'s service when a version is published. Zones are written by `spatial`'s own admin routes.
- `ArcGisTokenBroker` is the only code in the API that calls outside. It lives in `apps/api/src/modules/bim/arcgis/` and nothing else may import an HTTP client (a lint rule).
- **ADR 0025: a second bounded outbound call, built first.** The Autodesk viewer token is asked for in `apps/api/src/modules/bim/autodesk/`, which holds only the cache (one token per model version), the timeout and the 503. The Autodesk sign-in client is imported from `packages/connectors/autodesk-forma`. The same lint rule covers this folder. `ArcGisTokenBroker` is now built after the demo, with route A1 (P2-21).
- `materials` imports the parser from `packages/connectors/materials-sheet`. It is the only API module that runs connector code, and that code calls no network.

### 5.2 Worker and connectors

```mermaid
flowchart TB
  subgraph CORE["packages/connectors/core"]
    I1["SourceConnector<br/>unchanged"]
    I2["DailyFactConnector<br/>new"]
    I3["CameraConnector<br/>new"]
    I4["ModelSourceConnector<br/>new"]
    T1["testing kit<br/>synthetic connectors and fixtures, test-only"]
    B1["RequestBudget<br/>generic sliding windows, new"]
    E1["sanitizeErrorText<br/>built"]
  end

  subgraph PK["packages/connectors, one package per source"]
    C0["datoms<br/>built"]
    C1["skadai<br/>new, implements DailyFactConnector"]
    C2["biometric-VENDOR<br/>new, implements DailyFactConnector"]
    C3["hikvision<br/>new, implements CameraConnector"]
    C4["materials-sheet<br/>new, column map and parser, no network"]
    C5["autodesk-forma<br/>new, implements ModelSourceConnector"]
  end

  subgraph JOBS["apps/worker/src/jobs"]
    J0["catalogue-sync, live-poll, asset-state,<br/>events-sync, rollup, maintenance<br/>built"]
    J1["daily-facts-sync<br/>one instance per DailyFactConnector"]
    J2["camera-catalogue"]
    J3["bim-check<br/>checks GLB files and scene layers"]
    J5["bim-source-sync<br/>catalogue and drawings"]
    J4["module-freshness<br/>one SQL statement after each run"]
  end

  C0 --> I1
  C1 --> I2
  C2 --> I2
  C3 --> I3
  C5 --> I4
  C5 --> B1
  J5 --> I4
  C1 --> B1
  C2 --> B1
  C3 --> B1
  J1 --> I2
  J2 --> I3
  J0 --> I1
  J0 --> J4
  J1 --> J4
  J2 --> J4
```

- The worker never imports a connector package by name in a job. A job gets its connector through the interface, as today (`worker-connector.ts`).
- `bim-check` reads `bim-incoming`, writes `bim-served`, and asks ArcGIS about a published layer.
- `maintenance` (built) also expires old drafts and purges their incoming blobs.
- **The testing kit is test-only.** `packages/connectors/core/testing` holds synthetic connectors and fixtures for the contract tests. It is a dev dependency. A lint rule forbids importing it from `apps/` source, and no setting can load it at run time. **Amended 2026-12-23 (P2-04):** the kit is not a dev dependency but a sub-path export of the core package, `@nexus/connectors-core/testing`, because the worker needs the core package at run time. It is kept out of run time by the lint rule (banned in every file except tests and the kit), by `files: ["dist"]` in the package (the kit is outside `dist`, so the image does not get it) and by `.dockerignore`.

**Job isolation (hard rule 17, proposed).** One slow source must never delay the 60 s DATOMS poll.

| Rule | How |
|---|---|
| Own schedule | Each job has its own timer. No job waits for another to finish. |
| No overlap | A job that is still running is not started again. The skipped run is counted in `sync_run`. |
| Per-call timeout | Every outbound call has a timeout (10 s default, 60 s for a file download) and an `AbortSignal`. |
| Maximum run time | Each job has a limit: a default in code beside the job, which the setting `job.<name>.max_run_seconds` can override (Q382). At the limit it stops, keeps what is complete and records a partial run. |
| Own budget | Each source has its own `RequestBudget`, per endpoint class where the source has classes (Autodesk: projects 50 a minute, folders 300, versions 800). Nexus uses a share of each (`bim.source_budget_share`). |
| Complete reads only | A day of facts, a camera list or a folder is replaced or retired only after its read was complete. A partial read changes nothing that exists. |
| One leader | All jobs run in the leader. They run side by side as async tasks, not one after another. |

### 5.3 Media gateway

```mermaid
flowchart LR
  subgraph GWC["apps/media-gateway, one container"]
    MTX["MediaMTX<br/>RTSP in, HLS out, no transcoding"]
    AGENT["Path agent<br/>small script, keeps the camera paths in step"]
  end
  API["Nexus API<br/>internal routes"]
  KV["Key Vault<br/>NVR accounts, hook secret"]
  NVR["NVR or HikCentral streaming"]
  BR["Browser"]

  BR -->|"playlist and segments, ticket in the header"| MTX
  MTX -->|"POST /internal/media/authorize, shared secret"| API
  AGENT -->|"GET /internal/media/paths"| API
  AGENT -->|"read at start"| KV
  AGENT -->|"local control API only"| MTX
  MTX ==>|"RTSP, sub-stream H.264, on demand"| NVR
```

- The gateway has **no database access** and no vendor secret except the NVR accounts and the hook secret.
- Its control API listens on localhost only.
- It answers only to a valid ticket. It lists nothing.
- It asks the API on every playlist and segment request. The API answers from a 5 s cache per session, so a revoked session stops within about 5 s plus one segment.
- The API's two internal routes listen on a private listener and need the shared secret. This is the same on the laptop and in Azure.
- The exact MediaMTX mechanism, and the iPhone fallback, are proved in the spike (task P2-16, section 14).

---

## 6. Deployment

```mermaid
flowchart TB
  subgraph NET["Internet"]
    BROWSER["Browser"]
    VENDORS["SkadAI, biometric cloud if any,<br/>DATOMS, ArcGIS Online"]
  end

  subgraph AZURE["Azure UAE North"]
    SWA["Static Web Apps<br/>apps/web"]
    subgraph VNET["VNet, private"]
      subgraph ACA["Container Apps environment"]
        CAPI["api<br/>1 to N replicas"]
        CWK["worker<br/>1 replica, leader lock"]
        CGW["media-gateway<br/>HTTPS ingress, HLS only"]
      end
      PEP["Private endpoints"]
      NAT["NAT gateway<br/>one fixed outbound address"]
    end
    PGS[("PostgreSQL Flexible Server")]
    STG[("Storage account<br/>public network access off")]
    KVT["Key Vault"]
  end

  subgraph SITE["Site network, one per site"]
    SNVR["NVR or HikCentral<br/>camera VLAN"]
    SBIO["Biometric server<br/>if it runs on site"]
  end

  PATH{{"Private network path<br/>NOT BUILT, Ahmed's stage<br/>VPN, outbound agent, or through HQ"}}

  BROWSER --> SWA
  BROWSER -->|"HTTPS"| CAPI
  BROWSER -->|"HTTPS, ticket"| CGW
  CAPI --> PEP
  CWK --> PEP
  PEP --> PGS
  PEP --> STG
  PEP --> KVT
  CWK --> NAT
  NAT --> VENDORS
  CGW -.->|"depends on"| PATH
  CWK -.->|"depends on, only if the server is on site"| PATH
  PATH -.-> SNVR
  PATH -.-> SBIO
```

What this needs from Ahmed's stage (names only, no choices made here):

| Need | For | When |
|---|---|---|
| Two Blob containers (`bim-incoming`, `bim-served`) and role assignments for the API and worker identities | Models, drawings | Before the first upload in the cloud. Local development uses Azurite. |
| Two Key Vault secrets for the API: the ticket secret and the gateway hook secret | Model tickets, the gateway hook | Before the first cloud deploy of `bim` or `media` |
| A third Container App for the gateway, with HTTPS ingress | CCTV | When CCTV is switched on |
| The private path to the site (the hexagon above) | CCTV, and manpower if the biometric server is on site | When CCTV is switched on |
| Key Vault secrets per vendor per environment, the Autodesk service account key, and one ArcGIS credential per project | Each connector, each project's scene layers | When each arrives |
| A malware scanner on the storage account | Uploaded files | Before uploads are open to more admins than the team |

Nothing in the first build group (`docs/sprints/P2.md`, group 1) needs any of these in the cloud. It all runs locally and in CI.

### 6.1 The laptop demo environment

Azure will most likely not be set up by 15 January (Ahmed, 2026-12-22). So the demo runs on one Windows laptop. Azure stays the production target, and the code is the same: only the things around it are swapped.

```mermaid
flowchart LR
  subgraph LAP["Demo laptop, one start command"]
    WEB["Web app, production build"]
    API["API"]
    WRK["Worker"]
    GW["Media gateway in a container"]
    PG[("Local PostgreSQL 16, database nexus_demo")]
    BLOB[("Azurite, local blob storage")]
    ENV["Secrets from .env.demo"]
  end
  DATOMS["DATOMS"]
  FORMA["Autodesk Forma"]
  AGOL["ArcGIS Online scene layer"]
  NVR["Site recorder"]
  WEB --> API
  API --> PG
  API --> BLOB
  API --> ENV
  WRK --> PG
  WRK --> BLOB
  GW -->|"asks to authorize, shared secret"| API
  WRK -->|"only with DATOMS_LIVE=true"| DATOMS
  WRK -.->|"only when the service account is set"| FORMA
  WEB -.->|"scene layer with a token"| AGOL
  GW -.->|"only if the laptop can reach it"| NVR
```

| In Azure | On the demo laptop |
|---|---|
| Azure Database for PostgreSQL | A separate database named `nexus_demo` in the PostgreSQL 16 instance that is already on the laptop. Never `nexus` or `nexus_preview`: the scripts refuse those names. |
| Blob Storage | Azurite, with the same two containers |
| Key Vault | `.env.demo`, read through the same configuration code. The file is never committed. |
| `APP_ENV=prod` | `APP_ENV=demo`: the production checks on secrets apply (a missing or short ticket secret stops the API), while local addresses are allowed. Nothing switches on `NODE_ENV`. |
| Container App for the gateway | The same pinned image in a local container, next to the API. This needs Docker Desktop, which needs a paid licence at Innovo's size (item to buy). |
| Entra sign-in | The same Entra sign-in (it needs the internet), as local development does today |
| The private path to a site | The laptop itself must reach the recorder: on the site or office network, or through a VPN client. If it cannot, the CCTV flag stays off. |

- **Scripts are Node scripts** (`scripts/demo/*.mjs`), so they run the same in PowerShell and Git Bash. One command starts everything and one stops only what it started.
- **No sample data.** `nexus_demo` holds only what real sources and real admin actions put there. A module with no real source has no tab. In `APP_ENV=demo` the worker refuses fixture mode: without `DATOMS_LIVE=true` it simply does not poll DATOMS.
- **DATOMS live is a documented switch.** `DATOMS_LIVE=true` is passed by hand for one run, with a typed confirmation, and only with Ahmed's go each time.
- **One polling environment per DATOMS key.** The budget tracker keeps its state per database. Two databases polling with one key would each think they have the whole allowance. So while `nexus_demo` polls live, no other local database does. `nexus_demo` stays live from the rehearsal day on, so the charts are not empty on the demo day.
- **The self-check uses a throwaway database.** `pnpm demo:check` creates `nexus_demo_check`, runs the migrations, puts in synthetic rows through the test kit, checks each process, a model ticket and a stream ticket against a looping test stream, and drops the database. It never touches `nexus_demo`.
- **A small CLI** (`scripts/demo/`, task P2-33) creates a model version and imports a materials list through the real admin API, signed in as an admin. So loading the demo content does not wait for the admin screens.
- **Laptop safety.** Disk encryption is on. `.env.demo` holds real secrets (the DATOMS key, the ArcGIS credentials, the Autodesk private key, a recorder account). After the demo each one is rotated or removed.

The task is P2-24 in `docs/sprints/P2.md`. The runbook is `docs/runbooks/laptop-demo.md`.

---

## 7. The modules, one by one

### 7.1 `modules`: the live flag, the modules list and the overview

**What it answers:** which pins blink, which tabs a project has, how fresh each source is, and one small summary per module for the panel under the map.

**The read model.** One new table, `core.project_module`, holds one row per project, module and source. It stores when that feed last delivered data (`last_data_at`). The worker writes it with one SQL statement at the end of each run. The API never scans telemetry to build the map.

**The freshness rule (ADR 0013, made general).**

- A feed is **stale** when `now − last_data_at` is greater than `max(display.stale_after_seconds, 2 × the feed's poll interval)`. This is ADR 0013 rule 2, with the module's own poll interval in place of the asset type's.
- A project is **live** when at least one of its **live feeds** is not stale.
- The API decides at read time. The worker stores only the time. The web never decides.

| Module key | Feed kind | Counts for the blink | `last_data_at` is |
|---|---|---|---|
| `equipment` | live | yes | the newest packet time of the project's physical assets |
| `energy` | live | yes | the newest packet time of the project's energy assets |
| `trips` | live | only when the source gives its own update time | the source's own update time. With none, it stays empty and the feed never counts for the blink. |
| `manpower` | live | the same rule as trips | the same rule as trips |
| `cctv` | catalogue | no | the time of the last complete camera list walk |
| `materials` | static | no | the time of the last applied import |
| `site_layout` | static | no | the time the current model version was published |

A catalogue or a static module never makes a pin blink. A camera list or an uploaded list is not "live data from the site". A successful read of unchanged counts is not either: that is why trips and manpower count only with the source's own update time (answered by the orchestrator, section 18.2). `last_checked_at` still shows when Nexus last read the source.

**A module is in the list when** its row exists, is not retired, its feature flag is on, and the caller holds its permission. A module that is not connected has no row, so it has no tab and no box. There is no placeholder.

**The module keys are a short technical list owned by Nexus**, like `core.asset.kind`. The display name and the source name come from the API. The tab order is the order of the list the API returns.

### 7.2 `spatial` and `bim`: site layout, zones, floor plans and the model

This section follows the Autodesk API research of 2026-12-22 and the orchestrator's decisions of the same day (section 18.1). Ghaf Woods is the demo example. Everything here works per project, for every Innovo project.

**Loading speed (added 2026-12-23).** The budgets, the publishing rules for scene layers, the scan and the later repacking of GLB files, the floor plan tiles and the test are in `06-model-loading-performance.md` and ADR draft 0023. Sections 9.6 and 12.4 below already carry its delivery rules (the header-only ticket, the cache that asks before every use). Where the ADR still differs from this section ("Nexus only checks" a GLB file, from P2-36b; a drawing is shown as tiles, from P2-36c), the ADR wins. It was accepted on 2026-12-23.

**The Autodesk viewer is the default (ADR 0025, accepted 2026-12-23).** Details: `08-autodesk-viewer-drawings-captures.md`.

| What | Before ADR 0025 | Now |
|---|---|---|
| How a model reaches the browser | Route A1, an ArcGIS building scene layer on the map | **Route D:** the delivery kind `aps_viewable`. The browser streams the model from Autodesk, as Forma already converted it, in the Autodesk viewer. Nexus stores and serves no model bytes. |
| Where it is shown | In the SceneView of the site map | **In a model panel on the project page.** It opens on the building seen from the top. The ArcGIS maps do not change. A click on a zone that belongs to a building opens the same panel. |
| Levels | Read from the published scene layer | Read from the model's own level data in Forma (`AECModelData.json`), by the worker's source sync |
| A floor's plan | A PDF copy in our Blob storage, in a drawing panel | **A link, not a file:** a level points at a sheet or a 2D view of the model, or at a drawing file in Forma. The same viewer flips from the floor in 3D to its plan in 2D. |
| Route A1 | Built, the production and demo route | **Optional per project, after the demo** (P2-21), for a client who wants the real building in 3D on the map |
| Route B | A small second door | The same, and **the fallback when Autodesk cannot be reached**. At most 15 MB a file (ADR 0023). |
| Stored PDF copies and tiles (P2-32, P2-36c) | Built | **Built only when asked**, for a project whose drawings are not in Forma |
| Who may see a model | Roles with `project.read`, in project scope | The rule in force: every signed-in user (ADR 0024). ADR 0025 adds no role and no permission key. |

What does not change: the bim connector and the catalogue (step 1 below), the model registry, "an admin creates and publishes a version", zones, and the rule that Nexus converts nothing and never starts a Model Derivative job.

**Two steps, kept apart.**

| Step | Question | Answer |
|---|---|---|
| 1. Source | Where do models, their new versions and the 2D drawings come from? | A **bim connector** in the worker reads the BIM team's own storage, **Autodesk Forma** (the new name of Autodesk Construction Cloud and Autodesk Docs), through the Autodesk Platform Services (APS) APIs. Nobody renames or prepares a file. |
| 2. Delivery | How does a model version reach the browser? | A delivery kind per version. The default for real models is **`aps_viewable`**: streamed from Autodesk in the Autodesk viewer (route D, ADR 0025). An **ArcGIS building scene layer** (route A1) is optional per project. |

The model registry sits between the two. Neither step knows about the other.

```mermaid
flowchart LR
  FORMA["Autodesk Forma, the BIM team's folders"]
  PRO["A named Innovo person with ArcGIS Pro"]
  subgraph NEXUS["Nexus"]
    CONN["bim connector in the worker"]
    CAT[("Source catalogue: projects, folders, files, versions")]
    REG[("Model registry: model, version, levels, element links")]
    PLAN[("Floor plans: drawings per level")]
    ZONE[("Zones: drawn by an admin")]
  end
  AGOL["ArcGIS Online building scene layer"]
  SV["SceneView in the browser"]
  DV["Drawing panel in the browser"]
  FORMA -->|"read only, timer"| CONN
  CONN --> CAT
  CAT -->|"an admin tracks a model file"| REG
  CAT -->|"an admin gives a drawing to a level"| PLAN
  FORMA -->|"signs in and reads the model"| PRO
  PRO -->|"publishes"| AGOL
  AGOL -->|"an admin attaches the layer to a version"| REG
  REG --> SV
  AGOL --> SV
  ZONE --> SV
  PLAN --> DV
```

**The same picture with route D (ADR 0025).** The route A1 path above stays for a project that wants it.

```mermaid
flowchart LR
  FORMA["Autodesk Forma: the BIM team's folders, and the viewables Forma made"]
  subgraph NEXUS["Nexus"]
    CONN["bim connector in the worker"]
    CAT[("Source catalogue: files, versions, and each version's levels, sheets and views")]
    REG[("Model registry: model, version, levels")]
    LINK[("Floor plan links: a level to a sheet or a view")]
    TOK["API: one short viewer token per model version, cached"]
  end
  MV["Model panel on the project page, the Autodesk viewer"]
  FORMA -->|"read only, timer"| CONN
  CONN --> CAT
  CAT -->|"an admin tracks a model file and publishes a version"| REG
  CAT -->|"an admin gives a sheet or a view to a level"| LINK
  REG --> MV
  LINK --> MV
  TOK -->|"urn, region, token"| MV
  FORMA -->|"streams the 3D view and the 2D plan, straight to the browser"| MV
```

#### Step 1: the bim connector

- **Interface.** A third connector interface, `ModelSourceConnector`, beside the others (section 11.1). All Autodesk knowledge lives in `packages/connectors/autodesk-forma`. Only the worker calls it (hard rule 2).
- **Access (B4 of the review).** One server-to-server APS application plus one **Secure Service Account**. The Forma hub admin adds the application's Client ID as a custom integration. The service account is then invited to each project Nexus should read, with View and Download on the model and drawing folders. It sees nothing else. Without a service account the integration would act as a hub administrator over everything, so **the worker refuses to start the connector when no service account is configured**.
- **Scope `data:read` only.** Nexus never writes to Forma. It **never starts a Model Derivative job** (that needs `data:write` and is metered). It reads existing manifests only.
  - **ADR 0025:** the token that reaches a browser carries only the scope chosen in ADR 0025 decision 7: first the one-file scope alone, and `viewables:read` only as the third choice. The connector exports the sign-in client that the API uses for it.
  - **ADR 0025:** for each tracked file version the connector also reads the manifest state, the sheets and views, and the level data (`AECModelData.json`). It copies no file.
- **Secrets.** The client id, the client secret, the service account id and its private key sit in Key Vault (in `.env.demo` on the demo laptop). Access tokens are held in worker memory only. They are never written to the database, a log or `sync_run`.
- **Region.** Every call sends the hub's `region` header, read from the hub list. Forma has no UAE region. The models already sit in the region of Innovo's hub. Nexus copies only metadata, and the drawings it shows, to Azure UAE North.
- **Many projects.** The connector lists every project the service account was invited to. Nothing names a project in code, configuration or a migration. An admin links each source project to a Nexus project (`bim.source_project.project_id`). A source project that nobody linked gets a linking to-do item.
- **What the job does (`bim-source-sync`).** Two rhythms, each with its own request budget (section 5.2):
  - every 15 minutes (`bim.source_poll_minutes`): the versions of **tracked** files only. Autodesk allows 800 of these calls a minute. Even 500 projects with five tracked files each is 2,500 calls a round.
  - once a day (`bim.source_walk_hour_local`), or when an admin asks for a refresh: the folder tree of each linked project. Autodesk allows 300 folder calls a minute and 50 hub and project calls a minute. The walk is spread over the hour and limited by file type, depth and the folder the admin chose.
- **The worker fills only the catalogue** (B2 of the review). It never creates a model version. Folders and files are stored as they are named.
- **An admin tracks.** The admin sees the files found and marks a model file as tracked. That makes a model in the registry. When the source has a newer version than the one published, the admin screen says "newer source version available". The admin then creates a version through the normal route, with the `sourceVersionId` it comes from.
- **Never deleted.** A file or folder that is gone from the source is retired in the catalogue (hard rule 8). Its model keeps its published version until an admin retires it.
- **No person data.** The connector does not store who saved a version.
- **Webhooks later.** A Forma webhook needs a public HTTPS address. It comes with the Azure stage, and it only wakes the job.

#### Step 2: from a model version to the SceneView

| Route | What it is | Status |
|---|---|---|
| **A1 · ArcGIS Online building scene layer** | A named Innovo person signs ArcGIS Pro in to Forma (Pro uses a person's Autodesk login, not the service account), opens the Revit model through the BIM cloud connection, and publishes a building scene layer. An admin attaches the layer to a new version. | **Optional per project, built after the demo** (ADR 0025). It was the production and demo route. |
| A2 · the same layer in ArcGIS Enterprise on Azure UAE North | Same picture, in-country, with a server product to run | Documented move. Not built. |
| B · a ready GLB file uploaded by an admin | For small site objects when somebody already has a GLB. Nexus does not make GLB files and nobody is asked to export one. | Built, small. Not the way real building models arrive. Also the fallback when Autodesk cannot be reached (ADR 0025). |
| D · Forma viewables in the Autodesk viewer | The model and its sheets as Forma already converts them, in a second viewer beside the map | **Built: the default** (ADR 0025, accepted 2026-12-23). A model panel on the project page, a viewer token route, and a wrapper folder of its own in the web app. |

There is **no conversion by Nexus**. Model Derivative gives no glTF, so the worker cannot make a GLB from Revit.

**Why A1, for a project that wants the building on the map.** A building scene layer is the best way to show a Revit model in the map we already have: levels, disciplines, picking, streaming on phones, no second viewer. ArcGIS Online hosts it with nothing for us to run. The data sits in Esri's cloud outside the UAE, in the region chosen when the organisation was created (Ahmed accepted this on 2026-12-22). A2 is the move if a contract ever demands in-country hosting. The same scene layer package publishes to either.

**What A1 costs in people.** One publish by a person per new model version. Whether ArcGIS Pro can do this on a schedule on a Windows machine is not verified (section 14).

**One ArcGIS credential per project (S9 of the review).** An ArcGIS app token opens every item its credential owns. So each Nexus project has its own OAuth credential in ArcGIS Online, which owns only that project's layers. The version's `provider_ref` names the credential by reference (`credentialRef`), never by secret. The secret sits in Key Vault under that reference. A viewer of project A can never get a token that opens project B's layer. A new project needs one new credential, made by the publisher when its first layer is published (runbook `bim-conversion.md`).

**The API asks ArcGIS for the token. This is a written exception** to "only the worker calls outside" (ADR 0018): one token per credential, cached in API memory until shortly before it ends, however many users ask. The call has a 5 s timeout. If it fails and no cached token is left, the answer is 503 `model_host_unavailable`. User count never changes the number of calls.

#### Levels, floor plans and zones

| Part | Where it comes from | How |
|---|---|---|
| **Levels** | The model itself | **`aps_viewable` (ADR 0025):** the worker's source sync reads the level names and elevations from the model's `AECModelData.json` into the catalogue, and the check writes them into the check report. Scene layer: the check job reads the layer's own level values. The admin may rename nothing: names are as the model has them. For a GLB version the admin types the level list in the manifest. |
| **Floor plans** | The sheets and 2D views inside the published model, and the PDF and DWG drawings in Forma | **ADR 0025:** the catalogue lists each tracked version's sheets and views. An admin gives a sheet or a view to a level. That is a link: nothing is downloaded. The Autodesk viewer shows it, flipped from the floor in 3D. **It is not placed on the map.** By default a published model holds its sheets and its default 3D view; a floor plan view is there only if the BIM team adds it to the Revit publish set. Only for a project whose drawings are not in Forma, and when asked (P2-32): the worker downloads a PDF to `bim-served`, as first designed. |
| **Zones** | An admin draws them once in Nexus | A polygon on the map, with a name, a type word and an optional level. Stored in `core.zone.boundary` as GeoJSON. Nexus colours by type only, never by a status. |

- **ADR 0025: a sheet inside a Revit model and a DWG file can be shown**, because the Autodesk viewer shows what Forma converted. The next sentences describe the stored PDF copy (P2-32), which is built only when asked.
- **PDF first.** A PDF is shown in the page. A DWG file and a sheet that exists only inside the Revit model cannot be shown by a browser as they are. They are listed in the catalogue and wait for route D or for a PDF. Whether Forma already holds a PDF per sheet in the model's existing manifest is not verified (section 14).
- **A plan follows its source.** When the drawing gets a new version in Forma, the worker fetches it and the plan's own version number goes up.
- **Drawn zones are Nexus's own rows.** They have no `source_system`. They are retired, never deleted.

#### What a version holds

- A version records its `delivery`: `aps_viewable` (ADR 0025: the URN and the region are in `provider_ref`; `sourceVersionId` is required), or `arcgis_scene_layer` (not built, route A1: the host, item, service address and credential reference are in `provider_ref`). The kinds `blob_glb` and `none` are gone (ADR 0026, P2-01d): nobody uploads a GLB, and a version becomes current only when its viewable is ready.
- An `aps_viewable` version and a scene layer version have no files. A GLB version has its GLB files (a shell and, if wanted, one per level).
- An optional `sourceVersionId` says which Forma version it shows.
- The setting `bim.delivery_allowed` lists the delivery kinds the model sync may make: `["aps_viewable"]` (deploy-only, migration `0031_bim_delivery`). No admin chooses a kind (ADR 0026).
- **Models are of two kinds:** `building` and `site`.
- **Publishing fills the spatial tables.** One transaction upserts `core.building` and `core.level` by `external_id` (`source_system = 'bim'`), retires what is gone, points the model at the new version and writes the audit row.
- **Nexus only checks.** The worker checks a GLB's size, type and hash with a bounded parse. For a scene layer it checks that the item exists, is a building scene layer, is not shared publicly, and is owned by the project's credential. For an `aps_viewable` version it reads only the catalogue: the source version has a finished viewable, and its levels are known.

**The file checklist in `02` section 4 is "nice to have".** Nothing depends on it.

### 7.2a Building shapes on the maps (P2-48), filled automatically

Decided by the orchestrator on 2026-12-24, from Ahmed, and made automatic the same day by ADR 0026. It replaces the "outline later" of ADR 0025 decision 11 and of `08` section 3.2 (P2-46).

- **What.** The ArcGIS maps show each project's own buildings as light 3D shapes: the outline raised to its height, with the floors as stacked slices. A click on a floor slice opens the project page with the model panel at that floor's 2D view, the same flip as ADR 0025.
- **Who fills it.** The worker, from the Autodesk model, once per new model version. Nobody draws or types anything, and no route changes a shape.
- **Why it is light.** A shape is an outline and a few numbers from our own tables: a few KB for a typical building. The map opens no model and calls nobody outside Nexus for it. The detailed model stays in the Autodesk viewer, loaded only when the panel is opened.
- **It is also the fallback.** When Autodesk cannot be reached, the shapes are still on the map, and the model panel says "Model unavailable".
- **What it is not.** It is not the model and not route A1. **The portfolio map is 2D and shows flat outlines only;** raised shapes are in the 3D mode of the project site map.

```mermaid
flowchart LR
  FORMA["Autodesk: the model's level data, georeference and outline"]
  subgraph NEXUS["Nexus"]
    SYNC["Worker: model sync (P2-50), then shape fill (P2-48b), per new model version"]
    B[("core.building: footprint and its kind, height_m, why an outline is missing")]
    L[("core.level: elevation_m, height_m")]
    API["API: works out the slices, says what is missing"]
  end
  MAP["ArcGIS maps: one raised piece per floor slice"]
  PANEL["Model panel on the project page, at that floor in 2D"]
  FORMA -->|"read only"| SYNC
  SYNC --> B
  SYNC --> L
  B --> API
  L --> API
  API -->|"GET buildings, a few KB"| MAP
  MAP -->|"a click on a slice"| PANEL
```

**Where each value comes from.**

| Value | Source | When the source gives none |
|---|---|---|
| Levels, their order and elevations | The model's level data (`AECModelData.json`), through the catalogue (P2-39). Written when the worker makes a version current (P2-50), with `elevation_source = 'model'`, and only when the unit is known. | The level has no elevation and no slice. |
| A level's height | The same level data, if it gives one (to confirm in the spike) | Null. Only the last level needs it. |
| The building's height | The last level's elevation plus its height. Otherwise the top of the model's bounding box. | Null. The shape is then flat, unless the levels give slices. |
| The outline | The model, by the method the spike proves (below), placed by the georeference | No outline, with the reason. |
| The georeference | The model's own location: its shared coordinates or survey point, with the angle to true north. Where it is read server-side is for the spike to prove. | **No shape.** Nexus never places a model by the project's pin or by a name. |
| The base elevation | No source gives the height of the model's zero above the ground at the site | Null. The shape stands on the ground of the map (below). |

**Reading the outline: the candidates, cheapest first.** None is proven. The spike (P2-41a) tries them in this order on the sample file and names the calls and the tokens of each. P2-48b is built on the first one that works.

| # | Method | Autodesk cost per model version | Load on Nexus | Limits |
|---|---|---|---|---|
| 1 | **The bounding box that the viewable already carries,** turned by the georeference into an oriented rectangle | A few metered reads ("basic interactions": 1 token per 300,000 calls). No job. | A few small reads | A rectangle, not the true outline. An L-shaped building shows as its box. Good as a first step. Whether the box can be read server-side without the viewer is not verified. |
| 2 | **The outline of the ground level's floor or wall elements,** from data Forma already made (the viewable's own geometry for those elements only) | Metered reads only. No job. | The worker reads and flattens some geometry: more work, still no model file stored | Not verified that a part of a viewable can be read server-side. If it means reading most of the model, it is not light and is refused. |
| 3 | **A Model Derivative export of just those elements** (an OBJ of chosen object ids), then the plan outline of that small file | **One job per model version.** If it is charged as a complex conversion it is 1.5 tokens, about 4.50 US dollars, per version; 20 a month are free. Not verified how an export from an existing viewable is charged. | One small file, read and thrown away | **It breaks two rules of ADR 0025:** it starts a job, and it needs a wider scope than `data:read`. It is used only after Q493 is answered yes. |
| — | A room or area boundary of the ground level | As method 2 or 3 | — | Only if the model has rooms, and the same open question about reading boundaries (P2-51). |

**To keep it light, whatever the method:** one read per model version, never per user or per page view; nothing is read again for a version already done; the result is a polygon of at most 500 points (a longer one is simplified to 500, not refused); no model file is stored. **A bounding box is stored as what it is** (`footprint_kind = 'bounding_box'`), and the screen says "Approximate outline (bounding box)".

**The rules.**

| Rule | Detail |
|---|---|
| One frame per building | Level elevations and the slices are metres above the building's zero, the model's own zero. All metre values have 2 decimals; the slice function works in whole centimetres. |
| The building's height is a size | `height_m` is the building's physical height, not an elevation: its top less the ground level, or the height of the model's bounding box when no level is at or above the model's zero. A block is that high and stands on the ground. A model whose levels are survey heights (ground floor at 104.5) gives a height of a few metres, never 111.7. |
| The ground level | The smallest elevation at or above the model's zero among the levels that have one (`groundLevelElevationM`). By elevation, not by `sort_order`. None when no level is at or above zero. |
| The order of floors | The live levels in `sort_order`, then id. "The next level above" is the next one in that order. |
| The slice rule (no stretching) | A slice runs from the level's elevation to the next level's elevation. If the next level has no elevation, this floor has no top (`next_level_unknown`). If the next level is not higher, a tie or an order conflict, it has none either (`same_elevation`). A level with no elevation has no slice (`elevation`). A gap in the stack stays a gap. |
| The last floor | Only the last level, and only when it has an elevation, is closed by a height: its own `height_m`, or else the building's top, the ground level plus the building's `height_m`, when both are known and that top is above the level. All are stored values. Otherwise it has no slice (`height`). |
| A slice above the building | When a slice ends above the building's top, the stored values disagree. The slice is given as stored. Nexus does not cut it and does not pick a winner. |
| The ground, with a known base | Everything is drawn as stored, at the base. A basement slice is below the terrain; the site map's 3D mode needs ground opacity or underground navigation to show it. |
| The ground, with no known base (the case today) | `drawOffsetM` is minus the ground level, or 0 when there is none. So the ground level stands on the ground, and a model whose levels are survey heights does not float. Every level below the ground level is not drawn on the map (`below_ground_unknown_base`) and stays in the floor list; with no ground level, that is every level, and the shape falls back to a block or an outline. `drawOffsetM` is worked out whenever the building has levels, whatever is drawn. `missing[]` holds `base_elevation`. This is how the shape is drawn, not a stored value. |
| Never a guess (hard rule 1) | No georeference: no shape. No outline: nothing is drawn. Neither a height nor a slice: a flat outline. A height but no slice: one block. There is no default height, no default floor height, and no place taken from the project's pin. |
| The API decides | The buildings answer carries `shape.display` (`none`, `outline`, `block`, `slices`), `shape.drawOffsetM`, `shape.missing[]`, `shape.footprintMissingReason`, and each level's `slice` and `sliceMissing`. Each `missing[]` value has one exact condition, written in the OpenAPI file. The slice rule is one pure function in `packages/shared`. The frontend draws what it is told and says what is missing. |
| Geometry, checked by the worker | Before an outline is stored: 7 decimals; RFC 7946 ring direction (outer rings counter-clockwise, holes clockwise); at most 20 polygons and 10 holes in a polygon; at most 500 points, and a longer outline is simplified to 500, not refused. Refused, and not stored (`geometry_invalid`): a ring that is not closed, crosses itself or has no area; a hole outside its outer ring; overlapping polygons. Zone boundaries get the same rules (P2-51). |
| Too far from the project | An outline whose centroid is farther than `SPATIAL_MAX_SHAPE_DISTANCE_M` (worker configuration, default 5000) from the project's boundary, or from its point when it has no boundary, is not stored (`too_far_from_project`). A model that still has a default location is not put on the map. A project with neither a point nor a boundary is not checked. |
| A stale model value | Where a newer version gives no elevation for a level, the stored value and `elevation_source = 'model'` are left alone. That is intended. |
| A newer model version | The stored outline stays until a read of the newer version succeeds. A read that fails, or ends with a reason, leaves it, and says so in the sync-run detail. `shape_source_version_id` names the version the stored shape came from. |
| Where "why is it missing" is said | On the screen: `footprintMissingReason` and `sliceMissing`. For an admin: `notShown[]` in the sync-run detail of integration health (section 12.1 note, P2-50). `not_read_yet` is worked out by the API (no outline and no stored reason); the worker never stores it. |
| Neutral colours | The shapes have one neutral look. Nothing is coloured by a status, because Nexus has no status of a building or a floor. |

**Where the shapes are shown.** In the 3D mode of the project site map. On the portfolio map only when the user has zoomed in closer than a scale that `GET /v1/config` gives (`arcgis.buildingShapes`, from the API's environment with defaults), and for a few projects at a time; there they are flat outlines, because that map is 2D. Both maps read `GET /v1/projects/{projectId}/buildings`, which carries an ETag and `Cache-Control: private, no-cache`. User count does not change any outside call (hard rule 4).

**Routes and permissions.** Reading uses the buildings route of P2-09 (`project.read`, project scope). There is no write route and no admin route. The contract is in `openapi-phase2.yaml`; the tasks are P2-48a and P2-48b in `docs/sprints/P2.md`; the frontend guide is `docs/11-frontend-guide.md`, "Building shapes on the maps".

### 7.3 `trips`: vehicle movement

- **Per site, for every project.** SkadAI's own site ids are mapped to Nexus projects through `core.project_source` (ADR 0012). An unknown site gets a linking to-do item. No site is named in code.
- A `skadai` connector implements `DailyFactConnector`. The worker's `daily-facts-sync` job reads today every 60 minutes, closes yesterday at 00:30 Dubai time, and reads the last 3 days again to catch corrections.
- Nexus stores **counts per project, Dubai day, vehicle class, direction and gate** in `trips.daily_count`. Labels are text as reported. A dimension the source does not have is the empty string.
- **No plates, no drivers, no single trips, no snapshots.** If the source only gives single trips, the connector counts them in memory and stores the counts with `value_origin = 'counted'`.
- Week and month are sums of days, done in SQL by the API. If SkadAI says a weekly figure can differ from the sum of its days, that figure becomes its own `metric` and is stored as reported.
- The Day report shows the day's totals and splits. **Bars per hour are not in step 1**, because the stored fact is a day. They come only if SkadAI reports hourly figures.

### 7.4 `manpower`: headcount

- One connector package per vendor implements `DailyFactConnector`. The same `daily-facts-sync` job runs it every 15 minutes and closes yesterday at 02:00 Dubai time.
- Nexus stores headcount per project and Dubai day in `manpower.daily_count`, at four grains: the day's **distinct total**, per company, per trade, and per company and trade. Each is counted or reported by the source side. **The API never adds groups together**, because a person in two trades would count twice. `man_hours` is stored only when the source's own report gives it.
- **Per site, for every project.** The source's site or device group is mapped to a Nexus project through `core.project_source`. The fields that hold company and trade are a setting per source.
- Best case, the source has a daily summary and Nexus stores it as reported. Otherwise the connector reads punches, counts different people for the day and per company and trade **in memory**, and drops every id before it returns. The worker job receives counts only. A day is replaced whole on each run, so no person id is needed to avoid double counting.
- **Never stored, logged or put in a fixture:** names, worker ids, punches, photos, templates.
- A week or month answer gives man-hours as a sum and headcount as the daily values. A sum of daily headcounts is not a headcount, so the API never makes one.

### 7.5 `materials`: long-lead tracking

- **Step 1 is an admin upload** of the site store's list (`.xlsx` or `.csv`), per project. It is the first write feature in Nexus (ADR 0021).
- **The column map is a setting** (`materials.column_map.<source>`), like the manpower field map. It says which of the store's own column names holds the serial number, the package, the dates and the status. The store keeps its own list as it is. A default map matches the template Nexus offers.
- The whole file is checked before anything is written. One bad row rejects the file with a list of rows and reasons.
- One import replaces the picture for that project: rows are inserted or updated by serial number, and rows missing from the file get `retired_at`.
- The change, the import record, the history rows and the audit row are written in **one transaction**.
- **The status is the text in the sheet.** Nexus never compares dates to make "delayed".
- The same file uploaded twice changes nothing (the file hash is the idempotency key).
- Later steps, not designed in detail here: the worker reads the same sheet from SharePoint (this needs Microsoft Graph, which ADR 0008 removed, so it needs its own ADR), then an ERP connector.

### 7.6 `media`: CCTV

- Designed in full and built behind the feature flag `project.cctv`. The flag is for one technical dependency only: **a private network path from a site's recorder to the gateway** (ADR 0019). Legal is not a blocker (Ahmed, 2026-12-22). **For the mid-January demo CCTV is a stretch, not a promise** (`P2.md` section 4).
- **Per site, for every project.** A recorder or a HikCentral region is mapped to a Nexus project through `core.project_source`. Cameras of an unmapped site get a linking to-do item.
- The worker's `camera-catalogue` job reads the camera list hourly through `CameraConnector` and stores it in `media.camera` with the status as reported.
- Every camera starts **not enabled**. An admin enables a camera once its sub-stream is set to H.264 and it is one that should be shown. This is the per-camera switch.
- The browser asks the API for a **stream ticket** for one camera. The API checks `cctv.view`, the project scope, the camera's `enabled` flag and the session caps, writes the session and the audit row, then returns a random ticket that it stores only as a hash. If the audit row cannot be written, no ticket is returned.
- A ticket must be used within **60 seconds**. It opens a session of at most **10 minutes**. The player asks for a new ticket before the end, and the same checks run again.
- The gateway pulls the camera's **H.264 sub-stream** over RTSP on demand and serves **HLS over HTTPS**. It does not transcode and stores nothing.
- **MediaMTX is the candidate because it fits, not because it is free.** The spike (P2-16) also scores two licensed servers, Wowza Streaming Engine and Ant Media Server Enterprise, on the same checklist. Pick a licensed one if it is clearly better at ticket checks, session control or WebRTC. HLS first is a hosting fact (Container Apps ingress has no UDP), not a cost choice.
- **HikCentral Professional with its OpenAPI is the preferred camera source** (one API for all sites, signed requests). It is listed as an item to buy in section 17.3 if a site has recorders only.
- **Nexus never shows fake video.** No recorded clip is shown as live. No snapshot is stored, so a tile shows the camera name, its status and a Play button, not a picture.
- **Viewers may watch.** The media migration grants the existing key `cctv.view` to the viewer roles, inside their project scope (Ahmed, 2026-12-22; ADR 0022). Every stream ticket is audited.
- **Safety rules that stay whatever the legal position:** video only through our gateway with tickets and audit, no recording copy in Nexus, the recorder never reachable from the internet, synthetic fixtures only.

---

## 8. Database design

This follows `docs/06` and the header of `db/schema.sql`: snake_case, singular table names, uuid keys, `timestamptz` in UTC, `source_system` plus `external_id` on synced rows, `retired_at` and never a delete of a synced business row, labels as the source reports them.

`db/migrations/0001_init.sql` is frozen. Every table below is a new migration plus the `db/schema.sql` update, and `pnpm db:check` must pass. No migration file is written by this plan.

### 8.1 New schemas and owners

| Schema | Tables | Owned by module | Written by |
|---|---|---|---|
| `core` (existing) | `project_module` (new) | modules | worker and API |
| `core` (existing) | `building`, `level` (exist, now filled) | spatial | API, at publish |
| `core` (existing) | `zone` (exists, now filled) | spatial | API, when an admin draws |
| `bim` | `model`, `model_version`, `file`, `element_link` | bim | API; the worker only updates check results |
| `bim` | `source_project`, `source_item`, `source_version` | bim | worker (the catalogue), API (the admin columns) |
| `bim` | `floor_plan` | bim | API (which drawing, which level), worker (the stored copy) |
| `materials` | `material_package`, `import`, `package_history`, `status_label` | materials | API |
| `trips` | `daily_count` | trips | worker |
| `manpower` | `daily_count` | manpower | worker |
| `integration` (existing) | `daily_fact_day` (new) | integrations | worker |
| `media` | `camera`, `stream_session` | media | worker (camera list), API (admin fields, sessions) |

### 8.2 Entity relationships

Existing tables are marked "exists". Only key columns are drawn. Full column lists follow.

```mermaid
erDiagram
  PROJECT ||--o{ PROJECT_MODULE : "has feeds"
  SOURCE_SYSTEM ||--o{ PROJECT_MODULE : "feeds"
  PROJECT ||--o{ BUILDING : "has"
  BUILDING ||--o{ LEVEL : "has"
  PROJECT ||--o{ ZONE : "has"
  LEVEL |o--o{ ZONE : "contains, optional"
  PROJECT ||--o{ BIM_MODEL : "has"
  BUILDING |o--o{ BIM_MODEL : "shown by, optional"
  BIM_MODEL ||--o{ BIM_MODEL_VERSION : "has versions"
  BIM_MODEL_VERSION ||--o{ BIM_FILE : "holds"
  LEVEL ||--o{ BIM_FLOOR_PLAN : "drawn by"
  PROJECT |o--o{ SOURCE_PROJECT : "linked by an admin"
  SOURCE_PROJECT ||--o{ SOURCE_ITEM : "holds"
  SOURCE_ITEM ||--o{ SOURCE_VERSION : "has versions"
  SOURCE_ITEM |o--o| BIM_MODEL : "tracked as"
  SOURCE_ITEM ||--o{ BIM_FLOOR_PLAN : "is the drawing of"
  SOURCE_VERSION |o--o{ BIM_MODEL_VERSION : "shown by"
  BIM_MODEL ||--o{ BIM_ELEMENT_LINK : "has"
  ASSET |o--o{ BIM_ELEMENT_LINK : "is, optional"
  ZONE |o--o{ BIM_ELEMENT_LINK : "is, optional"
  LEVEL |o--o{ BIM_ELEMENT_LINK : "on, optional"
  PROJECT ||--o{ MATERIAL_PACKAGE : "tracks"
  PROJECT ||--o{ MATERIALS_IMPORT : "receives"
  MATERIALS_IMPORT ||--o{ PACKAGE_HISTORY : "caused"
  MATERIAL_PACKAGE ||--o{ PACKAGE_HISTORY : "has"
  ZONE |o--o{ MATERIAL_PACKAGE : "located in, optional"
  SOURCE_SYSTEM ||--o{ MATERIALS_STATUS_LABEL : "labels of"
  PROJECT ||--o{ TRIPS_DAILY_COUNT : "has"
  PROJECT ||--o{ MANPOWER_DAILY_COUNT : "has"
  PROJECT ||--o{ DAILY_FACT_DAY : "days read"
  PROJECT |o--o{ CAMERA : "has, null until linked"
  LEVEL |o--o{ CAMERA : "on, optional"
  ZONE |o--o{ CAMERA : "in, optional"
  CAMERA ||--o{ STREAM_SESSION : "watched in"
  APP_USER ||--o{ STREAM_SESSION : "watches"
  APP_USER ||--o{ MATERIALS_IMPORT : "uploads"
  APP_USER ||--o{ BIM_MODEL_VERSION : "uploads and publishes"

  PROJECT {
    uuid id PK "exists"
  }
  SOURCE_SYSTEM {
    text code PK "exists"
  }
  APP_USER {
    uuid id PK "exists"
  }
  ASSET {
    uuid id PK "exists"
    uuid building_id FK "exists, nullable"
    uuid level_id FK "exists, nullable"
    uuid zone_id FK "exists, nullable"
  }
  BUILDING {
    uuid id PK "exists"
    uuid project_id FK
    text source_system
    text external_id
  }
  LEVEL {
    uuid id PK "exists"
    uuid building_id FK
    numeric elevation_m
    int sort_order
  }
  ZONE {
    uuid id PK "exists"
    uuid project_id FK
    uuid level_id FK "nullable"
    text kind "as reported"
    jsonb boundary "GeoJSON polygon, drawn by an admin"
  }
  PROJECT_MODULE {
    uuid project_id PK
    text module_key PK
    text source_system PK
    text feed_kind
    timestamptz last_data_at
  }
  BIM_MODEL {
    uuid id PK
    uuid project_id FK
    uuid building_id FK "nullable"
    text kind
  }
  BIM_MODEL_VERSION {
    uuid id PK
    uuid model_id FK
    int version_no
    text status
    text delivery
    uuid source_version_id FK "nullable"
  }
  BIM_FILE {
    uuid id PK
    uuid model_version_id FK
    text role
    text relative_path
    text sha256
  }
  BIM_FLOOR_PLAN {
    uuid id PK
    uuid level_id FK
    uuid source_item_id FK
    int plan_version
  }
  SOURCE_PROJECT {
    uuid id PK
    text source_system
    text external_id
    uuid project_id FK "nullable"
  }
  SOURCE_ITEM {
    uuid id PK
    uuid source_project_id FK
    text external_id
    text kind
    boolean tracked
  }
  SOURCE_VERSION {
    uuid id PK
    uuid source_item_id FK
    text external_id
    int version_no
  }
  BIM_ELEMENT_LINK {
    uuid id PK
    uuid model_id FK
    text element_key
    uuid asset_id FK "nullable"
    uuid zone_id FK "nullable"
  }
  MATERIAL_PACKAGE {
    uuid id PK
    uuid project_id FK
    text source_system
    text external_id "serial number"
    text source_state "as written"
  }
  MATERIALS_IMPORT {
    uuid id PK
    uuid project_id FK
    text file_sha256
    text status
  }
  PACKAGE_HISTORY {
    bigint id PK
    uuid package_id FK
    uuid import_id FK
  }
  MATERIALS_STATUS_LABEL {
    text source_system PK
    text source_value PK
    text display_tone
  }
  TRIPS_DAILY_COUNT {
    uuid project_id PK
    text source_system PK
    date day PK
    text metric PK
    text vehicle_class PK
    text direction PK
    text gate PK
    bigint value
  }
  MANPOWER_DAILY_COUNT {
    uuid project_id PK
    text source_system PK
    date day PK
    text grain PK
    text company PK
    text trade PK
    int headcount
  }
  DAILY_FACT_DAY {
    text module_key PK
    text source_system PK
    uuid project_id PK
    date day PK
    text state
  }
  CAMERA {
    uuid id PK
    uuid project_id FK "nullable"
    text source_system
    text external_id
    boolean enabled
  }
  STREAM_SESSION {
    uuid id PK
    uuid camera_id FK
    uuid user_id FK
    text ticket_hash
    timestamptz expires_at
  }
```

### 8.3 Migrations, in order

| Migration | Holds | Needed by |
|---|---|---|
| `0026_project_module` | `core.project_module`. Feature flags `project.trips` and `project.cctv`. The description of `project.bim` changes to "Site layout: model, floor plans, zones (phase 2)". A backfill of the `equipment` and `energy` rows from the stored packets. | Blink, modules list |
| `0028_spatial_phase2` | Source system `bim`. `core.zone`, `core.building` and `core.level`: each unique name rule becomes a unique index among rows that are not retired (section 8.5). `core.zone` gains `created_by`, `updated_by`, `updated_at`. `integration.link_todo.entity_type` also accepts `camera`, `material_status` and `bim_source_project`. | Zones, levels |
| `0029_bim` | Schema `bim` with `model`, `model_version`, `file`, `element_link`. Settings `bim.*`. | Model registry |
| `0029_materials` (not built; it takes the next free number when it is, by the rule below) | Schema `materials` and its four tables. Source system `materials_sheet`. Settings `materials.*`. | Materials upload |
| `0032_bim_source` | Source system `autodesk_forma` ("Autodesk Forma"), not enabled. Tables `bim.source_project`, `bim.source_item`, `bim.source_version` (with `derivative_state`), `bim.source_view`, `bim.source_level`, and `bim.floor_plan` as a link (ADR 0025). `bim.model_version` gains `source_version_id`. Settings `bim.source_*`. | The bim connector, floor plans |
| The P2-37 migration (ADR 0025), written as `0031_bim_delivery`: it takes the next free number when it merges. It needs only `0029_bim`. | `bim.model_version.delivery` accepts `aps_viewable` only, and `provider_ref` is exactly `{ urn, region }` (`docs/06` §3 item 23). Settings `bim.delivery_allowed` = `["aps_viewable"]` and `bim.autodesk_token_timeout_ms`. | The Autodesk viewer |
| `0031_daily_facts` | Schemas `trips` and `manpower`, each with `daily_count` (plain tables). `integration.daily_fact_day`. Settings `trips.*` and `manpower.*`. No source system row: each vendor's row comes with its connector. | Trips, manpower |
| `0032_media` | Schema `media` with `camera` and `stream_session` (monthly partitions). Settings `cctv.*` and `retention.stream_session_days`. **Grants `cctv.view` to `leadership`, `project_manager`, `site_user` and `viewer`** (Ahmed, 2026-12-22; ADR 0022). | CCTV |

The order is the order the demo needs. No migration names a project or a site.

**Migration numbers (orchestrator, 2026-12-23).**

- A migration takes **the next free number when it merges into `p2-main`**, not when it is written.
- The numbers in this table and in `docs/sprints/P2.md` are **names, not reservations**.
- The person who merges renames the file, updates `db/schema.sql` and the tests that name the file, and runs `pnpm db:check`.
- The reason: node-pg-migrate runs with `checkOrder: true`, so a migration with a lower number than one already applied is refused.
- The open-visibility migration followed this rule too: written as `0033`, merged as `0027`.

Each migration also adds its exact grants to `db/roles.sql` (section 8.11). The source system row of each vendor (`skadai`, `hikvision`, the biometric product) is added by the migration that comes with that vendor's connector, because the products are not confirmed yet.

### 8.4 `core.project_module`

One row per project, module and source. The read model behind the blink and the tab list.

| Column | Type | Notes |
|---|---|---|
| `project_id` | uuid NOT NULL → `core.project` | |
| `module_key` | text NOT NULL | CHECK in (`equipment`, `energy`, `site_layout`, `manpower`, `trips`, `materials`, `cctv`). A technical list owned by Nexus. |
| `source_system` | text NOT NULL → `core.source_system` | |
| `feed_kind` | text NOT NULL | CHECK in (`live`, `catalogue`, `static`). Only `live` counts for the blink. |
| `poll_interval_seconds` | int | The feed's current interval, written by the worker. Null for `static`. Used for the "twice the interval" floor. |
| `connected_at` | timestamptz NOT NULL DEFAULT now() | |
| `last_data_at` | timestamptz | Null means connected, no data yet. It only moves forward. |
| `last_checked_at` | timestamptz | The last complete run that looked at this project. |
| `retired_at` | timestamptz | Set when the project no longer has data of this kind from this source (for equipment and energy: no asset left that is not retired, Q375); for a static module, the API retired it. Never deleted. **Changed by Q375 (orchestrator, 2026-12-22):** it was "set when the source link is removed". |
| `updated_at` | timestamptz NOT NULL DEFAULT now() | |

- **Which rows exist (changed by Q375, orchestrator 2026-12-22):** a row exists only where the project has data of that kind from that source, so a module with nothing behind it gets no tab. `equipment`: the project has a physical asset that is not retired. `energy`: it has an energy asset that is not retired. A source link alone makes no row. Details and the rules the freshness step follows: `docs/06-database.md` section 3 item 20.
- **Key:** PRIMARY KEY (`project_id`, `module_key`, `source_system`).
- **Indexes:** the key is enough. The table has at most 500 projects × 7 modules.
- **Partitioning:** none. **Retention:** kept.
- **Write rule:** `last_data_at = GREATEST(old, new)`. One set-based `INSERT … ON CONFLICT` per run, never one statement per project.
- For `trips` and `manpower`, `last_data_at` is written only from the source's own update time. `last_checked_at` is written on every complete read.

### 8.5 Spatial tables (exist; changes only)

| Table | Change (migration 0028) | Why |
|---|---|---|
| `core.zone` | Drop `UNIQUE (project_id, name)`. Add a unique index on (`project_id`, `level_id`, `name`) with `NULLS NOT DISTINCT`, `WHERE retired_at IS NULL`. Add `created_by`, `updated_by`, `updated_at`. | Two levels can each have a "Room 101". A retired zone must not block its name. Zones are now drawn by an admin. |
| `core.building` | Drop `UNIQUE (project_id, name)`. Add the same unique index `WHERE retired_at IS NULL`. | A retired building must not block its name for good. |
| `core.level` | Drop `UNIQUE (building_id, name)`. Add the same unique index `WHERE retired_at IS NULL`. | The same reason. |

How rows are keyed:

| Row | `source_system` | `external_id` | `bim_ref` |
|---|---|---|---|
| `core.building` | `bim` | `<model id>` | `{"modelId"}` |
| `core.level` | `bim` | `<model id>:<level name>` | `{"levelName", "arcgisLevelValue"}` (the second only for a scene layer) |
| `core.zone` | null (drawn in Nexus) | null | null |

A zone boundary is one GeoJSON Polygon or MultiPolygon in WGS 84, at most 2,000 points, with no self-crossing ring. The API checks this when the admin saves it.

### 8.5a Building shape columns (P2-48, ADR 0026)

The columns are added by migration `0028_spatial_phase2` (P2-05, with the changes of P2-52). Section 7.2a has the rules. **Only the worker writes them. The API reads.**

| Table | Column | Type | Rule |
|---|---|---|---|
| `core.building` | `footprint` | jsonb, null | One GeoJSON Polygon or MultiPolygon in WGS 84, 7 decimals, RFC 7946 ring direction. Null = no outline. |
| `core.building` | `footprint_source` | text, null | CHECK: only `model`. Null exactly when `footprint` is null, both ways (a CHECK). |
| `core.building` | `footprint_kind` | text, null | `outline` (the building's own plan outline) or `bounding_box` (the rectangle around the model). Null exactly when `footprint` is null, both ways (a CHECK). |
| `core.building` | `footprint_missing_reason` | text, null | `no_georeference`, `outline_not_readable`, `geometry_invalid` or `too_far_from_project`. Null when there is an outline, or when the worker has not written a result yet (the API then says `not_read_yet`). |
| `core.building` | `base_elevation_m` | numeric(7,2), null | Metres above the ground, at the building, of the building's zero. No source gives it today, so it is null. |
| `core.building` | `height_m` | numeric(6,2), null | The building's physical height, a size: its top less the ground level, or the model's bounding-box height when no level is at or above zero (section 7.2a). Above 0. |
| `core.building` | `shape_updated_at` | timestamptz, null | The time of the worker's last write of the shape, also when what it wrote was "no outline" with its reason. |
| `core.building` | `shape_source_version_id` | uuid → `bim.model_version`, null | The model version the stored shape was read from. It can be older than the current version (see "A newer model version"). |
| `core.level` | `elevation_m` (exists) | numeric(8,2), null | From the model when its unit is known (section 8.6a). Metres above the building's zero. |
| `core.level` | `elevation_source` (Q480) | text, null | `model` or `legacy`. Null exactly when `elevation_m` is null, both ways (a CHECK). The worker writes `model`. Rows that had an elevation before this migration are backfilled to `legacy`; the worker replaces them when the model gives a value, and nothing writes `legacy`. |
| `core.level` | `height_m` | numeric(6,2), null | The floor's own height, from the model's level data when it gives one. Above 0. Used for the last floor's slice only. |

- **The precisions are a proposal** that fits the limits of the API (`numeric(8,2)`, `(7,2)`, `(6,2)`). The migration is the authority; if 0028 has other precisions, the limits in the OpenAPI file follow it.
- **Not added (ADR 0026):** `shape_updated_by`. Nobody changes a shape.
- **Making a version current** (P2-50) upserts `core.building` and `core.level`, writes `elevation_m` with `elevation_source = 'model'` only where the model gives a value with a known unit, and leaves both columns alone where it gives none. It does not touch the shape columns; the shape fill (P2-48b) does, afterwards.
- **Grants:** the worker role may update these columns. The API role may not.
- **The shape is one unit from one version.** `footprint`, `footprint_kind`, `footprint_source`, `height_m`, `shape_updated_at` and `shape_source_version_id` are written together, in one statement, for the new version. If the outline read of the new version fails or ends with a reason, none of them is written: the whole shape, the height too, stays from the old version, and the reason goes into `notShown[]` of the sync-run detail. The levels still come from the new version. Only a building with no stored outline gets the unit without one (the height, and `footprint_missing_reason`).
- **A height that mixes two frames:** the bounding box's top less a level elevation is stored only when the spike (P2-41a) has proven that the box and the levels share one zero. Until then it is null.
- **Never deleted.** The sync-run detail keeps what happened.
- **Size:** 20,000 buildings at the design target × a few KB is tens of MB. No index is needed: the rows are read by `project_id`.

### 8.6 `bim` schema: the registry

**`bim.model`**: one row per model shown in Nexus. Stable over time.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL → `core.project` | |
| `building_id` | uuid → `core.building` | Null for a `site` model. Set at the first publish of a `building` model. |
| `kind` | text NOT NULL | CHECK in (`building`, `site`). |
| `name` | text NOT NULL | Given by the admin. |
| ~~`current_version_id`~~ | — | **Not built (P2-05 review, 2026-12-25):** the current version of a model is its one `ready` version (`model_version_current_uq`). |
| `retired_at`, `retired_by` | timestamptz, uuid | Set by "retire model". |
| `created_by` | uuid NOT NULL → `access.app_user` | |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

- **Keys:** UNIQUE (`id`, `project_id`). Unique index on (`project_id`, `name`) `WHERE retired_at IS NULL`.
- **Indexes:** (`project_id`) `WHERE retired_at IS NULL`.

**`bim.model_version`**: one row per version an admin made.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `model_id`, `project_id` | uuid NOT NULL | FK (`model_id`, `project_id`) → `bim.model` (`id`, `project_id`). The project is copied so every query can use `withProjectScope` without a join. |
| `version_no` | int NOT NULL | 1, 2, 3 … per model. |
| `status` | text NOT NULL | CHECK in (`draft`, `submitted`, `checking`, `ready`, `failed`, `published`, `superseded`, `retired`, `expired`). Section 10.1. |
| `delivery` | text NOT NULL | CHECK in (`aps_viewable`, `arcgis_scene_layer`). `aps_viewable` is added by the P2-37 migration (ADR 0025). `blob_glb` and `none` are gone (ADR 0026, P2-01d). |
| `provider_ref` | jsonb | Scene layer versions only: `{"host", "itemId", "serviceUrl", "credentialRef"}`. `credentialRef` is the name of the project's ArcGIS credential in Key Vault. Never a token or a secret. **`aps_viewable` versions (ADR 0025):** `{"urn", "region"}`, copied from the source version at creation. For this kind `source_version_id` must be set (CHECK). |
| `source_version_id` | uuid → `bim.source_version` | Optional. The Forma version this one shows. Added by migration 0030. |
| `georeference` | jsonb | `aps_viewable` versions: `{"anchor": {"latitude", "longitude", "heightM"}, "headingDeg", "scale"}`, read by the worker from the model's own georeference; null when the model gives none. (It was for GLB versions, which are gone, ADR 0026.) A scene layer carries its own position. |
| `manifest` | jsonb NOT NULL | The level list (may be empty for a scene layer) and the file list, as submitted. At most 1 MB. |
| `check_report` | jsonb | Written by the worker: per file result, the levels read from a scene layer, counts, warnings. |
| `check_claimed_at`, `check_attempts` | timestamptz, int NOT NULL DEFAULT 0 | The job queue fields (section 11.3). |
| `note` | text | Free text from the admin, at most 500 characters. |
| `created_by`, `created_at` | uuid, timestamptz NOT NULL | |
| `submitted_at`, `checked_at` | timestamptz | |
| `published_by`, `published_at` | uuid, timestamptz | |
| `retired_by`, `retired_at` | uuid, timestamptz | |

- **Keys:** UNIQUE (`model_id`, `version_no`). Unique index on (`model_id`) `WHERE status = 'published'` (one live version per model).
- **Indexes:** (`status`, `submitted_at`) `WHERE status IN ('submitted', 'checking')` for the check job. (`status`, `created_at`) `WHERE status = 'draft'` for the draft expiry. (`project_id`, `model_id`, `version_no DESC`).

**`bim.file`**: the GLB files of a `blob_glb` version, with their hash.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `model_version_id`, `project_id` | uuid NOT NULL | |
| `role` | text NOT NULL | CHECK in (`model_3d`). Source files (RVT, IFC, DWG) are never uploaded: their home is Forma. |
| `relative_path` | text NOT NULL | The path inside the version, for example `levels/L02.glb`. Letters, digits, `-`, `_`, `.` and `/` only. No `..`. |
| `level_ref` | text | The level name in the manifest that this file belongs to. Null for a shell. |
| `content_type` | text NOT NULL | `model/gltf-binary`. |
| `size_bytes` | bigint NOT NULL | Declared at creation, checked at completion. |
| `sha256` | text NOT NULL | Declared by the admin's browser or the CLI, checked by the API and again by the worker. |
| `state` | text NOT NULL DEFAULT `pending` | CHECK in (`pending`, `uploaded`, `clean`, `rejected`). |
| `reject_reason` | text | A fixed code, never file content. |
| `blob_container`, `blob_path` | text | Set by the server. `projects/<project id>/models/<model id>/v<version no>/<relative_path>`. |
| `uploaded_at`, `created_at` | timestamptz | |

- **Keys:** UNIQUE (`model_version_id`, `relative_path`).

**`bim.floor_plan`**: one drawing shown for one level. It follows a drawing file in the source catalogue.

**ADR 0025: a floor plan is a link.** The table is created by `0032_bim_source` (P2-28), with the catalogue it points at. The shape is:

- `kind` text NOT NULL, CHECK in (`link`, `pdf_copy`). `link` is what is built. `pdf_copy` is the stored PDF of the table below, built only when asked (P2-32).
- For a `link`: `source_view_id` → `bim.source_view` (section 8.6a), NOT NULL. It names a sheet or a 2D view. `source_item_id` is the file it belongs to: a model file or a drawing file. The columns `page_no`, `format`, `plan_version`, `state`, `reject_reason`, `blob_path`, `size_bytes` and `sha256` are null: nothing is stored.
- **One plan per level:** a unique index on (`level_id`) `WHERE retired_at IS NULL AND kind = 'link'`. So `level.plan` in the API is one object, never a list. To change a level's plan, the admin retires the link and makes a new one, in one transaction.
- When the linked view is retired in the catalogue, the link stays readable and the admin screen says so. Nothing is deleted (hard rule 8).

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL → `core.project` | |
| `level_id` | uuid NOT NULL → `core.level` | |
| `title` | text NOT NULL | Default: the drawing's file name, as it is. |
| `source_item_id` | uuid NOT NULL → `bim.source_item` | The drawing file in the catalogue. Added with migration 0030. |
| `page_no` | int NOT NULL DEFAULT 1 | The page of a PDF with many sheets. |
| `format` | text NOT NULL | CHECK in (`pdf`). |
| `plan_version` | int NOT NULL DEFAULT 0 | Goes up each time the worker stores a newer copy. 0 means nothing stored yet. |
| `source_version_id` | uuid → `bim.source_version` | The copy that is stored now. |
| `state` | text NOT NULL DEFAULT `pending` | CHECK in (`pending`, `ready`, `rejected`). Written by the worker. |
| `reject_reason` | text | A fixed code (`too_large`, `not_pdf`, `page_missing`, `fetch_failed`). |
| `blob_path`, `size_bytes`, `sha256` | text, bigint, text | Set by the worker. In `bim-served`. |
| `sort_order` | int NOT NULL DEFAULT 0 | |
| `retired_at`, `retired_by` | timestamptz, uuid | |
| `created_by`, `created_at`, `updated_at` | | |

- **Keys:** unique index on (`level_id`, `source_item_id`, `page_no`) `WHERE retired_at IS NULL`.
- **Indexes:** (`project_id`, `level_id`) `WHERE retired_at IS NULL`. (`source_item_id`).
- A plan is not georeferenced. It has no place on the map.

**`bim.element_link`**: ties a model element to a zone, a level or an asset. Keyed by model and a stable element key, so links survive a new version.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `model_id`, `project_id` | uuid NOT NULL | |
| `element_key` | text NOT NULL | |
| `key_kind` | text NOT NULL | CHECK in (`revit_unique_id`, `ifc_guid`, `source_element_id`). |
| `category` | text | As the model gives it. |
| `level_id`, `zone_id`, `asset_id` | uuid | Each nullable. At least one is set (CHECK). |
| `first_version_id`, `last_seen_version_id` | uuid | |
| `retired_at` | timestamptz | Set when the element is gone from a new version. The row stays. |
| `created_by`, `created_at`, `updated_at` | | |

- **Keys:** UNIQUE (`model_id`, `key_kind`, `element_key`).
- **Indexes:** (`asset_id`) `WHERE asset_id IS NOT NULL`. (`zone_id`) `WHERE zone_id IS NOT NULL`.
- The table and its read endpoint are built with the registry. The admin screen that makes links waits for test T4 of `02` (are element ids stable between publishes).

**Settings added by ADR 0025 (the P2-37 migration):** `bim.delivery_allowed` becomes `["aps_viewable"]` (ADR 0026: `blob_glb` is gone; `arcgis_scene_layer` is added back when P2-21 is built for a project), and `bim.autodesk_token_timeout_ms` = 5000 (1,000 to 10,000 ms; a value outside is ignored and 5,000 is used). The rule "never hand out a token with less than 15 minutes left" is fixed in code, not a setting.

**Settings (deploy-only):** `bim.delivery_allowed` = `["arcgis_scene_layer","blob_glb"]` (**superseded: it is `["aps_viewable"]`**, ADR 0026 and the P2-37 migration), `bim.max_file_bytes` = 524288000, `bim.max_version_bytes` = 2147483648, `bim.max_files_per_version` = 200, `bim.upload_block_bytes` = 8388608, `bim.model_ticket_seconds` = 600, `bim.arcgis_host` = `"online"`, `bim.arcgis_token_timeout_ms` = 5000, `bim.draft_expiry_days` = 7, `bim.max_plan_bytes` = 52428800.

**Clean-up.**

- A `draft` older than `bim.draft_expiry_days` becomes `expired`, and its blobs in `bim-incoming` are purged. This is the maintenance job.
- After the check job has copied a version's files to `bim-served`, it purges their copies in `bim-incoming`. A `failed` version's incoming blobs are purged too.
- Blobs are not synced business rows, so purging them does not break hard rule 8. The rows stay.

**Partitioning:** none. **Retention:** every version is kept while the project is live. A retired version keeps its rows and its served blobs.

### 8.6a `bim` schema: the source catalogue (migration `0032_bim_source`)

The catalogue is a copy of what the source lists. Column names follow the Data Management API as the research describes it. They are checked against a real hub in task P2-29 before anything depends on them.

**`bim.source_project`**: one row per project the service account can see.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `source_system` | text NOT NULL → `core.source_system` | `autodesk_forma` |
| `external_id` | text NOT NULL | The source's project id |
| `hub_external_id` | text NOT NULL | The source's hub id |
| `hub_name`, `name` | text NOT NULL | As reported |
| `region` | text | As reported by the hub list. Sent back as the region header. |
| `project_id` | uuid → `core.project` | Set by an admin. Null = seen, not linked. |
| `root_folder_item_id` | uuid → `bim.source_item` | Set by an admin to limit the walk to one folder |
| `walk_requested_at`, `last_walk_at`, `last_walk_complete` | timestamptz, timestamptz, boolean | The admin's "refresh now" and the result of the last tree walk |
| `first_seen_at`, `last_seen_at`, `retired_at` | timestamptz | |

Unique: (`source_system`, `external_id`). Unique index on (`project_id`, `source_system`, `external_id`). Index: (`project_id`) where not null. One Nexus project may link several source projects. One source project links to one Nexus project.

**`bim.source_item`**: one row per folder or file.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `source_project_id` | uuid NOT NULL FK | |
| `project_id` | uuid | Copied from the source project when it is linked, for `withProjectScope`. |
| `external_id` | text NOT NULL | The source's lineage id of the folder or file |
| `parent_id` | uuid → `bim.source_item` | The folder above |
| `kind` | text NOT NULL | CHECK in (`folder`, `file`) |
| `name` | text NOT NULL | As named by the BIM team |
| `path` | text NOT NULL | Folder path as text, for display and search |
| `file_type` | text | The extension as reported (`rvt`, `ifc`, `nwd`, `dwg`, `pdf`) |
| `latest_version_no` | int | |
| `tracked` | boolean NOT NULL DEFAULT false | Set by an admin. A tracked file is polled every 15 minutes. |
| `model_id` | uuid → `bim.model` | The registry model, for a tracked model file |
| `first_seen_at`, `last_seen_at`, `retired_at` | timestamptz | |

Unique: (`source_project_id`, `external_id`). Indexes: (`source_project_id`, `parent_id`), (`tracked`) where true, (`model_id`) where not null. A drawing file that a floor plan points to is tracked too.

**`bim.source_version`**: one row per version of a file.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `source_item_id` | uuid NOT NULL FK | |
| `external_id` | text NOT NULL | The source's version id |
| `version_no` | int NOT NULL | |
| `source_created_at` | timestamptz | When it was saved in the source |
| `size_bytes` | bigint | |
| `authoring_version` | text | For example the Revit release, as reported |
| `has_derivative` | boolean | Whether the source already holds a converted copy. Read from the existing manifest, never requested. |
| `first_seen_at` | timestamptz NOT NULL | |

Unique: (`source_item_id`, `external_id`). No name or email of a person is stored.

**Added by ADR 0025, in `0032_bim_source` (P2-28; filled by P2-39).**

- **`bim.source_version`** gains `derivative_state` (text, as the manifest reports it) beside `has_derivative`. Nexus reads it and never asks for a conversion.
- **`bim.source_view`**: one row per sheet or view of a tracked file. `id`, `source_item_id` (FK), `external_id` (the view's id in the manifest), `name` (as the model has it), `kind` CHECK in (`sheet`, `view`), `dimension` CHECK in (`2d`, `3d`), `first_seen_version_id`, `last_seen_version_id`, `retired_at`. Unique: (`source_item_id`, `external_id`).
- **`bim.source_level`**: one row per level of a tracked model file. `id`, `source_item_id` (FK), `name`, `elevation` (numeric, exactly as the source reports it), `elevation_unit` (text, as reported or as the source documents it; P2-41a confirms the unit), `first_seen_version_id`, `last_seen_version_id`, `retired_at`. Unique among live rows: (`source_item_id`, `name`).
- A view or a level that is gone from a newer version is retired, never deleted. Whether a view's id stays the same between versions is not verified (P2-41b). If it does not, the match is by name and kind.
- Publishing writes `core.level.elevation_m` from `elevation` only when the unit is known. With an unknown unit it stays null.
- The worker writes these tables. The API reads them and writes none of them.

**Other changes in 0030:** `bim.model_version` gains `source_version_id`. `bim.floor_plan` is created here, as a link (section 8.6), with `bim.source_view` and `bim.source_level`. `integration.link_todo` gains the entity type `bim_source_project`. `core.source_system` gains (`autodesk_forma`, `Autodesk Forma`), not enabled.

**Settings:** `bim.source_poll_minutes` = 15, `bim.source_walk_hour_local` = 3, `bim.source_file_types` = `["rvt","ifc","nwd","dwg","pdf"]`, `bim.source_max_depth` = 12, `bim.source_budget_share` = 0.5 (the share of each Autodesk limit Nexus may use).

**Partitioning:** none. **Retention:** kept while the source project is seen; rows are retired, never deleted.

**Size:** 500 projects × about 2,000 folders and files × a few versions is a few million small rows at the design target.

### 8.7 `materials` schema

**`materials.material_package`**: one tracked item.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL → `core.project` | |
| `source_system` | text NOT NULL | `materials_sheet` in step 1. |
| `external_id` | text NOT NULL | The serial number, trimmed. The row's identity inside a project. |
| `serial_no` | text NOT NULL | As written. |
| `package` | text NOT NULL | |
| `description`, `supplier`, `lpo_number` | text | Supplier is a company name. |
| `order_date`, `required_on_site_date`, `expected_delivery_date` | date | |
| `source_state` | text NOT NULL | The status as the store wrote it. |
| `source_updated_at` | date | The store's own "last update". |
| `remarks` | text | Plain text, at most 1,000 characters. |
| `building_id`, `level_id`, `zone_id` | uuid | Nullable. Not set by the sheet in step 1. |
| `last_import_id` | uuid NOT NULL → `materials.import` | |
| `retired_at` | timestamptz | Set when a later file no longer has the row. |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

- **Keys:** UNIQUE (`project_id`, `source_system`, `external_id`).
- **Indexes:** (`project_id`, `required_on_site_date`, `id`) `WHERE retired_at IS NULL` for the default sort. (`project_id`, `source_state`) `WHERE retired_at IS NULL` for the counts.
- No price column, no person column. The column map has none, and the parser refuses a column that is not in the map.

**`materials.import`**: one row per **applied** import. A rejected file leaves only an audit row. A dry run, an unchanged file and a refused import leave nothing.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL | |
| `source_system` | text NOT NULL | |
| `file_name` | text NOT NULL | Shown to admins. At most 200 characters. |
| `file_sha256` | text NOT NULL | The idempotency key. |
| `file_bytes` | int NOT NULL | |
| `column_map_version` | int NOT NULL | The version of the column map that read the file. |
| `counts` | jsonb NOT NULL | `{"created", "changed", "retired", "restored", "unchanged", "rows"}`. |
| `imported_by` | uuid NOT NULL → `access.app_user` | |
| `imported_at` | timestamptz NOT NULL DEFAULT now() | |

- **Indexes:** (`project_id`, `imported_at DESC`).
- The file itself is not kept. Only its name, size and hash.

**`materials.package_history`**: what each import changed. It is the timeline of one material.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity PK | |
| `package_id`, `project_id`, `import_id` | uuid NOT NULL | |
| `change` | text NOT NULL | CHECK in (`created`, `changed`, `retired`, `restored`). |
| `source_state`, `source_updated_at` | text, date | The values after the change. |
| `changed_fields` | jsonb | `{"field": {"before", "after"}}` for `changed`. |
| `at` | timestamptz NOT NULL DEFAULT now() | |

- **Indexes:** (`package_id`, `at DESC`).

**`materials.status_label`**: the colour an admin picks for a status word. Like `telemetry.status_map`.

| Column | Type | Notes |
|---|---|---|
| `source_system`, `source_value` | text | PRIMARY KEY. `source_value` is the store's word, exactly. |
| `display_tone` | text NOT NULL | CHECK in (`positive`, `caution`, `negative`, `neutral`). |
| `sort_order` | int NOT NULL DEFAULT 0 | |
| `updated_by`, `updated_at` | | |

- The table starts empty. A word with no row is drawn hollow and gets a linking to-do item (`material_status`). Nexus never guesses what a word means.

**Settings:** `materials.column_map.<source>` (admin-editable through the API, versioned, audited): which of the store's column names holds each field. **Deploy-only:** `materials.max_file_bytes` = 5242880, `materials.max_rows` = 20000, `materials.max_cell_chars` = 1000, `materials.retire_confirm_fraction` = 0.3.

**Partitioning:** none (at most about 250,000 rows at 500 sites). **Retention:** life of the project.

### 8.8 Daily facts: `trips.daily_count`, `manpower.daily_count`, `integration.daily_fact_day`

**`trips.daily_count`**

| Column | Type | Notes |
|---|---|---|
| `project_id` | uuid NOT NULL → `core.project` | |
| `source_system` | text NOT NULL | |
| `day` | date NOT NULL | A Dubai day. |
| `metric` | text NOT NULL DEFAULT `trips` | As the source names it when it reports more than one figure. |
| `vehicle_class`, `direction`, `gate` | text NOT NULL DEFAULT `''` | As reported. The empty string when the source has no such dimension. |
| `value` | bigint NOT NULL | |
| `value_origin` | text NOT NULL | CHECK in (`source`, `counted`). `counted` means the connector counted source rows in memory. |
| `is_final` | boolean NOT NULL DEFAULT false | False while the day can still change. |
| `source_updated_at` | timestamptz | When the source has it. |
| `received_at`, `updated_at` | timestamptz NOT NULL | |

- **Key:** PRIMARY KEY (`project_id`, `source_system`, `day`, `metric`, `vehicle_class`, `direction`, `gate`).
- **Partitioning:** none. A plain table: at most about 11 million rows a year at 500 sites, and nothing is ever dropped by age, so partitions would buy nothing. **Retention:** kept, like `rollup_1d`.
- **Indexes:** the key serves "one project, a range of days".

**`manpower.daily_count`**

| Column | Type | Notes |
|---|---|---|
| `project_id`, `source_system`, `day` | as above | |
| `grain` | text NOT NULL | CHECK in (`total`, `company`, `trade`, `company_trade`). `total` is the day's distinct headcount. |
| `company`, `trade` | text NOT NULL DEFAULT `''` | As reported. Empty where the grain does not use it. |
| `headcount` | int NOT NULL | Different people that day at this grain. Never a sum of other rows. |
| `man_hours` | numeric(12,2) | Only from the source's own report. Null otherwise. |
| `value_origin`, `is_final`, `source_updated_at`, `received_at`, `updated_at` | as above | |

- **Key:** PRIMARY KEY (`project_id`, `source_system`, `day`, `grain`, `company`, `trade`).
- **Partitioning:** none. **Retention:** kept.
- **Guard test:** a database test fails if either table gains a column whose name looks like a person field (`name`, `employee`, `worker`, `badge`, `plate`, `driver`, `card`, `photo`).

**`integration.daily_fact_day`**: which days were read. It lets the API tell "the source reported an empty day" from "no data".

| Column | Type | Notes |
|---|---|---|
| `module_key`, `source_system`, `project_id`, `day` | | PRIMARY KEY. |
| `state` | text NOT NULL | CHECK in (`open`, `final`). |
| `fact_rows` | int NOT NULL | 0 when the source answered with nothing for the day. |
| `read_at` | timestamptz NOT NULL | The last complete read of this day. |
| `source_updated_at` | timestamptz | |

- A day with **no row** here is a gap: the screen shows "—".
- A day with a row and `fact_rows = 0` is an empty day the source reported: the screen may show 0.
- **Partitioning:** none (about 365,000 rows a year at 500 sites for two modules).

**How a day is written.** Only after the day's read is complete. In one transaction the worker deletes the rows of that project, source and day, inserts the new rows and upserts the `daily_fact_day` row. These are aggregates that the source restates, not synced business rows, so rule 8 does not apply to them (ADR 0020 records this).

**Settings:** `trips.poll_interval_minutes` = 60, `trips.close_time_local` = `"00:30"`, `trips.reread_days` = 3, `manpower.poll_interval_minutes` = 15, `manpower.close_time_local` = `"02:00"`, `manpower.reread_days` = 3, `trips.settle_days` = 2, `manpower.settle_days` = 2 (per source: how long after the Dubai day ends a provisional day becomes final when the source gives no final marker; Q380, ADR 0020 decision 13 as amended), and one field map per biometric source, for example `manpower.field_map.<source>` = `{"company": "department", "trade": "position"}`.

### 8.9 `media` schema

**`media.camera`**

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid → `core.project` | Null until the camera's source site is linked. |
| `source_system`, `external_id` | text NOT NULL | UNIQUE together. |
| `source_site_external_id` | text | The source's region or site, for linking through `core.project_source`. |
| `name` | text NOT NULL | As reported. |
| `source_state` | text | Online or offline, as reported. Null means "—". |
| `source_state_at` | timestamptz | Written on change only. |
| `enabled` | boolean NOT NULL DEFAULT false | The allow-list. Only an admin sets it. |
| `latitude`, `longitude` | numeric(9,6) | Admin data. Null until an admin places the camera. |
| `heading_deg` | numeric(5,1) | Admin data, optional. |
| `building_id`, `level_id`, `zone_id` | uuid | Admin data, nullable, same composite checks as `core.asset`. |
| `display_order` | int NOT NULL DEFAULT 0 | |
| `can_playback` | boolean NOT NULL DEFAULT false | As the source reports. |
| `gateway_path` | text NOT NULL UNIQUE | A random name made by Nexus. The only camera name the gateway knows. |
| `stream_ref` | jsonb | What the gateway needs to find the stream: recorder reference and channel. No address, no password. Never in a public API answer. |
| `first_seen_at`, `last_seen_at` | timestamptz | |
| `missed_walks` | int NOT NULL DEFAULT 0 | |
| `retired_at` | timestamptz | After 2 complete walks without the camera. |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

- **Indexes:** (`project_id`, `display_order`, `id`) `WHERE retired_at IS NULL`.
- **Column grants:** the worker may write the source columns only. The API may write the admin columns only (`enabled`, position, level, zone, order).

**`media.stream_session`**: one row per ticket. It carries the caps and lets an admin see who is watching.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | The session id. |
| `ticket_hash` | text NOT NULL | SHA-256 of the random ticket. The ticket itself is never stored. Unique. |
| `issued_at` | timestamptz NOT NULL | PRIMARY KEY (`id`, `issued_at`). |
| `camera_id`, `project_id`, `user_id` | uuid NOT NULL | |
| `mode` | text NOT NULL | CHECK in (`live`, `playback`). |
| `playback_from`, `playback_to` | timestamptz | |
| `start_by` | timestamptz NOT NULL | `issued_at` + 60 s. |
| `started_at` | timestamptz | Set by the gateway hook at first use. |
| `expires_at` | timestamptz NOT NULL | The session end, at most 10 minutes after issue. |
| `ended_at` | timestamptz | |
| `end_reason` | text | CHECK in (`expired`, `stopped`, `replaced`, `revoked`, `never_started`). |
| `renews_session_id` | uuid | The session this ticket continues. |
| `client_ip` | inet | |

- **Indexes:** (`user_id`, `expires_at`) and (`camera_id`, `expires_at`) for the caps.
- **Partitioning:** `PARTITION BY RANGE (issued_at)`, monthly. **Retention:** `retention.stream_session_days` = 90, by partition drop. This table says which staff member watched which camera, so it is personal data of staff and is really deleted. The long record is the audit log (730 days), as for every other audited action.

**Settings:** `cctv.ticket_seconds` = 60, `cctv.session_seconds` = 600, `cctv.max_sessions_per_user` = 4, `cctv.max_viewers_per_camera` = 10, `cctv.tickets_per_user_per_minute` = 20, `cctv.catalogue_interval_minutes` = 60, `cctv.retire_after_misses` = 2, `cctv.playback_enabled` = false, `cctv.playback_max_minutes` = 60, `cctv.authorize_cache_seconds` = 5. All deploy-only.

Camera status colours reuse `telemetry.status_map`, which is already keyed by source system. An unmapped label is `unknown` and gets a linking to-do item, as today.

### 8.10 Existing tables reused without change

| Table | Use |
|---|---|
| `core.source_system` | One row per new source. |
| `core.project_source`, `core.source_site` | Each source knows a site by its own id (ADR 0012). |
| `integration.sync_run`, `integration.cursor`, `integration.api_call` | Every run, read mark and outbound call of the new jobs. `sync_run.details` holds counts only, never a name, a plate or an id of a person. |
| `integration.link_todo` | An unknown site, camera, status label or material status word. |
| `events.event` | Camera events later, as reported. Not in this build. |
| `audit.log` | New actions: `cctv.stream_started`, `cctv.camera_changed`. (ADR 0026, P2-01d: the 17 actions of the admin changes to models, plans, zones and materials went with their routes. What the worker did is in the sync-run log.) |
| `core.feature_flag` | `project.bim`, `project.materials`, `project.manpower` exist. `project.trips` and `project.cctv` are new. |

### 8.11 Database roles

Exact grants go in `db/roles.sql`. No default grants.

| Table | `nexus_api` | `nexus_worker` |
|---|---|---|
| `core.project_module` | SELECT. INSERT and UPDATE for `materials` and `site_layout` rows. | SELECT, INSERT, UPDATE |
| `core.building`, `core.level` | SELECT, INSERT, UPDATE (publish) | SELECT |
| `core.zone` | SELECT, INSERT, UPDATE (admin draws) | SELECT |
| `bim.model`, `bim.element_link` | SELECT, INSERT, UPDATE | SELECT |
| `bim.model_version` | SELECT, INSERT, UPDATE | SELECT. UPDATE of `status`, `check_report`, `check_claimed_at`, `check_attempts`, `checked_at`. No INSERT. |
| `bim.file` | SELECT, INSERT, UPDATE | SELECT. UPDATE of `state`, `reject_reason`, `blob_container`, `blob_path`. |
| `bim.source_project` | SELECT. UPDATE of `project_id`, `root_folder_item_id`, `walk_requested_at`. | SELECT, INSERT. UPDATE of the source columns and the walk result. |
| `bim.source_item` | SELECT. UPDATE of `tracked`, `model_id`, `project_id`. | SELECT, INSERT. UPDATE of the source columns. |
| `bim.source_version` | SELECT | SELECT, INSERT, UPDATE |
| `bim.floor_plan` | SELECT, INSERT. UPDATE of the admin columns (`title`, `page_no`, `sort_order`, `retired_at`, `retired_by`). | SELECT. UPDATE of `state`, `reject_reason`, `plan_version`, `source_version_id`, `blob_path`, `size_bytes`, `sha256`. |
| `materials.*` | SELECT, INSERT, UPDATE | none |
| `trips.daily_count`, `manpower.daily_count`, `integration.daily_fact_day` | SELECT | SELECT, INSERT, UPDATE, DELETE |
| `media.camera` | SELECT. UPDATE of the admin columns. | SELECT, INSERT. UPDATE of the source columns. |
| `media.stream_session` | SELECT, INSERT, UPDATE | none |

The worker still cannot read `access` or `audit`. That is why every audited write is done by the API.

### 8.12 Sizes at the design target (500 sites)

| Table | Rows | Note |
|---|---|---|
| `core.project_module` | about 3,500 | |
| `bim.model_version` | a few thousand | Blob size is the cost, not rows. |
| `bim.file` | a few per GLB version, none for a scene layer | |
| `bim.source_item`, `bim.source_version` | a few million | Small rows. |
| `bim.floor_plan` | about 10 per building | The PDFs are the cost, not rows. |
| `materials.material_package` | 25,000 to 250,000 | |
| `trips.daily_count` | about 11 million a year | Plain table. |
| `manpower.daily_count` | about 11 million a year | Plain table. |
| `media.camera` | 8,000 to 32,000 | |
| `media.stream_session` | grows with viewing | 90 days kept. |

None of this comes near the telemetry volume. No new database technology is needed.

---

## 9. Sequences

### 9.1 Trips: the daily facts poll

```mermaid
sequenceDiagram
  participant W as Worker daily-facts-sync, leader only
  participant B as RequestBudget for skadai
  participant C as connectors/skadai
  participant S as SkadAI
  participant DB as PostgreSQL
  W->>DB: read settings, the cursor and the linked sites of skadai
  W->>B: may I call
  B-->>W: yes, or wait
  loop today, then the last 3 days
    W->>C: readDailyFacts for the day window
    C->>S: GET the daily summary
    S-->>C: counts with their dimensions
    Note over C: 429 waits Retry-After. 5xx backs off with jitter. 401 pauses this source for 15 minutes.
    C-->>W: SourceDailyFactPage, labels unchanged
    W->>DB: unknown site id goes to integration.link_todo, no guess
    W->>DB: only after a complete read of the day, one transaction per project and day, replace trips.daily_count and upsert daily_fact_day
  end
  W->>DB: at 00:30 Dubai time write yesterday as provisional, is_final false and ledger state open
  W->>DB: mark a day final when the source says so, or when trips.settle_days (2) have passed
  Note over W,DB: A late change inside the settle window updates the provisional day. After final, a change is logged as a data issue and is not applied.
  W->>DB: move the cursor only after a complete walk
  W->>DB: upsert core.project_module, last_data_at only moves forward
  W->>DB: insert integration.sync_run, counts only
```

### 9.2 Manpower: counting in memory

```mermaid
sequenceDiagram
  participant W as Worker daily-facts-sync
  participant C as connectors/biometric-VENDOR
  participant S as Biometric server
  participant DB as PostgreSQL
  W->>DB: read settings, linked sites and the field map for company and trade
  W->>C: readDailyFacts for today
  C->>S: log in with the read-only account
  alt the source has a daily attendance report
    C->>S: GET the daily report
    S-->>C: the day's distinct total, and headcount and hours per group
    Note over C: valueOrigin is source
  else punches only
    C->>S: GET employees, code with company and trade, paged
    loop pages of punches for the day
      C->>S: GET punches
      S-->>C: employee code, time, device
    end
    Note over C: Count different people for the day, per company, per trade and per company and trade, in memory. The day total is its own count, not a sum. Then drop every code, name and punch. valueOrigin is counted. Man-hours stay null.
  end
  C-->>W: SourceDailyFactPage with counts only
  Note over W: The worker job never holds a person id. A test checks the page type has no such field.
  W->>DB: one transaction, replace the day in manpower.daily_count and upsert daily_fact_day
  W->>DB: upsert core.project_module and insert integration.sync_run
```

### 9.3 CCTV: the camera list sync

```mermaid
sequenceDiagram
  participant W as Worker camera-catalogue, leader only
  participant C as connectors/hikvision
  participant H as HikCentral or NVR, private path
  participant DB as PostgreSQL
  W->>C: listCameras
  loop pages
    C->>H: camera list request, signed
    H-->>C: cameras with name, region and status
  end
  C-->>W: SourceCameraCatalogue with a complete flag
  W->>DB: upsert media.camera by source_system and external_id
  Note over W,DB: New cameras are inserted with enabled false and a random gateway_path. Status is written on change only.
  W->>DB: a camera whose region is not linked goes to integration.link_todo
  opt the walk was complete
    W->>DB: count a miss for absent cameras, retire after 2 misses, never delete
  end
  W->>DB: upsert core.project_module for cctv, feed kind catalogue
  W->>DB: insert integration.sync_run
```

### 9.4 Freshness: how `last_data_at` is kept for DATOMS

```mermaid
sequenceDiagram
  participant W as Worker live-poll, built
  participant F as module-freshness step
  participant DB as PostgreSQL
  W->>DB: write latest_packet and packet, as today
  W->>F: the poll finished
  F->>DB: one statement, newest packet time per project for physical assets and for energy assets
  F->>DB: INSERT ON CONFLICT into core.project_module, last_data_at is the greatest of old and new
  Note over F,DB: One set-based statement per poll. No per-asset bookkeeping. The API works out stale and live when it reads.
```

### 9.5 BIM: create, check and publish a version

```mermaid
sequenceDiagram
  autonumber
  actor P as Named person with ArcGIS Pro
  actor AD as Admin
  participant API as Nexus API
  participant DB as PostgreSQL
  participant WK as Worker bim-check
  participant AG as ArcGIS Online

  P->>AG: publishes the building scene layer, owned by the project's credential
  AD->>API: POST versions with delivery arcgis_scene_layer, the item, the credentialRef and the sourceVersionId
  API->>API: admin.projects.manage, project in scope, delivery allowed, the source version belongs to this model
  API->>DB: insert model_version as draft
  AD->>API: POST version submit
  API->>DB: status submitted, audit bim.version_submitted in the same transaction
  WK->>DB: claim one submitted version, status checking
  WK->>AG: read the item and the layer description with the project's credential, 10 s timeout
  WK->>WK: it is a building scene layer, not shared publicly, owned by this credential, read its level values
  alt the checks pass
    WK->>DB: check_report with the levels, status ready
  else a check fails
    WK->>DB: status failed with a fixed code
  end
  AD->>API: GET version, polled every few seconds
  API-->>AD: status ready with the check report
  AD->>API: POST publish with expectedCurrentVersionId
  API->>DB: one transaction, see the note
  Note over API,DB: Upsert the building and its levels by external_id. Retire levels that are gone. Old version becomes superseded. New version becomes published. Point the model at it. Upsert core.project_module for site_layout. Write audit bim.version_published.
  API-->>AD: the published version
```

For a GLB version (route B) the admin, or the demo CLI, also uploads the files between create and submit: `PUT` blocks of 8 MiB into `bim-incoming`, then `POST complete`, which checks the size and the SHA-256. The check job then reads each file with size and time limits, checks the GLB header, copies clean files to `bim-served` and purges the incoming copies.

### 9.6 BIM: loading a model in the browser

```mermaid
sequenceDiagram
  autonumber
  actor U as Viewer
  participant WEB as Web, model viewer wrapper
  participant API as Nexus API
  participant DB as PostgreSQL
  participant KV as Key Vault
  participant AG as ArcGIS Online
  participant BSV as Blob bim-served
  participant AD as Autodesk

  U->>WEB: opens the project and picks 3D model
  WEB->>API: GET /projects/{id}/models
  API->>DB: withProjectScope, models with their current version and levels
  API-->>WEB: model list with ETag
  WEB->>API: GET /projects/{id}/zones
  API-->>WEB: zones with boundaries
  WEB->>API: POST /projects/{id}/models/{modelId}/access
  API->>DB: scope check and the current version
  alt delivery is arcgis_scene_layer
    opt no cached token for this project's credential, or it ends within 2 minutes
      API->>KV: read the secret named by credentialRef
      API->>AG: app token for that credential, 5 s timeout
      AG-->>API: token and expiry
    end
    API-->>WEB: delivery, serviceUrl, token, expiresAt, no-store
    WEB->>AG: layer description and nodes with the token
    AG-->>WEB: geometry, exterior shell first
  else delivery is blob_glb
    API->>API: make a model ticket, HMAC, 10 minutes, this user, this version
    API-->>WEB: delivery, baseUrl, ticket, expiresAt, no-store
    WEB->>API: GET /model-content/{versionId}/shell.glb, ticket in the Authorization header only, If-None-Match when the browser holds a copy
    API->>API: verify the HMAC, the expiry and that the path is a model_3d file of the version
    alt the browser's copy matches the ETag, which is made from the address
      API-->>WEB: 304, no body, no storage call, private and no-cache
    else first load
      API->>BSV: read the whole blob
      API-->>WEB: bytes, ETag, nosniff, private and no-cache
    end
    Note over WEB,API: A missing, wrong or expired ticket is 401 with no-store. The wrapper downloads the file and hands the bytes to the SDK.
  else delivery is aps_viewable, the default, ADR 0025
    opt no cached token for this model version, or it has less than 15 minutes left
      API->>AD: viewer token, signed by the connector's sign-in client, with a timeout
      AD-->>API: token and expiry
    end
    API-->>WEB: delivery, urn, region, token, expiresAt, no-store
    WEB->>AD: the viewer script, then the 3D view from the top
    AD-->>WEB: the model, straight from Autodesk
    Note over WEB,AD: A floor click isolates the level. 2D loads that level's sheet or view with the same token. No model byte passes through Nexus.
  end
  U->>WEB: picks level L02 and opens its drawing
  WEB->>API: GET /projects/{id}/levels/{levelId}/plans
  API-->>WEB: the drawings of the level
  WEB->>API: GET /projects/{id}/plans/{planId}/content?v=3, If-None-Match when the browser holds a copy
  API->>DB: scope check
  alt the browser's copy matches the ETag
    API-->>WEB: 304, no body, no storage call, private and no-cache
  else first load
    API->>BSV: read the stored PDF
    API-->>WEB: application/pdf, inline, ETag, nosniff, private and no-cache
  end
  Note over WEB,API: Before expiresAt the wrapper asks for access again. Removed access ends there.
```

**Cache rule (ADR draft 0023).** Model files and drawings answer `Cache-Control: private, no-cache` with a strong ETag. The browser keeps the bytes and asks before every use; the API checks the ticket or the scope and answers 304. Every 401, 403 and 404 is `no-store`. Details: `06-model-loading-performance.md` section 6.

The ArcGIS token call is the one place where the API calls outside. It is made at most once per credential per token life, never per user (ADR 0018).

**ADR 0025.** The Autodesk token call is the second such place, with the same bounds: at most once per model version per token life, never per user. For an `aps_viewable` model the page shows the floor list from our API and makes no Autodesk call until the model panel is opened. The drawing steps at the end of the diagram (the plan routes and the stored PDF) are only for a project whose drawings are not in Forma (P2-32, when asked): a drawing in Forma is `level.plan`, shown by the same viewer. The cache rule above is for what our API serves. It does not reach the Autodesk viewer's own cache on the device.

### 9.7 CCTV: opening a stream with a ticket

```mermaid
sequenceDiagram
  autonumber
  actor U as Viewer or admin
  participant WEB as Web, HLS player
  participant API as Nexus API
  participant DB as PostgreSQL
  participant GW as Media gateway
  participant NVR as NVR, private path

  U->>WEB: presses Play on one camera
  WEB->>API: POST /projects/{id}/cameras/{cameraId}/stream-tickets, mode live
  API->>API: flag project.cctv on, cctv.view, project in scope, else 404
  API->>DB: camera enabled and not retired, else 404
  API->>DB: caps, sessions of this user and viewers of this camera, else 429
  API->>API: make a random 256-bit ticket
  API->>DB: one transaction, insert media.stream_session with the SHA-256 of the ticket, and audit cctv.stream_started
  Note over API,DB: If the audit row cannot be written, no ticket is returned. The ticket itself is never stored.
  API-->>WEB: url, ticket, expiresAt, sessionEndsAt, no-store
  WEB->>GW: GET the playlist, ticket in the Authorization header
  GW->>API: POST /internal/media/authorize with the shared secret, private listener only
  API->>DB: find the session by ticket hash, open, first use inside 60 s, path matches, set started_at
  API-->>GW: allow
  Note over API: The API keeps this answer for 5 s per session, so the next segment requests do not reach the database.
  alt first viewer of this camera
    GW->>NVR: RTSP play, sub-stream, digest auth, TCP
    NVR-->>GW: H.264 stream
  end
  GW-->>WEB: HLS playlist and segments, no-store
  loop before sessionEndsAt, at most 10 minutes
    WEB->>API: POST stream-tickets again with renewsSessionId
    API-->>WEB: a new ticket after the same checks, or 404 when access is gone
  end
  U->>WEB: presses Stop, or leaves the tab
  WEB->>API: DELETE the stream session
  API->>DB: ended_at and end_reason stopped
  Note over GW,NVR: When the last viewer leaves, the gateway closes the RTSP pull after a short wait.
```

- **The gateway asks on every playlist and segment request.** The 5 s cache in the API keeps that off the database. So a revoked session stops within about 5 s plus one segment.
- **The internal routes** listen only on the private listener and need a shared secret header. The secret comes from Key Vault in Azure and from `.env.demo` on the laptop. It is the same mechanism in both, because a media server's auth hook cannot send a managed-identity token.
- **iPhone Safari** plays HLS by itself and cannot send an `Authorization` header. The spike (P2-16) proves the fallback: the same opaque ticket as the first path segment of the playlist address, with `Referrer-Policy: no-referrer` and the path left out of every log. CORS allows the `Authorization` header from the web origin only.

### 9.8 Materials: the upload

```mermaid
sequenceDiagram
  autonumber
  actor AD as Admin
  participant WEB as Web or the demo CLI
  participant API as Nexus API
  participant P as materials-sheet parser, in a limited thread
  participant DB as PostgreSQL

  AD->>WEB: picks the store's list
  WEB->>API: POST /admin/projects/{id}/materials/imports?dryRun=true, multipart
  API->>API: admin.projects.manage, project in scope, size and type checks, SHA-256
  API->>DB: read the column map of this source
  API->>P: parse and validate the whole file with the map, 10 s and memory limits
  alt any row is bad
    P-->>API: errors with row, column and code
    API-->>WEB: 422 materials_file_rejected with the list. A dry run writes nothing at all.
  else all rows are good
    P-->>API: rows
    API->>DB: compare with the stored rows of the project
    API-->>WEB: 200 status preview with the counts, nothing written
  end
  AD->>WEB: reads the counts and confirms
  WEB->>API: POST the same file without dryRun, confirmRetire if asked
  API->>P: parse and validate again
  alt any row is bad
    API->>DB: audit materials.import_rejected with the counts and codes, nothing else
    API-->>WEB: 422 materials_file_rejected
  else same hash as the last applied import
    API-->>WEB: 200 status unchanged, nothing written
  else would retire more than 30 percent and not confirmed
    API-->>WEB: 409 materials_retire_confirmation_required, nothing written
  else apply
    API->>DB: one transaction, see the note
    API-->>WEB: 201 status applied with the import and its counts
  end
  Note over API,DB: Lock the project's materials. Upsert rows by serial number. Retire missing rows. Restore returning rows. Write package_history. Insert materials.import. Upsert core.project_module. Write audit materials.imported with the counts.
```

### 9.8a BIM: syncing the catalogue and the floor plans from Autodesk Forma

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker job bim-source-sync
  participant B as RequestBudget per endpoint class
  participant C as connectors/autodesk-forma
  participant S as Autodesk Forma
  participant DB as PostgreSQL
  participant BSV as Blob bim-served
  actor AD as Admin
  participant API as Nexus API

  Note over W: Start-up fails if no service account is configured.
  C->>S: token for the service account, data:read, kept in memory only
  Note over W,S: Once a day, or when an admin asks for a refresh
  W->>C: listProjects
  C->>S: hubs and projects, with the region header
  W->>DB: upsert bim.source_project, an unlinked one gets a link_todo
  loop each linked source project, spread over the hour
    W->>B: may I call, folders class
    W->>C: walkFolders from the root or the chosen folder
    C->>S: folder contents, paged
    W->>DB: upsert source_item, retire what is gone only after a complete walk
  end
  Note over W,S: Every 15 minutes
  loop each tracked file
    W->>B: may I call, versions class
    W->>C: listVersions
    C->>S: versions of the item
    W->>DB: upsert source_version, update latest_version_no
  end
  loop each floor plan whose drawing has a newer version
    W->>C: downloadVersion, size limit
    C->>S: read the file from storage
    W->>W: check it is a PDF and the page exists
    W->>BSV: store it
    W->>DB: floor_plan ready, plan_version plus 1
  end
  W->>DB: write sync_run, counts only
  AD->>API: link a source project, track a model file, give a drawing to a level
  API->>DB: write the admin columns, create bim.model or bim.floor_plan, audit
  Note over AD,API: A newer source version shows on the admin screen. The admin creates the next model version from it, section 9.5.
```

The worker never creates a model version and never starts a conversion in Forma.

**ADR 0025.** For each tracked file version the job also reads the manifest state, the sheets and views and the levels into the catalogue (P2-39). The steps of the diagram that fetch a drawing and store it in `bim-served` are built only when asked (P2-32), for a project whose drawings are not in Forma. "Give a drawing to a level" is now "link a sheet or a view to a level".

### 9.9 The project panel under the map

```mermaid
sequenceDiagram
  autonumber
  actor U as Viewer
  participant WEB as Web, portfolio page
  participant API as Nexus API
  participant MOD as modules service
  participant FEAT as feature module services
  participant DB as PostgreSQL

  WEB->>API: GET /projects, as today
  API->>DB: withProjectScope, projects joined to core.project_module
  API-->>WEB: items with live, lastDataAt and liveSources
  Note over WEB: Pins with live true get the ring. The web decides nothing.
  U->>WEB: clicks a project pin
  WEB->>API: GET /projects/{id}/overview
  API->>API: project.read and project in scope, else 404
  API->>MOD: overview for this project and this caller
  MOD->>DB: project header, module rows, feature flags
  par one small summary per connected module the caller may see
    MOD->>FEAT: equipment.summary
  and
    MOD->>FEAT: energy.summary
  and
    MOD->>FEAT: trips.summary and manpower.summary
  and
    MOD->>FEAT: materials.summary and bim.summary
  and
    MOD->>FEAT: media.summary, only with cctv.view
  end
  Note over MOD: A summary that fails gives that box state error. The others still answer.
  MOD-->>API: header, modules and summaries
  API-->>WEB: 200, no-store
  loop every 60 s while the panel is open and the tab is visible, ADR 0017
    WEB->>API: GET /projects/{id}/overview
    API-->>WEB: 200, or 404 once access is removed
  end
```

---

## 10. States

### 10.1 Model version

```mermaid
stateDiagram-v2
  [*] --> draft: admin creates the version
  draft --> draft: files uploaded and completed
  draft --> submitted: admin submits, all files uploaded
  submitted --> checking: worker claims it
  checking --> ready: every file passed
  checking --> failed: a file was rejected or the check timed out 3 times
  checking --> submitted: worker lost the claim, try again
  failed --> [*]: kept for the record, never served
  draft --> expired: not submitted for 7 days, incoming blobs purged
  expired --> [*]: the row is kept
  ready --> published: admin publishes
  published --> superseded: a newer version is published
  published --> retired: admin retires the model or the version
  ready --> retired: admin drops it unpublished
  superseded --> published: admin publishes it again, a revert
  superseded --> retired: admin retires it
  retired --> [*]: rows and blobs are kept
```

Only a `published` version is served to viewers. A `draft` can be edited. Nothing after `submitted` can change its files.

### 10.2 Materials import

```mermaid
stateDiagram-v2
  [*] --> received: file posted
  received --> refused_file: not xlsx or csv, too large, or has macros
  received --> validating: parser runs
  validating --> rejected: one or more bad rows, an audit row only
  validating --> previewed: dryRun, counts or row errors returned, nothing stored and no audit
  validating --> unchanged: same hash as the last applied import
  validating --> refused: would retire too many rows and not confirmed
  validating --> applied: one transaction with history and audit
  previewed --> [*]
  refused_file --> [*]
  rejected --> [*]
  refused --> [*]
  unchanged --> [*]
  applied --> [*]
```

Only `applied` is stored in `materials.import`. A `rejected` file (not a dry run) leaves an audit row. Every other state lives only inside one request. The API answer's `status` is `preview`, `applied` or `unchanged`.

### 10.3 Camera stream session

```mermaid
stateDiagram-v2
  [*] --> issued: ticket made, hashed and audited
  issued --> started: gateway hook sees first use within 60 s
  issued --> never_started: 60 s passed without use
  started --> renewed: a new ticket continues the session
  renewed --> started: the new session takes over
  started --> stopped: the user pressed Stop or left
  started --> expired: the session end passed with no renewal
  started --> replaced: the user opened one stream too many
  started --> revoked: flag off, camera disabled, or access removed
  never_started --> [*]
  stopped --> [*]
  expired --> [*]
  replaced --> [*]
  revoked --> [*]
```

A revoked session ends at the gateway's next authorize call that reaches the database. With the 5 s cache, the longest a removed user can keep watching is about 5 s plus one segment, and never past `sessionEndsAt`.

### 10.4 Module freshness

```mermaid
stateDiagram-v2
  [*] --> not_connected: no row in core.project_module
  not_connected --> no_data_yet: the project has data of this kind from the source, none stored yet
  no_data_yet --> fresh: first data stored
  fresh --> stale: age is over the stale limit
  stale --> fresh: newer data stored
  fresh --> not_connected: no data of this kind left, row retired
  stale --> not_connected: no data of this kind left, row retired
  no_data_yet --> not_connected: no data of this kind left, row retired

  note right of fresh
    Live feeds only. A fresh live feed makes the pin blink.
  end note
  note right of stale
    The box greys its figures and shows the last data time.
  end note
```

`static` and `catalogue` modules use only `not_connected`, `no_data_yet` and `fresh`. They never go stale and never blink.

**Changed by Q375 (orchestrator, 2026-12-22):** the diagram said a row appears when "the source link exists" and is retired when the "link [is] removed". A row now exists only while the project has data of that kind from that source. For `equipment` and `energy` that is an asset that is not retired (so `no_data_yet` is "an asset, no reading stored yet"), and the row is retired when no such asset is left. A static module is retired by the API.

---

## 11. Design patterns

Seven patterns. Each has one picture and the places it is used.

### 11.1 Connector as adapter and strategy

The worker job is written once against an interface. Each source is an adapter behind it. Which adapter runs is chosen by configuration, not by code in the job.

```mermaid
classDiagram
  class SourceConnector {
    <<interface>>
    +sourceSystem
    +listAssets()
    +readLatest()
    +listSites()
    +readEvents()
  }
  class DailyFactConnector {
    <<interface>>
    +sourceSystem
    +moduleKey
    +listSites()
    +readDailyFacts(window)
    +health()
  }
  class CameraConnector {
    <<interface>>
    +sourceSystem
    +listCameras()
    +health()
    +readEvents()
  }
  class ModelSourceConnector {
    <<interface>>
    +sourceSystem
    +listProjects()
    +walkFolders(project, folder)
    +listVersions(item)
    +downloadVersion(version)
    +health()
  }
  class AutodeskFormaConnector
  class BimSourceSyncJob {
    +run(connector)
  }
  class DatomsConnector
  class SkadaiConnector
  class BiometricVendorConnector
  class HikvisionConnector
  class DailyFactsSyncJob {
    +run(connector)
  }
  class CameraCatalogueJob {
    +run(connector)
  }
  SourceConnector <|.. DatomsConnector
  DailyFactConnector <|.. SkadaiConnector
  DailyFactConnector <|.. BiometricVendorConnector
  CameraConnector <|.. HikvisionConnector
  DailyFactsSyncJob --> DailyFactConnector
  CameraCatalogueJob --> CameraConnector
  ModelSourceConnector <|.. AutodeskFormaConnector
  BimSourceSyncJob --> ModelSourceConnector
```

`SourceConnector` is unchanged. `DailyFactConnector`, `CameraConnector` and `ModelSourceConnector` are new. ADR 0020 names the same methods.

Used in: `packages/connectors/core` (interfaces), `packages/connectors/skadai`, `biometric-<vendor>`, `hikvision`, `autodesk-forma`, `apps/worker/src/jobs/daily-facts-sync.job.ts`, `camera-catalogue.job.ts`, `bim-source-sync.job.ts`. The same idea serves model delivery: one `ModelDelivery` strategy per `delivery` value inside the `bim` module, so the registry does not care where the 3D files live.

The interfaces as built in task P2-04 (`packages/connectors/core/src/`; ADR 0020 uses the same names). The full types, and where they differ from the first sketch of this section, are in `docs/07b-other-sources.md` sections 1 and 2.

```ts
export interface ConnectorHealth {
  ok: boolean;
  checkedAt: Date;
  code?: string; // a fixed code, never a vendor message
}

export interface DailyFactConnector {
  readonly sourceSystem: string;
  readonly moduleKey: 'trips' | 'manpower';
  listSites?(options?: { signal?: AbortSignal }): Promise<SourceSiteCatalogue>;
  readDailyFacts(
    window: { fromDay: string; toDay: string; siteExternalId?: string },
    options?: { signal?: AbortSignal },
  ): AsyncIterable<SourceDailyFactPage>;
  health(options?: { signal?: AbortSignal }): Promise<ConnectorHealth>;
}

export interface SourceDailyFactPage {
  timeZone: string; // the IANA zone the days are in
  facts: SourceDailyFact[];
  completedDays: SourceDailyFactDay[]; // the site and day pairs whose read became complete with this page
  invalidRows: number;
  attempts: number;
}

export interface SourceDailyFact {
  siteExternalId: string;
  day: string; // YYYY-MM-DD in the page's time zone
  metric: string; // as the source names it
  grain: string; // manpower: total | company | trade | company_trade. trips: the dimension set
  dims: { vehicleClass?: string; direction?: string; gate?: string; company?: string; trade?: string }; // a closed type
  value: number;
  manHours?: number; // only from the source's own report
  valueOrigin: 'source' | 'counted';
  sourceUpdatedAt?: Date; // the source's own update time, when it has one
}

export interface SourceDailyFactDay {
  siteExternalId: string;
  day: string;
  final?: boolean; // only when the source itself says the day is closed
  sourceUpdatedAt?: Date;
}

export interface CameraConnector {
  readonly sourceSystem: string;
  // each camera carries its streamRef ({ recorderRef, channel }: no address, no account); there is no separate call
  listCameras(options?: { signal?: AbortSignal }): Promise<SourceCameraCatalogue>;
  health(options?: { signal?: AbortSignal }): Promise<ConnectorHealth>;
  readEvents?(window: SourceEventWindow, options?: ReadEventsOptions): AsyncIterable<SourceEventPage>;
}

export interface ModelSourceConnector {
  readonly sourceSystem: string;
  listProjects(options?: { signal?: AbortSignal }): AsyncIterable<SourceModelProjectPage>;
  walkFolders(
    project: { externalId: string; hubExternalId: string; region?: string },
    from?: { folderExternalId: string; path: string }, // path: the start folder's own absolute path
    options?: { signal?: AbortSignal; maxDepth?: number; fileTypes?: readonly string[] },
  ): AsyncIterable<SourceModelItemPage>; // every page: completedFolders; the last page: whether the walk was complete
  listVersions(
    item: { externalId: string; project: SourceModelProjectRef },
    options?: { signal?: AbortSignal },
  ): Promise<SourceModelVersionList>; // { versions, skippedInvalid }
  downloadVersion(
    version: { externalId: string; project: SourceModelProjectRef },
    options: { signal?: AbortSignal; maxBytes: number },
  ): Promise<NodeJS.ReadableStream>;
  health(options?: { signal?: AbortSignal }): Promise<ConnectorHealth>;
}
```

- `SourceDailyFact`, `SourceDailyFactDay` and `SourceDailyFactPage` have no field that can hold a person or a plate. A type-level guard test pins their keys (`packages/connectors/core/test/daily-fact-page.guard.test.ts`).
- `dims` is a closed type whose keys are the allow-lists (`vehicleClass`, `direction`, `gate` for trips; `company`, `trade` for manpower). A type cannot stop an object with an extra key at run time, so **a contract test in the kit checks that every key a connector returns is inside the module's allow-list**, and the job drops and counts any other key.
- `ModelSourceConnector` has no method that writes and none that starts a conversion.

### 11.2 Repository with `withProjectScope`

Every query for project data goes through one function that adds the caller's scope. A controller cannot forget it, because repositories do not accept a query without it.

```mermaid
flowchart LR
  REQ["Request<br/>Entra JWT"] --> G1["EntraJwtGuard<br/>who is this"]
  G1 --> G2["RequirePermission<br/>may they do this"]
  G2 --> G3["ProjectScopeGuard<br/>projectId in scope, else 404"]
  G3 --> CTRL["Controller<br/>zod DTO"]
  CTRL --> SVC["Module service"]
  SVC --> REPO["Repository<br/>Kysely"]
  REPO --> SCOPE["withProjectScope<br/>adds project_id IN scope"]
  SCOPE --> DB[("PostgreSQL")]
```

Used in: every new repository. Every new table that holds project data has its own `project_id` column, so the filter needs no join. New project routes sit under `/v1/projects/{projectId}/…` or `/v1/admin/projects/{projectId}/…`, so the guard applies with no new code.

### 11.3 The status column as a job queue

No queue product. A row's `status` is the queue. Only the leader runs the job, so one `UPDATE … RETURNING` claims a row. No row locking trick is needed.

```mermaid
flowchart TD
  A["API sets model_version.status to submitted"] --> B["Worker bim-check, every 30 s, leader only"]
  B --> C{"A row with status submitted,<br/>or checking with a claim older than 10 minutes?"}
  C -->|"no"| B
  C -->|"yes"| D["Claim it with one UPDATE:<br/>status checking, check_claimed_at now, attempts plus 1"]
  D --> E{"attempts over 3?"}
  E -->|"yes"| F["status failed, reason check_timeout"]
  E -->|"no"| G["Run the checks with size and time limits"]
  G -->|"pass"| H["status ready, check_report written"]
  G -->|"fail"| I["status failed, file reject codes written"]
  G -->|"crash"| C
```

Used in: `bim.model_version` (the check) and `bim.floor_plan` (the fetch of a drawing). ADR 0004 said "no message queue", and this keeps that. An outbox table is **not** used in phase 2: nothing publishes to another system.

### 11.4 Read models and daily facts

Screens read small tables that are shaped for the question. The worker fills them. The API never scans raw data to answer the map.

```mermaid
flowchart LR
  subgraph WRITE["Worker writes"]
    S1["DATOMS packets"]
    S2["Source day summaries"]
    S3["Camera list"]
  end
  subgraph FACTS["Facts"]
    F1["telemetry.latest_packet"]
    F2["trips.daily_count<br/>manpower.daily_count"]
    F3["integration.daily_fact_day<br/>which days were read"]
    F4["media.camera"]
  end
  subgraph RM["Read model"]
    R1["core.project_module<br/>last_data_at per project and module"]
  end
  subgraph READ["API reads"]
    Q1["GET /projects: live flag"]
    Q2["GET /projects/id/overview"]
    Q3["GET trips or manpower series:<br/>SUM over days in SQL"]
  end
  S1 --> F1 --> R1
  S2 --> F2 --> R1
  S2 --> F3
  S3 --> F4 --> R1
  R1 --> Q1
  R1 --> Q2
  F2 --> Q3
  F3 --> Q3
```

Used in: `core.project_module` (the blink and the tab list), the daily fact tables (trips and manpower), `integration.daily_fact_day` (gap or reported zero).

### 11.5 Short-lived tickets

A short pass for one thing, given after the full permission and scope check. Both tickets are made and checked by the API itself, so no signing key and no Key Vault call per ticket is needed.

```mermaid
flowchart LR
  B["Browser"] -->|"1. ask, Entra JWT"| API["API<br/>permission, scope, caps, audit"]
  API -->|"2. ticket and expiry"| B
  B -->|"3a. model ticket in the Authorization header"| CR["API content route"]
  CR -->|"4a. recompute the HMAC, check expiry and version"| CR
  B -->|"3b. stream ticket in the Authorization header"| GW["Media gateway"]
  GW -->|"4b. authorize hook, shared secret, private listener"| API
  API -->|"5b. look up the ticket hash in media.stream_session"| DB[("PostgreSQL")]
```

| Ticket | What it is | Resource | Life | Bound to | Checked by | Audited |
|---|---|---|---|---|---|---|
| Model ticket (GLB files) | `base64url(user, version, expiry)` plus an HMAC-SHA-256 with the ticket secret | The `model_3d` files of one model version | 10 minutes | User, version id | The API's own content route. No database call. | No (not personal data). Publishes and retirements are. |
| Stream ticket | 256 random bits. Only its SHA-256 is stored, in `media.stream_session`. | One camera path, read only | 60 s to start, session at most 10 minutes | User, camera, session | The gateway, through the API's authorize hook | Yes, every ticket |

- **The ticket secret** is a plain secret of at least 32 bytes, from Key Vault in Azure and from `.env.demo` on the laptop. The API refuses to start without it unless `APP_ENV` is `local` or `test`. Two secrets are accepted at once, so it can be rotated without logging anyone out.
- **A stream ticket can be revoked** at once, because checking it is a database look-up. A model ticket cannot, so it is short.
- For a scene layer the pass is an ArcGIS app token of the project's own credential, which the API hands out after the same scope check.

Used in: `apps/api/src/common/tickets/`, the `bim` content route, the `media` module and `apps/media-gateway`.

### 11.6 Feature flags and configuration switches

A module is hidden by data, not by a code branch on a screen.

```mermaid
flowchart TD
  A["Request for a module route"] --> B{"Feature flag on?<br/>core.feature_flag"}
  B -->|"no"| X["404 Not found"]
  B -->|"yes"| C{"Permission and project scope?"}
  C -->|"no"| X
  C -->|"yes"| D{"Row in core.project_module?"}
  D -->|"no"| E["Empty answer: module not connected.<br/>It is not in the modules list, so no tab is drawn."]
  D -->|"yes"| F["Data"]
```

| Switch | Kind | Default | Turns on |
|---|---|---|---|
| `project.bim` | feature flag | off | Site layout: models, plans, zones |
| `project.materials` | feature flag | off | Materials |
| `project.trips` | feature flag | off | Trips |
| `project.manpower` | feature flag | off | Manpower |
| `project.cctv` | feature flag | off | CCTV. Turned on when a private network path from a site recorder to the gateway exists. |
| `bim.delivery_allowed` | setting (deploy-only) | `["aps_viewable"]` | The delivery kinds the model sync may make. The database accepts only `aps_viewable` (migration `0031_bim_delivery`). |
| `cctv.playback_enabled` | setting | false | Recorded playback |
| `<SOURCE>_LIVE` | env | false | Real calls by a connector. With it off, the connector does not run and its module has no tab. For the new connectors there is no fixture mode outside tests. |
| `media.camera.enabled` | per row | false | One camera |

Used in: every new module's guard, the `modules` list, the worker's job registration.

### 11.7 Idempotent imports

Doing the same thing twice gives the same result. This makes retries safe.

```mermaid
flowchart TD
  A["Input arrives"] --> B{"Seen before?"}
  B -->|"materials: same file hash as the last applied import"| C["Answer unchanged. Write nothing."]
  B -->|"daily facts: same project, source and day"| D["Replace the whole day in one transaction"]
  B -->|"camera list: same source_system and external_id"| E["Upsert. Write status only when it changed."]
  B -->|"GLB file: same version and relative_path"| F["Blocks overwrite. Hash checked at completion."]
  B -->|"source catalogue: same source_system and external_id"| H["Upsert. Retire only after a complete walk."]
  B -->|"publish: expectedCurrentVersionId does not match"| G["409 model_version_changed. Write nothing."]
```

Used in: `materials` import, `daily-facts-sync`, `camera-catalogue`, the `bim` block upload and publish, and every upsert by (`source_system`, `external_id`).

---

## 12. API guide for the frontend team

The contract is `openapi-phase2.yaml` in this folder. This section is the short tour. When a task is built, its paths move into `apps/api/openapi.json` and the typed client, as in phase 1. Until then the YAML is the agreement.

**A mock server from day one.** Task P2-34 gives `pnpm mock:api`, which serves the examples of the YAML on a local port. The frontend can build every screen against it before the real routes land. The mock is a development tool only. It is never part of a demo or a deployment.

### 12.1 What stays the same

- Base `/v1`, JSON, camelCase, `Authorization: Bearer <Entra token>`.
- Errors are `application/problem+json` with `correlationId`, and a `code` on 409 and on the coded 422 and 429 answers. Tell cases apart by `code`, never by the text.
- 404 means "not found or not yours". A project out of scope, a module whose flag is off and a camera that is not enabled all look the same.
- Paging is `?limit&cursor` with `{ items, nextCursor }`.
- Refresh every 60 s while a screen is open and visible (ADR 0017). The only stream is video.
- Show or hide by `permissions` from `GET /me`. Never by role name.
- Every time is UTC in the API. Show Asia/Dubai. A `day` is a Dubai date, sent as `YYYY-MM-DD`.
- Nothing names a project. Every example value in the YAML is made up.

### 12.2 Which call feeds which screen

> **ADR 0026 (2026-12-24):** this table was written before "automation first". Every row that names an upload, a publish, an admin form for models, zones, plans, materials or the source catalogue, a stored drawing or a model ticket is **not built**: those routes were removed from the OpenAPI file (P2-01d). Element links are kept there, marked `deprecated` with `x-adr-0026` (not built, P2-43), and the materials read routes are paused. The live rows are the other read routes. A model is shown with the `aps_viewable` answer of `POST …/models/{modelId}/access`; a floor's 2D view comes from the Autodesk viewer, by the `plan.viewableGuid` of the level; what is missing and why is in `notShown[]` of `GET /v1/admin/integrations/health`. The table is rewritten in P2-27.

| Screen (design brief section) | Call | Notes |
|---|---|---|
| UAE map, pins and list (4) | `GET /projects` | Every project Nexus knows. Each item has `live`, `lastDataAt`, `liveSources[]`. Blink when `live` is true. |
| Panel under the map (5) | `GET /projects/{projectId}/overview` | One request: header, `modules[]`, and one small `summaries` entry per module, keyed by the module key as it is (`site_layout`). Draw one box per module in the list, in the order given. |
| Project page frame and tabs (6) | `GET /projects/{projectId}/modules` | The tab list. A module that is not in the list has no tab. |
| Overview tab, Sources box (7.1) | `GET /projects/{projectId}/overview` | `modules[]` has `sourceName`, `lastDataAt`, `stale`. |
| Site layout: levels list (7.2) | `GET /projects/{projectId}/buildings` | Buildings with their levels, in `sortOrder`, with `plan` and `planMissing` per level. |
| Building shapes on the site map and, zoomed in, on the portfolio map (7.2a) | `GET /projects/{projectId}/buildings`, `GET /config` | Each building's `shape` and each level's `slice`, filled by the worker from the model. The scale comes from `arcgis.buildingShapes`. The portfolio map is 2D and shows flat outlines only. Guide: `docs/11-frontend-guide.md`, "Building shapes on the maps". |
| Site layout: zones | `GET /projects/{projectId}/zones` | GeoJSON boundaries, `kind` as the model gives it, `levelId` or null. |
| Site layout: drawings of a level | `GET /projects/{projectId}/levels/{levelId}/plans`, then `GET /projects/{projectId}/plans/{planId}/content?v=` | A PDF, shown in a drawing panel. Not on the map. |
| Site layout: model box and 3D view | `GET /projects/{projectId}/models`, then `POST …/models/{modelId}/access` | Section 12.4. |
| Equipment and Energy tabs (7.3, 7.4) | Built endpoints | Unchanged. |
| Manpower tab (7.5) | `GET …/manpower/summary`, `…/manpower/series`, `…/manpower/dimensions` | The tab exists only when a real source is connected. |
| Trips tab (7.6) | `GET …/trips/summary`, `…/trips/series`, `…/trips/dimensions` | The same. |
| Materials tab (7.7) | `GET …/materials/summary`, `…/materials`, `…/materials/{materialId}` | The last one carries the timeline. |
| Materials upload (admin) | `POST /admin/projects/{projectId}/materials/imports` | Section 12.6. |
| CCTV tab (7.8) | `GET …/cameras`, `POST …/cameras/{cameraId}/stream-tickets` | Section 12.5. |
| Admin: models | `/admin/projects/{projectId}/models…` | Section 12.4. |
| Admin: Forma files | `/admin/bim-source/projects`, `/admin/projects/{projectId}/bim-source…` | Link a source project, track a model file, see "newer source version available". |
| Admin: drawings | `/admin/projects/{projectId}/plans…` | Give a drawing file from Forma to a level. |
| Admin: zones | `POST`, `PATCH /admin/projects/{projectId}/zones…` | Draw a polygon on the map, name it, pick a type word. |
| Admin: building shapes | None | **ADR 0026:** there is no admin screen. The worker fills the shapes. The same holds for the rows "Admin: models", "Admin: Forma files", "Admin: drawings", "Admin: zones" and "Materials upload" of this table: they are not built. |
| Admin: cameras | `GET` and `PATCH /admin/projects/{projectId}/cameras…` | Enable a camera, place it, set level and zone. |

### 12.3 Rules for every box

- **Freshness comes from the API.** Each module entry has `lastDataAt` and `stale`. Never work out staleness in the browser.
- **Source name comes from the API** (`sourceName`). Never type "DATOMS", "SkadAI" or "Autodesk" in the web code.
- **`valueOrigin`** on trips and manpower answers is `source` or `counted`. Show "as reported by \<source>" or "counted by Nexus from \<source> records".
- **Gap or zero.** A series point has `value: null` with `state: "no_data"` for a day that was never read. It has `value: 0` only when the source reported an empty day. Leave gaps empty in charts.
- **A summary can fail alone.** In `overview.summaries`, an entry with `state: "error"` means only that box shows "Could not load".
- **Never add headcounts.** The day's `headcount` is the source's own distinct total, or null. Do not add `byCompany` or `byTrade` to make it: a person in two trades would count twice. A week or month has man-hours as one figure (or null) and headcount as daily points only.
- **Viewer screens never show who did an action.** The viewer routes do not return the name of the person who imported a list, or published or created a model. The admin routes do. The project header's `managerName` is project information, not an action, and stays (Q371).

### 12.4 The model viewer

Build one wrapper in `apps/web/src/components/map/arcgis/`, beside the map adapter (hard rule 7). Pages never import a viewer library.

**ADR 0025: the model panel comes first.** The default model is `aps_viewable`, shown by the Autodesk viewer in a panel on the project page (frontend package F-3b). The wrapper above is for a GLB file (the fallback) and, later, a scene layer.

1. One wrapper, `<ModelViewer>`, in `apps/web/src/components/model-viewer/`. **Only its `aps/` folder loads Autodesk's script or uses `Autodesk.*`**, the twin of hard rule 7. The script comes from Autodesk's address, pinned to a version. The version (the 8 preview or a pinned 7) is set by the spike, P2-41a. Use only what is safe in viewer 8.
2. Load nothing of Autodesk's until the panel is opened. Then call `POST …/access`. The access answer is `{ delivery, versionId, urn, region, token, expiresAt }`. Give the viewer the URN and the token through its token callback. Ask again one minute before `expiresAt`.
3. Open on the default 3D view with the camera above the model. The floor rail comes from our API (`levels[]`). The viewer's own levels panel is not shown.
4. A floor click isolates that level in 3D through `Autodesk.AEC.LevelsExtension`, inside `aps/`, matched to our level by name and elevation. "2D" loads `level.plan` (a sheet or a view) in the same viewer, with the same token. A level with no plan shows "No plan for this floor yet".
5. Never put the token in the page address, in storage or in a log. A 503, or a script that does not load, shows "Could not load the model" with "Try again". A 404 means the model is gone: close the panel.
6. Do not use `Autodesk.DataVisualization`, `viewer.impl` or three.js objects: version 8 removes them.
7. A click on a zone that belongs to a building opens the same panel. From P2-48, a click on a building's floor slice on a map opens it too, at that floor's 2D view (section 7.2a). These are the only ties to the map.
8. Send the timing marks of `06` section 8.5 for this viewer too.

The full guide is finished in P2-40. The shapes are in the OpenAPI file from P2-37. Until then the mock and the spike's dev URN are the contract.

**The other two access shapes (a GLB file, and a scene layer when a project has one):**

1. `GET /projects/{projectId}/models` gives each model with `currentVersion { id, versionNo, delivery, georeference, parts[] }`.
2. `POST /projects/{projectId}/models/{modelId}/access` gives one of two shapes. Branch on `delivery` only inside the wrapper.

| `delivery` | Answer | What the wrapper does |
|---|---|---|
| `arcgis_scene_layer` | `{ serviceUrl, token, expiresAt }` | Add a `BuildingSceneLayer` for `serviceUrl`. Register the token for that one address only. Show the Overview sublayer first. Use the layer's own level filter with `level.arcgisLevelValue`. |
| `blob_glb` | `{ baseUrl, ticket, expiresAt }` | The wrapper downloads each of `parts[]` itself from `baseUrl + part.path` with the browser's `fetch`, sending `Authorization: Bearer <ticket>`, and hands the bytes to the SDK through a request interceptor whose `before` returns them (`06` section 6.1; TV-8 is the open check). The ticket is never put in the address: the route refuses it there. Use the default cache mode, so the browser asks before every use and gets a 304. `part.sizeBytes` is the served size, for a real progress bar. Place the parts with `georeference`. A part has `levelId` or null (the shell). Load the shell, then the picked level, never every level. |

1. Ask for access again one minute before `expiresAt`. A 404 then, or a 401 or 404 on a later content request, means access is gone: remove the model from the view.
2. Never put a token or a ticket in the page address, in storage or in a log.
3. A 503 `model_host_unavailable` means ArcGIS did not answer. Show "Could not load the model" with "Try again".
4. Element picking exists only for `arcgis_scene_layer`. `GET …/models/{modelId}/element-links?keys=` returns the links for picked element keys. With no link, show the element's own attributes from the layer, as the model holds them.

**Drawings that are not in Forma (P2-32, when asked).** A drawing in Forma is `level.plan` in the model panel, above. A level's other drawings are PDFs. Until the tiles of P2-36c exist, "Open original" downloads the whole PDF with the Entra token and opens it in the browser's own reader in a new tab (`06` section 7.5). From P2-36c the drawing panel shows tiles in a deep-zoom viewer. Send `?v=<planVersion>`: it names the version. The answer is `private, no-cache`, so the browser keeps the file and asks before each use. Do not try to lay a drawing over the map: it has no coordinates.

**Sign-out.** Call `POST /v1/session/sign-out` before the Microsoft sign-out. Its answer tells the browser to empty its cache for the API's origin (`06` section 6.6, rule C-7). It does not empty the Autodesk viewer's own cache.

**Zones.** The admin draws a polygon with the map's sketch tool, inside the map adapter folder. Send it as GeoJSON in WGS 84.

**Admin flow for a model from Forma** (all under `/admin/projects/{projectId}`):

| Step | Call | Notes |
|---|---|---|
| 1 | `PUT …/bim-source` | Link the Nexus project to a Forma project (once). |
| 2 | `GET …/bim-source/items`, `PATCH …/bim-source/items/{itemId}` | Browse the folders as they are. Track a model file. That makes the model. |
| 3 | `POST …/models/{modelId}/versions` | **`aps_viewable` (ADR 0025): `delivery` and `sourceVersionId`. Nothing is uploaded or published elsewhere.** For a scene layer, after it is published: `delivery`, the `arcgis` block with `credentialRef`, and `sourceVersionId`. |
| 4 | `POST …/versions/{versionId}/submit` | Then poll `GET …/versions/{versionId}` until `status` is `ready` or `failed`. Show `checkReport`, with the levels found. |
| 5 | `POST …/versions/{versionId}/publish` | Send `expectedCurrentVersionId`. 409 `model_version_changed` means somebody else published: read again. |
| 6 | The plan link routes of P2-30 | **ADR 0025:** list the sheets and views of the tracked file, and give one to each level. |

For a GLB version, between steps 3 and 4: `PUT …/files/{fileId}/blocks/{blockNo}` (raw bytes, at most 8 MiB a block, work out the SHA-256 while reading the file), then `POST …/files/{fileId}/complete`.

`AdminModel.newerSourceVersion` is set when Forma has a version newer than the published one. Show "Newer source version available".

### 12.5 The CCTV player

- `GET /projects/{projectId}/cameras` returns only enabled cameras, with `limits { maxStreams, sessionSeconds }`. There is **no snapshot**. A tile shows the name, the status as reported, the level and zone, and Play.
- On Play: `POST …/cameras/{cameraId}/stream-tickets` with `{ "mode": "live" }`. Answer `{ sessionId, url, protocol: "hls", ticket, expiresAt, sessionEndsAt }`.
- Give `url` to `hls.js` and send `Authorization: Bearer <ticket>` on every request (`xhrSetup`). Start within 60 seconds (`expiresAt`).
- On iPhone Safari, which plays HLS by itself, use `nativeUrl` from the same answer when it is present. Never show it, store it or log it.
- One minute before `sessionEndsAt`, ask for a new ticket with `renewsSessionId`. A 404 means access is gone: stop the player.
- On Stop, on tab hidden and on leaving the page: stop the player and `DELETE …/stream-sessions/{sessionId}`.
- 429 `cctv_session_limit` means the user has too many streams, or the camera has too many viewers. `Retry-After` is set.
- 503 `cctv_gateway_unavailable` and a player error both show "Could not start the video" with "Try again". Never leave a frozen frame that looks live. Show "LIVE" only while segments arrive.
- Show the notice once per session: "Site CCTV. Authorised use only. Viewing is logged. Do not record or share." Draw the viewer's name and the time over the video.
- No pan, tilt or zoom commands, no download, no record button. Digital zoom in the picture is fine.
- Nothing plays by itself. Opening the CCTV tab starts no stream.

### 12.6 The materials upload

- Post the store's list as `multipart/form-data` with the field `file`. First with `?dryRun=true`: the answer has `status: "preview"` and the counts, and writes nothing.
- The API reads the store's own column names through a column map that an admin sets once (`GET` and `PUT /admin/materials/column-map`). `GET /admin/materials/template` gives an empty file with the mapped column names.
- 422 `materials_file_rejected` carries `rowErrors[{ row, column, code }]`. Show them as a table. Codes are fixed words, never cell text.
- Post again without `dryRun` to apply. 409 `materials_retire_confirmation_required` carries the counts: ask the admin, then post again with `confirmRetire=true`.
- `status: "unchanged"` means the same file was already applied. Say so. It is not an error.
- The status tag uses `statusTone` from the API (`positive`, `caution`, `negative`, `neutral` or `unknown`). Draw `unknown` hollow. Never compare dates in the browser to colour a row.

### 12.7 What the BIM team gives

Nothing is asked of the BIM team as files. Nexus reads the models and drawings where the team keeps them (section 7.2). The checklist in `02` section 4 is "nice to have" and nothing depends on it.

---

## 13. Security and privacy must-haves

From `04`, as changed on 2026-12-22 (legal is not a blocker; residency prefers UAE North, then nearby, then outside) and by the plan review.

| Part | Must be true in the build |
|---|---|
| All | No made-up or sample data in any running environment. Test fixtures are synthetic and live in a test-only kit that no app can load at run time. No response body in logs. New audit actions in `AUDIT_ACTIONS`. Exact grants in `db/roles.sql`. Every new route in the permission matrix test. Nothing names a project in code, configuration or a migration. |
| Autodesk Forma | One application, one service account, `data:read` only. The service account is invited project by project. The worker refuses to start the connector without it. No Model Derivative job is ever started. Tokens stay in memory. |
| The Autodesk viewer (ADR 0025) | Nothing works without sign-in. The browser token is short-lived and should open one model only: the first choice of ADR 0025 decision 7 that passes on real Autodesk is used, and the pass test is "another URN is refused, and the source file cannot be downloaded". The token is never logged, never in an address and never in browser storage. The API asks Autodesk only from `modules/bim/autodesk/`, once per model version per token life. No code path has `data:write`. Autodesk's hosts are left out of App Insights dependency telemetry. The viewer script is used only in `components/model-viewer/aps/`. User permissions per model: later, when the users are decided (ADR 0024). |
| Models and drawings | Storage stays private (no public network access, no account keys). Source files (RVT, IFC, DWG) are never uploaded to Nexus or served by it. Uploaded GLB files are checked by the worker, never parsed in the API. The content routes send `X-Content-Type-Options: nosniff`. A scene layer item is never shared publicly. Each project has its own ArcGIS credential, so a token of one project cannot open another's layer. The browser's basemap key cannot open any of them. |
| Tickets | The model ticket is an HMAC over user, version and expiry, made and checked by the API, with a secret from Key Vault or the environment. The stream ticket is a random value stored only as a hash. The API refuses to start with a missing or short ticket secret unless `APP_ENV` is `local` or `test`. |
| Trips | Counts only. The connector drops plates and drivers before it returns. A guard test on the table columns and a contract test on the dimension keys. |
| Manpower | Counts only. No template, photo, name, id or punch is stored, logged or put in a fixture. The read account cannot read templates or write. A guard test on the table columns and on the page type. |
| Materials | Admin only. The whole file is checked first. Unmapped columns are refused. The parser runs in a thread with time and memory limits. The change and its audit row are one transaction. Cells are stored as text and escaped on any export. |
| CCTV | Video only through our gateway. One camera per ticket, 60 s to start, a 10-minute session. Every ticket audited before it is returned. No recording, snapshot or download in Nexus. The recorder is never reachable from the internet. A view-only recorder account. The gateway has no database access, its control API is local only, and its hook to the API uses a shared secret on the private listener. A security review of the ticket design and the gateway image before the flag is turned on. |
| Demo laptop | Disk encryption on. `.env.demo` holds real secrets: it is never committed, and every secret in it is rotated or removed after the demo. One polling environment per DATOMS key. |

---

## 14. What is not verified yet

Each line is a fact the design leans on that no document or test has proved. Each is also in `docs/open-questions.md` and has a task in `docs/sprints/P2.md`.

| # | Not verified | Effect if wrong | Checked in | Question |
|---|---|---|---|---|
| V-1 | How MediaMTX keeps a 10-minute HLS session after a 60-second ticket, with an HTTP auth hook per request | The hook changes. The API contract does not. | P2-16 | Q361 |
| V-2 | That the path agent can keep MediaMTX camera paths in step through its local control API | The gateway reads a generated settings file at start instead | P2-16 | Q361 |
| V-3 | That iPhone Safari plays through the path-segment fallback, and CORS lets `hls.js` send the header | iPhones show "Not supported on this device" until fixed | P2-16 | Q361 |
| V-4 | Which attribute of a published building scene layer is a stable element id | Element links wait. Nothing else changes. | P2-21 (test T4 of `02`) | Q362 |
| V-5 | That the level values can be read from the scene layer by the check job | The admin types the level list in the manifest | P2-21 | Q363 |
| V-6 | That ArcGIS Pro can publish on a schedule on a Windows machine | A person publishes each new version by hand | P2-21 | Q363 |
| V-7 | Which ArcGIS Online regions exist, and that one credential per project has no practical limit | Only "where does the model sit", or credentials are shared per group of projects | P2-21 | Q365 |
| V-8 | That the service account can list and download with `data:read` as the research says | The connector design is checked again before P2-29 | The design check before P2-29 | Q357 |
| V-9 | Whether Forma already holds a PDF per sheet in a model's existing manifest, and where the team keeps its 2D drawings. **ADR 0025: no longer needed for drawings in Forma.** The viewer shows the sheets of the model itself. | Only separate PDF files are shown as plans | P2-29 | Q356, Q364 |
| V-10 | What SkadAI is and what it returns | The connector. The table and the API are built for the smallest useful shape. | P2-19 | Q351 |
| V-11 | The biometric product and whether it has a daily report with a distinct total | Counting in memory, or stored as reported | P2-20 | Q354 |
| V-12 | Whether the site has HikCentral or recorders only | Which half of the Hikvision connector is built first | P2-17 | Q352 |
| V-13 | ~~That the ArcGIS JS SDK sends our header for GLB requests through a request interceptor~~ **Resolved (ADR draft 0023, 2026-12-23).** The viewer wrapper downloads a GLB file itself, with the ticket in the `Authorization` header, from a stable address with the version in it, and hands the bytes to the SDK through an interceptor's `before` (documented by Esri). So the SDK does not need to send our header. | None for the cache: the content route takes no ticket as a query value, and the browser keeps the file and asks before every use. What is left to check is small: that the SDK's glTF loader asks through its request function (`06` section 9.2, TV-8). | P2-09 | Q366 (answered), Q400 |
| V-14 | The Autodesk prices (the pricing pages refused the researcher) | None for the build: Nexus uses only calls that are not metered. **ADR 0025:** viewing is metered a little; the rate chart was read, the UAE price of a Flex pack was not (`08` section 5). | — | Q360, Q436 |
| V-15 | **ADR 0025.** Which viewer token keeps a browser to one model (the order of ADR 0025 decision 7) | The next choice in the order is used. The last one brings the load back to Nexus. | P2-41a (two-legged, a bucket file), P2-41b (service account, a Forma file) | Q430 |
| V-16 | **ADR 0025.** That `AECModelData.json` can be read on the server for a Forma file with the service account | The levels come from the Model Properties index, or the admin screen sends the levels it read in the viewer | P2-41b | Q432 |
| V-17 | **ADR 0025.** `Autodesk.AEC.LevelsExtension` on viewer 8, and the viewer on tablets | The demo runs on a pinned version 7 | P2-41a | Q434 |
| V-18 | **ADR 0025.** The time to first picture, and the number of metered Autodesk calls of one opening | A finding for the BIM team and the viewer version; the yearly cost estimate changes | P2-41a, P2-41b | Q433 |
| V-19 | **ADR 0025.** The full list of Autodesk hosts for the content security policy, and whether Autodesk serves from near the UAE | Only the hosting stage and the measured times | P2-41a, P2-47 | Q438, Q439 |

---

## 15. ADR drafts

ADRs 0018 to 0022 are status "Proposed" in `docs/adr/`. ADR 0023 and ADR 0025 were accepted by the orchestrator on 2026-12-23.

| ADR | Decision |
|---|---|
| 0018 | BIM moves from phase 3 into phase 2. Models are read from Autodesk Forma by a bim connector. One model registry. Route A1 (ArcGIS Online building scene layer) is built. One ArcGIS credential per project. The bounded exception for the ArcGIS token call. |
| 0019 | The media gateway is a fourth deployable. Opaque tickets, sessions, audit, the shared-secret hook, the network path as a dependency. |
| 0020 | Daily facts get module tables. `DailyFactConnector`, `CameraConnector` and `ModelSourceConnector` are added beside `SourceConnector`. Counting rules. No sample data. |
| 0021 | Materials upload is the first write feature. Admin only, checked whole, audited in the same transaction. |
| 0022 | Two roles for the new modules, with no new permission keys. `cctv.view` is granted to the viewer roles. |
| 0023 | Loading speed has budgets. The worker scans GLB files before any library opens them, and later repacks them and draws floor plan tiles. A model ticket travels only in a header. Content is cached but checked at every use (`private, no-cache`, a 304), which resolves V-13. Details in `06-model-loading-performance.md`. |
| 0024 | Open visibility: every signed-in user sees every project and model. Written on the branch OPEN-VIEW. ADR 0025 depends on it. |
| 0025 | Models and floor plans are streamed from Autodesk, in the Autodesk viewer, in a panel on the project page. A new delivery kind `aps_viewable`. A floor plan is a link to a sheet or a view. A second bounded outbound call for the viewer token. Route A1 is optional, route B is the fallback. Details in `08-autodesk-viewer-drawings-captures.md`. |

---

## 16. Changes needed to CLAUDE.md and docs

Proposed text only. Nothing below is applied by this plan. Apply each change in the PR that builds the part, or in one docs PR after the ADRs are accepted.

### 16.1 `CLAUDE.md`

**"What we are building", replace the three bullets on data, future and out of scope with:**

> - **Data:** the **DATOMS Public API v4** (equipment and energy), and from phase 2: **Autodesk Forma** (model files, versions and drawings, read-only; models and floor plans are streamed from Autodesk to the browser, ADR 0025), **ArcGIS Online** (hosted building scene layers, optional per project), **SkadAI** (trip counts), a **biometric attendance system** (manpower counts), **Hikvision** (camera list, live video through the Nexus media gateway) and the **site store's list** (long-lead materials, uploaded by an admin). **Users:** Innovo employees through **Microsoft Entra ID**. **Map:** **Esri ArcGIS**.
> - **Future** (do not build, never block): HSE figures, weather, gallery and drone, reporting feed, AI, more data sources. See `docs/13-roadmap-future.md`.
> - **Out of scope:** device and camera control, Nexus-made thresholds/statuses/alerts, reports, Arabic, wall screens, external users, storing video or personal data of workers, converting model files.

**"Architecture", replace the `apps/worker` line and add one line after it:**

> - `apps/worker`: NestJS standalone. **The only process that calls a data source** (DATOMS, Autodesk Forma, SkadAI, the biometric system, the Hikvision API, and ArcGIS for checks). Leader lock, 60 s bulk poll, hourly catalogue, daily-fact syncs, camera list, model source sync, model checks, rollups, maintenance. Each job has its own schedule, time limit and no-overlap guard.
> - `apps/media-gateway`: a pinned media server image (ADR 0019). **The only process that talks to a camera recorder.** RTSP in on a private path, HLS out over HTTPS, no transcoding, no storage, no database access.

**"Architecture", replace the `packages/…` line with:**

> - `packages/shared` (types, zod schemas, permission keys), `packages/datoms-client` (all DATOMS knowledge), `packages/connectors/core` (the interfaces `SourceConnector`, `DailyFactConnector`, `CameraConnector`, `ModelSourceConnector`, and the test-only fixture kit), `packages/connectors/<source>` (all knowledge of one source).

**"Architecture", replace the Azure line and the "No Kafka" line with:**

> - Azure UAE North: Container Apps (api, worker, media-gateway), Static Web Apps (web), Blob Storage (model files and drawings, private), Web PubSub (live push, deferred), Key Vault, App Insights, Bicep, GitHub Actions. Model scene layers are hosted in ArcGIS Online, one credential per project (ADR 0018).
> - No Kafka, no microservices, no Kubernetes, no GraphQL, no ORM magic (ADRs 0001, 0004). The media gateway is the one extra deployable (ADR 0019).

**"Hard rules", replace rules 1, 2, 3 and 4 and add rules 14 to 17:**

> 1. **Show data as the source reports it.** Never invent statuses, thresholds, alarms or calculated values. Missing data means "—" plus a timestamp, never a guess or a zero. Counting rows a source reported is allowed when the answer says so (`valueOrigin: "counted"`, ADR 0020); ratios, scores and man-hours of our own are not. **No sample or made-up data in any running environment**: a module with no real source has no tab.
> 2. **Each source's details live only in its own package** (`packages/datoms-client`, `packages/connectors/<source>`). The API and browser never call a data source. Two written exceptions, each cached and with a timeout: the API asks Autodesk for a viewer token, once per model version (ADR 0025), and ArcGIS for a scene layer token, once per credential (ADR 0018).
> 3. **Nothing hard-coded:** no site lists, project names, asset types, parameter names or status labels in code, configuration or migrations. Read them from data. A source's site or project is mapped to a Nexus project by an admin (`core.project_source`, `bim.source_project`).
> 4. **User count must never change source call volume.** Screens read Nexus's DB only. For video, the gateway pulls each camera once however many people watch.
> 5. **No personal data from the new sources.** Trips and manpower are counts only: no plates, drivers, worker ids, names, punches, photos or biometric templates in the database, logs or fixtures. Fixtures for these sources are synthetic and test-only.
> 6. **Video only through the media gateway**, with a ticket from the API and an audit row per ticket. Nexus stores no video and no snapshot. A recorder is never reachable from the internet. Never show recorded or fake video as live.
> 7. **Nexus is read-only towards sources.** It never writes to DATOMS, Autodesk Forma or any vendor, and never starts a paid conversion job there. The only writes by users are admin set-up and the admin actions of ADR 0018 and ADR 0021, each audited in the same transaction as the change.
> 8. **One connector cannot hold up another.** Every worker job has its own schedule, a per-call timeout, a maximum run time and a no-overlap guard. A day or a catalogue is replaced only after a complete read.

**"Hard rules", rule 7, add at the end (ADR 0025; only after Ahmed accepts the text, P2-27):**

> The Autodesk viewer script and `Autodesk.*` are used only in `apps/web/src/components/model-viewer/aps/`. Pages use `<ModelViewer>` from `components/model-viewer/`.

**"Hard rules", rule 8, add at the end:**

> Daily fact rows (`trips.daily_count`, `manpower.daily_count`) are aggregates the source restates: a day is replaced whole in one transaction (ADR 0020).

**"Where things are", add:**

> - Phase 2 plan: `docs/proposals/phase2/` (01 to 05 and `openapi-phase2.yaml`), tasks in `docs/sprints/P2.md`.

### 16.2 Other docs

| Doc | Change |
|---|---|
| `docs/00-README.md` | Add ADRs 0018 to 0022 to the list. Add `proposals/phase2/` to the reading order for the architect, backend-api, datoms-integration, database and security-reviewer agents. |
| `docs/01-product-vision.md` | Scope: phase 2 sources and the two-role rule. "Read-only" gains the sentence of hard rule 16. |
| `docs/03-architecture.md` | Section 1: the context diagram of section 3 here. Section 2: add the media gateway row and change the Files row to "in use". Section 3: add the seven modules. Section 4: add the sequences of section 9 here. Section 5: add the three interfaces and the job isolation rule. |
| `docs/04-tech-stack.md` | Add: Azure Blob SDK, `hls.js` and a PDF viewer component (web), the media server image and its pinned version, the spreadsheet reader chosen in P2-11, the mock server tool of P2-34. |
| `docs/05-file-structure.md` | Add `apps/media-gateway/`, `packages/connectors/autodesk-forma`, `skadai`, `hikvision`, `biometric-<vendor>`, `materials-sheet`, `packages/connectors/core/testing` (test-only), the new API module folders, the new worker jobs, `scripts/demo/`, `scripts/bim/`, and the routes `/projects/:projectId/layout`, `/trips`, `/manpower`, `/materials`, `/cctv`. |
| `docs/06-database.md` and `db/schema.sql` | Section 8 of this file, table by table, with each migration. Remove the matching lines from FUTURE TABLES. |
| `docs/07-datoms-integration.md` | No change. A new `docs/07b-other-sources.md` holds the shared connector behaviour and one section per source, with the Autodesk access model and limits. |
| `docs/08-auth-and-access.md` | Section 3: `cctv.view` leaves "Reserved" and is ticked for all five roles. `bim.view` and `media.read` stay reserved. Add the two-role rule and the ticket design. Section 6: "data is held only in Azure UAE North" becomes "data is held in Azure UAE North, with two stated exceptions: model scene layers are hosted in ArcGIS Online in the nearest region offered, and the BIM team's models stay in Autodesk Forma in the region of Innovo's hub (Forma has no UAE region). Nexus copies only metadata and the drawings it shows to UAE North (Ahmed, 2026-12-22)". |
| `docs/09-map-arcgis.md` | Section 6 "Future" becomes "Models and zones": the viewer wrapper in `components/map/arcgis/`, the two access shapes, the level filter, the zone sketch tool. **ADR 0025:** also the model panel (`components/model-viewer/`, not an ArcGIS layer), and the Autodesk hosts for the content security policy, from the spike (P2-41a, Q438). |
| `docs/10-api-design.md` | The endpoints and problem codes of `openapi-phase2.yaml`. |
| `docs/11-frontend-guide.md` | The frontend team folds in the design brief (`01`) and section 12 here. |
| `docs/12-scalability.md` | The sizes of section 8.12, the Autodesk limits, a load test for ticket issue and the authorize hook. |
| `docs/13-roadmap-future.md` | Move manpower, materials, CCTV and BIM from "future" to "phase 2, see ADRs 0018 to 0022". Phase 3 keeps element-level live data and drone meshes. The Autodesk viewer (route D) is phase 2 since ADR 0025. |
| `docs/14-testing-quality.md` | Add: guard tests for person columns, the test-only fixture kit and the lint rule that keeps it out of the apps, the permission matrix rows, the gateway test stream. |
| `docs/runbooks/` | New pages: `laptop-demo.md`, `cctv-gateway.md`, `bim-conversion.md` (the ArcGIS Pro steps and the per-project credential), `materials-import.md`. |
| `docs/adr/0002`, `0008`, `0009`, `0014` | A one-line "see also": 0002 → 0018; 0008 → 0021 (Graph is still not used); 0009 → 0020 (`site_metric` is for single series only); 0014 → 0020 (counting rule). |
| `.env.example` and a new `.env.demo.example` | Names only: the Autodesk client id, client secret, service account id and private key; the ArcGIS credentials by reference name; the ticket secret; the gateway hook secret; the recorder account. `APP_ENV` gains the value `demo`. |

---

## 17. Questions and items to buy

The questions now live in `docs/open-questions.md` as Q342 to Q369 (hard rule 13). This section is the short list for Ahmed. Ghaf Woods is only the demo example: every question applies to each project as it joins.

### 17.1 Open, with Ahmed or a vendor

| Question | Topic | Needed by | Unblocks |
|---|---|---|---|
| Q351 | **SkadAI.** What it is and a contact; the API documents or one sample export; a read-only key. | 4 January | Real trips |
| Q352 | **Hikvision.** Which product is on site; who can give Nexus a view-only account. | 4 January | CCTV |
| Q353 | **The site network.** Who runs it; whether the demo laptop can reach the recorder. | 4 January | CCTV |
| Q354 | **Biometric system.** Which product; where its server runs; who can give a read-only account. | 4 January | Real manpower |
| Q355 | **Materials.** Who owns the long-lead list at the site store; a copy as it is today. | 30 December | Real materials |
| Q356 | **BIM team: understanding questions** (Ahmed is sending them). Which projects have models and the Revit versions; the discipline split, linking and model size; how and how often they publish; the folder structure and the current-models folder; where sheets and zoning plans live and whether models have rooms; whether the AEC Data Model is activated; the Forma region. | 30 December | The design check before P2-29 |
| Q357 | **Forma access (on hold; sent after Q356 is answered).** Add our Client ID under Hub Admin, Custom Integrations. Invite the service account to each project with View and Download. | **2 January for a 3D model in the demo** | P2-29, P2-21, floor plans |
| Q358 | **ArcGIS.** The Pro seat and the ArcGIS Online organisation, and the named person who signs Pro in to Forma and publishes. | 2 January | P2-21 |
| Q359 | **A go for live DATOMS on the demo laptop**, from the rehearsal day on. | 13 January | Live equipment, energy and the blinking pins |

### 17.2 Hosting stage (when Ahmed opens it; none of it is needed for the laptop demo) — Q367

| # | Need | For |
|---|---|---|
| H-1 | Two private Blob containers (`bim-incoming`, `bim-served`) with role assignments for the API and worker identities | Models and drawings in the cloud |
| H-2 | Key Vault secrets for the API: the ticket secret and the gateway hook secret (plain secrets, no signing key) | Model tickets, the gateway hook |
| H-3 | A third Container App for the media gateway with HTTPS ingress, and its own identity that can read only the recorder secrets and the hook secret | CCTV |
| H-4 | The private path to each site's recorder, with network rules that allow only gateway → recorder stream port | CCTV |
| H-5 | Key Vault secrets per vendor and environment: the Autodesk client id, client secret, service account id and private key; one ArcGIS OAuth credential per project; the SkadAI key; the biometric account; the recorder accounts; the HikCentral app key | Each connector |
| H-6 | Our fixed outbound address given to each vendor that can allow-list it | Connectors |
| H-7 | The ArcGIS Online organisation set to block public sharing, with one publishing account | Scene layers |
| H-8 | A public HTTPS address for the Forma webhook | Faster pick-up of new versions |

### 17.3 Items to buy — Q360

Ahmed confirmed these will be bought. Each is listed with what it is for.

| # | Item | For | Needed by |
|---|---|---|---|
| B-1 | **ArcGIS Pro**, one seat, on a Windows PC | Publishing Revit models from Forma as building scene layers | 2 January for a 3D model in the demo |
| B-2 | **ArcGIS Online organisation** with one Creator (publisher) user and storage credits. Pick the nearest region offered when it is created. If Innovo already has one, the name of its administrator instead. | Hosting the scene layers | 2 January |
| B-3 | **Docker Desktop licence** for the demo laptop (it is a paid product for a company of Innovo's size) | Running the media gateway container on the laptop | Before CCTV is tried on the laptop |
| B-4 | **A Forma Build seat for the service account**, only if Sheets or Issues are read later | Forma Build sheets | Not now |
| B-5 | **Autodesk Flex tokens**, only if route D or a conversion is ever chosen. The build as designed uses only calls that are not metered. | Nothing now | Not now |
| B-6 | **HikCentral Professional with the OpenAPI licence**, if sites have recorders only | One camera API for all sites | Before the second site |
| B-7 | **SkadAI API access**, if their API is a paid tier | Trips | With Q351 |
| B-8 | **The biometric vendor's API module or licence**, if the API is licensed | Manpower | With Q354 |
| B-9 | **The site end of the network path** for each site: an Azure VPN gateway plus a site router that can do IPsec, or a small PC for an outbound agent | CCTV in production | With Q353. Not needed for the laptop demo. |
| B-10 | **Malware scanning on the storage account** (Microsoft Defender for Storage) | Uploaded GLB files and fetched drawings | Before uploads are open beyond the team |
| B-11 | **A licensed media server** (Wowza Streaming Engine or Ant Media Server Enterprise), only if the spike P2-16 finds it clearly better than MediaMTX | The media gateway | After P2-16 |
| B-12 | **ArcGIS Enterprise** licence and servers in Azure UAE North, only if a client contract ever demands in-country model hosting | Route A2 | Not now |

### 17.4 Good to know, not blocking — Q369

- Does a project contract say anything about returning or deleting the design model at hand-over?
- Is there an ERP that holds purchase orders for long-lead items? It would be the later source for materials.
- Who should be called if viewing data is ever leaked (a privacy contact)?

---

## 18. Decisions made

### 18.1 Orchestrator and Ahmed decisions applied

| # | Decision | Where it is applied |
|---|---|---|
| D-roles | Viewer is every existing role through `project.read`, with the existing project scope. Admin is the existing admin role. No new permission keys. Admin work on models, drawings, zones, materials and cameras uses `admin.projects.manage`. | Section 2, ADR 0022, every path in the OpenAPI |
| D-roles, changed 2026-12-22 | Viewers may watch CCTV inside their project scope. `cctv.view` is granted to the viewer roles by the media migration. Every stream ticket is audited. | Sections 7.6, 8.3, ADR 0022 |
| D-blink | A blink means Nexus is receiving live data from the site now. The API decides, from the ADR 0013 rule. A module that is not connected has no tab. | Sections 7.1, 8.4, 12.2 |
| D-page | The panel under the map and the one-stage project page with tabs are accepted. The frontend builds them. We give the APIs. | Section 12 |
| D-tables | Trips and manpower get module tables of daily facts. `site_metric` stays for single time series. | Sections 8.8, 11.1, ADR 0020 |
| D-counts | Trips are counts only. Manpower is headcount per Dubai day, company and trade, counted in connector memory, never storing person ids. Man-hours only from a source report. | Sections 7.3, 7.4, ADR 0020 |
| D-fixtures | Synthetic fixtures only for the new sources. | Section 13 |
| D-materials | Step 1 is an admin upload. First write feature, admin only, audited in the same transaction. Status from the list. | Section 7.5, ADR 0021 |
| D-cctv | Designed in full: camera sync, gateway, HLS over HTTPS, H.264 sub-streams, on demand, 60-second tickets, 10-minute sessions, audit, behind a flag, never fake video, one new deployable. The flag waits only for the network path. | Sections 5.3, 7.6, 9.7, ADR 0019 |
| D-adr | BIM moves from phase 3 to phase 2 by an ADR. | ADR 0018 |
| Ahmed, 2026-12-22 | Licences will be bought. Do not pick a weaker option for a licence cost. | Section 17.3 |
| Ahmed, 2026-12-22 | Legal is fine. The safety rules stay. Residency: UAE North, then nearby, then outside. | Sections 2, 13 |
| Ahmed, 2026-12-22 | The demo most likely runs on a laptop. Azure stays the production target. | Section 6.1, task P2-24 |
| Ahmed, 2026-12-22 | The map shows every project that comes from DATOMS. Nothing is picked by hand. | Section 7.1 |
| Ahmed, 2026-12-22 | **Ghaf Woods is only the demo example. Nexus covers all Innovo projects.** Nothing in code, configuration or migrations names a project. Sources are mapped to projects by an admin. | Sections 7.2 to 7.6, proposed hard rule 3 |
| Ahmed, 2026-12-22 | The BIM team is not asked to rename or prepare files, and gets no basic or process questions. Nexus reads the models where they are kept. | Section 7.2, 12.7 |
| Ahmed, 2026-12-22 | Ahmed is sending the BIM team understanding questions first. The Forma integration and service account set-up follow after their answers. The access request is on hold. | Q356, Q357, `P2.md` |
| Ahmed, 2026-12-22 | Vendors (SkadAI, Hikvision, biometric, materials) are being asked. Their tasks stay small and wait. | Section 17.1, `P2.md` |

### 18.2 Orchestrator answers to the plan review (2026-12-22)

Each is recorded as "Answered (orchestrator)" in `docs/open-questions.md`.

| Review item | Answer | Where it is applied |
|---|---|---|
| B1 · 3D for the demo | Option (a). Route A1: a building scene layer published with ArcGIS Pro from Forma by a named Innovo person. Floor plans: the worker reads the published sheets and PDF or DWG drawings through Data Management, shown per level without georeferencing. Zones: an admin draws them once. No conversion by Nexus. Route B is admin upload of a ready file only. Route D is a later option. | Section 7.2, ADR 0018, Q342 |
| B2 · source versions | The worker fills only the catalogue. An admin creates a version with an optional `sourceVersionId`. `bim.auto_publish` is dropped. | Sections 7.2, 8.6, 8.11, 9.8a, Q343 |
| B3 · sample data | None anywhere. A module with no real data has no tab. The fixture kit is test-only. The demo check runs against a throwaway database. | Sections 6.1, 13, ADR 0020, Q344 |
| B4 · Autodesk access | One server-to-server application plus a Secure Service Account, `data:read` only, secrets in Key Vault or `.env.demo`, tokens in memory, start-up fails without the service account, never a Model Derivative job, the region header, metadata copied to UAE North. | Section 7.2, ADR 0018, Q345 |
| B5 · BIM questions | Technical items only. The source is named "Autodesk Forma". | Q356, Q357 |
| S8, S9 · ArcGIS token | A written, bounded exception: one cached token per credential, a timeout, a 503. One credential per project, named in `provider_ref`. | Section 7.2, 9.6, ADR 0018, Q346 |
| S10 · headcount | The connector returns the day's distinct total as its own row. The API never adds across groups. | Section 8.8, ADR 0020, Q347 |
| S11 · blink for trips and manpower | They count for the blink only when the source gives its own update time. This closes the architect's decision A-1. | Section 7.1, Q347 |
| S12, S13, N1 · tickets and the hook | An opaque stream ticket hashed in the session, an HMAC model ticket, no Key Vault signing key. The hook uses a shared secret on the private listener in both environments, with a 5 s cache. | Sections 9.7, 11.5, ADR 0019, Q348 |
| S15 · environment switch | The ticket secret check switches on `APP_ENV`, not `NODE_ENV`. | Section 13, Q348 |
| S16 · upload path | The `original` role and its download route are dropped. Drafts expire, incoming blobs are purged, `nosniff` is sent. | Section 8.6, Q349 |
| S21 · demo and frontend | A CLI under `scripts/demo/` for model versions and materials imports. A mock server from the YAML on day one. | P2-33, P2-34 |
| S22 · CCTV | A stretch for the demo, not a promise. | `P2.md` section 4 |
| S23 · materials columns | The column map is a setting. | Section 7.5, ADR 0021 |
| N2, N3 | `blob_3dtiles` is cut. The daily fact tables are plain tables. | Sections 8.6, 8.8, Q349 |
| N9 | Demo scripts in Node. `nexus_demo` is a separate database in the existing local PostgreSQL 16. A Docker Desktop licence is an item to buy. | Section 6.1, 17.3 |

### 18.3 Research questions for the orchestrator, resolved earlier

| From | Question | Resolution |
|---|---|---|
| 01 O-1 | What a blink means | Live data (D-blink). |
| 01 O-2, O-10 | New project page frame; panel replaces the card everywhere | Yes (D-page). Frontend work. |
| 01 O-3 | Which model viewer | The existing SceneView behind one wrapper (ADR 0018). |
| 01 O-4, 03 O-12, 04 D9 | Materials entered in Nexus | Upload only, admin only. No form entry. |
| 01 O-5, 03 O-3 | May Nexus count reported rows | Yes, labelled `counted`. Never man-hours. |
| 01 O-6, 03 O-2, 04 D3, D5 | Plates and worker names | Not stored at all. |
| 01 O-6, 03 O-6, 04 D1 | Who may watch CCTV | Viewers in scope. Playback is designed and switched off. |
| 01 O-7, 03 O-19 | Stream limits | Settings: 4 sessions per user, 10 viewers per camera, 10-minute sessions. |
| 01 O-8 | Camera and SkadAI events in Notifications | Later. `CameraConnector.readEvents` is in the interface so nothing blocks it. |
| 01 O-9, 03 O-20 | Admin placing of cameras | Yes, small: `PATCH` a camera's position, level and zone. |
| 02 Q9 to Q16 | The BIM ADR, tables, keys, token, plans, script, element click, pin height | ADR 0018 as rewritten after the Autodesk research. `project.read` and `admin.projects.manage`. Plans are drawings from Forma. The publish runbook is `bim-conversion.md`. Element click after test T4. Pin height at the level's elevation: a frontend rule. |
| 03 O-1, O-4 | Module tables; sums of days | Module tables. Sums for trips and man-hours, never for headcount. |
| 03 O-15 | Gateway software | MediaMTX is the candidate. The spike decides. |
| 04 D2, D4, D6, D7, D8 | Roles; model delivery; gateway ADR; audit actions; CCTV notice | As D-roles; through the API with a ticket; ADR 0019; section 8.10; kept. |

### 18.4 Where the research files disagreed

| Topic | Choice and reason |
|---|---|
| Camera snapshots (`01` shows them, `04` forbids them) | **No snapshots.** It is one of the safety rules that stay. |
| How a GLB file is uploaded (`02`: signed link; `04`: private storage) | **Through the API in blocks**, into `bim-incoming`. Storage stays private. |
| Where the materials file is parsed (`03`: API; `04`: worker) | **In the API, in a limited thread.** The audit row must be in the same transaction, and the worker cannot write the audit log. |
| Session length (10 or 15 minutes) | **10 minutes.** |
| Trip records, plates, hourly bars (`01` draws them) | **Counts per day only.** |
| Permission keys (`02` and `03` propose new ones) | **No new keys.** |

### 18.5 Decisions made by the architect: proposed, for orchestrator review (Q368)

| # | Decision | Reason |
|---|---|---|
| A-2 | The freshness limit of a feed is `max(display.stale_after_seconds, 2 × its poll interval)`. | ADR 0013 rule 2, made general. |
| A-3 | `core.project_module` is a stored read model written by the worker. | The map must not scan telemetry per request. It stores a time, not a judgement. |
| A-4 | `integration.daily_fact_day` records which days were read. | The only way to tell an empty day from a gap. |
| A-5 | A day of daily facts is replaced with a delete and an insert in one transaction, and only after a complete read. | The rows are restated aggregates. Written into ADR 0020. |
| A-6 | **A floor plan is a PDF shown in a drawing panel.** DWG files and sheets that exist only inside a Revit model are listed in the catalogue and not shown. | A browser cannot draw a DWG. Showing those needs route D, which is not built now. The decision said "PDF/DWG": this narrows it, so please confirm. |
| A-7 | `bim.floor_plan` follows a drawing file in the catalogue and has its own version counter. It is not part of a model version. | Drawings change on their own rhythm in Forma. |
| A-8 | Levels are read from the scene layer by the check job. | Nobody has to type or supply a level list. To be proved in P2-21. |
| A-9 | `media.stream_session` is a table with 90-day real deletion. | Caps and "who is watching now" need state. It names staff. |
| A-10 | `materials.status_label` lets an admin pick a tone for a status word. | Like `telemetry.status_map`. Nexus never guesses what a word means. |
| A-11 | Playback is in the contract and switched off. | It follows a person through a day. |
| A-12 | Each camera has an `enabled` switch, off at first. | A per-camera stop, and an H.265 sub-stream would not play. |
| A-13 | Migrations are numbered in the order the demo needs them: 0026 project module, 0027 open visibility, **0028 spatial, 0029 bim** (as merged with P2-05), then materials, bim source, daily facts and media, each with the next free number when its task merges. | A later number must not wait for a part that is a stretch. |
| A-14 | `APP_ENV` gains the value `demo`: production checks on secrets, local addresses allowed. | The demo serves production builds on a laptop. |
| A-15 | One Nexus project may link several Forma projects. A Forma project links to one Nexus project. | Large sites are sometimes split in the source. |
