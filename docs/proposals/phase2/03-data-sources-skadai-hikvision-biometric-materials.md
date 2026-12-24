# Phase 2 proposal 03 · New data sources: SkadAI, Hikvision, biometric manpower, materials

- **Status:** proposal for review. Nothing here is built. Nothing here changes `docs/` rules until an ADR is accepted.
- **Amended:** ADR 0026 (accepted 2026-12-24, "automation first") wins over this file: nobody uploads, draws, types or links project data in phase 2. The materials upload is paused (the list comes from a system, P2-49), and no admin maps a source, places a camera or picks a status colour. See `docs/adr/0026-automation-first-no-manual-data-entry.md` and section 0 of `docs/sprints/P2.md`.
- **Date:** 2026-12-22
- **Author:** integration specialist (Fable planning team)
- **Goal:** a mid-January demo for Innovo Build, starting with Ghaf Woods, built as production code.
- **Research rule:** public documents only. No sign-ups, no trials, no contact with any vendor.
- **Scope:** backend only (connectors, worker jobs, tables, API data). Frontend engineers build the screens.

How to read the confidence marks:

- **[doc]** = read in an official vendor document. The URL is in section 12.
- **[3rd]** = from a forum, a blog or a copy of a manual. Check it on the real system.
- **[unknown]** = no public source found. It is in the vendor request list (section 10).

---

## 1. Summary

| Source | Recommended approach | Main blocker |
|---|---|---|
| **SkadAI** (trip reporting) | A `skadai` connector that reads **daily trip counts** once an hour and stores them per project and Dubai day. Week and month are sums of days, done in SQL. Until docs arrive, build against a sample export. | **No public information found at all.** We do not know what SkadAI is, or if it has an API. Ahmed must get the docs or a sample export. |
| **Hikvision** (CCTV) | Camera list through the worker. Video through **a media gateway that Nexus runs** (RTSP in, HLS or WebRTC out, H.264 sub-stream, no transcoding). The API gives the browser a **short-lived stream ticket**. No camera password ever reaches the browser. Camera events come later, by polling. | **The network path** from the site NVR to Azure (VPN, an outbound agent at the site, or Hikvision's cloud) and **which Hikvision product** is on site (HikCentral, NVR only, or Hik-Connect). |
| **Biometric** (manpower) | A connector per vendor that reads attendance, **counts in memory**, and stores only **counts per day, company and trade** plus man-hours. No names, no worker ids, no punches, no templates in Nexus. | **The vendor is unknown** (ZKTeco, Suprema, Hikvision, Anviz or other). Also: who defines "man-hours" (see open question O-3). |
| **Materials** | **Step 1:** an admin uploads the site store's sheet in a fixed template (the first write feature, admin only, audited). **Step 2:** the worker reads the same sheet from SharePoint. **Step 3:** an ERP connector when the ERP is known. | **No agreed template and no named owner** at the site store. The status must come from the store, not from Nexus (hard rule 1). |

Three things are true for all four:

1. **We have no keys.** Like DATOMS, each connector is built against recorded or sample data first (`fixtures/`), with a live switch that stays off.
2. **Only the worker calls a source.** The API and the browser never call SkadAI, the biometric system or Hikvision's API. Video is the one new path: the browser gets video from the Nexus media gateway, never from a camera.
3. **Two roles only** for the new parts: `admin` and `viewer`. Permission keys still exist per module, so hard rule 6 holds.

---

## 2. All sources into Nexus

```mermaid
flowchart LR
  subgraph Sources
    DAT[DATOMS API v4<br/>equipment, energy]
    SKA[SkadAI<br/>trip reporting]
    BIO[Biometric system<br/>attendance]
    HIK[Hikvision<br/>HikCentral or NVR]
    SHEET[Site store sheet<br/>upload or SharePoint]
  end

  subgraph Nexus on Azure UAE North
    WK[Worker<br/>leader lock, schedules, budgets]
    GW[Media gateway<br/>RTSP in, HLS or WebRTC out]
    DB[(PostgreSQL 16)]
    API[API /v1<br/>Entra JWT, admin or viewer]
  end

  WEB[Browser<br/>Nexus web app]

  DAT -->|poll 60 s| WK
  SKA -->|poll hourly, daily counts| WK
  BIO -->|poll 15 min, counted in memory| WK
  HIK -->|camera list hourly, events later| WK
  SHEET -->|step 2: Graph, on change| WK
  SHEET -.->|step 1: admin upload| API

  WK --> DB
  API --> DB
  HIK ==>|video, RTSP, private path| GW
  GW ==>|video, HTTPS, ticket needed| WEB
  WEB -->|REST + JWT| API
  API -.->|signs stream ticket| WEB
  GW -.->|checks ticket| API
```

Thick arrows are video. Thin arrows are data. Dotted arrows are control.

---

## 3. What fits the code we have, and what is new

### 3.1 What we reuse without change

| Existing part | Use for the new sources |
|---|---|
| `core.source_system` | One row per source: `skadai`, `hikvision`, a biometric code such as `biotime`, and `materials_sheet`. |
| `core.project_source` (ADR 0012) | Each source knows Ghaf Woods by its own id. One link row per source. No change to `core.project`. |
| `integration.link_todo` | A site, camera or company that cannot be linked goes to the admin's to-do list. No guessed links. |
| `integration.sync_run`, `integration.cursor`, `integration.api_call` | Every job run, every read mark and every outbound call is recorded per `source_system`. The admin health page shows the new sources with no new screen logic. |
| Leader lock, scheduler, abort signals | The new jobs are worker jobs like the others. One leader. No overlap. |
| `sanitizeErrorText` (`packages/connectors/core`) | All logged or stored errors of the new connectors go through it. |
| `events.event` | Camera events fit: `source_system`, `category`, `source_state`, `payload` are generic. |
| Feature flags | One flag per new module, so an unfinished module shows nothing. |

### 3.2 What does not fit, and the proposal

`SourceConnector` today describes a telemetry source: `listAssets`, `readLatest`, `listSites?`, `readEvents?`. Three of the four new sources have no assets and no latest readings. Forcing them into that interface would mean fake assets.

**Proposal: add small capability interfaces to `packages/connectors/core`. Do not change `SourceConnector`.**

```ts
// Sketch only. The architect and the datoms-integration owner fix the final names.
export interface DailyFactConnector {
  readonly sourceSystem: string;
  /** Site records of this source, for linking (ADR 0012). Optional. */
  listSites?(options?: { signal?: AbortSignal }): Promise<SourceSiteCatalogue>;
  /** Facts for whole source days, one page at a time. Labels are passed through as the source gives them. */
  readDailyFacts(window: { fromDay: string; toDay: string; siteExternalId?: string },
                 options?: { signal?: AbortSignal }): AsyncIterable<SourceDailyFactPage>;
}

export interface CameraConnector {
  readonly sourceSystem: string;
  listCameras(options?: { signal?: AbortSignal }): Promise<SourceCameraCatalogue>;
  /** Reuses the existing event types and rules of SourceConnector.readEvents (ADR 0015). Optional. */
  readEvents?(window: SourceEventWindow, options?: ReadEventsOptions): AsyncIterable<SourceEventPage>;
}

export interface SourceDailyFact {
  siteExternalId: string;
  day: string;                       // the source's own day, YYYY-MM-DD, with its time zone in the page
  metric: string;                    // as the source names it, for example 'trips' or 'headcount'
  dims: Record<string, string>;      // as reported: { company, trade } or { vehicleClass, direction, gate }
  value: number;
  final: boolean;                    // false while the day can still change
}
```

One package per source, the same rule as hard rule 2:

| Package | Holds |
|---|---|
| `packages/connectors/skadai` | Everything about SkadAI: HTTP client, mapping, fixtures, record script. |
| `packages/connectors/hikvision` | The Artemis signature, ISAPI digest auth, camera mapping, the RTSP URL builder, fixtures. |
| `packages/connectors/biometric-<vendor>` | The vendor's API, the **in-memory counting**, the fixture redactor. |
| `packages/connectors/materials-sheet` | The template, the parser and the validation. Used by the API (upload) and the worker (SharePoint). |

### 3.3 Mapping to project, asset and `site_metric`

| Data | Proposed home | Why |
|---|---|---|
| Trip counts per day | New table `trips.daily_count` | The data has dimensions (vehicle class, direction, gate). `telemetry.packet` holds one jsonb row per asset and time. Dimensions would become invented key names. |
| Manpower per day, company and trade | New table `manpower.daily_count` (drafted in `db/schema.sql`, FUTURE TABLES; this proposal adds `company` and `trade`) | Same reason. Also `rollup_5m` and `rollup_1h` mean nothing for a daily count (ADR 0009 says this is decided when the module is built). |
| Cameras | New table `media.camera` | A camera has no telemetry. As a `core.asset` it would be counted in "Total equipment" (category `other`) and appear in the equipment table. It keeps `project_id`, `building_id`, `level_id`, `zone_id`, `lat`, `lon`, `source_system`, `external_id`, `retired_at`, so the map and BIM links work the same way. |
| Camera online or offline | A column on `media.camera`, written on change, as the source reports it | Never a Nexus guess. No value means "—". |
| Camera events | `events.event` with `source_system = 'hikvision'` | Already generic. |
| Materials | New tables `materials.material_package` (drafted) and `materials.import` | Drafted in the roadmap. |
| A single site-level series, if a source gives one (for example "vehicles on site now") | `core.asset.kind = 'site_metric'` (ADR 0009) | This is what `site_metric` is for: one value over time for a whole site. |

**Decision to confirm (O-1):** this proposal uses module tables for daily facts and keeps `site_metric` for single time series. That follows roadmap rule 3 ("every new feature is a new module with its own tables"). It differs from the roadmap line that says daily counts "can" go in `site_metric`. The architect should accept or reverse this in an ADR before any table is created.

Rules for every new table (hard rules 3, 8, 9):

- Labels (`company`, `trade`, `vehicle_class`, `direction`, `gate`, `status`) are `text`, stored as the source sends them. No enum. No list in code.
- `source_system` on every row. `external_id` where the source has one.
- `day` is a `date` in Asia/Dubai. `received_at` and `source_updated_at` are `timestamptz` in UTC.
- Nothing is deleted. A corrected day replaces values in place and keeps `updated_at`. A removed material row gets `retired_at`.
- `db/migrations/0001_init.sql` is frozen. Each table is a new migration plus the `db/schema.sql` update.

### 3.4 Shared behaviour for all new connectors

This is the DATOMS client behaviour (`docs/07` section 4), made generic. Each connector must have it and test it.

| Topic | Rule |
|---|---|
| Budget | A per-source request budget with sliding windows. Until the vendor gives limits, use safe defaults: at most 1 request per second and 60 per minute per source. Every call is written to `integration.api_call`. |
| 429 | Wait `Retry-After`. Above 120 s, skip the tick and keep the pause. |
| 5xx, network | Backoff with jitter (1, 2, 4, 8 s; at most 5 tries). Then the run is `failed` and the schedule goes on. |
| 401 / 403 | The run is `failed`. That source pauses 15 minutes. Other sources are not touched. |
| Timeouts | 30 s per request. A tick that is still running is not started again. |
| Paging | Process and release each page. A walk that did not finish is "not complete": no read mark moves, nothing is retired. |
| Size | A response over 50 MB is an error and is not retried. |
| Fixtures | A record script saves real responses with a `meta` block. No request headers. No tokens. **Personal data is removed before the file is written** (section 6.5). |
| Live switch | `<SOURCE>_LIVE=true` is needed for real calls. Prod refuses to start a connector on fixtures. |
| Missing data | A day with no answer from the source is shown as "—" with the time of the last good read. Never 0. |
| User load | Screens read only the Nexus database. 5 users and 5,000 users cause the same number of source calls. (Video is the exception by nature; see 5.7.) |

---

## 4. SkadAI: trip reporting

### 4.1 What we found

**Nothing.** Four searches found no product, company, website or API named "SkadAI", "Skad AI", "SKAD" or "skad.ai" in the UAE or elsewhere. We cannot say what it is.

What the email tells us: "Trip reporting data (SkadAI: daily, weekly, monthly vehicular movement)". So it counts vehicle movements at a site. It may do this with gate cameras (plate reading), with trackers on vehicles, or another way. We do not know which.

One fact from the Hikvision research may matter. HikCentral has its own plate-reading record API (`POST /artemis/api/pms/v1/crossRecords/page`) **[doc]**. If SkadAI turns out to have no API, and the site gates have Hikvision plate cameras, that is a second possible source of vehicle passes. This is a fallback to check, not a plan.

### 4.2 Design that holds for any answer

We design for the smallest useful shape: **counts per site, per day, with the dimensions SkadAI reports.** The connector hides how they are fetched.

| If SkadAI offers | Then the connector |
|---|---|
| A REST API with daily summaries | Polls the summary endpoint. Best case. |
| A REST API with single trips only | Reads trips by time window and **stores trips only if O-2 says so**. Otherwise it counts them per day in memory and stores counts. Counting is then a Nexus calculation: see O-3. |
| Webhooks | Needs a public ingest endpoint in the API. That is new (no inbound source calls exist today) and needs an ADR. Prefer polling for January. |
| Only a scheduled export (CSV or Excel by email or SFTP) | The same import path as materials (section 7): a fixed file, parsed by the connector package. |
| Only a dashboard, no export | Not possible. Hard rule 1 forbids typing numbers in by hand as if they were source data. |

**Weekly and monthly:** stored data is per Dubai day. The API sums days for a week or a month. This is the same kind of step as the existing rollups (ADR 0007): a sum of source values, not a new measurement. If SkadAI's own weekly figure can differ from the sum of its days (for example unique vehicles per week), we must read SkadAI's weekly figure instead and store it as its own metric. This is in the vendor request list.

### 4.3 Polling, volume, failure

| Topic | Proposal |
|---|---|
| How often data changes | Each vehicle pass changes today's count. Finished days should not change, except for late corrections. |
| Poll | Every 60 minutes for today (`final = false`). At 00:30 Asia/Dubai, read yesterday again and mark it final. Each run also reads the last 3 days again, to catch corrections. |
| Calls | With a per-site endpoint: 500 sites × 24 = 12,000 calls a day. With an all-sites endpoint: 24 to 100 calls a day. Ask for the all-sites form. |
| Volume at 500 sites | 500 sites × about 10 vehicle classes × 2 directions × about 3 gates = at most 30,000 rows a day, about 11 million a year. Small. Monthly partitions are enough. If single trips were stored: 500 sites × 200 to 2,000 trips = 0.1 to 1 million rows a day. That needs daily partitions and a retention rule. |
| Rate limit | Unknown. Start at the safe default (section 3.4). |
| Source down | Screens show the last stored counts with their time. Today shows "as of hh:mm". The health page turns red after 2 missed polls. |
| Personal data | A plate number can identify a driver. **Do not store plates** unless a screen needs them and Ahmed agrees (O-2). |

### 4.4 Sequence

```mermaid
sequenceDiagram
  participant W as Worker (trips job, leader only)
  participant B as Budget (skadai)
  participant C as connectors/skadai
  participant S as SkadAI API
  participant DB as PostgreSQL
  W->>DB: read cursor (skadai / trips_sync) and linked sites
  W->>B: may I call?
  B-->>W: yes / wait
  loop today, then the last 3 days
    C->>S: GET daily trip summary (site, day)
    S-->>C: counts with their dimensions
    Note over C: 429 → wait Retry-After<br/>5xx → backoff + jitter<br/>401 → pause this source 15 min
  end
  C-->>W: SourceDailyFact pages (labels unchanged)
  W->>DB: unknown site id → integration.link_todo (no guess)
  W->>DB: upsert trips.daily_count by (project, day, dimensions), then set final for closed days
  W->>DB: move cursor only after a complete walk
  W->>DB: insert integration.sync_run
```

### 4.5 Table sketch

`trips.daily_count`: `project_id`, `source_system`, `day` (Dubai date), `vehicle_class`, `direction`, `gate` (all text, as reported, `''` when the source has no such dimension), `trips` (int), `is_final`, `source_updated_at`, `received_at`, `updated_at`. Primary key: `(project_id, source_system, day, vehicle_class, direction, gate)`.

### 4.6 API data the screens need

All under `withProjectScope`. Permission `trips.read` (admin and viewer).

| Endpoint | Returns |
|---|---|
| `GET /v1/projects/{id}/trips/summary?date=YYYY-MM-DD` | Today (or the given day), this week and this month: total trips, the split by each dimension the source reports, `asOf`, and `isFinal`. Missing days are listed, not filled. |
| `GET /v1/projects/{id}/trips/series?from=&to=&bucket=day\|week\|month&groupBy=` | One row per bucket and group value, for the chart. `groupBy` accepts only dimension names found in the data. |
| `GET /v1/projects/{id}/trips/dimensions` | The dimension names and values seen for this project, so the screen builds its filters from data (hard rule 3). |

### 4.7 Sample data to record

- One real answer for **one day** of Ghaf Woods, and one for a **30-day range**.
- The site list (ids and names), to link Ghaf Woods.
- An answer for a day with **no trips** and one for a **day in the future** (to see what "no data" looks like).
- The error bodies for a bad key and for too many requests.
- If the only output is a file: one real export file per report type (daily, weekly, monthly).

---

## 5. Hikvision: CCTV

### 5.1 The three Hikvision integration surfaces

| Surface | What it is | Where it runs | Auth | Use for Nexus |
|---|---|---|---|---|
| **HikCentral Professional OpenAPI ("Artemis")** | A REST API on a HikCentral server that manages many NVRs and cameras **[doc]** | A Windows server that Innovo or its installer runs | App key and secret. Every request is signed (`X-Ca-Key`, `X-Ca-Signature`, `X-Ca-Timestamp`, `X-Ca-Nonce`) **[doc]** | Best choice **if Innovo has HikCentral**. One API for all sites. |
| **ISAPI** | An HTTP API on each NVR and camera. RTSP for video **[doc]** | On the device | HTTP digest, with a device user and password **[doc]** | The fallback when there is only an NVR. One connection per NVR. |
| **Hik-Connect for Teams OpenAPI** | Hikvision's cloud. Devices register outbound. **[doc]** | Hikvision's cloud | App key and secret from the Team portal **[doc]** | No VPN needed. But video and metadata pass through Hikvision's cloud. Data-residency decision for Ahmed (O-9). |

Hik-Partner Pro is the installer's tool for the same cloud. It is not an API for us.

Facts read in the HikCentral Professional OpenAPI Developer Guide (V2.5.1, January 2024) **[doc]**:

- **Camera list:** `POST /artemis/api/resource/v1/cameras`. Page size up to 500. The guide says to pull the list once, store it, and not pull it often.
- **Live URL:** `POST /artemis/api/video/v1/cameras/previewURLs` (one camera) and `/v2/cameras/previewURLs` (batch). Parameters: `cameraIndexCode`, `streamType` (0 main, 1 sub), `protocol` (`rtsp` default, `rtsp_s`, `websocket`, `websocket_s`, `hls`, `rtmp`), `transmode` (0 UDP, 1 TCP).
- **Playback URL:** `POST /artemis/api/video/v1/cameras/playbackURLs` with `beginTime` and `endTime` in device time (ISO 8601). Protocols as above. HLS playback needs certain storage versions.
- **HLS and RTMP carry H.264 only.** Audio must be AAC.
- **Plain `rtsp` URLs are for Hikvision's own players** (they need the SDK or plug-in). **`rtsp_s` is "standard RTSP"** for open-source players. This is the one a gateway uses.
- **Hikvision's browser players:** a web plug-in (`HCVideoSDKWebControl.exe`, installed on the PC) and a no-plug-in "JsDecoder" over WebSocket. The guide says the SDK, the plug-in and JsDecoder **support Windows only**, and that the plug-in and JsDecoder do live view and playback only.
- **Events:** subscribe with `POST /artemis/api/eventService/v1/eventSubscriptionByEventTypes`. HikCentral then calls our URL (`eventDest`, HTTP or HTTPS). Or search with `POST /artemis/api/eventService/v1/eventRecords/page`.
- **Other record searches:** access-control swipes (`/artemis/api/acs/v1/door/events`) and plate records (`/artemis/api/pms/v1/crossRecords/page`).
- **Clip download:** at most one minute per request; at most about 50 at once.
- **Not found in the guide:** how long a stream URL stays valid, and API rate limits. Both are in the vendor request list. A blog says about 5 minutes for URL life **[3rd]**.
- The OpenAPI is a separate install that must match the HikCentral version. The current docs and SDKs are behind the partner portal (`tpp.hikvision.com`) **[doc]**.

Facts for ISAPI:

- Live RTSP: `rtsp://<host>:554/ISAPI/Streaming/channels/<ID>`; `101` is channel 1 main stream, `102` is channel 1 sub-stream **[doc]**. Many devices also accept `/Streaming/Channels/101` **[3rd]**.
- Hikvision recommends digest for RTSP authentication **[doc]**.
- Playback by RTSP uses `/Streaming/tracks/<id>` with start and end times **[3rd]**.
- Events: a long-lived stream at `/ISAPI/Event/notification/alertStream`, or the device posts to a server set in `/ISAPI/Event/notification/httpHosts`. Support differs by model and firmware **[3rd]**.

Facts for Hik-Connect for Teams **[doc]** (partner page; details are behind a login):

- Device and area lists, live view and playback (from the device or from cloud storage), alarms by pull or by webhook.
- "Standard HLS and RTMP are supported", plus the JsDecoder kit for the browser.
- "No additional fees for OpenAPI license."

### 5.2 How can a browser show live video safely?

A browser cannot play RTSP. Something must convert it. The options:

| Option | How it works | Camera secrets in the browser? | Needs | Verdict |
|---|---|---|---|---|
| **A. A gateway Nexus runs** (RTSP in; HLS or WebRTC out) | The gateway pulls the H.264 sub-stream and repackages it. No transcoding. The browser plays it with a standard player. | **No.** The gateway holds the RTSP credentials. The browser holds a 60-second ticket. | A private network path from the gateway to the NVR or HikCentral. One small service to run. | **Recommended.** Vendor-neutral. Works on any OS and phone. The same path serves other camera brands later. |
| **B. Hikvision JsDecoder or web SDK** | The browser opens a WebSocket to HikCentral's streaming server with a URL from `previewURLs`. | The URL and its auth blob reach the browser. | The browser must reach the HikCentral streaming server. So that server is on the internet, or every user is on VPN. Windows only, per the guide. Frontend tied to a vendor SDK. | Not recommended. |
| **C. Hikvision plug-in** | A program installed on each PC. | Same as B. | Install on every PC. No phones or tablets. | Rejected. Nexus must work on desktop, tablet and mobile. |
| **D. HikCentral HLS URL given to the browser** | `previewURLs` with `protocol: hls`. | The URL reaches the browser. Its lifetime is not documented. | The HikCentral streaming server must be reachable by browsers. H.264 only. | Possible as a stop-gap only inside the office network. Not for production. |
| **E. Embed the HikCentral web client** (iframe) | Show Hikvision's own page inside Nexus. | Users need Hikvision accounts, or a shared one. | Hikvision login, not Entra. Often needs the plug-in. Frame blocking. No audit in Nexus. | Rejected. |
| **F. Hik-Connect cloud stream** | The API asks the Hik-Connect cloud for a stream address. | A cloud stream token reaches the browser. | Cameras added to an Innovo Team account. Video passes through Hikvision's cloud. | A real option when no VPN is possible. Needs Ahmed's decision on data residency (O-9). Details are not public. |

**Why A:** it is the only option where no Hikvision address, URL or secret leaves our network, where Entra decides who may watch, and where Nexus can end a stream when access is removed.

### 5.3 The gateway

- **Software:** an open-source media server that reads RTSP on demand and serves HLS and WebRTC. MediaMTX is the candidate: it supports reader authentication with a JWT checked against a JWKS URL, or a call to an HTTP endpoint for every session **[doc]**. `go2rtc` is the alternative. The choice is made in a one-day spike and written in an ADR.
- **HLS or WebRTC:**

  | | HLS (low-latency mode where possible) | WebRTC (WHEP) |
  |---|---|---|
  | Delay | About 2 to 10 s | Under 1 s |
  | Network | HTTPS only. Works behind any proxy. | Needs UDP, or TCP as a fallback. Azure Container Apps ingress has HTTP and TCP only, no UDP **[doc]**. |
  | Player | `hls.js`, a standard library | The browser's own WebRTC |
  | Codec | H.264 | H.264 |

  **Proposal: HLS first.** A site camera does not need sub-second delay, and HLS runs on the hosting we already have. Add WebRTC later if users ask for it.
- **Codec rule:** the browser needs **H.264**. Many Hikvision cameras ship with H.265 or "H.265+". The gateway does **not** transcode (transcoding costs about one CPU core per stream). So the **sub-stream of every camera must be set to H.264, with "+" smart coding off**. This is a site setting to request (section 10).
- **Sub-stream by default** for tiles and normal viewing. Main stream only for one camera at a time in full screen.
- **On demand only.** The gateway opens the RTSP pull when the first viewer arrives and closes it soon after the last one leaves. One pull per camera, however many people watch.
- **No video is stored in Nexus.** Recordings stay on the NVR. Playback is a second on-demand RTSP pull with a start and end time.

### 5.4 Tickets: how the browser is allowed to watch

1. The browser asks the API for a ticket for one camera (`POST …/stream-tickets`).
2. The API checks the Entra JWT, the permission (`cctv.view`), and that the camera's project is in the user's scope. Out of scope gives 404.
3. The API writes `audit.log` (who, which camera, live or playback, the time range).
4. The API signs a JWT with its own key: camera path, read-only, user id, **expiry 60 s**.
5. The browser sends the ticket to the gateway in the `Authorization: Bearer` header. The gateway verifies it and starts the stream.
6. A session lasts at most 10 minutes. The player asks for a new ticket before that. So removed access ends within 10 minutes.

The ticket names one camera path. It cannot be used for another camera. The RTSP URL, the NVR address and the device password are never in any API answer.

### 5.5 The video path

```mermaid
flowchart LR
  subgraph Site
    CAM[Cameras] --> NVR[NVR or HikCentral<br/>recordings stay here]
  end
  subgraph Private path
    P1[Option 1: site-to-site VPN]
    P2[Option 2: outbound agent at the site<br/>publishes to the gateway on demand]
    P3[Option 3: Innovo HQ HikCentral<br/>already connected to the sites]
  end
  subgraph Azure UAE North
    GW[Media gateway<br/>holds RTSP credentials from Key Vault]
    API[Nexus API]
  end
  B[Browser<br/>hls.js player]

  NVR --- P1 --- GW
  NVR --- P2 --- GW
  NVR --- P3 --- GW
  B -->|1. ticket request + Entra JWT| API
  API -->|2. 60 s ticket| B
  B -->|3. HTTPS + ticket| GW
  GW -->|4. H.264 segments| B
```

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as Nexus API
  participant DB as PostgreSQL
  participant G as Media gateway
  participant N as NVR / HikCentral (private network)
  B->>A: POST /v1/projects/{id}/cameras/{cameraId}/stream-tickets {mode: live}
  A->>A: Entra JWT → permission cctv.view → project in scope (else 404)
  A->>DB: read media.camera (gateway path), then write audit.log
  A-->>B: {url, protocol: hls, ticket, expiresAt (60 s)}
  B->>G: GET playlist (Authorization: Bearer ticket)
  G->>G: verify signature, expiry and camera path
  alt first viewer of this camera
    G->>N: RTSP DESCRIBE / SETUP / PLAY (sub-stream, digest auth, TCP)
    N-->>G: H.264 stream
  end
  G-->>B: HLS playlist and segments
  loop before the session ends (10 min at most)
    B->>A: new ticket (same checks, so removed access ends here)
    A-->>B: new ticket
  end
  Note over G,N: last viewer leaves → the gateway closes the RTSP pull after a short wait
```

**Playback** is the same sequence with `{mode: playback, from, to}`. The API limits one request to a range such as 1 hour. The gateway pulls the recording from the NVR for that range.

### 5.6 Network path from the site to Azure

| Option | How | Good | Bad |
|---|---|---|---|
| **Site-to-site VPN** | An IPsec tunnel from the site router to an Azure VPN gateway | Standard. Also carries the biometric system if that is on site. | Needs a router that can do it and a fixed public address. Many sites use 4G or 5G behind carrier NAT. A gateway fee per hour. |
| **Outbound agent at the site** | A small box or VM at the site runs the same media software. It dials **out** to the cloud gateway and publishes a camera only when asked. | No inbound port at the site. Works behind carrier NAT. Camera passwords stay on the site. | One more thing to install and keep alive on each site. |
| **Through an HQ HikCentral** | If Innovo already connects the sites to a central HikCentral, only HQ needs a path to Azure. | One path for all sites. | Only true if that setup exists. Video crosses two hops. |
| **Hik-Connect cloud** | Devices already dial out to Hikvision's cloud. | Nothing to install. | Video goes through a third party. Region and terms unknown. |

We cannot choose without knowing what Ghaf Woods has (O-7, O-8). For the demo, any one of these for one site is enough. The software design is the same for all: the gateway reads RTSP from an address it can reach.

**Never** open the NVR's port 554 or 80 to the internet.

### 5.7 Bandwidth and cost drivers

Video is the one place where the number of viewers matters. The numbers below are planning figures, not measurements.

| Stream | Typical bitrate | Data per camera-hour |
|---|---|---|
| Sub-stream (about 640×360, H.264) | 0.3 to 1 Mbps | 135 to 450 MB |
| Main stream (4 MP, H.264) | 4 to 8 Mbps | 1.8 to 3.6 GB |

- **Site uplink** is the first limit. A 4×4 wall of sub-streams is up to 16 Mbps leaving the site. One main stream alone can be 8 Mbps. On a 4G site link this is the bottleneck. The gateway pulls each camera once, so 50 viewers cost the site the same as 1.
- **Azure egress** is paid per GB sent to browsers. Here viewers do multiply: 10 viewers of one sub-stream for one hour is up to 4.5 GB.
- **Gateway compute** is small without transcoding. It grows with the number of open sessions.
- **VPN gateway** has an hourly fee per gateway, plus the site's own line.
- **Controls to build in:** sub-stream by default; a cap on tiles per page (for example 4, set in `core.setting`); a session limit of 10 minutes with "still watching?"; a cap on sessions per user and per site; close idle pulls; no auto-play on the project page.
- **At 500 sites** with 16 to 64 cameras each, the catalogue is 8,000 to 32,000 cameras. That is a small table. Streams exist only while someone watches. Gateways scale by site group, not one per site.

### 5.8 Camera list and status (worker)

| Topic | Proposal |
|---|---|
| Source | HikCentral: `POST /artemis/api/resource/v1/cameras`, 500 per page. NVR only: `GET /ISAPI/Streaming/channels` per NVR (the NVR list itself is then admin data, since no source lists NVRs). |
| Poll | On start, then every 60 minutes. Cameras change rarely. The guide asks for few calls. |
| Linking | A HikCentral "region" or "site" is the source site. It is linked to a Nexus project through `core.project_source`. Unlinked cameras go to `integration.link_todo`. |
| Position | Cameras rarely carry coordinates. An admin places a camera on the map or assigns a zone. This is admin data in Nexus, not a guess: empty until set. |
| Status | Online or offline as HikCentral reports it, read with the list. Written on change only. |
| Retire | A camera missing from 2 complete walks gets `retired_at`. Never deleted. |
| Failure | List fails → keep the stored list, health page shows the age. A stream fails → the API answers with a clear code (`camera_unreachable`), never a fake picture. |

```mermaid
sequenceDiagram
  participant W as Worker (camera-catalogue job, leader only)
  participant C as connectors/hikvision
  participant H as HikCentral OpenAPI (private network)
  participant DB as PostgreSQL
  W->>C: listCameras()
  loop pages of 500
    C->>H: POST /artemis/api/resource/v1/cameras (signed: X-Ca-Key, X-Ca-Signature)
    H-->>C: cameras (index code, name, region, status)
  end
  C-->>W: SourceCamera[] + complete flag
  W->>DB: upsert media.camera by (source_system, external_id), status on change only
  W->>DB: unknown region → integration.link_todo
  W->>DB: complete walk only: retire cameras missing twice
  W->>DB: insert integration.sync_run
  opt events enabled (later)
    W->>C: readEvents(window)
    C->>H: POST /artemis/api/eventService/v1/eventRecords/page
    H-->>C: event records
    W->>DB: insert events.event (source_system hikvision, as reported)
  end
```

### 5.9 Camera events (later, not for January)

- **Poll first.** `eventRecords/page` with a time window fits the existing `readEvents` contract (ADR 0015). No inbound endpoint is needed.
- **Push later.** `eventSubscriptionByEventTypes` makes HikCentral call our URL. That needs a new public ingest endpoint, a way to prove the caller is HikCentral, and an ADR. The roadmap already names this pattern (ingest endpoint plus a queue).
- **Choose event types.** Motion events can be thousands a day per camera. Subscribe only to the types Innovo names (for example line crossing at a gate, or AI safety events).
- **Hard rule 1 holds.** Category, state and text are stored as reported. Nexus adds no severity.
- **Pictures in events** show people. Store the reference, not the picture, unless Ahmed decides otherwise (O-10).

### 5.10 API data the screens need

| Endpoint | Permission | Returns |
|---|---|---|
| `GET /v1/projects/{id}/cameras` | `cctv.view` | `id`, `name`, `status` as reported and `statusAt`, `lat`/`lon` or null, `buildingId`/`levelId`/`zoneId` or null, `canPlayback`. No address, no channel number, no source URL. |
| `POST /v1/projects/{id}/cameras/{cameraId}/stream-tickets` | `cctv.view` (live), `cctv.playback` (playback) | Body `{mode: 'live' \| 'playback', quality: 'sub' \| 'main', from?, to?}`. Answer `{url, protocol, ticket, expiresAt, sessionEndsAt}`. Rate-limited per user. Audited. |
| `PATCH /v1/admin/cameras/{cameraId}` | `admin.projects.manage` | Admin sets the map position, zone and display order. Audited. |
| `GET /v1/projects/{id}/events?sourceSystem=hikvision` (later) | `events.read` | The existing events list, filtered. |

`cctv.view` exists already as a reserved key. With two roles: viewer gets `cctv.view`; whether viewer also gets `cctv.playback` is O-6.

### 5.11 Security list for video

- Camera and NVR passwords live in Key Vault, are read only by the gateway or the site agent, and are never logged.
- A separate, **view-only** device user for Nexus on every NVR. No PTZ, no configuration, no door control. Nexus stays read-only.
- The gateway's management API is not reachable from the internet.
- Tickets: signed, 60 s, one camera path, read-only. Sessions: 10 minutes at most.
- Every ticket is in `audit.log`. Video shows people, so it is personal data: site signs and Innovo's CCTV policy must cover viewing through Nexus (O-10).
- No recording, snapshot or download endpoint in this phase.
- CORS on the gateway allows only the Nexus web origin.

### 5.12 Sample data to record

- `resource/v1/cameras` answer for Ghaf Woods (names may need redaction if they contain people's names).
- One `previewURLs` answer for `rtsp_s` and one for `hls`, with the URL host masked, to learn the URL shape and lifetime.
- One `playbackURLs` answer.
- One page of `eventRecords/page`.
- The stream settings of one camera (codec, resolution, bitrate of main and sub-stream).
- A 30-second H.264 test clip from one sub-stream, to run the gateway in CI without a camera. It must show no people (a wall or the sky), or use a public test pattern instead.

---

## 6. Biometric system: manpower

### 6.1 Systems common on UAE sites and their APIs

| System | API | Auth | Useful endpoints | Confidence |
|---|---|---|---|---|
| **ZKTeco BioTime / ZKBio Time** | REST on the customer's server. Built-in docs at `http://<server>/api/docs/`. | `POST /jwt-api-token-auth/` (header `Authorization: JWT …`) or `POST /api-token-auth/` (`Token …`) | `GET /personnel/api/employees/`, `GET /iclock/api/transactions/` (punches, paged). Punch rows carry an employee code, punch time, state, verify type and terminal. | **[3rd]** (copies of the BioTime 8.5 API manual, Odoo's connector docs) |
| **Suprema BioStar 2** | REST on the customer's server ("new local API") | `POST /api/login`; the session id comes back in the `bs-session-id` header; default timeout 1 hour | `POST /api/events/search` (needs `limit`). Use the device time, not `server_datetime`, for when a punch happened. A separate time-attendance API exists. | **[doc]** (Suprema support articles) |
| **Hikvision access control** | HikCentral OpenAPI, or ISAPI on a terminal | As in section 5.1 | HikCentral: `POST /artemis/api/acs/v1/door/events`. Terminal: `POST /ISAPI/AccessControl/AcsEvent?format=json` (paged; users report gaps when paging). | **[doc]** for HikCentral, **[3rd]** for ISAPI |
| **Anviz CrossChex Cloud** | Cloud REST (`api.<region>.crosschexcloud.com`) | Token from an API key and secret | Attendance records; a webhook option. Records are kept about 6 months. | **[3rd]** (Anviz community forum) |
| **Others** (WakeCap, labour-camp or gate turnstile systems, HR or payroll systems) | Unknown until named | | | **[unknown]** |

If the workers' system is Hikvision, one connector package serves CCTV and manpower. That is a reason to ask early (O-11).

### 6.2 What Nexus stores, and what it never stores

**Stored (aggregates only):** per project, per Dubai day, per company, per trade: `headcount` and, if the source can give it, `man_hours`. Plus the time of the last read.

**Never stored, never logged, never in fixtures:**

| Field | Personal data? | Note |
|---|---|---|
| Fingerprint template, face template, palm or iris data | **Yes, sensitive.** Biometric data is "sensitive personal data" under UAE Federal Decree-Law 45 of 2021. | Nexus **never calls** an endpoint that returns these. The API account must not be allowed to. |
| Face photo, punch photo | **Yes, sensitive** (a face image can identify a person) | Never requested. |
| Name, employee code, badge or card number | **Yes** | Read only when needed to count a person once. Kept in memory for the length of one job run. |
| Emirates ID, passport, labour card, visa data, nationality, date of birth, phone, address | **Yes** (some sensitive) | Never requested. Not needed for a count. |
| A single punch (person + time + gate) | **Yes** (where a person was and when) | Read, counted, dropped. |
| Company, trade | No, on their own | Stored as labels. |
| Count per day, company and trade | No, in general | **Small numbers can point to one person** (a company with one welder). Internal users only; acceptable, but stated here so it is a decision and not an accident (O-5). |

### 6.3 How the counting works

Best case: **the source has a daily summary** (headcount and hours per department). Then Nexus stores what the source reports and calculates nothing. Ask for this first.

Otherwise the connector reads punches and counts:

1. Read the employee list: employee code → company and trade. Which source field means "company" and which means "trade" is set per source in `core.setting` (for example `department` → company, `position` → trade). It is not in code (hard rule 3).
2. Read the day's punches, page by page.
3. In memory: `headcount` = the number of different people with at least one punch that day, per company and trade.
4. Drop the people. Write only the counts. **Replace the whole day** each run: the run is safe to repeat, and no person id is needed to avoid double counting.
5. Run again for the last 3 days, for late device uploads.

**This is a Nexus calculation.** Hard rule 1 says never invent calculated values. Counting different people is simple, but **man-hours are not**: first-in to last-out? Minus breaks? Night shifts across midnight? Missing out-punch? The biometric system's own attendance module already answers these with the site's shift rules. So:

- **Proposal:** take man-hours **only** from the source's own attendance report. If the source has none, show headcount and show man-hours as "—". Do not write Nexus shift rules. (O-3)
- "Direct" and "subcontractor" (Info Box 1 in the roadmap) are shown only if the source marks them. Nexus does not keep a list of which company is direct.
- Safe man-hours and LTIFR are HSE figures. No biometric system has them. They stay out until an HSE source exists.

### 6.4 Polling, volume, failure

| Topic | Proposal |
|---|---|
| How often data changes | At every punch. Most punches fall at shift start and end. Devices that were offline upload late, sometimes a day later. |
| Poll | Every 15 minutes for today (`is_final = false`). At 02:00 Asia/Dubai, close yesterday and read the last 3 days again. Night shifts: a day is the Dubai calendar day of the punch unless the source's report says otherwise. |
| Volume read | A site of 1,000 workers gives about 2,000 to 4,000 punches a day. 500 sites: 1 to 2 million punches a day, read in pages per site and dropped. Read "punches since the last read" where the API allows it, then recount the day from the source at the nightly close. |
| Volume stored | About 20 companies × 3 to 15 trades with people in them = about 60 rows per site and day. 500 sites: 30,000 rows a day, 11 million a year. Small. |
| Where the system runs | BioTime and BioStar are usually **on a server at the site or at HQ**, not in the cloud. The worker needs the same private path as video (section 5.6). |
| Rate limits | Not published. Use the safe default. Page size as large as the source allows. |
| Source down | Keep the last counts with their time. Today shows "as of hh:mm". No estimate. |
| Session expiry | BioStar sessions end after 1 hour: log in again on 401, once, then treat as an auth failure. |

### 6.5 Fixtures without personal data

The record script must make the file safe **before** it is written, the same idea as `redactFixtureCoordinates` for DATOMS:

- Replace every employee code with a random code that is stable inside one file.
- Remove names, photos, card numbers, ID numbers, phone numbers and any field not on an allow-list.
- Keep company and trade labels (replace company names with "Company A/B/C" if Ahmed wants; O-5).
- Shift all times by a random number of whole days.
- A unit test fails if a fixture has a field outside the allow-list.

### 6.6 Sequence

```mermaid
sequenceDiagram
  participant W as Worker (manpower job, leader only)
  participant C as connectors/biometric-vendor
  participant S as Biometric server (private network)
  participant DB as PostgreSQL
  W->>DB: read cursor, linked sites, field mapping (company, trade)
  C->>S: log in (token or session)
  alt the source has a daily attendance report
    C->>S: GET daily report (site, day)
    S-->>C: headcount and hours per department
  else punches only
    C->>S: GET employees (code, department, position) — paged
    loop pages of punches for the day
      C->>S: GET transactions (from, to, page)
      S-->>C: punches (employee code, time, device)
    end
    Note over C: count different people per company and trade IN MEMORY<br/>then drop every code, name and punch
  end
  C-->>W: SourceDailyFact pages (counts only)
  W->>DB: replace manpower.daily_count for (project, day)
  W->>DB: insert integration.sync_run (counts only, no personal data in details or logs)
```

### 6.7 Table sketch

`manpower.daily_count`: `project_id`, `source_system`, `day` (Dubai date), `company`, `trade` (text, as reported, `''` when unknown), `headcount` (int), `man_hours` (numeric, null when the source gives none), `is_final`, `source_updated_at`, `received_at`, `updated_at`. Primary key: `(project_id, source_system, day, company, trade)`.

### 6.8 API data the screens need

Permission `manpower.read` (admin and viewer). All under `withProjectScope`.

| Endpoint | Returns |
|---|---|
| `GET /v1/projects/{id}/manpower/summary?date=` | Headcount for the day; man-hours or null; the split by company and by trade; `asOf`; `isFinal`. |
| `GET /v1/projects/{id}/manpower/series?from=&to=&bucket=day\|week\|month&groupBy=company\|trade` | Rows for the trend chart. For week and month: **man-hours are summed; headcount is given as the daily values** (a sum of daily headcounts is not a headcount, so the API does not produce one). |
| `GET /v1/projects/{id}/manpower/dimensions` | The companies and trades seen in the data. |

### 6.9 Sample data to record

- The employee list answer (redacted as in 6.5).
- One full day of punches for Ghaf Woods (redacted).
- The source's own daily attendance report for the same day, if it has one. We then compare our count with theirs.
- A day with a night shift and a day with a missing out-punch.
- The login answer shape (headers only, no secret values).

---

## 7. Materials: long-lead tracking

### 7.1 The options

| Option | What it needs | Good | Bad |
|---|---|---|---|
| **A. Admin uploads the store's sheet** (`.xlsx` or `.csv`, fixed template) | An agreed template. One upload endpoint, admin only. A parser with strict checks. | No access to anything. Can be ready for January. The store keeps working in Excel. | A person must upload. Data is as fresh as the last upload. **It is the first write feature in Nexus.** |
| **B. The worker reads the sheet from SharePoint or OneDrive** (Microsoft Graph) | An Entra app permission limited to one site or file (`Sites.Selected`) and admin consent. An ADR: ADR 0008 says Nexus does not call Graph today. | No manual step. Same template and parser as A. | Needs Ahmed's Entra work, which is parked for the DevOps stage. People can break the template; the import must fail safely. |
| **C. ERP API** | The ERP name, an API or a database view, a service account, and the purchase-order fields. | The true source. No double entry. | The ERP is unknown. ERP projects are slow. Long-lead status ("possible delay") is often not in the ERP at all. |
| **D. Entry in Nexus** (forms) | Create, edit and retire endpoints, validation, audit, and screens from the frontend team. | No file. One place. | The largest change: Nexus becomes a system of record. Most frontend work. Double entry if the store keeps its sheet. |

### 7.2 Recommendation

1. **January: option A.** The store's coordinator (the email names Royston) agrees the template. An admin uploads it.
2. **Next: option B**, with the same template and parser, when the DevOps stage opens.
3. **Later: option C** if Innovo names an ERP that holds this data. The table is the same; only the connector changes.
4. **Option D only if** Innovo decides Nexus should replace the sheet. That is a product decision, not an integration one.

"Read-only" in the Nexus rules means no control of devices and no invented data. An admin importing the store's own file does not break that, but it is new, so it needs a short ADR (O-12).

### 7.3 The template

Columns come from the roadmap (Info Box 4). The store reports the status. **Nexus never works out "delayed" from dates** (hard rule 1).

| Column | Required | Note |
|---|---|---|
| Serial No | yes | The row's identity inside a project (`external_id`). Must not change between uploads. |
| Package | yes | |
| Description | no | |
| Supplier | no | A company name. Not personal data. |
| LPO number | no | |
| Order date | no | A date. |
| Required-on-site date | no | A date. |
| Expected delivery date | no | If the store tracks it. |
| Status | yes | Text as the store writes it. The values come from the data, not from code. |
| Last update | no | The store's own date for the row. |
| Remarks | no | Free text. Plain text only. |

No person names, phone numbers or prices are needed. The template should not have such columns.

### 7.4 Import rules

- The file is checked **in full** before anything is written. Any bad row rejects the whole file with a list of row numbers and reasons. No half imports.
- One import **replaces the picture** for that project: rows in the file are inserted or updated by `(project_id, source_system, serial_no)`; rows missing from the file get `retired_at` (never deleted). A returning serial number is un-retired.
- Safety stop: if an import would retire more than a set share of the rows (for example 30%), it asks the admin to confirm. This protects against a half-empty file.
- Every import is a row in `materials.import`: who, when, file name, a hash of the file, counts (new, changed, retired, unchanged), and the errors if rejected. Also `audit.log`.
- File limits: 5 MB, `.xlsx` or `.csv` only, no macros (`.xlsm` refused), formulas are read as their stored values, a row cap (for example 20,000), a cell length cap. The parser runs with a zip-size guard.
- Cells that start with `=`, `+`, `-` or `@` are stored as text and escaped again in any CSV export (the existing CSV export rule).
- Dates must be real dates or ISO text. An unreadable date rejects the row; it is never guessed.

### 7.5 Polling, volume, failure

| Topic | Proposal |
|---|---|
| How often data changes | Slowly. Long-lead items change status a few times a week. |
| Option A | No poll. The screen shows "last import: date, by whom". |
| Option B | Ask Graph for the file's change tag every 15 minutes. Download and import only when it changed. A failed import keeps the old data and shows on the health page. |
| Volume at 500 sites | 50 to 500 tracked rows per site: 25,000 to 250,000 rows in total. One import is a few hundred rows. Tiny. |
| Failure | A rejected file changes nothing. The admin sees why. |

### 7.6 Sequence

```mermaid
sequenceDiagram
  participant S as Site store (Excel template)
  participant U as Admin (browser)
  participant A as Nexus API
  participant P as connectors/materials-sheet (parser)
  participant DB as PostgreSQL
  participant W as Worker (step 2 only)
  participant G as Microsoft Graph (step 2 only)

  S-->>U: the updated sheet
  U->>A: POST /v1/admin/projects/{id}/materials/imports (file, Entra JWT)
  A->>A: permission materials.import, project exists, size and type checks
  A->>P: parse and validate the whole file
  alt any row is bad
    P-->>A: errors (row, column, reason)
    A->>DB: insert materials.import (rejected) + audit.log
    A-->>U: 422 with the error list — nothing changed
  else all rows are good
    P-->>A: rows
    A->>DB: one transaction: upsert rows, retire missing rows, insert materials.import + audit.log
    A-->>U: 201 with counts (new, changed, retired, unchanged)
  end

  opt step 2: SharePoint, no upload
    W->>G: GET file metadata (change tag)
    G-->>W: changed?
    W->>G: GET file content (only if changed)
    W->>P: the same parse and validate
    W->>DB: the same transaction, then integration.sync_run
  end
```

### 7.7 Table sketch

- `materials.material_package`: `id`, `project_id`, `source_system`, `external_id` (the serial number), `serial_no`, `package`, `description`, `supplier`, `lpo_number`, `order_date`, `required_on_site_date`, `expected_delivery_date`, `source_state` (the status as written), `source_updated_at` (the store's "last update"), `remarks`, `building_id` / `level_id` / `zone_id` (nullable, BIM-ready), `last_import_id`, `retired_at`, `created_at`, `updated_at`. Unique: `(project_id, source_system, external_id)`.
- `materials.import`: `id`, `project_id`, `source_system`, `file_name`, `file_sha256`, `status` (`applied` or `rejected`), `counts` (jsonb), `errors` (jsonb), `imported_by`, `imported_at`.

### 7.8 API data the screens need

| Endpoint | Permission | Returns |
|---|---|---|
| `GET /v1/projects/{id}/materials/summary` | `materials.read` | The total and a count per status value **as found in the data**, plus `lastImportAt`. The box shows whatever statuses the store uses. |
| `GET /v1/projects/{id}/materials?status=&q=&cursor=` | `materials.read` | The table rows, keyset paged, sortable by required-on-site date. |
| `GET /v1/admin/projects/{id}/materials/imports` | `materials.import` | The import history with counts and errors. |
| `POST /v1/admin/projects/{id}/materials/imports` | `materials.import` | Upload. `?dryRun=true` validates and returns the counts without writing. |
| `GET /v1/admin/materials/template` | `materials.import` | The empty template file. |

### 7.9 Sample data to record

- The store's **current real sheet** for Ghaf Woods, as it is today, before any template work. It shows the real columns and status words.
- Two versions of it a week apart, to test update and retire.
- One deliberately broken copy for the tests.

---

## 8. Access: two roles

| Permission key | viewer | admin | Used by |
|---|---|---|---|
| `trips.read` | ✔ | ✔ | Trip endpoints |
| `manpower.read` | ✔ | ✔ | Manpower endpoints |
| `materials.read` | ✔ | ✔ | Materials read endpoints |
| `materials.import` | | ✔ | Upload, import history, template |
| `cctv.view` (exists, reserved) | ✔ (see O-6) | ✔ | Camera list, live tickets |
| `cctv.playback` | (see O-6) | ✔ | Playback tickets |
| `admin.integrations` (exists) | | ✔ | Health, runs, linking to-do for the new sources |
| `admin.projects.manage` (exists) | | ✔ | Camera position, source links |

- Keys go in `packages/shared/src/permissions.ts` and in a migration that fills `access.permission` and `access.role_permission`.
- Every project endpoint uses `withProjectScope`. Out of scope gives 404.
- The new keys are given only to `admin` and `viewer` now. The other phase 1 roles get nothing new until Ahmed says so.

---

## 9. Volumes at the design target (500 sites)

| Source | Calls to the source per day | Rows stored per day | Rows per year | Storage note |
|---|---|---|---|---|
| SkadAI (daily counts) | 24 to 12,000 (depends on an all-sites endpoint) | up to 30,000 | about 11 M | Monthly partitions. |
| Hikvision catalogue | 24 walks × 16 to 64 pages | changes only | 8,000 to 32,000 cameras in total | One table. |
| Hikvision events (later) | one window per minute, like DATOMS events | depends fully on the event types chosen | | Reuses `events.event` monthly partitions. Choose types with care. |
| Hikvision video | none through the API after the ticket | 0 (no video stored) | | Egress and site uplink are the cost (5.7). |
| Biometric | 96 polls × sites, paged | about 30,000 | about 11 M | Monthly partitions. Punches are never stored. |
| Materials | 0 (upload) or 96 metadata checks per file (Graph) | a few hundred on import days | 25,000 to 250,000 rows in total | One table. |

None of these comes near the DATOMS telemetry volume (20,000 assets × 1,440 packets a day). **No new database technology is needed.** The worker stays one leader; the new jobs are light. The media gateway is the only new deployable.

---

## 10. What to request from each vendor

### 10.1 SkadAI

1. What the product is and how it counts trips (gate cameras, trackers, other).
2. API documentation: base URL, endpoints, versions.
3. Authentication (API key, OAuth client, IP allow-list) and a **read-only** key for Innovo.
4. Rate limits and any daily quota. Is there an "all sites" call?
5. The data fields: site id and name, day, trip count, vehicle class, direction (in or out), gate, plate (we prefer not to receive plates), timestamps and their time zone.
6. Are daily, weekly and monthly figures separate reports? Can a weekly figure differ from the sum of its days?
7. Can a finished day change later? For how long?
8. How far back does history go?
9. Webhooks or scheduled exports (CSV, email, SFTP), if there is no API.
10. A sandbox or sample data set. One sample answer per endpoint for Ghaf Woods.
11. Where the service is hosted (country), and a technical contact.

### 10.2 Hikvision (and Innovo's CCTV installer)

1. **Which product is in use:** HikCentral Professional (version?), NVRs only (models and firmware?), or Hik-Connect for Teams.
2. If HikCentral: is the **OpenAPI** component installed and licensed? An **app key and secret** for a partner user that can see cameras and streams only.
3. The matching OpenAPI Developer Guide and the list of event types for that version (from the partner portal).
4. How long a `previewURLs` / `playbackURLs` address stays valid, and any API rate limits.
5. Is the **streaming gateway** enabled for `rtsp_s` and `hls`?
6. If NVRs only: a **view-only** user per NVR, the NVR addresses, the channel list, and whether RTSP digest auth is on.
7. The stream settings per camera. **Request: sub-stream set to H.264 (not H.265, "+" off), about 640×360, 15 fps, 512 kbps.**
8. Number of cameras and NVRs at Ghaf Woods, and how many days of recording are kept.
9. The site's internet line: type (fibre, 4G/5G), upload speed, fixed public address or not, router model.
10. Is there an existing VPN between the sites and Innovo HQ?
11. If Hik-Connect: the Team account, the AK/SK, the cloud region, and the stream and data terms.

### 10.3 Biometric system vendor (and the site's HR or security team)

1. **Which system and version** (ZKTeco BioTime, Suprema BioStar 2, Hikvision, Anviz, other). Where does its server run?
2. API documentation for that version, and whether the API needs a licence.
3. A **read-only API account** limited to attendance and employee basics. It must **not** be able to read biometric templates or photos.
4. Does the system have a **daily attendance report** (headcount and worked hours per department) available by API?
5. Which field holds the **company** (subcontractor) and which holds the **trade**. Are they filled in for all workers?
6. How the site is identified (area, device group), and which devices belong to Ghaf Woods.
7. Shift rules for night shifts, and what happens with a missing out-punch.
8. How late a device can upload punches. How long punches are kept.
9. Rate limits, page sizes, session lifetime.
10. Sample data: the employee list and one day of punches for Ghaf Woods. We redact them before they enter the repository.

### 10.4 Site store and procurement (materials)

1. The **current tracking sheet** for Ghaf Woods, as it is.
2. A named owner who will keep the template and upload or save it.
3. The status words the store uses, and what each means.
4. Which items count as "long-lead" for the trial.
5. Where the sheet is kept today (a PC, SharePoint, email).
6. Is there an **ERP** with purchase orders (name and version)? Does it have an API, and who owns it?
7. How often the sheet is updated.

---

## 11. Build order for the mid-January demo

This is a suggestion for the orchestrator. Sizes are rough.

| Step | Work | Needs from outside | Size |
|---|---|---|---|
| 1 | ADRs: capability interfaces and daily-fact tables (O-1); video gateway and tickets; admin import as the first write (O-12) | none | S |
| 2 | Migrations: `trips`, `manpower`, `media`, `materials` schemas; new permission keys; source systems; feature flags | none | S |
| 3 | `packages/connectors/core`: the new interfaces, a generic request budget, tests | none | S |
| 4 | **Materials** end to end (template, parser, upload, read endpoints) | the store's real sheet | M |
| 5 | **Media gateway** spike, then tickets and the camera table, with a test stream | none for the spike; one reachable camera for the demo | M |
| 6 | **Manpower** connector against synthetic fixtures for the most likely vendor; read endpoints | the vendor name | M |
| 7 | **Trips** tables and read endpoints against a synthetic sample; the connector when the docs arrive | SkadAI docs | S, then M |
| 8 | Camera events by polling | HikCentral access | later |

Steps 1 to 4 and the gateway spike need nothing from any vendor. They can start now.

**Honest view of the January date:** materials can be real. Video can be real for Ghaf Woods if one network path exists by then. Manpower and trips will run on sample data unless the vendor names and keys arrive in the first week of January. The screens will be real in every case; only the data behind two of them may be sample data, and it must be labelled as such.

---

## 12. Sources

Official:

- HikCentral Professional OpenAPI Developer Guide (V2.5.1, Jan 2024), PDF: <https://enpinfo.hikvision.com/hkwsen/unzip/20240201150721_74009_doc/pdf.pdf>
- HikCentral Professional OpenAPI Developer Guide V2.6.1 (Aug 2024), listed but not readable at research time: <https://pinfo.hikvision.com/hkwsen/unzip/20240806113350_60387_doc/>
- Hikvision partner portal, HikCentral Professional integration: <https://tpp.hikvision.com/tpp/HCPIntegration>
- Hikvision partner portal, Hik-Connect for Teams integration: <https://tpp.hikvision.com/tpp/HCIntegration>
- Hikvision partner portal, open capabilities: <https://tpp.hikvision.com/tpp/OpenCapabilities>
- Hikvision ISAPI, RTSP authentication: <https://enpinfo.hikvision.com/hkwsen/unzip/20230410194813_20373_doc/GUID-713900AA-F980-43B0-8F5F-9FE1816DC1B2.html>
- Hikvision technical bulletin, RTSP and HTTP URLs: <https://us-legacy.hikvision.com/sites/default/files/tb/tb_rtsp_and_http_urls_120915us.pdf>
- Hikvision, browser and plug-in support: <https://supportusa.hikvision.com/support/solutions/articles/17000107875-browser-and-plugin-support-of-hikvision-products>
- Hik-Connect team mode: <https://www.hikvision.com/en/products/software/hik-connect/team-mode/>
- Suprema BioStar 2 API, login: <https://support.supremainc.com/en/support/solutions/articles/24000072553--biostar-2-api-how-to-login->
- Suprema BioStar 2 API, retrieve log data: <https://support.supremainc.com/en/support/solutions/articles/24000072557-biostar-2-new-local-api-quick-start-guide-5-retrieve-log-data>
- Suprema BioStar 2 API, device time in event logs: <https://support.supremainc.com/en/support/solutions/articles/24000090878--biostar-2-api-how-to-interpret-time-in-device-timezone-from-event-log-api>
- ZKTeco ZKBio Time product page: <https://www.zkteco.com/en/ZKBio_Time/ZKBioTime>
- MediaMTX authentication: <https://mediamtx.org/docs/features/authentication>
- MediaMTX project: <https://github.com/bluenviron/mediamtx>
- Azure Container Apps ingress (HTTP and TCP): <https://learn.microsoft.com/azure/container-apps/ingress>
- Azure Media Services retirement (so it is not an option): <https://learn.microsoft.com/azure/media-services/latest/azure-media-services-retirement>
- UAE Federal Decree-Law 45 of 2021 (official text): <https://uaelegislation.gov.ae/en/legislations/1972/download>

Secondary (check on the real system):

- BioTime 8.5 API user manual (copy): <https://www.scribd.com/document/444766270/BioTime-8-5-API-User-Manual>
- Odoo documentation, BioTime integration: <https://www.odoo.com/documentation/master/applications/hr/attendances/biotime_integration.html>
- ZKTeco API integration guide (third party): <https://ampletrails.com/zkteco-api-integration-guide/e-learning-blog>
- Anviz community, CrossChex Cloud API: <https://community.anviz.com/t/how-to-use-api-to-get-the-records-from-the-crosschex-cloud/726>
- Hikvision ISAPI access-control event paging (forum): <https://ipcamtalk.com/threads/hikvision-ds-k1t804amf-isapi-accesscontrol-event-retrieval-fails-with-invalid-content-error.80201>
- Hikvision ISAPI alarm server (third party): <https://soporte.syscom.mx/en/articles/12248649-for-developers-configure-alarm-server-on-hikvision-ip-camera-to-receive-alerts-via-http-post-from-isapi>
- HikCentral stream URL lifetime, about 5 minutes (blog, unverified): <https://blog.csdn.net/zzchances/article/details/124056913>
- UAE data protection law, biometric data as sensitive data (law-firm summaries): <https://www.twobirds.com/en/insights/2021/uae/how-does-the-new-uae-federal-decree-law-on-personal-data-protection-compare-against-the-gdpr> and <https://www.clydeco.com/en/insights/2021/11/uae-issues-landmark-personal-data-protection-law>
- Azure Container Apps and UDP (Microsoft Q&A): <https://learn.microsoft.com/en-us/answers/questions/5876546/can-azure-container-apps-receive-udp-packets>

Not found: any public page for SkadAI.

Limits of this research: the HikCentral facts come from the V2.5.1 guide; the installed version may differ. The ZKTeco and Anviz facts are from third-party copies and forums. No vendor system was called. Bitrates and row counts in sections 5.7 and 9 are planning figures.

---

## 13. Open questions

Each question has an owner. **orchestrator** = an application decision the team can make and report. **Ahmed** = access, vendors, people, hosting or cost.

| # | Question | Owner |
|---|---|---|
| O-1 | Accept module tables (`trips.daily_count`, `manpower.daily_count`) for daily facts and keep `site_metric` for single time series? Or put daily counts in `site_metric` as the roadmap first suggested? Needs an ADR. | orchestrator |
| O-2 | Trips: store daily counts only (proposed), or single trips too? If single trips: are plate numbers stored? | orchestrator (plates: Ahmed) |
| O-3 | Hard rule 1 and counting: may Nexus count different people per day from punches (headcount)? Proposal: yes for headcount, as a documented aggregation; **no** for man-hours, which come only from the source's own report. Needs an ADR. | orchestrator |
| O-4 | Week and month figures: sums of days in the API (proposed), with the stated exception that headcount is not summed. Agreed? | orchestrator |
| O-5 | Small counts can point to one person (a company with one worker of a trade). Accept for internal users, or hide cells below a minimum? Also: real company names in fixtures, or "Company A/B/C"? | Ahmed |
| O-6 | Do all viewers see live CCTV on their projects? Do viewers get playback, or admins only? | Ahmed |
| O-7 | What Hikvision setup does Ghaf Woods have: HikCentral (which version), NVRs only, or Hik-Connect? Who is the installer? | Ahmed |
| O-8 | Network path from the site to Azure: site-to-site VPN, an outbound agent at the site, through HQ, or Hikvision's cloud? What internet line does the site have? | Ahmed |
| O-9 | May video and camera metadata pass through Hikvision's cloud (Hik-Connect), or must everything stay on Innovo's network and Azure UAE North? | Ahmed |
| O-10 | CCTV and personal data: does Innovo's CCTV policy and site signage cover viewing through Nexus? May event pictures be stored? Who must approve? | Ahmed |
| O-11 | Which biometric system do the workers use, which version, and where does its server run? Is it the Hikvision system? | Ahmed |
| O-12 | Accept the admin file upload for materials as the first write feature (short ADR), and later a Graph read of SharePoint (changes ADR 0008's "no Graph")? | orchestrator (Graph permission and consent: Ahmed) |
| O-13 | What is SkadAI? A website, a contact, API documents or a sample export. Nothing public was found. | Ahmed |
| O-14 | Where does the media gateway run: Azure Container Apps (HLS over HTTPS works; WebRTC needs UDP, which its ingress lacks), or a small VM? Hosting and cost. | Ahmed (the software choice: orchestrator) |
| O-15 | Media gateway software: MediaMTX or go2rtc, and JWT (JWKS) or the HTTP check for tickets. Decide after a one-day spike. | orchestrator |
| O-16 | Which camera event types does Innovo want, if any, after live view works? | Ahmed |
| O-17 | Who at the site store owns the materials template, and is there an ERP behind it? | Ahmed |
| O-18 | If keys do not arrive by the first week of January: is a demo on clearly labelled sample data acceptable for trips and manpower? | Ahmed |
| O-19 | Limits for video: tiles per page, session length, sessions per user and per site. Proposed: 4 tiles, 10 minutes, 4 per user. | orchestrator |
| O-20 | Camera positions are admin data in Nexus (set on the map) because the source has none. Agreed? | orchestrator |
