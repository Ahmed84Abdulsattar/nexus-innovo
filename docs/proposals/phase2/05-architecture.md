# Phase 2 · 05 · Architecture, database, API and build plan

- **Status:** proposal for review, 2026-12-22. Nothing here is built. Nothing here changes `docs/01` to `docs/14` or `CLAUDE.md` until the ADRs in section 15 are accepted.
- **Author:** lead architect of the phase 2 planning team.
- **Inputs:** `01-benchmark-and-design-brief.md`, `02-3d-bim-autodesk-arcgis.md`, `03-data-sources-skadai-hikvision-biometric-materials.md`, `04-security-and-privacy.md` (this folder), `docs/00` to `docs/14`, ADRs 0001 to 0017, `db/schema.sql`, `packages/connectors/core`.
- **Goes with:** `openapi-phase2.yaml` (this folder), ADR drafts 0018 to 0022 (`docs/adr/`), the task plan `docs/sprints/P2.md`.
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
17. Questions for Ahmed
18. Decisions made

---

## 1. What phase 2 adds

Management asked for a mid-January demo, built as production work. This is each item, the module that serves it, and what it needs.

| # | Asked for | Nexus module | Data comes from | Needs from outside |
|---|---|---|---|---|
| 1 | UAE map with blinking pins | `modules` (new), `portfolio` (built) | Nexus's own database | Nothing |
| 2 | Ghaf Woods project view | `modules` (new) and the built modules | Nexus's own database | Nothing |
| 3 | 3D site layout, zoning, floor plans, model | `bim` (new), `spatial` (tables exist, now filled) | The BIM team's own storage (Autodesk Construction Cloud), read by a bim connector. An admin upload as the second door. | Read access to the BIM team's Autodesk account, approved by its administrator. For the scene layer: an ArcGIS Pro seat and an ArcGIS Online organisation (items to buy). |
| 4 | Live equipment | `equipment` (built) | DATOMS | Nothing |
| 5 | Live energy | `energy` (built) | DATOMS | Nothing |
| 6 | Trips: day, week, month | `trips` (new) | SkadAI, through the worker | SkadAI documents and a key |
| 7 | CCTV | `media` (new) and the media gateway (new deployable) | Hikvision, through the gateway | A private network path from the site recorder to the gateway, and a view-only recorder account |
| 8 | Manpower | `manpower` (new) | The biometric system, through the worker | The vendor name, an account |
| 9 | Long-lead materials | `materials` (new) | The site store's sheet, uploaded by an admin | The store's sheet and an owner |

Phase 2 adds **six API modules, five worker jobs, three connector interfaces, five database schemas and one new deployable** (the media gateway). It adds no new database technology, no queue product and no new language.

---

## 2. The rules that shape the design

These are the existing hard rules, applied to the new sources.

1. **Show data as the source reports it.** Labels (company, trade, vehicle class, gate, camera status, material status, zone type, level name) are stored and shown as received. Missing is "—" with a time, never zero.
2. **Only the worker calls a data source.** The API and the browser never call SkadAI, the biometric system or Hikvision's API. Video is the one new path: the browser gets video from the Nexus media gateway, never from a camera.
3. **Each source's details live in its own package** under `packages/connectors/<source>`.
4. **User count never changes source call volume.** Screens read the Nexus database. For video, the gateway pulls each camera once however many people watch.
5. **Every endpoint has a permission and every project query uses `withProjectScope`.** Out of scope is 404.
6. **Never delete synced rows.** Set `retired_at`. Keep `source_system` and `external_id`.
7. **UTC in the database, Asia/Dubai on screen.** A "day" in a daily fact is a Dubai day.
8. **Two roles for the new parts.** Viewer means any role with `project.read`, inside its project scope. Admin means the admin role. No new permission keys. CCTV uses the existing key `cctv.view`, now granted to the viewer roles (ADR 0022).
9. **Counting is allowed, guessing is not.** Nexus may count rows a source reported and must say so (`valueOrigin: "counted"`). It never makes a ratio, a score, a status or man-hours of its own.
10. **Nexus stores no personal data from the new sources.** No plates, no drivers, no worker ids, no punches, no video, no snapshots.

---

## 3. System context

```mermaid
flowchart LR
  USER["Innovo staff<br/>admin or viewer"]
  BIMTEAM["BIM team<br/>David and Marwan"]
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
  ESRI["Esri ArcGIS<br/>basemaps, scene layer hosting"]
  DATOMS["DATOMS API v4"]
  SKADAI["SkadAI<br/>trip reporting"]
  BIO["Biometric system<br/>attendance"]
  HIK["Hikvision NVR or HikCentral<br/>on the site network"]

  USER -->|"HTTPS"| WEB
  USER -->|"sign in"| ENTRA
  BIMTEAM -.->|"files handed to an admin"| USER
  STORE -.->|"sheet handed to an admin"| USER
  WEB -->|"REST and Entra token"| API
  WEB -->|"video with a ticket"| GATEWAY
  WEB -->|"basemaps"| ESRI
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

- Three kinds of people give Nexus data: sources through the worker, an admin through an upload (models and materials), and nobody else.
- The browser talks to three things only: the API, the media gateway and Esri basemaps.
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
    KV["Key Vault<br/>vendor secrets, ticket signing key"]
  end

  subgraph OUT["Outside Nexus"]
    SRC["DATOMS, SkadAI, biometric system,<br/>Hikvision API"]
    NVR["NVR on the site network"]
    AGOL["ArcGIS Online or Enterprise<br/>scene layers, routes A1 and A2"]
  end

  SPA -->|"REST, Entra JWT"| API
  SPA -->|"HLS over HTTPS, stream ticket"| GW
  SPA -.->|"scene layer with a short-lived token"| AGOL
  API --> PG
  API -->|"write bim-incoming, read bim-served"| BL
  API -->|"sign tickets"| KV
  WK --> PG
  WK -->|"move checked files to bim-served"| BL
  WK -->|"read vendor secrets"| KV
  WK -->|"outbound only"| SRC
  GW -->|"auth hook, private"| API
  GW -->|"NVR credentials"| KV
  GW ==>|"RTSP, private path"| NVR
```

| Container | New or changed | What changes |
|---|---|---|
| `apps/web` | changed by the frontend team | New screens from the design brief. No code from us. |
| `apps/api` | changed | Six new modules. One internal route for the gateway. Larger body limit on two upload routes only. |
| `apps/worker` | changed | Four new jobs. Still one leader. Still the only caller of data sources. |
| `apps/media-gateway` | **new deployable** | A pinned MediaMTX image and its settings. Holds no user data. ADR 0019. |
| PostgreSQL | changed | Five new schemas, one new `core` table. Section 8. |
| Blob Storage | first use | Two private containers. The account exists in `infra/modules/storage.bicep`. |
| Key Vault | changed | New secrets: one per vendor, the NVR accounts, the ticket signing key. |

---

## 5. Components

### 5.1 API

```mermaid
flowchart TB
  subgraph COMMON["apps/api/src/common"]
    GUARD["EntraJwtGuard, RequirePermission,<br/>ProjectScopeGuard, withProjectScope"]
    AUDIT["AuditService<br/>same transaction as the change"]
    TICKET["TicketSigner<br/>new, signs with the Key Vault key"]
    BLOBC["BlobStore<br/>new, managed identity only"]
    FLAGS["FeatureFlags<br/>core.feature_flag"]
  end

  subgraph MODS["apps/api/src/modules, new in phase 2"]
    M1["modules<br/>live flag, modules list, overview"]
    M2["spatial<br/>buildings, levels, zones, floor plans"]
    M3["bim<br/>registry, versions, upload, access, content"]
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
- `spatial` owns `core.building`, `core.level` and `core.zone`. `bim` writes them only through `spatial`'s service when a version is published.
- `materials` imports the parser from `packages/connectors/materials-sheet`. It is the only API module that runs connector code, and that code calls no network.

### 5.2 Worker and connectors

```mermaid
flowchart TB
  subgraph CORE["packages/connectors/core"]
    I1["SourceConnector<br/>unchanged"]
    I2["DailyFactConnector<br/>new"]
    I3["CameraConnector<br/>new"]
    B1["RequestBudget<br/>generic sliding windows, new"]
    E1["sanitizeErrorText<br/>built"]
  end

  subgraph PK["packages/connectors, one package per source"]
    C0["datoms<br/>built"]
    C1["skadai<br/>new, implements DailyFactConnector"]
    C2["biometric-VENDOR<br/>new, implements DailyFactConnector"]
    C3["hikvision<br/>new, implements CameraConnector"]
    C4["materials-sheet<br/>new, template and parser, no network"]
  end

  subgraph JOBS["apps/worker/src/jobs"]
    J0["catalogue-sync, live-poll, asset-state,<br/>events-sync, rollup, maintenance<br/>built"]
    J1["daily-facts-sync<br/>one instance per DailyFactConnector"]
    J2["camera-catalogue"]
    J3["bim-check<br/>checks uploaded files"]
    J4["module-freshness<br/>one SQL statement after each run"]
  end

  C0 --> I1
  C1 --> I2
  C2 --> I2
  C3 --> I3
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
- `bim-check` calls no source. It reads `bim-incoming` and writes `bim-served`.
- `maintenance` (built) also keeps the partitions of the new partitioned tables.

### 5.3 Media gateway

```mermaid
flowchart LR
  subgraph GWC["apps/media-gateway, one container"]
    MTX["MediaMTX<br/>RTSP in, HLS out, no transcoding"]
    AGENT["Path agent<br/>small script, keeps the camera paths in step"]
  end
  API["Nexus API<br/>internal routes"]
  KV["Key Vault<br/>NVR accounts"]
  NVR["NVR or HikCentral streaming"]
  BR["Browser"]

  BR -->|"playlist and segments, ticket in the header"| MTX
  MTX -->|"POST /internal/media/authorize"| API
  AGENT -->|"GET /internal/media/paths"| API
  AGENT -->|"read at start"| KV
  AGENT -->|"local control API only"| MTX
  MTX ==>|"RTSP, sub-stream H.264, on demand"| NVR
```

- The gateway has **no database access** and no vendor secret except the NVR accounts.
- Its control API listens on localhost only.
- It answers only to a valid ticket. It lists nothing.
- The exact MediaMTX mechanism for "one ticket opens a 10-minute session" is checked in the spike (task P2-16, section 14).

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

  subgraph SITE["Ghaf Woods site network"]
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
| Two Blob containers (`bim-incoming`, `bim-served`) and role assignments for the API and worker identities | Models, plans, zones | Before the first upload in the cloud. Local development uses Azurite. |
| A Key Vault key for ticket signing (the API may sign, nobody may export) | Model tickets and stream tickets | Before the first cloud deploy of `bim` or `media` |
| A third Container App for the gateway, with HTTPS ingress | CCTV | When CCTV is switched on |
| The private path to the site (the hexagon above) | CCTV, and manpower if the biometric server is on site | When CCTV is switched on |
| One Key Vault secret per vendor per environment | Each connector | When each key arrives |
| A malware scanner on the storage account | Uploaded files | Before uploads are open to more admins than the team |

Nothing in the first build group (`docs/sprints/P2.md`, group 1) needs any of these in the cloud. It all runs locally and in CI.

### 6.1 The laptop demo environment

Azure will most likely not be set up by 15 January (Ahmed, 2026-12-22). So the demo runs on one laptop. Azure stays the production target, and the code is the same: only the things around it are swapped.

```mermaid
flowchart LR
  subgraph LAP["Demo laptop, one start command"]
    WEB["Web app"]
    API["API"]
    WRK["Worker"]
    GW["Media gateway in a container"]
    PG[("PostgreSQL, database nexus_demo")]
    BLOB[("Azurite, local blob storage")]
    KEY["Local ticket signing key from env"]
  end
  DATOMS["DATOMS"]
  AGOL["ArcGIS Online scene layer"]
  NVR["Site recorder"]
  WEB --> API
  API --> PG
  API --> BLOB
  API --> KEY
  WRK --> PG
  WRK --> BLOB
  GW -->|"asks to authorize"| API
  WRK -->|"only with DATOMS_LIVE=true"| DATOMS
  WEB -.->|"if route A1 is used"| AGOL
  GW -.->|"only if the laptop can reach it"| NVR
```

| In Azure | On the demo laptop |
|---|---|
| Azure Database for PostgreSQL | Local PostgreSQL 16, a database of its own named `nexus_demo`. Never `nexus` or `nexus_preview`. |
| Blob Storage | Azurite, with the same two containers |
| Key Vault signing key | A signing key from the environment, behind the same `TicketSigner` interface |
| Container App for the gateway | The same pinned image in a local container, next to the API |
| Entra sign-in | The same Entra sign-in (it needs the internet), as local development does today |
| The private path to the site | The laptop itself must reach the recorder: on the site or office network, or through a VPN client. If it cannot, the CCTV flag stays off. |

- **DATOMS live is a documented switch.** The start command runs the worker on fixtures. `DATOMS_LIVE=true` is set only by hand, and only with Ahmed's go each time.
- **One command starts it and one stops it.** A runbook says how, and how to load the model, the materials sheet and the cameras.
- **Nothing is faked.** A module with no source shows no tab. Sample data for trips and manpower is shown only if Ahmed says so, and then with a "Sample data" label (section 17, Q-8).

The task is P2-24 in `docs/sprints/P2.md`.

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
| `trips` | live | yes | the source's own update time, else the time of the last complete read that returned this project |
| `manpower` | live | yes | the same rule as trips |
| `cctv` | catalogue | no | the time of the last complete camera list walk |
| `materials` | static | no | the time of the last applied import |
| `site_layout` | static | no | the time the current model version was published |

A catalogue or a static module never makes a pin blink. A camera list or an uploaded sheet is not "live data from the site". *(Proposed, for orchestrator review: decision A-1 in section 18.)*

**A module is in the list when** its row exists, is not retired, its feature flag is on, and the caller holds its permission. A module that is not connected has no row, so it has no tab and no box. There is no placeholder.

**The module keys are a short technical list owned by Nexus**, like `core.asset.kind`. The display name and the source name come from the API. The tab order is the order of the list the API returns.

### 7.2 `spatial` and `bim`: site layout, zones, floor plans and the model

> **Status of this section: Proposed, pending the Autodesk API research.** Ahmed, 2026-12-22: Nexus cannot ask the BIM team to rename or prepare files. Nexus must read the models where the team keeps them, most likely Autodesk Construction Cloud (Autodesk Docs, now under the Autodesk Forma name), through the Autodesk Platform Services (APS) APIs. A separate researcher is checking access, cost and regions. The parts marked "pending" below change when that arrives. The registry, versions, element links, zones and floor plans do not.

**Two steps, kept apart.**

| Step | Question | Answer in this design |
|---|---|---|
| 1. Source | Where do models and their new versions come from? | A **bim connector** in the worker reads the BIM team's own storage. An admin upload stays as the second door. |
| 2. Delivery | How does a version reach the SceneView? | A delivery kind per version: an ArcGIS scene layer, or files we convert and host. |

The model registry sits between the two. Neither step knows about the other.

```mermaid
flowchart LR
  ACC["Autodesk Construction Cloud, the BIM team's folders"]
  UP["Admin upload"]
  subgraph NEXUS["Nexus"]
    CONN["bim connector in the worker"]
    CAT[("Source catalogue: hubs, projects, folders, files, versions")]
    REG[("Model registry: model, version, levels, zones, plans, element links")]
    DEL["Delivery of a version"]
  end
  A1["ArcGIS scene layer"]
  OWN["Our own converted files in Blob"]
  SV["SceneView in the browser"]
  ACC -->|"poll, or a webhook"| CONN
  CONN --> CAT
  CAT -->|"an admin tracks a file as a model"| REG
  UP --> REG
  REG --> DEL
  DEL --> A1
  DEL --> OWN
  A1 --> SV
  OWN --> SV
```

**The bim connector (step 1).**

- A third connector interface, `ModelSourceConnector`, beside the others (section 11.1): `listHubs`, `listProjects`, `listFolderTree`, `listItems`, `listVersions`, `readVersionMeta`, `health`. All Autodesk knowledge lives in `packages/connectors/autodesk-aps`. Only the worker calls it (hard rule 2).
- A worker job, `bim-source-sync`, walks hubs, projects, folders, model files and their versions, and stores them in a **source catalogue** (section 8.6a). It runs on a timer (`bim.source_poll_minutes`, 15). Folders and files are stored as they are named. Nexus needs no naming rule and no special folder.
- **New versions.** The timer finds them. A webhook from Autodesk can make it faster: it needs a public HTTPS address, so it comes with the Azure stage and never on the demo laptop. The webhook only wakes the sync job. It carries no data we trust.
- **An admin links and tracks.** An admin links a Nexus project to a source project (and, if wanted, to one folder under it). Nexus then lists the model files it found. The admin marks a file as "tracked", which makes a model in the registry. Nothing is shown to viewers until then, as with cameras.
- **A new version of a tracked file** becomes a `draft` version in the registry, marked `origin = source` and linked to the source version. It then goes through the same steps as an uploaded one: delivery attached, check, publish. An admin publishes. Nexus does not publish a new design by itself (setting `bim.auto_publish`, off).
- **What the connector reads about a version:** its id, number, time, size, file type and the Revit version. Not the name of the person who saved it.
- **Never deleted.** A file or folder that is gone from the source is retired in the catalogue (hard rule 8). Its model keeps its published version until an admin retires it.
- **Read-only.** Nexus never writes to the BIM team's storage.

**From a source version to the SceneView (step 2). Pending the research.**

| Way | How | Open point |
|---|---|---|
| Scene layer (routes A1, A2 below) | ArcGIS Pro can open a Revit file straight from Autodesk Construction Cloud through its BIM cloud connection. A person publishes the building scene layer and the admin attaches it to the draft version. | A person is still in the loop for each new version. Can it be scripted on a schedule? |
| Our own conversion (route B below) | The worker asks the Autodesk Model Derivative service for a derived format, converts it to GLB or 3D Tiles, and stores the result in `bim-served`. | Which formats Model Derivative gives for Revit, its cost per job, and the quality of the result. |
| Levels and rooms as data | The AEC Data Model API can list levels and rooms of a Revit model. That would fill `core.level` and `core.zone` with no file from anyone. | Whether it is available for Innovo's hub and region, and whether room outlines come with it. |
| Floor plans | From the model's own 2D views or sheets, through Model Derivative. | Whether a vector plan with real coordinates can be got this way. If not, plans come from the scene layer's floorplan dataset or from an upload. |

**What needs Autodesk's side.** An APS application, and an Autodesk account administrator at Innovo who adds it to the account as a custom integration with read access. Where the data sits is where Innovo's Autodesk hub already sits. Nexus copies metadata, and derived files only for the versions it shows.

**The file checklist in `02` section 4 is now "nice to have".** If the BIM team happens to give GeoJSON plans or zones, the upload door takes them. Nothing depends on it.

**One registry, three ways to deliver the 3D part (ADR 0018).** Two things were settled by Ahmed on 2026-12-22. Licences are not a limit. And data should sit in Azure UAE North where it can, in a nearby region where it cannot, and outside when there is no choice. So the routes are compared on technical merit.

| | A1 · scene layer in ArcGIS Online | A2 · scene layer in ArcGIS Enterprise on Azure UAE North | B · files we host in Azure Blob |
|---|---|---|---|
| What the browser loads | A building scene layer (I3S), made from Revit with ArcGIS Pro | The same building scene layer | GLB files, or a 3D Tiles set |
| Quality | Best. Levels, disciplines, categories, an exterior shell, per-element attributes, picking. | The same as A1 | Medium. Meshes only. One file per level gives the level picker. No element picking. |
| Speed on phones | Good. Streams by level of detail. | The same as A1 | Weak for a large building. GLB downloads whole. 3D Tiles streams but has no elements. |
| Where the model data sits | Esri's cloud, **outside the UAE**. The region is the one chosen when the organisation is created. Which regions Esri offers today is not verified: pick the nearest one offered. | Azure UAE North | Azure UAE North |
| What we must run | Nothing | At least three server roles (portal, hosting server, data store) with patching, backup and licence renewal | Nothing new |
| Who converts | A person with ArcGIS Pro | A person with ArcGIS Pro | The BIM team exports GLB |
| Access for a viewer | A short-lived ArcGIS token from the Nexus API | The same | A 10-minute model ticket from the Nexus API |
| Ready for mid-January | Yes, once the seat and the organisation are bought | No. Standing up Enterprise safely is weeks, not days. | Yes. Needs nothing from anyone. |
| Known limits | 100 items per OAuth credential. One app token opens every item on its credential. | The same token limit. Server work for a small team. | No picking, weak on big models |

**Recommendation: route A1, for production and for the mid-January demo.**

- **Why A1.** A building scene layer is the technically best way to show a Revit model in the map we already have: levels, picking, streaming on phones, and no viewer of our own. ArcGIS Online hosts it with nothing for us to run. Residency is not a blocker (Ahmed, 2026-12-22): the model sits in Esri's cloud, in the nearest region Esri offers. Models are confidential business data, not personal data.
- **Why not A2 now.** It gives the same picture in-country, but it means running a server product with a team of two. Keep it as the documented move if a client contract ever demands in-country hosting, or before the 100th model. The same scene layer package publishes to either, so moving from A1 to A2 is a republish, not a rebuild.
- **Route B is still built, and built first.** It needs nothing from anyone, so it proves the registry, upload, zones, floor plans and access end to end in the first days. It stays in production for small site objects and whole-site meshes. It is also the demo's safety net: if the ArcGIS Pro seat, the ArcGIS Online organisation or access to the model is not in hand by **Monday 4 January**, the demo shows the GLB model through route B. Zones and floor plans are the same in both cases.

**The switch.** A version records its `delivery`: `arcgis_scene_layer` (A1 and A2; the host is in `provider_ref` and in the setting `bim.arcgis_host`), `blob_glb` or `blob_3dtiles` (B), or `none`. The setting `bim.delivery_allowed` lists what admins may use. A scene layer version can be published once the ArcGIS OAuth secret is in Key Vault. No code changes between routes.

Everything else is the same for all three: the model registry, versions, the level list, zones, floor plans, element links, the upload, the checks, the publish step, the access check and the audit. A version records which delivery it uses. One project can have a version of each kind over time.

**What a version holds.** A version is one upload set: a manifest (the level list, the georeference, the file list), 3D files (route B) or an ArcGIS reference (routes A1 and A2), one floor plan per level as GeoJSON, and a zones file as GeoJSON. Any part may be missing. A site model can hold only zones. A building model can hold only levels and plans.

**Models are of two kinds.** `building` (one building, its levels, plans and rooms) and `site` (site zones such as laydown areas and gates, and an optional whole-site 3D file).

**Publishing fills the spatial tables.** When an admin publishes a version, one transaction upserts `core.building`, `core.level` and `core.zone` by `external_id`, retires what is gone, points the model at the new version and writes the audit row. Rows from a model carry `source_system = 'bim'`.

**Floor plans are vector files stored by us.** One GeoJSON file per level, in WGS 84. They are served by the API with the version in the address, so the browser can cache them for good.

**Zones are GeoJSON polygons in `core.zone.boundary`.** `kind` holds the zone type as the file gives it (a DWG layer name, a room category). Nexus colours by type only, never by a status.

**Who converts the files.** For a scene layer, a person with ArcGIS Pro runs the conversion script of `02` section 6 and publishes the layer, reading the Revit file from the BIM team's storage. For route B, the worker converts (pending the research), or an admin uploads GLB files. In both cases the plans and zones arrive as GeoJSON (the checklist in `02` section 4, with the extra list in section 12.7 below). Nexus itself does not convert Revit or IFC in phase 2. The worker only **checks** files: size, type, hash, a bounded parse.

### 7.3 `trips`: vehicle movement

- A `skadai` connector implements `DailyFactConnector`. The worker's `daily-facts-sync` job reads today every 60 minutes, closes yesterday at 00:30 Dubai time, and reads the last 3 days again to catch corrections.
- Nexus stores **counts per project, Dubai day, vehicle class, direction and gate** in `trips.daily_count`. Labels are text as reported. A dimension the source does not have is the empty string.
- **No plates, no drivers, no single trips, no snapshots.** If the source only gives single trips, the connector counts them in memory and stores the counts with `value_origin = 'counted'`.
- Week and month are sums of days, done in SQL by the API. If SkadAI says a weekly figure can differ from the sum of its days, that figure becomes its own `metric` and is stored as reported.
- The Day report shows the day's totals and splits. **Bars per hour are not in step 1**, because the stored fact is a day. They come only if SkadAI reports hourly figures.

### 7.4 `manpower`: headcount

- One connector package per vendor implements `DailyFactConnector`. The same `daily-facts-sync` job runs it every 15 minutes and closes yesterday at 02:00 Dubai time.
- Nexus stores **headcount per project, Dubai day, company and trade** in `manpower.daily_count`, and `man_hours` only when the source's own report gives it.
- Best case, the source has a daily summary and Nexus stores it as reported. Otherwise the connector reads punches, counts different people per company and trade **in memory**, and drops every id before it returns. The worker job receives counts only. A day is replaced whole on each run, so no person id is needed to avoid double counting.
- **Never stored, logged or put in a fixture:** names, worker ids, punches, photos, templates.
- A week or month answer gives man-hours as a sum and headcount as the daily values. A sum of daily headcounts is not a headcount, so the API never makes one.

### 7.5 `materials`: long-lead tracking

- **Step 1 is an admin upload** of the site store's sheet in a fixed template (`.xlsx` or `.csv`). It is the first write feature in Nexus (ADR 0021).
- The whole file is checked before anything is written. One bad row rejects the file with a list of rows and reasons.
- One import replaces the picture for that project: rows are inserted or updated by serial number, and rows missing from the file get `retired_at`.
- The change, the import record, the history rows and the audit row are written in **one transaction**.
- **The status is the text in the sheet.** Nexus never compares dates to make "delayed".
- The same file uploaded twice changes nothing (the file hash is the idempotency key).
- Later steps, not designed in detail here: the worker reads the same sheet from SharePoint (this needs Microsoft Graph, which ADR 0008 removed, so it needs its own ADR), then an ERP connector.

### 7.6 `media`: CCTV

- Designed in full and built behind the feature flag `project.cctv`. The flag is for one technical dependency only: **a private network path from the site recorder to the gateway** (ADR 0019). With that path, CCTV can be real by mid-January. Legal is not a blocker (Ahmed, 2026-12-22).
- The worker's `camera-catalogue` job reads the camera list hourly through `CameraConnector` and stores it in `media.camera` with the status as reported.
- Every camera starts **not enabled**. An admin enables a camera once its sub-stream is set to H.264 and it is one that should be shown. This is the per-camera switch.
- The browser asks the API for a **stream ticket** for one camera. The API checks `cctv.view`, the project scope, the camera's `enabled` flag and the session caps, writes the audit row, then signs the ticket. If the audit row cannot be written, no ticket is returned.
- A ticket must be used within **60 seconds**. It opens a session of at most **10 minutes**. The player asks for a new ticket before the end, and the same checks run again.
- The gateway pulls the camera's **H.264 sub-stream** over RTSP on demand and serves **HLS over HTTPS**. It does not transcode and stores nothing.
- **MediaMTX is the candidate because it fits, not because it is free.** The spike (P2-16) also scores two licensed servers, Wowza Streaming Engine and Ant Media Server Enterprise, on the same checklist. Pick a licensed one if it is clearly better at ticket checks, session control or WebRTC. HLS first is a hosting fact (Container Apps ingress has no UDP), not a cost choice.
- **HikCentral Professional with its OpenAPI is the preferred camera source** (one API for all sites, signed requests). It is listed as an item to buy in section 17.4 if the site has recorders only.
- **Nexus never shows fake video.** No recorded clip is shown as live. No snapshot is stored, so a tile shows the camera name, its status and a Play button, not a picture.
- **Viewers may watch.** Migration 0031 grants the existing key `cctv.view` to the viewer roles, inside their project scope (Ahmed, 2026-12-22; ADR 0022). Every stream ticket is audited.
- **Safety rules that stay whatever the legal position:** video only through our gateway with signed tickets and audit, no recording copy in Nexus, the recorder never reachable from the internet, synthetic fixtures only.

---

## 8. Database design

This follows `docs/06` and the header of `db/schema.sql`: snake_case, singular table names, uuid keys, `timestamptz` in UTC, `source_system` plus `external_id` on synced rows, `retired_at` and never a delete of a synced business row, labels as the source reports them.

`db/migrations/0001_init.sql` is frozen. Every table below is a new migration plus the `db/schema.sql` update, and `pnpm db:check` must pass. No migration file is written by this plan.

### 8.1 New schemas and owners

| Schema | Tables | Owned by module | Written by |
|---|---|---|---|
| `core` (existing) | `project_module` (new) | modules | worker and API |
| `core` (existing) | `building`, `level`, `zone` (exist, now filled) | spatial | API, at publish |
| `bim` | `model`, `model_version`, `file`, `floor_plan`, `element_link` | bim | API; the worker only updates check results |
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
  BIM_MODEL_VERSION ||--o{ BIM_FLOOR_PLAN : "has"
  LEVEL ||--o{ BIM_FLOOR_PLAN : "drawn by"
  BIM_FILE ||--o| BIM_FLOOR_PLAN : "is the file of"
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
    jsonb boundary "GeoJSON polygon"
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
    uuid current_version_id FK "nullable"
  }
  BIM_MODEL_VERSION {
    uuid id PK
    uuid model_id FK
    int version_no
    text status
    text delivery
  }
  BIM_FILE {
    uuid id PK
    uuid model_version_id FK
    text role
    text relative_path
    text sha256
  }
  BIM_FLOOR_PLAN {
    uuid model_version_id PK
    uuid level_id PK
    uuid file_id FK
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
    timestamptz expires_at
  }
```

### 8.3 Migrations, in order

| Migration | Holds | Needed by |
|---|---|---|
| `0026_project_module` | `core.project_module`. Feature flags `project.trips` and `project.cctv`. The description of `project.bim` changes to "Site layout: model, floor plans, zones (phase 2)". A backfill of the `equipment` and `energy` rows from the stored packets. | Blink, modules list |
| `0027_spatial_phase2` | Source system `bim`. `core.zone`: the unique rule moves from `(project_id, name)` to `(project_id, level_id, name)` among rows that are not retired, and it gains `updated_at`. `integration.link_todo.entity_type` also accepts `camera` and `material_status`. | Zones, levels |
| `0028_bim` | Schema `bim` and its five tables. Settings `bim.*`. | Model registry |
| `0029_materials` | Schema `materials` and its four tables. Source system `materials_sheet`. Settings `materials.*`. | Materials upload |
| `0030_daily_facts` | Schemas `trips` and `manpower`, each with `daily_count` (monthly partitions). `integration.daily_fact_day`. Source system `skadai`, not enabled. Settings `trips.*` and `manpower.*`. | Trips, manpower |
| `0031_media` | Schema `media` with `camera` and `stream_session` (monthly partitions). Source system `hikvision`, not enabled. Settings `cctv.*` and `retention.stream_session_days`. **Grants `cctv.view` to `leadership`, `project_manager`, `site_user` and `viewer`** (Ahmed, 2026-12-22; ADR 0022). | CCTV |
| `0032_bim_source` | *Proposed, pending the Autodesk API research.* Source system `autodesk_acc`, not enabled. Tables `bim.source_project`, `bim.source_item`, `bim.source_version`. `bim.model_version` gains `origin` and `source_version_id`. Settings `bim.source_*` and `bim.auto_publish`. The number is the next free one when it is written. | The bim connector |

Each migration also adds its exact grants to `db/roles.sql` (section 8.11). The source system row of a biometric vendor is added by the migration that comes with that vendor's connector, because the vendor is not known yet.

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
| `retired_at` | timestamptz | Set when the source link is removed. Never deleted. |
| `updated_at` | timestamptz NOT NULL DEFAULT now() | |

- **Key:** PRIMARY KEY (`project_id`, `module_key`, `source_system`).
- **Indexes:** the key is enough. The table has at most 500 projects × 7 modules.
- **Partitioning:** none. **Retention:** kept.
- **Write rule:** `last_data_at = GREATEST(old, new)`. One set-based `INSERT … ON CONFLICT` per run, never one statement per project.

### 8.5 Spatial tables (exist; changes only)

| Table | Change | Why |
|---|---|---|
| `core.zone` | Drop `UNIQUE (project_id, name)`. Add a unique index on (`project_id`, `level_id`, `name`) with `NULLS NOT DISTINCT`, `WHERE retired_at IS NULL`. Add `updated_at`. | Two levels can each have a "Room 101". A retired zone must not block its name. |
| `core.building`, `core.level` | None. | `bim_ref`, `source_system`, `external_id`, `elevation_m` and `sort_order` already exist. |

How rows from a model are keyed (`source_system = 'bim'`):

| Row | `external_id` | `bim_ref` |
|---|---|---|
| `core.building` | `<model id>` | `{"modelId"}` |
| `core.level` | `<model id>:<level name>` | `{"levelName", "arcgisLevelValue"}` (the second only for a scene layer) |
| `core.zone` | `<model id>:<zone key from the file>` | `{"fileKind", "layer"}` |

A zone boundary is one GeoJSON Polygon or MultiPolygon in WGS 84, at most 2,000 points. The API checks this at publish.

### 8.6 `bim` schema

**`bim.model`**: one row per model shown in Nexus. Stable over time.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL → `core.project` | |
| `building_id` | uuid → `core.building` | Null for a `site` model. Set at the first publish of a `building` model. |
| `kind` | text NOT NULL | CHECK in (`building`, `site`). |
| `name` | text NOT NULL | Given by the admin. |
| `current_version_id` | uuid → `bim.model_version` | Null until the first publish. |
| `retired_at` | timestamptz | |
| `created_by` | uuid NOT NULL → `access.app_user` | |
| `created_at`, `updated_at` | timestamptz NOT NULL | |

- **Keys:** UNIQUE (`id`, `project_id`). Unique index on (`project_id`, `name`) `WHERE retired_at IS NULL`.
- **Indexes:** (`project_id`) `WHERE retired_at IS NULL`.

**`bim.model_version`**: one row per upload set.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `model_id`, `project_id` | uuid NOT NULL | FK (`model_id`, `project_id`) → `bim.model` (`id`, `project_id`). The project is copied so every query can use `withProjectScope` without a join. |
| `version_no` | int NOT NULL | 1, 2, 3 … per model. |
| `status` | text NOT NULL | CHECK in (`draft`, `submitted`, `checking`, `ready`, `failed`, `published`, `superseded`, `retired`). Section 10.1. |
| `delivery` | text NOT NULL | CHECK in (`blob_glb`, `blob_3dtiles`, `arcgis_scene_layer`, `none`). `none` means no 3D part (plans and zones only). |
| `provider_ref` | jsonb | Scene layer versions only (routes A1 and A2): `{"host", "itemId", "serviceUrl"}`. Never a token or a secret. |
| `georeference` | jsonb | `{"anchor": {"latitude", "longitude", "heightM"}, "headingDeg", "scale", "statedCrsEpsg", "statedVerticalDatum"}`. Null means not georeferenced. |
| `manifest` | jsonb NOT NULL | The level list, the zone and plan file references, as submitted. At most 1 MB. |
| `check_report` | jsonb | Written by the worker: per file result, counts, warnings. |
| `check_claimed_at`, `check_attempts` | timestamptz, int NOT NULL DEFAULT 0 | The job queue fields (section 11.3). |
| `note` | text | Free text from the admin, at most 500 characters. |
| `created_by`, `created_at` | uuid, timestamptz NOT NULL | |
| `submitted_at`, `checked_at` | timestamptz | |
| `published_by`, `published_at` | uuid, timestamptz | |
| `retired_by`, `retired_at` | uuid, timestamptz | |

- **Keys:** UNIQUE (`model_id`, `version_no`). Unique index on (`model_id`) `WHERE status = 'published'` (one live version per model).
- **Indexes:** (`status`, `submitted_at`) `WHERE status IN ('submitted', 'checking')` for the check job. (`project_id`, `model_id`, `version_no DESC`).

**`bim.file`**: every stored file, with its hash.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `model_version_id`, `project_id` | uuid NOT NULL | |
| `role` | text NOT NULL | CHECK in (`model_3d`, `floor_plan`, `zones`, `original`). `original` is a source file kept for admins (RVT, IFC, DWG). It is never served to viewers. |
| `relative_path` | text NOT NULL | The path inside the version, for example `levels/L02.glb`. Letters, digits, `-`, `_`, `.` and `/` only. No `..`. |
| `level_ref` | text | The level name in the manifest that this file belongs to. Null for a shell or a zones file. |
| `content_type` | text NOT NULL | From an allow-list per role. |
| `size_bytes` | bigint NOT NULL | Declared at creation, checked at completion. |
| `sha256` | text NOT NULL | Declared by the admin's browser, checked by the API and again by the worker. |
| `state` | text NOT NULL DEFAULT `pending` | CHECK in (`pending`, `uploaded`, `clean`, `rejected`). |
| `reject_reason` | text | A fixed code, never file content. |
| `blob_container`, `blob_path` | text | Set by the server. `projects/<project id>/models/<model id>/v<version no>/<relative_path>`. |
| `uploaded_at`, `created_at` | timestamptz | |

- **Keys:** UNIQUE (`model_version_id`, `relative_path`).

**`bim.floor_plan`**: the plan of one level in one version. Written at publish.

| Column | Type | Notes |
|---|---|---|
| `model_version_id`, `level_id` | uuid NOT NULL | PRIMARY KEY (`model_version_id`, `level_id`). |
| `project_id` | uuid NOT NULL | |
| `file_id` | uuid NOT NULL → `bim.file` | |
| `format` | text NOT NULL | CHECK in (`geojson`). |
| `bbox` | jsonb | `[west, south, east, north]`, worked out by the check job. |
| `feature_count` | int | |

- **Indexes:** (`level_id`). The current plan of a level is the row whose version is the model's `current_version_id`.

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
- The table and its read endpoint are built with the registry. The admin screen that makes links waits for test T4 of `02` (are element ids stable between exports).

**Settings (deploy-only):** `bim.delivery_allowed` = `["arcgis_scene_layer","blob_glb","blob_3dtiles"]`, `bim.max_file_bytes` = 524288000, `bim.max_version_bytes` = 2147483648, `bim.max_files_per_version` = 5000, `bim.upload_block_bytes` = 8388608, `bim.model_ticket_seconds` = 600, `bim.arcgis_host` = `"online"` (`"enterprise"` if route A2 is ever chosen).

**Partitioning:** none. **Retention:** every version is kept while the project is live. A retired version keeps its rows and its blobs. Return or deletion at project hand-over is a contract question for Ahmed (section 17.5).

### 8.6a `bim` source catalogue (migration `0032_bim_source`)

*Proposed, pending the Autodesk API research. Column names follow what the Data Management API is known to return. They are checked against a real hub before the migration is written.*

The catalogue is a copy of what the source lists. The registry (8.6) is what Nexus shows. They are linked by two nullable columns, so either can exist without the other.

**`bim.source_project`**: one row per project in the source (for Autodesk: one hub and one project).

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `source_system` | text FK `core.source_system` | `autodesk_acc` |
| `external_id` | text | The source's project id |
| `hub_external_id` | text | The source's hub (account) id |
| `hub_name`, `name` | text | As reported |
| `region` | text null | As reported by the source |
| `project_id` | uuid null FK `core.project` | Set by an admin. Null = seen, not linked. |
| `root_folder_external_id` | text null | Set by an admin to limit the walk to one folder |
| `first_seen_at`, `last_seen_at`, `retired_at` | timestamptz | |

Unique: (`source_system`, `external_id`). Index: (`project_id`) where not null.

**`bim.source_item`**: one row per folder or model file.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `source_project_id` | uuid FK | |
| `external_id` | text | The source's lineage id of the folder or file |
| `parent_id` | uuid null FK `bim.source_item` | The folder above |
| `kind` | text | `folder` or `file` |
| `name` | text | As named by the BIM team |
| `path` | text | Folder path as text, for display and search |
| `file_type` | text null | The extension as reported (`rvt`, `ifc`, `nwd`, `dwg`) |
| `latest_version_no` | integer null | |
| `tracked` | boolean default false | Set by an admin |
| `model_id` | uuid null FK `bim.model` | The registry model made when it was tracked |
| `first_seen_at`, `last_seen_at`, `retired_at` | timestamptz | |

Unique: (`source_project_id`, `external_id`). Indexes: (`source_project_id`, `parent_id`), (`model_id`) where not null.

**`bim.source_version`**: one row per version of a file.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `source_item_id` | uuid FK | |
| `external_id` | text | The source's version id |
| `version_no` | integer | |
| `source_created_at` | timestamptz | When the BIM team saved it |
| `size_bytes` | bigint null | |
| `authoring_version` | text null | For example the Revit release, as reported |
| `model_version_id` | uuid null FK `bim.model_version` | The draft made from it, for a tracked file |
| `first_seen_at` | timestamptz | |

Unique: (`source_item_id`, `external_id`). No person name or email is stored.

**Changes to the registry tables:** `bim.model_version` gains `origin` (`upload` or `source`, default `upload`) and `source_version_id` (uuid null FK). `integration.link_todo` gains the entity type `bim_source_project`.

**Settings:** `bim.source_poll_minutes` 15, `bim.source_file_types` `["rvt","ifc"]`, `bim.source_max_depth` 12, `bim.auto_publish` false.

**Partitioning:** none. **Retention:** kept while the source project is linked; rows are retired, never deleted. **Roles:** the worker reads and writes the catalogue. The API reads it and writes only the admin columns (`project_id`, `root_folder_external_id`, `tracked`, `model_id`).

**Size:** 500 projects × about 2,000 folders and files × a few versions is a few million small rows at the design target. The walk is limited by file type, depth and folder.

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
- No price column, no person column. The template has none and the parser refuses unknown columns.

**`materials.import`**: one row per upload, applied or not.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `project_id` | uuid NOT NULL | |
| `source_system` | text NOT NULL | |
| `file_name` | text NOT NULL | Shown to admins. At most 200 characters. |
| `file_sha256` | text NOT NULL | The idempotency key. |
| `file_bytes` | int NOT NULL | |
| `template_version` | text NOT NULL | |
| `status` | text NOT NULL | CHECK in (`applied`, `unchanged`, `rejected`, `refused`). |
| `counts` | jsonb NOT NULL | `{"created", "changed", "retired", "restored", "unchanged", "rows"}`. |
| `errors` | jsonb | For `rejected`: at most 200 `{"row", "column", "code"}`. Codes, never cell text. |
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

**Settings (deploy-only):** `materials.max_file_bytes` = 5242880, `materials.max_rows` = 20000, `materials.max_cell_chars` = 1000, `materials.retire_confirm_fraction` = 0.3.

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
- **Partitioning:** `PARTITION BY RANGE (day)`, monthly. **Retention:** kept, like `rollup_1d`. At most about 11 million rows a year at 500 sites.
- **Indexes:** the key serves "one project, a range of days".

**`manpower.daily_count`**

| Column | Type | Notes |
|---|---|---|
| `project_id`, `source_system`, `day` | as above | |
| `company`, `trade` | text NOT NULL DEFAULT `''` | As reported. |
| `headcount` | int NOT NULL | Different people that day in this company and trade. |
| `man_hours` | numeric(12,2) | Only from the source's own report. Null otherwise. |
| `value_origin`, `is_final`, `source_updated_at`, `received_at`, `updated_at` | as above | |

- **Key:** PRIMARY KEY (`project_id`, `source_system`, `day`, `company`, `trade`).
- **Partitioning:** monthly by `day`. **Retention:** kept.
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

**How a day is written.** In one transaction the worker deletes the rows of that project, source and day, inserts the new rows and upserts the `daily_fact_day` row. These are aggregates that the source restates, not synced business rows, so rule 8 does not apply to them (ADR 0020 records this).

**Settings:** `trips.poll_interval_minutes` = 60, `trips.close_time_local` = `"00:30"`, `trips.reread_days` = 3, `manpower.poll_interval_minutes` = 15, `manpower.close_time_local` = `"02:00"`, `manpower.reread_days` = 3, and one field map per biometric source, for example `manpower.field_map.<source>` = `{"company": "department", "trade": "position"}`.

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
| `id` | uuid | The ticket id. |
| `issued_at` | timestamptz NOT NULL | PRIMARY KEY (`id`, `issued_at`). |
| `camera_id`, `project_id`, `user_id` | uuid NOT NULL | |
| `mode` | text NOT NULL | CHECK in (`live`, `playback`). |
| `quality` | text NOT NULL | CHECK in (`sub`, `main`). |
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

**Settings:** `cctv.ticket_seconds` = 60, `cctv.session_seconds` = 600, `cctv.max_sessions_per_user` = 4, `cctv.max_viewers_per_camera` = 10, `cctv.tickets_per_user_per_minute` = 20, `cctv.catalogue_interval_minutes` = 60, `cctv.retire_after_misses` = 2, `cctv.playback_enabled` = false, `cctv.playback_max_minutes` = 60. All deploy-only.

Camera status colours reuse `telemetry.status_map`, which is already keyed by source system. An unmapped label is `unknown` and gets a linking to-do item, as today.

### 8.10 Existing tables reused without change

| Table | Use |
|---|---|
| `core.source_system` | One row per new source. |
| `core.project_source`, `core.source_site` | Each source knows Ghaf Woods by its own id (ADR 0012). |
| `integration.sync_run`, `integration.cursor`, `integration.api_call` | Every run, read mark and outbound call of the new jobs. `sync_run.details` holds counts only, never a name, a plate or an id of a person. |
| `integration.link_todo` | An unknown site, camera, status label or material status word. |
| `events.event` | Camera events later, as reported. Not in this build. |
| `audit.log` | New actions: `bim.source_linked`, `bim.source_item_tracked`, `bim.model_created`, `bim.version_submitted`, `bim.version_published`, `bim.version_retired`, `bim.original_downloaded`, `bim.element_links_changed`, `materials.imported`, `materials.import_rejected`, `materials.status_labels_changed`, `cctv.stream_started`, `cctv.camera_changed`. |
| `core.feature_flag` | `project.bim`, `project.materials`, `project.manpower` exist. `project.trips` and `project.cctv` are new. |

### 8.11 Database roles

Exact grants go in `db/roles.sql`. No default grants.

| Table | `nexus_api` | `nexus_worker` |
|---|---|---|
| `core.project_module` | SELECT. INSERT and UPDATE for `materials` and `site_layout` rows. | SELECT, INSERT, UPDATE |
| `core.building`, `core.level`, `core.zone` | SELECT, INSERT, UPDATE (publish) | SELECT |
| `bim.model`, `bim.file`, `bim.floor_plan`, `bim.element_link` | SELECT, INSERT, UPDATE | SELECT. UPDATE of `bim.file` (`state`, `reject_reason`, `blob_container`, `blob_path`). |
| `bim.model_version` | SELECT, INSERT, UPDATE | SELECT. UPDATE of `status`, `check_report`, `check_claimed_at`, `check_attempts`, `checked_at`. |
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
| `bim.file` | up to 5,000 per 3D Tiles version, about 30 per GLB version | |
| `materials.material_package` | 25,000 to 250,000 | |
| `trips.daily_count` | about 11 million a year | Monthly partitions. |
| `manpower.daily_count` | about 11 million a year | Monthly partitions. |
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
    W->>DB: one transaction per project and day, replace trips.daily_count and upsert daily_fact_day
  end
  W->>DB: at 00:30 Dubai time mark yesterday final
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
    S-->>C: headcount and hours per group
    Note over C: valueOrigin is source
  else punches only
    C->>S: GET employees, code with company and trade, paged
    loop pages of punches for the day
      C->>S: GET punches
      S-->>C: employee code, time, device
    end
    Note over C: Count different people per company and trade in memory. Then drop every code, name and punch. valueOrigin is counted. Man-hours stay null.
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

### 9.5 BIM: upload, check and publish a version

```mermaid
sequenceDiagram
  autonumber
  actor AD as Admin
  participant WEB as Web admin screen
  participant API as Nexus API
  participant DB as PostgreSQL
  participant BIN as Blob bim-incoming
  participant WK as Worker bim-check
  participant BSV as Blob bim-served

  AD->>WEB: picks the files and fills in levels and position
  WEB->>API: POST models, then POST versions with the manifest and the file list
  API->>API: admin.projects.manage, project in scope, delivery is allowed by bim.delivery_allowed
  API->>DB: insert model_version as draft and one bim.file per declared file
  API-->>WEB: version id and file ids
  loop each file, in blocks of 8 MiB
    WEB->>API: PUT block n of file f
    API->>BIN: stage the block
  end
  WEB->>API: POST file complete with the block count
  API->>BIN: commit the blocks, read back size and SHA-256
  API->>DB: file state uploaded, or 409 model_file_hash_mismatch
  WEB->>API: POST version submit
  API->>DB: status submitted, audit bim.version_submitted in the same transaction
  WK->>DB: claim one submitted version, FOR UPDATE SKIP LOCKED, status checking
  WK->>BIN: read each file with size and time limits
  WK->>WK: check type, hash, bounded parse of GLB header and GeoJSON, level names match the manifest
  alt every file passes
    WK->>BSV: copy the files to the served container
    WK->>DB: files clean, check_report, status ready
  else a file fails
    WK->>DB: file rejected with a code, status failed
  end
  WEB->>API: GET version, polled every few seconds
  API-->>WEB: status ready with the check report
  AD->>WEB: presses Publish
  WEB->>API: POST publish with expectedCurrentVersionId
  API->>DB: one transaction, see the note
  Note over API,DB: Upsert building, levels and zones by external_id. Retire what is gone. Write bim.floor_plan. Old version becomes superseded. New version becomes published. Point the model at it. Upsert core.project_module for site_layout. Write audit bim.version_published.
  API-->>WEB: the published version
```

For a scene layer version (routes A1 and A2) the file loop holds only plans, zones and the kept originals. The version carries `provider_ref` with the ArcGIS item id and service address instead of 3D files. The check job also confirms that the item answers with the app token and is not shared publicly.

### 9.6 BIM: loading a model in the browser

```mermaid
sequenceDiagram
  autonumber
  actor U as Viewer
  participant WEB as Web, model viewer wrapper
  participant API as Nexus API
  participant DB as PostgreSQL
  participant BSV as Blob bim-served
  participant AG as ArcGIS Online or Enterprise, routes A1 and A2

  U->>WEB: opens the project and picks 3D model
  WEB->>API: GET /projects/{id}/models
  API->>DB: withProjectScope, models with current version, parts and levels
  API-->>WEB: model list with ETag
  WEB->>API: GET /projects/{id}/zones
  API-->>WEB: zones with boundaries
  WEB->>API: POST /projects/{id}/models/{modelId}/access
  API->>DB: scope check and the current version
  alt delivery is arcgis_scene_layer, routes A1 and A2
    API->>AG: app token, only if the cached one is near its end
    AG-->>API: token and expiry
    API-->>WEB: delivery, serviceUrl, token, expiresAt, no-store
    WEB->>AG: layer description and nodes with the token
    AG-->>WEB: geometry, exterior shell first
  else delivery is blob_glb or blob_3dtiles, route B
    API->>API: sign a model ticket, 10 minutes, this user, this version
    API-->>WEB: delivery, baseUrl, ticket, expiresAt, no-store
    WEB->>API: GET /model-content/{versionId}/shell.glb with the ticket
    API->>API: verify the ticket, path belongs to the version, role is model_3d
    API->>BSV: read the blob, range requests allowed
    BSV-->>API: bytes
    API-->>WEB: bytes, private and immutable cache
    U->>WEB: picks level L02
    WEB->>API: GET /model-content/{versionId}/levels/L02.glb with the ticket
    API-->>WEB: bytes
  end
  WEB->>API: GET /projects/{id}/levels/{levelId}/plan?version=7
  API->>BSV: read the plan blob
  API-->>WEB: GeoJSON, private and immutable cache
  Note over WEB,API: Before expiresAt the wrapper asks for access again. Removed access ends there.
```

### 9.7 CCTV: opening a stream with a ticket

```mermaid
sequenceDiagram
  autonumber
  actor U as Viewer or admin
  participant WEB as Web, HLS player
  participant API as Nexus API
  participant DB as PostgreSQL
  participant KV as Key Vault signing key
  participant GW as Media gateway
  participant NVR as NVR, private path

  U->>WEB: presses Play on one camera
  WEB->>API: POST /projects/{id}/cameras/{cameraId}/stream-tickets, mode live
  API->>API: flag project.cctv on, cctv.view, project in scope, else 404
  API->>DB: camera enabled and not retired, else 404
  API->>DB: caps, sessions of this user and viewers of this camera, else 429
  API->>DB: one transaction, insert media.stream_session and audit cctv.stream_started
  Note over API,DB: If the audit row cannot be written, no ticket is returned.
  API->>KV: sign the ticket, camera path, user, session id, start within 60 s
  API-->>WEB: url, ticket, expiresAt, sessionEndsAt, no-store
  WEB->>GW: GET the playlist, ticket in the Authorization header
  GW->>API: POST /internal/media/authorize, private network only
  API->>DB: session open, first use inside 60 s, path matches, set started_at
  API-->>GW: allow until sessionEndsAt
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

### 9.8 Materials: the upload

```mermaid
sequenceDiagram
  autonumber
  actor AD as Admin
  participant WEB as Web
  participant API as Nexus API
  participant P as materials-sheet parser, in a limited thread
  participant DB as PostgreSQL

  AD->>WEB: picks the store's sheet
  WEB->>API: POST /admin/projects/{id}/materials/imports?dryRun=true, multipart
  API->>API: admin.projects.manage, project in scope, size and type checks, SHA-256
  API->>P: parse and validate the whole file, 10 s and memory limits
  alt any row is bad
    P-->>API: errors with row, column and code
    API->>DB: insert materials.import rejected and audit materials.import_rejected
    API-->>WEB: 422 materials_file_rejected with the list, nothing changed
  else all rows are good
    P-->>API: rows
    API->>DB: compare with the stored rows of the project
    API-->>WEB: 200 with counts created, changed, retired, restored, unchanged, nothing written
  end
  AD->>WEB: reads the counts and confirms
  WEB->>API: POST the same file without dryRun, confirmRetire if asked
  API->>P: parse and validate again
  API->>DB: same hash as the last applied import, then answer unchanged and stop
  API->>DB: would retire more than 30 percent and not confirmed, then 409 and stop
  API->>DB: one transaction, see the note
  Note over API,DB: Lock the project's materials. Upsert rows by serial number. Retire missing rows. Restore returning rows. Write package_history. Insert materials.import applied. Upsert core.project_module. Write audit materials.imported with the counts.
  API-->>WEB: 201 with the import and its counts
```

### 9.8a BIM: syncing models from the BIM team's storage

*Proposed, pending the Autodesk API research.*

```mermaid
sequenceDiagram
  autonumber
  participant T as Timer or webhook
  participant W as Worker job bim-source-sync
  participant C as ModelSourceConnector
  participant S as Autodesk Construction Cloud
  participant DB as PostgreSQL
  participant AD as Admin
  participant API as Nexus API
  T->>W: run, under the leader lock
  W->>C: listHubs and listProjects
  C->>S: read hubs and projects
  S-->>C: hubs and projects
  W->>DB: upsert bim.source_project
  loop each linked source project
    W->>C: listFolderTree, listItems, listVersions
    C->>S: read folders, files, versions
    S-->>C: pages
    W->>DB: upsert source_item and source_version, retire what is gone
    opt a tracked file has a new version
      W->>DB: insert model_version as draft, origin source
    end
  end
  W->>DB: write sync_run
  AD->>API: link a project, track a file
  API->>DB: set project_id, tracked, create bim.model, audit
  AD->>API: attach delivery to the draft, submit, publish
```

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
  U->>WEB: clicks the Ghaf Woods pin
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
  validating --> rejected: one or more bad rows, stored with the error list
  validating --> previewed: dryRun, counts returned, nothing stored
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

`rejected`, `refused`, `unchanged` and `applied` are stored in `materials.import`. The other states live only inside one request.

### 10.3 Camera stream session

```mermaid
stateDiagram-v2
  [*] --> issued: ticket signed and audited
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

A revoked session ends at the gateway's next authorize call for it. The longest a removed user can keep watching is the time to that call, and never past `sessionEndsAt`.

### 10.4 Module freshness

```mermaid
stateDiagram-v2
  [*] --> not_connected: no row in core.project_module
  not_connected --> no_data_yet: the source link exists, first run found the project
  no_data_yet --> fresh: first data stored
  fresh --> stale: age is over the stale limit
  stale --> fresh: newer data stored
  fresh --> not_connected: link removed, row retired
  stale --> not_connected: link removed, row retired
  no_data_yet --> not_connected: link removed, row retired

  note right of fresh
    Live feeds only. A fresh live feed makes the pin blink.
  end note
  note right of stale
    The box greys its figures and shows the last data time.
  end note
```

`static` and `catalogue` modules use only `not_connected`, `no_data_yet` and `fresh`. They never go stale and never blink.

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
  }
  class CameraConnector {
    <<interface>>
    +sourceSystem
    +listCameras()
    +readEvents()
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
```

`SourceConnector` is unchanged. `DailyFactConnector` and `CameraConnector` are new.

Used in: `packages/connectors/core` (interfaces), `packages/connectors/skadai`, `biometric-<vendor>`, `hikvision`, `apps/worker/src/jobs/daily-facts-sync.job.ts`, `camera-catalogue.job.ts`. The same idea serves model delivery: one `ModelDelivery` strategy per `delivery` value inside the `bim` module, so the registry does not care where the 3D files live.

Interface sketch (the final names are fixed in task P2-04):

```ts
export interface DailyFactConnector {
  readonly sourceSystem: string;
  readonly moduleKey: 'trips' | 'manpower';
  listSites?(options?: { signal?: AbortSignal }): Promise<SourceSiteCatalogue>;
  readDailyFacts(
    window: { fromDay: string; toDay: string; siteExternalId?: string },
    options?: { signal?: AbortSignal },
  ): AsyncIterable<SourceDailyFactPage>;
}

export interface SourceDailyFact {
  siteExternalId: string;
  day: string;                    // YYYY-MM-DD in the page's time zone
  metric: string;                 // as the source names it
  dims: Record<string, string>;   // as reported; only keys the module allows are stored
  value: number;
  extra?: { manHours?: number };  // only from the source's own report
  origin: 'source' | 'counted';
  final: boolean;
}

export interface CameraConnector {
  readonly sourceSystem: string;
  listCameras(options?: { signal?: AbortSignal }): Promise<SourceCameraCatalogue>;
  readEvents?(window: SourceEventWindow, options?: ReadEventsOptions): AsyncIterable<SourceEventPage>;
}
```

`SourceDailyFact` has no field that can hold a person. That is the type-level guard for manpower.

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

No queue product. A row's `status` is the queue. The worker claims one row with `FOR UPDATE SKIP LOCKED`.

```mermaid
flowchart TD
  A["API sets model_version.status to submitted"] --> B["Worker bim-check, every 30 s, leader only"]
  B --> C{"A row with status submitted,<br/>or checking with a claim older than 10 minutes?"}
  C -->|"no"| B
  C -->|"yes"| D["Claim it: FOR UPDATE SKIP LOCKED,<br/>status checking, check_claimed_at now, attempts plus 1"]
  D --> E{"attempts over 3?"}
  E -->|"yes"| F["status failed, reason check_timeout"]
  E -->|"no"| G["Run the checks with size and time limits"]
  G -->|"pass"| H["status ready, check_report written"]
  G -->|"fail"| I["status failed, file reject codes written"]
  G -->|"crash"| C
```

Used in: `bim.model_version` only. ADR 0004 said "no message queue", and this keeps that. An outbox table is **not** used in phase 2: nothing publishes to another system.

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

### 11.5 Signed tickets

A short-lived, signed pass for one thing. The API signs it with a key it cannot export. Whoever checks it needs only the public key or one private call.

```mermaid
flowchart LR
  B["Browser"] -->|"1. ask, Entra JWT"| API["API<br/>permission, scope, caps, audit"]
  API -->|"2. sign"| KV["Key Vault key<br/>sign only"]
  API -->|"3. ticket: subject, resource, expiry"| B
  B -->|"4. ticket in the Authorization header"| R["Resource server<br/>model content route or media gateway"]
  R -->|"5. verify signature, expiry, resource"| R
  R -->|"6. bytes"| B
```

| Ticket | Resource | Life | Bound to | Checked by | Audited |
|---|---|---|---|---|---|
| Model ticket (route B) | The files of one model version with role `model_3d` | 10 minutes | User, version id | The API's own content route | No (not personal data). Uploads, publishes and original downloads are. |
| Stream ticket | One camera path, read only | 60 s to start, session at most 10 minutes | User, camera, session id | The gateway, through the API's authorize hook | Yes, every ticket |

For routes A1 and A2 the pass is an ArcGIS app token that the API hands out after the same scope check. Its limits are in section 14.

Used in: `apps/api/src/common/tickets/` (one signer, two ticket kinds), the `bim` content route, `apps/media-gateway`.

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
| `project.cctv` | feature flag | off | CCTV. Turned on when the private network path from the site recorder to the gateway exists. |
| `bim.delivery_allowed` | setting | all three delivery kinds | Remove a kind to stop new versions of it |
| `cctv.playback_enabled` | setting | false | Recorded playback |
| `<SOURCE>_LIVE` | env | false | Real calls by a connector. Prod refuses to start a connector on fixtures. |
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
  B -->|"model file: same version and relative_path"| F["Blocks overwrite. Hash checked at completion."]
  B -->|"publish: expectedCurrentVersionId does not match"| G["409 model_version_changed. Write nothing."]
```

Used in: `materials` import, `daily-facts-sync`, `camera-catalogue`, the `bim` block upload and publish, and every upsert by (`source_system`, `external_id`).

---

## 12. API guide for the frontend team

The contract is `openapi-phase2.yaml` in this folder. This section is the short tour. When a task is built, its paths move into `apps/api/openapi.json` and the typed client, as in phase 1. Until then the YAML is the agreement.

### 12.1 What stays the same

- Base `/v1`, JSON, camelCase, `Authorization: Bearer <Entra token>`.
- Errors are `application/problem+json` with `correlationId`, and a `code` on 409 and on the coded 422 and 429 answers. Tell cases apart by `code`, never by the text.
- 404 means "not found or not yours". A project out of scope, a module whose flag is off and a camera that is not enabled all look the same.
- Paging is `?limit&cursor` with `{ items, nextCursor }`.
- Refresh every 60 s while a screen is open and visible (ADR 0017). The only stream is video.
- Show or hide by `permissions` from `GET /me`. Never by role name.
- Every time is UTC in the API. Show Asia/Dubai. A `day` is a Dubai date, sent as `YYYY-MM-DD`.

### 12.2 Which call feeds which screen

| Screen (design brief section) | Call | Notes |
|---|---|---|
| UAE map, pins and list (4) | `GET /projects` | Each item has `live`, `lastDataAt`, `liveSources[]`. Blink when `live` is true. Null or missing means no blink. |
| Panel under the map (5) | `GET /projects/{projectId}/overview` | One request: header, `modules[]`, and one small `summaries` entry per module. Draw one box per module in the list, in the order given. |
| Project page frame and tabs (6) | `GET /projects/{projectId}/modules` | The tab list. A module that is not in the list has no tab. |
| Overview tab, Sources box (7.1) | `GET /projects/{projectId}/overview` | `modules[]` has `sourceName`, `lastDataAt`, `stale`. |
| Site layout: levels list (7.2) | `GET /projects/{projectId}/buildings` | Buildings with their levels, top-down order by `sortOrder`, `hasPlan` per level. |
| Site layout: zones | `GET /projects/{projectId}/zones` | GeoJSON boundaries, `kind` as reported, `levelId` or null. |
| Site layout: floor plan of a level | `GET /projects/{projectId}/levels/{levelId}/plan` | GeoJSON. The answer is cacheable for good when `?version=` is sent. |
| Site layout: model box and 3D view | `GET /projects/{projectId}/models`, then `POST …/models/{modelId}/access` | Section 12.4. |
| Equipment and Energy tabs (7.3, 7.4) | Built endpoints | Unchanged. |
| Manpower tab (7.5) | `GET …/manpower/summary`, `…/manpower/series`, `…/manpower/dimensions` | |
| Trips tab (7.6) | `GET …/trips/summary`, `…/trips/series`, `…/trips/dimensions` | |
| Materials tab (7.7) | `GET …/materials/summary`, `…/materials`, `…/materials/{materialId}` | The last one carries the timeline. |
| Materials upload (admin) | `POST /admin/projects/{projectId}/materials/imports` | Section 12.6. |
| CCTV tab (7.8) | `GET …/cameras`, `POST …/cameras/{cameraId}/stream-tickets` | Section 12.5. |
| Admin: models | `/admin/projects/{projectId}/models…` | Section 12.4. |
| Admin: cameras | `GET` and `PATCH /admin/projects/{projectId}/cameras…` | Enable a camera, place it, set level and zone. |

### 12.3 Rules for every box

- **Freshness comes from the API.** Each module entry has `lastDataAt` and `stale`. Never work out staleness in the browser.
- **Source name comes from the API** (`sourceName`). Never type "DATOMS" or "SkadAI" in the web code.
- **`valueOrigin`** on trips and manpower answers is `source` or `counted`. Show "as reported by <source>" or "counted by Nexus from <source> records".
- **Gap or zero.** A series point has `value: null` with `state: "no_data"` for a day that was never read. It has `value: 0` only when the source reported an empty day. Leave gaps empty in charts.
- **A summary can fail alone.** In `overview.summaries`, an entry with `state: "error"` means only that box shows "Could not load".
- **No sums of headcount.** A manpower week or month has man-hours as one figure (or null) and headcount as daily points only.

### 12.4 The model viewer

Build one wrapper, like `<MapView>`. Pages never import a viewer library.

1. `GET /projects/{projectId}/models` gives each model with `currentVersion { id, versionNo, delivery, georeference, parts[] }`.
2. `POST /projects/{projectId}/models/{modelId}/access` gives one of two shapes. Branch on `delivery` only inside the wrapper.

| `delivery` | Answer | What the wrapper does |
|---|---|---|
| `arcgis_scene_layer` | `{ serviceUrl, token, expiresAt }` | Add a `BuildingSceneLayer` for `serviceUrl`. Register the token for that one address only. Show the Overview sublayer first. Use the layer's own level filter with `level.arcgisLevelValue`. |
| `blob_glb` | `{ baseUrl, ticket, expiresAt }` | Load `parts[]` from `baseUrl + part.path`, sending `Authorization: Bearer <ticket>` (a request interceptor for that address prefix). Place them with `georeference`. A part has `levelId` or null (the shell). The level picker shows and hides parts. |
| `blob_3dtiles` | `{ baseUrl, ticket, expiresAt }` | Add an integrated mesh layer for `baseUrl + tileset.json`, with the same header. No levels. |

3. Ask for access again one minute before `expiresAt`. A 404 then means access is gone: remove the model from the view.
4. Never put a token or a ticket in the page address, in storage or in a log.
5. `georeference: null` means the model has no place on the map. Show it in the 3D model view only.
6. Element picking exists only for `arcgis_scene_layer`. `GET …/models/{modelId}/element-links?keys=` returns the links for picked element keys. With no link, show the element's own attributes from the layer, as the model holds them.

**Admin upload flow** (all under `/admin/projects/{projectId}/models`):

| Step | Call | Notes |
|---|---|---|
| 1 | `POST …/models` | Name and kind (`building` or `site`). |
| 2 | `POST …/models/{modelId}/versions` | The manifest: delivery, georeference, levels, and the list of files with size and SHA-256. Answer: the draft version with one id per file. |
| 3 | `PUT …/versions/{versionId}/files/{fileId}/blocks/{blockNo}` | Raw bytes, at most 8 MiB a block. Blocks may be sent again. Work out the SHA-256 in the browser while reading the file. |
| 4 | `POST …/files/{fileId}/complete` | 409 `model_file_hash_mismatch` or `model_file_incomplete` if it does not add up. |
| 5 | `POST …/versions/{versionId}/submit` | Then poll `GET …/versions/{versionId}` until `status` is `ready` or `failed`. Show `checkReport`. |
| 6 | `POST …/versions/{versionId}/publish` | Send `expectedCurrentVersionId`. 409 `model_version_changed` means somebody else published: read again. |

### 12.5 The CCTV player

- `GET /projects/{projectId}/cameras` returns only enabled cameras, with `limits { maxStreams, sessionSeconds }`. There is **no snapshot**. A tile shows the name, the status as reported, the level and zone, and Play.
- On Play: `POST …/cameras/{cameraId}/stream-tickets` with `{ "mode": "live", "quality": "sub" }`. Answer `{ sessionId, url, protocol: "hls", ticket, expiresAt, sessionEndsAt }`.
- Give `url` to `hls.js` and send `Authorization: Bearer <ticket>` on every request (`xhrSetup`). Start within 60 seconds (`expiresAt`).
- One minute before `sessionEndsAt`, ask for a new ticket with `renewsSessionId`. A 404 means access is gone: stop the player.
- On Stop, on tab hidden and on leaving the page: stop the player and `DELETE …/stream-sessions/{sessionId}`.
- 429 `cctv_session_limit` means the user has too many streams, or the camera has too many viewers. `Retry-After` is set. Stop the oldest stream of this user first and say so.
- 503 `cctv_gateway_unavailable` and a player error both show "Could not start the video" with "Try again". Never leave a frozen frame that looks live. Show "LIVE" only while segments arrive.
- Show the notice once per session: "Site CCTV. Authorised use only. Viewing is logged. Do not record or share." Draw the viewer's name and the time over the video.
- No pan, tilt or zoom commands, no download, no record button. Digital zoom in the picture is fine.
- Nothing plays by itself. Opening the CCTV tab starts no stream.

### 12.6 The materials upload

- `GET /admin/materials/template` downloads the empty template.
- Post the file as `multipart/form-data` with the field `file`. First with `?dryRun=true`: the answer has the counts and writes nothing.
- 422 `materials_file_rejected` carries `rowErrors[{ row, column, code }]`. Show them as a table. Codes are fixed words (`required`, `bad_date`, `too_long`, `duplicate_serial`, `unknown_column`, `missing_column`, `too_many_rows`), never cell text.
- Post again without `dryRun` to apply. 409 `materials_retire_confirmation_required` carries the counts: ask the admin, then post again with `confirmRetire=true`.
- The answer `status: "unchanged"` means the same file was already applied. Say so. It is not an error.
- The status tag uses `statusTone` from the API (`positive`, `caution`, `negative`, `neutral` or `unknown`). Draw `unknown` hollow. Never compare dates in the browser to colour a row.

### 12.7 Files the BIM team hands over

**Nothing here is required** (Ahmed, 2026-12-22). Nexus reads the models where the BIM team keeps them (section 7.2). The checklist in `02` section 4 and the list below are "nice to have": if the team can give any of it, the upload door takes it and the result is better sooner.

- **Floor plans as GeoJSON**, one file per level, WGS 84, lines and polygons only. Exported from the Revit Floorplan dataset by the conversion script, or from the plan DWG.
- **Zones as GeoJSON**, one file per model, WGS 84, one closed polygon per zone, with the properties `key` (stable), `name`, `kind` (the layer or room category as it is) and `level` (a level name, or empty for a site zone).

For the route B safety net only: one GLB per level and one shell GLB per building, in metres, Y up, with the anchor point (latitude, longitude, height) and the heading to true north stated.

---

## 13. Security and privacy must-haves

From `04`, as changed by Ahmed on 2026-12-22 (legal is not a blocker; residency prefers UAE North, then nearby, then outside).

| Part | Must be true in the build |
|---|---|
| All | Synthetic fixtures only for the new sources. No response body in logs. New audit actions in `AUDIT_ACTIONS`. Exact grants in `db/roles.sql`. Every new route in the permission matrix test. `.dockerignore` and the secret scan rules cover the new token formats before the first phase 2 secret exists. |
| Models and plans | Storage stays private (no public network access, no account keys). Viewers get 3D parts and plans only. Originals are admin only, sent as an attachment, audited. Uploaded files are checked by the worker, never parsed in the API. A scene layer item is never shared publicly, and the browser's basemap key cannot open it. |
| Trips | Counts only. The connector drops plates and drivers before it returns. A guard test on the table columns. |
| Manpower | Counts only. No template, photo, name, id or punch is stored, logged or put in a fixture. The read account cannot read templates or write. A guard test on the table columns and on the page type. |
| Materials | Admin only. The whole file is checked first. Unknown columns are refused. The parser runs in a thread with time and memory limits. The change and its audit row are one transaction. Cells are stored as text and escaped on any export. |
| CCTV | Video only through our gateway. Signed ticket, 60 s to start, 10-minute session, one camera. Every ticket audited before it is returned. No recording, snapshot or download in Nexus. The recorder is never reachable from the internet. A view-only recorder account. The gateway has no database access and its control API is local only. A security review of the ticket design and the gateway image before the flag is turned on. |

---

## 14. What is not verified yet

Each line is a fact the design leans on that no document or test has proved. Each has a task in `docs/sprints/P2.md`.

| # | Not verified | Effect if wrong | Checked in |
|---|---|---|---|
| V-1 | How MediaMTX keeps a 10-minute HLS session after a 60-second ticket (HTTP auth hook per request, or a JWT whose expiry is the session end) | The ticket claims and the hook change. The API contract does not. | P2-16 |
| V-2 | That the path agent can keep MediaMTX camera paths in step through its local control API | The gateway reads a generated settings file at start instead | P2-16 |
| V-3 | Which attribute of a published building scene layer is a stable element id | Element links wait. Nothing else changes. | P2-21 (test T4 of `02`) |
| V-4 | Which ArcGIS Online regions can be chosen today | Only the answer to "where does the model sit" | Ahmed, when buying |
| V-5 | That one GLB per level stays light enough on a phone for a Ghaf Woods building | Route B shows the shell only on phones | P2-09 with the sample file |
| V-6 | What SkadAI is and what it returns | The connector. The table and the API are built for the smallest useful shape. | P2-19 |
| V-7 | The biometric vendor and whether it has a daily report | Counting in memory, or stored as reported | P2-20 |
| V-8 | Whether the site has HikCentral or recorders only | Which half of the Hikvision connector is built first | P2-17 |
| V-10 | That Innovo's Autodesk account can add an APS application with read access, and what it costs | The bim connector cannot run. The admin upload door still works. | The Autodesk API research, then P2-29 |
| V-11 | Which derived formats Model Derivative gives for Revit, and whether levels, rooms and plans can be read through APS (AEC Data Model) for Innovo's hub and region | Levels, zones and plans come from the scene layer or an upload instead | The Autodesk API research |
| V-12 | That ArcGIS Pro can read the team's Revit files straight from Autodesk Construction Cloud | The person converting downloads the file first | P2-21 |
| V-9 | That the ArcGIS JS SDK sends our header for GLB and 3D Tiles requests through a request interceptor | The content route also accepts the ticket as a query value for those two kinds, with `Referrer-Policy: no-referrer` and no logging of the query | P2-09 |

---

## 15. ADR drafts

All are status "Proposed" in `docs/adr/`.

| ADR | Decision |
|---|---|
| 0018 | BIM moves from phase 3 into phase 2. One model registry, three delivery routes, route A1 recommended, route B built first. |
| 0019 | The media gateway is a fourth deployable. Tickets, sessions, audit, the network path as a dependency. |
| 0020 | Daily facts get module tables. `DailyFactConnector` and `CameraConnector` are added beside `SourceConnector`. Counting rules. |
| 0021 | Materials upload is the first write feature. Admin only, checked whole, audited in the same transaction. |
| 0022 | Two roles for the new modules, with no new permission keys. `cctv.view` is granted to the viewer roles. |

---

## 16. Changes needed to CLAUDE.md and docs

Proposed text only. Nothing below is applied by this plan. Apply each change in the PR that builds the part, or in one docs PR after the ADRs are accepted.

### 16.1 `CLAUDE.md`

**"What we are building", replace the three bullets on data, future and out of scope with:**

> - **Data:** the **DATOMS Public API v4** (equipment and energy), and from phase 2: **SkadAI** (trip counts), a **biometric attendance system** (manpower counts), **Hikvision** (camera list, live video through the Nexus media gateway), the **site store's sheet** (long-lead materials, uploaded by an admin) and **model files from the BIM team** (3D model, floor plans, zones). **Users:** Innovo employees through **Microsoft Entra ID**. **Map:** **Esri ArcGIS**.
> - **Future** (do not build, never block): HSE figures, weather, gallery and drone, reporting feed, AI, more data sources. See `docs/13-roadmap-future.md`.
> - **Out of scope:** device and camera control, Nexus-made thresholds/statuses/alerts, reports, Arabic, wall screens, external users, storing video or personal data of workers.

**"Architecture", replace the `apps/worker` line and add one line after it:**

> - `apps/worker`: NestJS standalone. **The only process that calls a data source** (DATOMS, SkadAI, the biometric system, the Hikvision API). Leader lock, 60 s bulk poll, hourly catalogue, daily-fact syncs, camera list, model file checks, rollups, maintenance.
> - `apps/media-gateway`: a pinned media server image (ADR 0019). **The only process that talks to a camera recorder.** RTSP in on a private path, HLS out over HTTPS, no transcoding, no storage, no database access.

**"Architecture", replace the `packages/…` line with:**

> - `packages/shared` (types, zod schemas, permission keys), `packages/datoms-client` (all DATOMS knowledge), `packages/connectors/core` (the interfaces `SourceConnector`, `DailyFactConnector`, `CameraConnector`), `packages/connectors/<source>` (all knowledge of one source).

**"Architecture", replace the Azure line and the "No Kafka" line with:**

> - Azure UAE North: Container Apps (api, worker, media-gateway), Static Web Apps (web), Blob Storage (model files, private), Web PubSub (live push, deferred), Key Vault, App Insights, Bicep, GitHub Actions. Model scene layers are hosted in ArcGIS Online (ADR 0018).
> - No Kafka, no microservices, no Kubernetes, no GraphQL, no ORM magic (ADRs 0001, 0004). The media gateway is the one extra deployable (ADR 0019).

**"Hard rules", replace rules 1, 2 and 4 and add rules 14 to 16:**

> 1. **Show data as the source reports it.** Never invent statuses, thresholds, alarms or calculated values. Missing data means "—" plus a timestamp, never a guess or a zero. Counting rows a source reported is allowed when the answer says so (`valueOrigin: "counted"`, ADR 0020); ratios, scores and man-hours of our own are not.
> 2. **Each source's details live only in its own package** (`packages/datoms-client`, `packages/connectors/<source>`). The API and browser never call a data source.
> 4. **User count must never change source call volume.** Screens read Nexus's DB only. For video, the gateway pulls each camera once however many people watch.
> 14. **No personal data from the new sources.** Trips and manpower are counts only: no plates, drivers, worker ids, names, punches, photos or biometric templates in the database, logs or fixtures. Fixtures for these sources are synthetic.
> 15. **Video only through the media gateway**, with a signed ticket from the API and an audit row per ticket. Nexus stores no video and no snapshot. A recorder is never reachable from the internet. Never show recorded or fake video as live.
> 16. **Nexus is read-only towards sources.** The only writes by users are admin set-up and the admin uploads of ADR 0018 and ADR 0021, each audited in the same transaction as the change.

**"Hard rules", rule 8, add at the end:**

> Daily fact rows (`trips.daily_count`, `manpower.daily_count`) are aggregates the source restates: a day is replaced whole in one transaction (ADR 0020).

**"Where things are", add:**

> - Phase 2 plan: `docs/proposals/phase2/` (01 to 05 and `openapi-phase2.yaml`), tasks in `docs/sprints/P2.md`.

### 16.2 Other docs

| Doc | Change |
|---|---|
| `docs/00-README.md` | Add ADRs 0018 to 0022 to the list. Add `proposals/phase2/` to the reading order for the architect, backend-api, datoms-integration, database and security-reviewer agents. |
| `docs/01-product-vision.md` | Scope: phase 2 sources and the two-role rule. "Read-only" gains the sentence of hard rule 16. |
| `docs/03-architecture.md` | Section 1: the context diagram of section 3 here. Section 2: add the media gateway row and change the Files row to "in use". Section 3: `spatial`, `bim`, `materials`, `manpower`, `media` become phase 2, and add `modules` and `trips`. Section 4: add the sequences of section 9 here. Section 5: add the two interfaces. |
| `docs/04-tech-stack.md` | Add: Azure Blob SDK, `hls.js` (web), the media server image and its pinned version, an xlsx reader for the materials parser (chosen in P2-11 with a zip-size guard), `jose` for tickets (already used). |
| `docs/05-file-structure.md` | Add `apps/media-gateway/`, `packages/connectors/skadai`, `hikvision`, `biometric-<vendor>`, `materials-sheet`, the new API module folders, the new worker jobs, `scripts/bim/` (the ArcGIS Pro conversion script), and the routes `/projects/:projectId/layout`, `/trips`, `/manpower`, `/materials`, `/cctv`. |
| `docs/06-database.md` and `db/schema.sql` | Section 8 of this file, table by table, with each migration. Remove the matching lines from FUTURE TABLES. |
| `docs/05`, `docs/06` (BIM source) | Add `packages/connectors/autodesk-aps`, the job `bim-source-sync` and the tables of section 8.6a, once the Autodesk research is in. |
| `docs/07-datoms-integration.md` | No change. A new `docs/07b-other-sources.md` holds the shared connector behaviour of `03` section 3.4 and one section per source. |
| `docs/08-auth-and-access.md` | Section 3: `cctv.view` leaves "Reserved" and is ticked for all five roles. `bim.view` and `media.read` stay reserved. Add the two-role rule and the ticket design. Section 6: "data is held only in Azure UAE North" becomes "data is held in Azure UAE North, except model scene layers, which are hosted in ArcGIS Online in the nearest region offered (Ahmed, 2026-12-22)". |
| `docs/09-map-arcgis.md` | Section 6 "Future" becomes "Models, plans and zones": the viewer wrapper, the two access shapes, the level filter. |
| `docs/10-api-design.md` | The endpoints and problem codes of `openapi-phase2.yaml`. |
| `docs/11-frontend-guide.md` | The frontend team folds in the design brief (`01`) and section 12 here. |
| `docs/12-scalability.md` | The sizes of section 8.12. A load test for the model content route and for ticket issue. |
| `docs/13-roadmap-future.md` | Move manpower, materials, CCTV and BIM from "future" to "phase 2, see ADRs 0018 to 0022". Phase 3 keeps element-level live data and drone meshes. |
| `docs/14-testing-quality.md` | Add: guard tests for person columns, synthetic fixture rule, the permission matrix rows, the gateway test stream. |
| `docs/runbooks/` | New pages: `cctv-gateway.md` (turn on, turn off, revoke), `bim-conversion.md` (the ArcGIS Pro steps), `materials-import.md`. |
| `docs/adr/0002`, `0008`, `0009`, `0014` | A one-line "see also": 0002 → 0018; 0008 → 0021 (Graph is still not used); 0009 → 0020 (`site_metric` is for single series only); 0014 → 0020 (counting rule). |

---

## 17. Questions for Ahmed

Only access, vendors, people, licences, hosting and cost. Merged from the four research files. Answered already on 2026-12-22, and so not asked here: legal sign-off, data residency, licences (they will be bought), which projects go on the map (every project that comes from DATOMS), and where the demo runs (a laptop). They are in section 18.

### 17.1 Being asked by Ahmed now (waiting on vendor info)

Until each answer comes, the matching part is built on synthetic fixtures and its connector task stays small.

| # | Question to pass on | Needed by | Unblocks |
|---|---|---|---|
| Q-1 | **SkadAI.** (1) What is it, and who is the contact? We found nothing public. (2) The API documents, or one sample export. (3) A read-only key for Ghaf Woods. | 4 January | Real trips |
| Q-2 | **Hikvision at Ghaf Woods.** (1) Which product is on site (HikCentral, recorders only, or Hik-Connect)? (2) Who can give Nexus a view-only account? | 4 January | CCTV |
| Q-3 | **The site network.** (1) Who runs the site network or VPN? (2) Can the demo laptop reach the recorder, from the site or office network or through a VPN client? | 4 January | CCTV. This is the one thing CCTV waits for. |
| Q-4 | **Biometric system.** (1) Which product? (2) Where does its server run: site, HQ or cloud? (3) Who can give Nexus a read-only account? | 4 January | Real manpower |
| Q-5 | **Materials.** (1) Who at the site store owns the long-lead list? (2) A copy of the list as it is today, in its own format. | 30 December | Real materials |

Everything else (fields, formats, camera lists, stream settings, report types) we find out ourselves from the documents and by reading the systems once we have access.

### 17.2 Still needed from Ahmed for 15 January

| # | Question | Needed by | Unblocks |
|---|---|---|---|
| Q-6 | **BIM team: three things only.** (1) Which Autodesk product and account hold the models (Autodesk Construction Cloud, Docs, BIM 360, Forma)? (2) Which project in it is Ghaf Woods? (3) Who can approve read-only access for the Nexus application on that account? Everything else (folders, files, versions, Revit release, coordinates, levels) Nexus reads from the project through the API. Nobody is asked to rename or prepare a file. | 30 December | The bim connector and the model in the demo |
| Q-7 | **Who will run ArcGIS Pro** to publish the scene layer? They need a Windows PC and the seat of 17.4. | 4 January | The scene layer |
| Q-8 | **Sample data in the demo.** If SkadAI or the biometric vendor has not answered by 8 January, the Trips and Manpower tabs have no real numbers. Two choices. (a) The demo shows no Trips and Manpower tabs. (b) The demo laptop shows them with made-up numbers and a clear "Sample data" label. Production never shows made-up numbers. Which one? We plan (b). | 8 January | What the demo shows |
| Q-9 | **A go for live DATOMS on the demo laptop**, on the rehearsal day and the demo day. | 13 January | Live equipment and energy, and the blinking pins |

### 17.3 Hosting stage (when you open it; none of it is needed for the laptop demo)

| # | Need | For |
|---|---|---|
| H-1 | Two private Blob containers (`bim-incoming`, `bim-served`) with role assignments for the API and worker identities | Models and plans in the cloud |
| H-2 | A Key Vault key for ticket signing (the API may sign, nobody may export) | Model tickets and stream tickets |
| H-3 | A third Container App for the media gateway with HTTPS ingress, and its own identity that can read only the recorder secrets | CCTV |
| H-4 | The private path of Q-3, with network rules that allow only gateway → recorder stream port | CCTV |
| H-5 | One Key Vault secret per vendor and environment: SkadAI key, biometric account, recorder account, HikCentral app key, ArcGIS OAuth client | Each connector |
| H-6 | Our fixed outbound address given to each vendor that can allow-list it | Connectors |
| H-7 | The ArcGIS Online organisation set to block public sharing, with one publishing account limited to one group | Scene layers |

### 17.4 Items to buy

Ahmed confirmed these will be bought. None of them blocks the first build group. Each is listed with what it is for.

| # | Item | For | Needed by |
|---|---|---|---|
| B-1 | **ArcGIS Pro**, one seat, on a Windows PC | Converting Revit models to building scene layers | 4 January for the demo model |
| B-2 | **ArcGIS Online organisation** with one Creator (publisher) user and storage credits. Pick the nearest region offered when it is created. If Innovo already has one, the name of its administrator instead. | Hosting the scene layers (route A1) | 4 January |
| B-10 | **Autodesk Platform Services access** for the Nexus application, and any paid usage it needs (for example Model Derivative jobs). The cost is being researched. | Reading models from the BIM team's storage | When the research arrives |
| B-3 | **HikCentral Professional with the OpenAPI licence**, if the site has recorders only and more sites will follow | One camera API for all sites, instead of one connection per recorder | Not needed for the demo. Before the second site. |
| B-4 | **SkadAI API access**, if their API is a paid tier | Trips | With Q-1 |
| B-5 | **The biometric vendor's API module or licence**, if the API is licensed | Manpower | With Q-4 |
| B-6 | **The site end of the network path**: an Azure VPN gateway plus a site router that can do IPsec, or a small PC for the outbound agent | CCTV in production, and manpower if the biometric server is on site | With Q-3. Not needed for the laptop demo. |
| B-7 | **Malware scanning on the storage account** (Microsoft Defender for Storage) | Uploaded model files | Before uploads are open beyond the team |
| B-8 | **A licensed media server** (Wowza Streaming Engine or Ant Media Server Enterprise), only if the spike P2-16 finds it clearly better than MediaMTX | The media gateway | After P2-16 |
| B-9 | **ArcGIS Enterprise** licence and servers in Azure UAE North, only if a client contract ever demands in-country model hosting | Route A2 | Not now |

### 17.5 Good to know, not blocking

- Does the Ghaf Woods contract say anything about returning or deleting the design model at hand-over?
- Is there an ERP that holds purchase orders for long-lead items? It would be the later source for materials.
- Who should be called if viewing data is ever leaked (a privacy contact)?

---

## 18. Decisions made

### 18.1 Orchestrator and Ahmed decisions applied

| # | Decision | Where it is applied |
|---|---|---|
| D-roles | Viewer is every existing role through `project.read`, with the existing project scope. Admin is the existing admin role. No new permission keys. BIM uploads, materials imports and camera set-up use `admin.projects.manage`. Manpower, trips, materials and models are viewable by viewers. | Section 2, ADR 0022, every path in the OpenAPI |
| D-roles, changed 2026-12-22 | Viewers may watch CCTV inside their project scope. `cctv.view` is granted to the viewer roles by migration 0031. Every stream ticket is audited. | Sections 7.6, 8.3, ADR 0022 |
| D-blink | A blink means Nexus is receiving live data from the site now. The API decides, from the ADR 0013 rule. The project list item gains the live fields and each project has a modules list. A module that is not connected has no tab. | Sections 7.1, 8.4, 12.2 |
| D-page | The panel under the map and the one-stage project page with tabs are accepted. The frontend builds them. We give the APIs. | Section 12 |
| D-tables | Trips and manpower get module tables of daily facts. `site_metric` stays for single time series. `DailyFactConnector` and `CameraConnector` are added beside the unchanged `SourceConnector`. | Sections 8.8, 11.1, ADR 0020 |
| D-counts | Trips are counts only. Manpower is headcount per Dubai day, company and trade, counted in connector memory, never storing person ids. Man-hours only from a source report. | Sections 7.3, 7.4, ADR 0020 |
| D-fixtures | Synthetic fixtures only for the new sources. | Section 13, P2 tasks |
| D-materials | Step 1 is an admin upload of a fixed template. First write feature, admin only, audited in the same transaction. Status from the sheet. SharePoint and ERP later. The clash with ADR 0008 (no Graph) is noted. | Section 7.5, ADR 0021 |
| D-cctv | Designed in full: camera sync, gateway, HLS over HTTPS, H.264 sub-streams, on demand, 60-second tickets, 10-minute sessions, audit. Behind a flag. Never fake video. One new deployable. | Sections 5.3, 7.6, 9.7, ADR 0019 |
| D-cctv, changed 2026-12-22 | The flag waits only for the private network path. Legal is not a blocker. | Section 7.6, P2 schedule |
| D-bim, changed 2026-12-22 | Licences are not a limit and residency is "UAE North, then nearby, then outside". Choose on merit and recommend one. **Route A1** is recommended for production and the demo. Route B is built first. Route A2 is documented. The registry does not depend on the route. | Section 7.2, ADR 0018 |
| D-adr | BIM moves from phase 3 to phase 2 by an ADR. | ADR 0018 |
| Ahmed, 2026-12-22 | Do not pick a weaker option because of a licence cost. List each licence as an item to buy. | Sections 7.6, 17.3 |
| Ahmed, 2026-12-22 | The demo most likely runs on a laptop. Azure stays the production target. The schedule must not depend on Azure. | Section 6.1, task P2-24 |
| Ahmed, 2026-12-22 | The map shows every project that comes from DATOMS. Nothing is picked by hand. A blink means live data. | Section 7.1. No project list or coordinates are typed in for the demo. |
| Ahmed, 2026-12-22 | ArcGIS Pro, ArcGIS Online and any other licence will be bought. | Section 17.4 |
| Ahmed, 2026-12-22 | Ahmed is asking the vendors (SkadAI, Hikvision and the site network, the biometric product, the materials list). Until they answer, build on synthetic fixtures and keep the connector tasks small, marked "waiting on vendor info". | Section 17.1, `docs/sprints/P2.md` |
| Ahmed, 2026-12-22 | The BIM team is not asked to rename or prepare files. Nexus reads the models where they are kept, through a bim connector in the worker (hubs, projects, folders, versions; poll, and a webhook later). The registry stays independent of the delivery. The file checklist of `02` section 4 is "nice to have". The questions for the BIM team are general ones. The BIM route is marked "Proposed, pending the Autodesk API research". | Sections 7.2, 8.6a, 9.8a, 12.7, 17.2, ADR 0018, tasks P2-28 to P2-30 |
| Ahmed, 2026-12-22 | Legal is fine. The safety rules stay: counts only, no templates, video only through the gateway with tickets and audit, no recording copies, recorder never on the internet, synthetic fixtures. | Sections 2, 13, proposed hard rules 14 to 16 |

### 18.2 Research questions for the orchestrator, resolved here

| From | Question | Resolution |
|---|---|---|
| 01 O-1 | What a blink means | D-blink: live data. |
| 01 O-2, O-10 | New project page frame; panel replaces the card everywhere | Yes (D-page). Frontend work. |
| 01 O-3 | Which model viewer | The existing SceneView behind one wrapper (ADR 0018). |
| 01 O-4, 03 O-12, 04 D9 | Materials entered in Nexus | Upload only, admin only (D-materials). No form entry. |
| 01 O-5, 03 O-3 | May Nexus count reported rows | Yes, labelled `counted`. Never man-hours (D-counts). |
| 01 O-6, 03 O-2, 04 D3, D5 | Plates and worker names | Not stored at all. So no deletion ADR is needed. |
| 01 O-6, 03 O-6, 04 D1 | Who may watch CCTV | Viewers in scope (Ahmed, 2026-12-22). Playback is designed and switched off (`cctv.playback_enabled`). |
| 01 O-7, 03 O-19 | Stream limits | Settings: 4 sessions per user, 10 viewers per camera, 10-minute sessions. The web plays 4 on desktop and 1 on a phone. |
| 01 O-8 | Camera and SkadAI events in Notifications | Later. Not in this build. `CameraConnector.readEvents` is in the interface so nothing blocks it. |
| 01 O-9, 03 O-20 | Admin placing of cameras | Yes, small: `PATCH` a camera's position, level and zone. Gates and readers wait for their sources. |
| 02 Q9 | Write the BIM ADR now | Yes, ADR 0018. |
| 02 Q10 | Table design | Accepted with changes: `delivery` sits on the version, files carry `relative_path`, a `manifest` column, a check queue. |
| 02 Q11 | `bim.view` and a new `bim.manage` | No. `project.read` and `admin.projects.manage` (D-roles). `bim.view` stays reserved. |
| 02 Q12 | One app token per credential | Accepted for now, with the limit written down (section 14, ADR 0018). A proxy through the API is the next step if model scope must be per project. |
| 02 Q13 | Floor plans | Vector GeoJSON per level, stored by us. PDFs are not served. |
| 02 Q14 | Where the conversion script lives | `scripts/bim/`. |
| 02 Q15 | Element click opens the asset panel | After test T4. The table and the read endpoint are built now. |
| 02 Q16 | Asset pin height | At the level's elevation when a level is set, else on the ground. Frontend rule. |
| 03 O-1 | Module tables or `site_metric` | Module tables (D-tables). |
| 03 O-4 | Week and month as sums of days | Yes for trips and man-hours. Headcount is never summed. |
| 03 O-15 | Gateway software | MediaMTX is the candidate. The spike decides, and may pick a licensed server. |
| 04 D2 | Reading of the two roles | As D-roles. Project scope stays on. |
| 04 D4 | Model delivery through the API or by signed links | Through the API, with a model ticket. Storage stays private. |
| 04 D6 | Gateway ADR | ADR 0019. |
| 04 D7 | New audit actions | The list in section 8.10. |
| 04 D8 | CCTV notice and name overlay | Kept. Section 12.5. |

### 18.3 Where the research files disagreed

| Topic | The two views | Choice and reason |
|---|---|---|
| Camera snapshots | `01` shows a still picture on each tile. `04` says store no snapshot. | **No snapshots.** It is one of the safety rules that stay. A tile shows the name, the status and Play. |
| How a model file is uploaded | `02`: the browser writes to Blob with a signed link. `04`: storage has no public network access and only the worker writes served files. | **Through the API in blocks**, into `bim-incoming`. The worker moves checked files to `bim-served`. Storage stays private. |
| Where the materials file is parsed | `03`: in the API. `04`: in the worker. | **In the API, in a limited thread.** The audit row must be in the same transaction as the change, and the worker cannot write the audit log. |
| Session length | `03`: 10 minutes. `04`: 15 minutes. | **10 minutes** (D-cctv). |
| Trip records and plates | `01` lists single trips with plates and snapshots. `03` and `04` say counts only. | **Counts only** (D-counts). No trip list, no plates, no snapshots. |
| Trips per hour | `01` draws bars per hour for a day. `03` stores days. | **Days only** in step 1. Hourly bars come only if SkadAI reports hourly figures. |
| Permission keys | `02` and `03` propose new keys. `04` says none are needed. | **No new keys** (D-roles). |

### 18.4 Decisions made by the architect: proposed, for orchestrator review

| # | Decision | Reason |
|---|---|---|
| A-1 | Only `live` feeds (equipment, energy, trips, manpower) make a pin blink. A camera list, an uploaded sheet and a published model do not. | D-blink says "receiving live data from this site now". |
| A-2 | The freshness limit of a feed is `max(display.stale_after_seconds, 2 × its poll interval)`. | ADR 0013 rule 2, made general. An hourly feed would never be fresh under a plain 5 minutes. |
| A-3 | `core.project_module` is a stored read model written by the worker. | The map must not scan telemetry per request. It stores a time, not a judgement, so ADR 0013 rule 1 holds. |
| A-4 | `integration.daily_fact_day` records which days were read. | It is the only way to tell "the source reported an empty day" from "no data" (hard rule 1). |
| A-5 | A day of daily facts is replaced with a delete and an insert in one transaction. | The rows are restated aggregates, not synced business rows. Written into ADR 0020. |
| A-6 | Route B delivers one GLB per level plus a shell. | It gives the level picker without element ids. |
| A-7 | Zones and plans ride in a model version, including a `site` model with no 3D part. | One upload, check, publish and audit path for everything spatial. |
| A-8 | `core.zone` uniqueness moves to (`project_id`, `level_id`, `name`) among live rows. | Rooms repeat their names across levels. |
| A-9 | `media.stream_session` is a table with 90-day real deletion. | Caps and "who is watching now" need state. It names staff, so it is deleted for real. The audit log keeps the long record. |
| A-10 | The gateway asks the API on a private route to authorize a session. | It allows "60 s to start, 10 min session" and revocation. To be proved in P2-16. |
| A-11 | `materials.status_label` lets an admin pick a tone for a status word. | Like `telemetry.status_map`. Nexus never guesses what a word means. |
| A-12 | Playback is in the contract and switched off. | It follows a person through a day. Turn it on by a setting when it is wanted. |
| A-13 | Each camera has an `enabled` switch, off at first. | A per-camera stop, and cameras with an H.265 sub-stream would not play. |
| A-15 | Synced source files are a catalogue. A file becomes a model only when an admin tracks it, and a new source version becomes a draft that an admin publishes. | The BIM team's folders hold work in progress. Nexus should not show a half-done design by itself. |
| A-16 | The Autodesk webhook only wakes the sync job, and comes with the Azure stage. The timer is the base. | A webhook needs a public address, which the demo laptop does not have, and a poll is needed anyway to catch missed calls. |
| A-17 | The catalogue stores no name or email of the person who saved a version. | It is not needed to show a model. |
| A-14 | Manpower counting happens inside the connector package, and the worker job receives counts only. | The page type cannot carry a person, so a later change cannot leak one into the job, the logs or `sync_run`. |
