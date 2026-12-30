# Scope audit: what the DATOMS API can supply (phase 1)

- **Rule (Ahmed, 2026-11-27):** "If anything we can extract from the API, make it appear. If we cannot, do not make it, even if it is mentioned to appear." The API is the DATOMS Public API v4, the only data source in phase 1.
- **Decision record:** ADR 0014 (`docs/adr/0014-api-only-scope.md`). This file applies the rule item by item. A decision here takes effect when Ahmed merges it.
- **Task:** S3-10 (docs only), architect agent, 2026-11-27.
- **Evidence used:** the recorded responses in `packages/datoms-client/fixtures/` (Asset List of 2026-10-22, 74 assets; four bulk fleet runs of 2026-10-14, 22 assets), `docs/07` sections 2 to 3.6, `docs/source/datoms-parameters.md`, `docs/open-questions.md` and the approved energy parameter list (`docs/proposals/energy-parameters.md`, merged with S4-03, Q60). No live call was made: the test key expired on 10 Nov 2026 (Q7). The v4 PDF could not be rendered in this session, so its content is taken from its summary in `docs/07` section 2.
- **Re-run this audit** whenever DATOMS sends new fields or parameter lists (Q21, Q22, Q51, Q63, Q65) or the fixtures are re-recorded. A row moves from "Do not build" to "Build" only through a new backlog task.
- **Re-run 2026-12-04 for ADR 0015:** Customer Events supply alerts; the rows below for R-23, R-33, R-40, R-41, S4-02, S4-07, S6-04, S6-07, S6-08, S7-04 and C5 are updated.

## 1. How to read the tables

| Column | Values |
|---|---|
| Available from DATOMS API? | **Yes**, **Partly**, **No**, **Unknown**, or **n/a**: the item needs no DATOMS data (Entra ID, ArcGIS, or a Nexus function such as access control, audit, infrastructure). n/a items follow the existing docs and are not changed by the rule; they are counted as Build. |
| Decision | **Build**: all data available. **Build partly**: the row says exactly what is built and what is dropped. **Do not build**: the data is not available. **Ask**: genuinely unknown; the row names who to ask and the open question. |

What counts as "from the API":
- **Allowed:** every value, label, timestamp, name, category, nameplate key, site link and position DATOMS returns, shown as reported; Nexus's own storage of them over time (packet history, rollups and trends, ADR 0007; the status timeline "observed by Nexus"; freshness labels from `data.time`, ADR 0013); counts of DATOMS records (assets per type, assets per reported status label).
- **Not allowed:** sums, ratios, shares, percentages or any other value computed from DATOMS values (hard rule 1); a placeholder, empty column, filter chip or nav item for data DATOMS does not send; guessing meaning from an asset's name.

## 2. What the DATOMS API returns today

| Source | What it carries | Evidence |
|---|---|---|
| `GET /assets` (Asset List; read hourly by the catalogue sync and every 60 s by the asset-state job, D21-02) | `id`, `name`, `created_at`, `lifecycle_status` (all `active` in the recording; walked with `lifecycle_status=all` since D21-07, so deactivated assets are listed as `inactive`), `category_id`, `category_name`, `asset_info` (nameplate; keys differ per category, mostly `null`), `site_id`, `site_name`, `latitude`, `longitude`, `status` | `fixtures/assets-list-page1.json` (2026-10-22); `07` §2.1, §3.6 |
| Fleet | 74 assets in 9 categories: Construction Equipment 36, AC Sub-Meter 12, Car 9, DG Set 8, Tower Crane 5, Fuel Tank 1, Solar Inverter 1, Bus 1, Truck 1 | same; Q21 |
| Site link | `site_id` / `site_name` on 11 assets, one site (GHAFWOODS, `1270`). There is **no site record**: no site coordinates, state, district, type, client, consultant or PM | same; Q21, Q43 |
| Status | Only on the 22 assets of the four energy categories. Labels in the fixture: `connected` 13, `running` 4, `offline` 3, `stopped` 2. **No idle and no maintenance label.** `null` on all 52 assets of the five new categories | same; Q47, Q63 |
| Position | `latitude` / `longitude` on the energy assets (rounded to 3 decimals in the committed fixture). `null` for the five new categories in the committed fixture; recording removes withheld (Car, Bus, Truck) and off-site positions, so the repo cannot show whether DATOMS sends them | same; `07` §4 item 19; Q55, Q63 |
| Nameplate (`asset_info`) | DG Set: `make` (cummins, perkins, on 4 DGs), `model`, `sl_no`, `engine_sl_no`, `kva` (650 or 1000), `capacity`, `phase`, `power_factor`, `commissioning_date`, `emission_norm` (CPCB II), `battery_voltage`, `alternator_sl_no`, `panel_sl_no`, `warranty_exp_date`, `amf`, `engine_model`, `engine_make`, `alias_name`, `no_of_poles`. Solar Inverter: also `phase`, `capacity_unit`, `rated_current`, `load_power_factor`, `system_capacity_kwp` (400). AC Sub-Meter: `max_current`. Fuel Tank: `capacity` (20000). New categories: `make`, `model`, `sl_no` (+ `kva`, `capacity`), all `null`. **No ownership (owned / hired) key** | same |
| Names | AC sub-meter names describe what they meter, for example "Laydown Area (sub-meter)", "Tower Crane (sub-meter)", "TC-14", "Power Plant (master load-meter)". A name is text, not a field: Nexus never infers an area, a crane or a site total from it | same; Q33 |
| `POST /assets/telemetry/latest/query` (bulk, the only telemetry source) | Per row only `asset_id`, `success`, `data.time`, `data.parameters`. Keys equal the parameter list: DG Set 103, AC Sub-Meter 34, Solar Inverter 23, Fuel Tank 4. **No site, status, location, type, alert, event or severity field.** No bulk rows are recorded yet for the five new categories (the bulk fixtures date from 2026-10-14, before they appeared) | `bulk-fleet-page1-run1..4.json`, `bulk-fleet-summary.json`, `bulk-latest-id-mode.json`; `07` §2.3, §3.2, §3.3 |
| Parameter list | Keys, display names and units for the four energy categories. **No CO2 key, no site total, no ownership, no area field.** The five new categories have no list (Q51) | `docs/source/datoms-parameters.md` |
| Fault and warning flags | DG Set parameters `gt_under_fault` (Genset in fault), `com_shtdn_st` (Common shut down), `com_elec_trip_st` (Common electric trip), `com_warn_st` (Common warning), `com_notificatn_st` (Common notification), `gt_availability`, `under_maintenance`, `dg_lock_status`: ordinary parameters, `null` on all 8 DGs in all 4 runs | `bulk-fleet-summary.json` (`nullsByCategory["DG Set"].alwaysNull`); Q65 |
| Headers | `X-RateLimit-Unit`, `-Limit`, `-Remaining`, `-Reset`, `Retry-After`; `pagination.total` | `07` §2.3, §3.3 |
| `GET /sites` (List Sites; worker only, D21-06) | `id`, `name`, `category_id`, `category_name`, `latitude`, `longitude`; no state, district, client or PM | `docs/source/datoms-api-v4.md` §4; synthetic fixtures until Q77 |
| `GET /events` (Customer Events; worker only, ADR 0015) | `id`, `category`, `trigger_type`, `entity_type`, `entity_id`, `generated_at`, `recorded_at`, `rule_template_name`, `message`, `rule_params[]`; no severity, no cleared state; 365-day retention at DATOMS | `docs/source/datoms-api-v4.md` §5; synthetic fixtures until Q77 |
| `GET /assets/{id}/data/latest` | The same values as a bulk row. CLI checks only (ADR 0010) | `asset-latest-*.json` |

## 3. Requirements (`docs/02`)

| ID | What it needs from data | Available from DATOMS API? | Evidence | Decision |
|---|---|---|---|---|
| R-01 | Entra ID sign-in | n/a (Entra ID) | `08` §1, §2 | Build |
| R-02 | Entra groups mapped to roles | n/a (Entra ID, Nexus DB) | `08` §3; S2-06 merged | Build |
| R-03 | Project scope | n/a (Nexus DB) | `08` §4 | Build |
| R-04 | Navigation by role | n/a | S1-08 merged | Build. The Notifications item was removed by S6-08 and is restored by D21-04c (ADR 0015, section 8). |
| R-05 | Audit log | n/a | S1-04 merged | Build |
| R-10 | A marker per project; DATOMS sites with coordinates | Partly | Asset List has `site_id` / `site_name` only (11 of 74 assets, one site); no site coordinates (section 2). Project coordinates are admin entries (R-63) | Build (built in S2-01, S2-03). Markers come from Nexus projects, linked to DATOMS sites by `site_id` (ADR 0012). Whether admin-entered project fields stay on screen under the rule is Q62. (sites also from List Sites, D21-06) |
| R-11 | Project state colour | No | No state field in the API (section 2); Q2 | **Ask** Ahmed (Q62). Built in S2-03 from the admin-held state (`11`, fixed Nexus list). Kept as built until Q62; nothing more is added. |
| R-12 | Clustering, summary popup | n/a (ArcGIS) | `09` | Build. The popup shows stored fields only. |
| R-13 | Project list, tiles by state and district, filters | Partly | Name and site link from DATOMS; state, district and type are admin-held (Q2, Q44) | **Ask** Ahmed (Q62). Built in S2-04 and S2-05; kept as built until Q62; no new admin-held field. |
| R-20 | Site map 2D / satellite / 3D | n/a (ArcGIS); positions Partly | `09`; positions as for R-21 | Build |
| R-21 | Asset pins: position, DATOMS status, icon per type | Partly | Position and status on the 22 energy assets only; none on the 52 new-category assets (section 2, Q63); no hoist category (Q33); Car, Bus, Truck positions withheld (Q55) | **Build partly.** Built: a pin for every physical asset with a reported position (privacy setting applied), icon from `asset_type.icon` (data), colour from the DATOMS label through `status_map`, the label as text, a "Not on map" list. Dropped: the hoist icon; the promise of all four colours: amber (idle) and red (maintenance) appear only if DATOMS reports a label an admin maps to them, and no such label exists today. Pulse or blink stays Q19. |
| R-22 | Live updates | Yes | Values: bulk poll every 60 s. Status and position: Asset List every 60 s (`07` §3.6, Q54, D21-02) | Build. A status change reaches the screen within about two minutes: the Asset List interval (60 s) plus the 60 s screen refresh (no push, ADR 0017), not within 2 poll cycles (note added to `02`). |
| R-23 | Side panel: all readings, last update, faults and alerts, today's timeline | Yes | Readings and `data.time` from bulk: Yes. Faults: only the DG flag parameters (section 2), always `null` so far. Events: DATOMS Customer Events (`GET /events`, ADR 0015). Timeline: `asset_status_history`, written from the DATOMS status: Yes | **Build.** Built: every parameter with its per-type name and unit, last update, the DG fault and warning flags as ordinary readings, the timeline "observed by Nexus", plus recent DATOMS events (ADR 0015). |
| R-24 | Box 2: tower cranes, hoists, total equipment, each with idle | Partly | Asset counts per category: Yes (Tower Crane 5, Construction Equipment 36, Car 9, Bus 1, Truck 1). Their status is `null` (section 2). No idle label. No hoist category. The five new categories are not mapped to Nexus asset types yet (Q51), so they are `generic` | **Build partly.** Built: the count per asset type present in the project (rows come from the data, no fixed rows) and per DATOMS status label where one is reported ("no data yet" otherwise). Dropped: the idle counts and the hoist row. Tower cranes count in a project only after an admin assigns them (DATOMS gives them no site link). |
| R-25 | Box 3: DGs with running state, total load or energy produced, solar generation, mains-to-solar ratio | Partly | Per-asset bulk values (approved list, Q60); DG labels `running`, `stopped`, `offline`; no site-level row, no ratio, no CO2 key (section 2, Q3) | **Build partly.** Built: the DG count and each DG's DATOMS status; per-asset load and energy (`watt`, `enrg`, `calculated_energy`, `mt_power`, `mt_energy`), solar generation per inverter (`inv_power`, `sol_enrg`), fuel (fuel tanks included, Q36). Dropped: total energy load (a sum), site totals, the mains-to-solar ratio (also "from both inputs", which would be a calculated value). |
| R-26 | "Coming later" slots: weather, manpower, materials, gallery / CCTV / drone | No | No source in phase 1 (`13`) | **Do not build.** No slot, box, button or "coming later" text. The hooks in `13` stay as data model and layout room only. |
| R-27 | Freshness, stale and offline labels | Yes | `data.time` on every bulk row (`07` §3.3); ADR 0013 | Build |
| R-30 | Equipment table: ID, name, type, make/model, status, extra fields | Yes | `id`, `name`, `category_name`, `asset_info.make` / `model` (mostly `null`, shown "—"), `status` (22 of 74) | Build. The status column shows the DATOMS label or "no data yet"; the status filter offers only labels present in the data; extra nameplate keys are optional columns. |
| R-31 | Energy page: ribbon, table with ownership and status, load / distribution / solar charts | Partly | As R-25; no ownership key in `asset_info` (section 2); nameplate `kva`, `capacity`, `system_capacity_kwp` present | **Build partly.** Built: a ribbon of reported counts and per-asset values; the table with ID, name, type, DATOMS status and nameplate columns; fuel tanks included (Q36); load and solar trends per asset from rollups. Dropped: the Ownership column; "load distribution" as computed shares. |
| R-32 | Trend charts from rollups, with coverage | Yes | Nexus rollups of bulk values (ADR 0007), S4-01 merged | Build |
| R-33 | Device card: latest values, today's timeline, recent alerts | Yes | Values: Yes. Timeline: Yes (status read every 60 s since D21-02, so precision about 60 s, Q54). Events: Yes, DATOMS Customer Events (ADR 0015) | **Build** (recent events back, ADR 0015) |
| R-40 | Alerts exactly as DATOMS reports them | Yes (Customer Events, not the bulk rows) | DATOMS Customer Events (`GET /events`, section 2; `docs/source/datoms-api-v4.md` §5). The bulk rows and the Asset List still carry no alert field | **Build** (ADR 0015; D21-03, D21-04) |
| R-41 | Bell with unread count, filtered list | n/a (Nexus DB over R-40 data) | Read state in `events.event_read` and `events.read_marker` (`06` §3 item 11) | **Build** (D21-04b to D21-04d) |
| R-50 | Explorer: any site, asset, parameter, range; CSV | Yes | Every bulk key is stored in `telemetry.parameter` per source type (ADR 0011); rollups | Build. This is the main place where every DATOMS value appears. |
| R-60 | Users and roles | n/a | S2-06, S3-07 merged | Build |
| R-61 | Integration health | Yes | Rate-limit headers, `integration.api_call`, `sync_run` | Build (S3-06, merged) |
| R-62 | Linking to-do | Yes | `site_id`, `category_name`, `status` labels | Build (S3-02, merged) (sites also from List Sites, D21-06) |
| R-63 | Admin project management | n/a (Nexus DB) | S3-09 merged | Build. Which admin-held fields users see is Q62. |
| N-01 | 5,000 users | n/a | `12` | Build |
| N-02 | 500 sites, 20,000 assets | n/a | `12` | Build |
| N-03 | Values within about 2 poll intervals | Partly | Values every 60 s; status and position every 60 s (Q54, D21-02) | Build. Status and position follow the Asset List interval. |
| N-04 | Speed | n/a | `12` | Build |
| N-05 | Availability | n/a | `03` | Build |
| N-06 | Security | n/a | `08` | Build |
| N-07 | DATOMS limits | Yes | Rate-limit headers (`07` §2.3, §4) | Build |
| N-08 | Devices | n/a | `11` | Build |
| N-09 | Accessibility | n/a | `11` | Build. The text label next to a colour is the DATOMS label. |
| N-10 | Data retention | n/a | `06` §6a | Build |
| N-11 | Observability | n/a | `03` | Build |

## 4. Backlog tasks S4 to S10 not done yet

Done and not listed: S4-01 (rollups, merged) and S5-04 (load-test harness, merged). S4-03 is merged since this audit; it stays listed.

| ID | What it needs from data | Available from DATOMS API? | Evidence | Decision |
|---|---|---|---|---|
| S4-02 | Status and position changes to push | Yes | Asset-state job (`07` §5); bulk poll | **Deferred** (ADR 0017): screens refresh every 60 s from Nexus's database instead. When push is built, `asset.updated` comes from the asset-state job (60 s), `values.updated` from the poll. `event.created` comes back with D21-04f after S4-02. |
| S4-03 | Box 2 counts, Box 3 values | Partly | As R-24, R-25 | **Build partly.** Built: counts per type and per DATOMS status label; per-asset energy values (Q60 list). Dropped: idle counts, hoist row, site totals display (`siteMetrics` stays empty and the UI shows nothing for it), the "coming later" Boxes 1 and 4 in the acceptance check. |
| S4-04 | Project page layout | n/a (layout) | R-26 | **Build partly.** Built: site map, Box 2, Box 3, asset side panel. Dropped: the space kept for manpower and materials (R-26). |
| S4-05 | Pins: icon per type, colour per DATOMS status | Partly | As R-21 | **Build partly.** Built and dropped as R-21. |
| S4-06 | Live updates on pins and boxes | Yes | S4-02 | Build |
| S4-07 | Side panel: readings, faults, last run | Yes | As R-23 | **Build**: readings, flags, last run and recent DATOMS events (D21-04e) |
| S5-01 | Generators, solar, mains, loads by area, site totals, CO2 | Partly | As R-25; no area field (section 2) | **Build partly.** Built: generators with their DATOMS status, solar inverter, mains and sub-meter values per asset (Q60 list), each sub-meter under its DATOMS name (for example "Laydown Area (sub-meter)"). Dropped: loads grouped by area, site totals, total load, CO2. |
| S5-02 | Energy table data incl. owned / hired | Partly | No ownership key (section 2) | **Build partly.** Built: ID, name, type, DATOMS status, nameplate keys (`kva`, `capacity`, `system_capacity_kwp`), fuel tanks (Q36). Dropped: owned / hired. |
| S5-03 | Trend endpoints | Yes | Rollups (S4-01) | Build. History scopes by `core.asset_project_period` (`08` §4). |
| S5-05 | Box 3 component | Partly | As R-25 | **Build partly.** Built: DGs (count, DATOMS labels), per-asset load, energy and solar. Dropped: total energy load, main:solar ratio. |
| S5-06 | Energy ribbon | Partly | As R-25 | **Build partly.** Built: reported counts and per-asset values. Dropped: totals, ratio, CO2. |
| S5-07 | Energy table | Partly | As S5-02 | **Build partly.** Built: as S5-02, sortable. Dropped: the ownership column. |
| S5-08 | Load trend, distribution, solar trend | Partly | Rollups of `watt`, `mt_power`, `inv_power`, `sol_enrg` | **Build partly.** Built: load and solar trends per asset. Dropped: load distribution as computed shares. |
| S6-01 | Equipment API with native fields | Yes | Asset List, bulk | Build. Also return the fields in section 7 (category name, site name, lifecycle status, created time, every `asset_info` key). |
| S6-02 | Device card API: latest values, today's timeline | Yes | Bulk; `asset_status_history` | Build. Timeline precision is the Asset List interval (60 s), not one bulk poll. |
| S6-03 | Box 2 counts: cranes, hoists, all equipment (total / idle) | Partly | As R-24 | **Build partly.** Built and dropped as R-24. |
| S6-04 | Notifications from the bulk response | Yes (Customer Events) | As R-40 | **Replaced** by D21-03b to D21-03f and D21-04a (Customer Events, not the bulk rows) |
| S6-05 | Box 2 component | Partly | As R-24 | **Build partly.** Built: rows per asset type present, counts per DATOMS label. Dropped: idle column, hoist row. |
| S6-06 | Equipment table | Yes | As R-30 | Build. Status filter: only labels present. |
| S6-07 | Device card | Yes | As R-33 | **Build**: all latest values, nameplate, timeline, the section 7 fields, also recent events (D21-04e) |
| S6-08 | Bell and notifications list | n/a (Nexus DB over R-40 data) | As R-41 | **Replaced** by D21-04b to D21-04d: bell, nav item and route restored |
| S7-01 | Explorer API | Yes | As R-50 | Build. Whether all-projects roles also see assets with no project is Q66. |
| S7-02 | Security hardening | n/a | `08` §6 | Build |
| S7-03 | Explorer screens | Yes | As R-50 | Build |
| S7-04 | Permission tests per role | n/a | `08` | Build. Includes `/events` endpoint tests |
| S7-05 | Production environment | n/a | `03` | Build |
| S7-06 | Tablet and mobile polish | n/a | `11` | Build |
| S7-07 | Stale and missing data states | Yes | `data.time`; DATOMS `offline` label through `status_map` | Build |
| S8-01 | Load test | n/a | `12` | Build |
| S8-02 | Backups, monitoring alerts | n/a | `03` | Build. These are Nexus operational alerts to the team, not DATOMS alerts shown to users. |
| S8-03 | Accessibility and performance | n/a | `11` | Build |
| S8-04 | "Report a data issue" to the site or technical team contact | n/a (Nexus's own workflow, ADR 0014 item 7) | DATOMS holds no contacts (section 2) | **Build** in-app (Q64; `docs/sprints/Q64-data-issue.md`, ADR 0016). |
| S8-05 | Penetration test | n/a | `08` | Build |
| S8-06 | User guide | n/a | — | Build. It describes only the screens that are built. |
| S9-01 | Runbook | n/a | — | Build |
| S9-02 | Pilot testing on GHAFWOODS | n/a | — | Build |
| S9-03 | Pilot fixes (backend) | n/a | — | Build |
| S9-04 | Pilot fixes (frontend) | n/a | — | Build |
| S10-01 | All DATOMS sites live, auto-linking | Yes | `site_id` on the Asset List (one site today) | Build |
| S10-02 | Monitoring and cost review | n/a | — | Build |
| S10-03 | Onboarding | n/a | — | Build |
| S10-04 | Phase 2 grooming | n/a | `13` | Build. The dropped items in sections 3 to 5 are input to it. |
| S10-05 | Rollout UI fixes | n/a | — | Build |

## 5. Specific items checked

| # | Item | Available from DATOMS API? | Evidence | Decision |
|---|---|---|---|---|
| C1 | Site totals (load, solar, mains) | No | No site-level row in the bulk response, no `site_metric` source (ADR 0009); Q3. The AC sub-meter "Power Plant (master load-meter)" is listed like any other meter under its DATOMS name; Nexus never labels it a total from its name (Q3 update) | **Do not build** |
| C2 | CO2 | No | No CO2 key in the parameter list or the fixtures. `emission_norm` (CPCB II) is a nameplate label, not an emission value | **Do not build** |
| C3 | Mains-to-solar ratio | No | Not reported; computing it from two inputs is a calculated value (hard rule 1) | **Do not build** |
| C4 | Energy ownership (owned / hired) | No | No ownership key in any `asset_info` (section 2); Q3 | **Do not build.** If DATOMS adds the key, it shows in the device card and the nameplate columns without code. |
| C5 | Notifications and alarms | Yes, from Customer Events (not the bulk rows) | `GET /events` (section 2); the bulk rows and the Asset List carry no alert field | **Build** (ADR 0015) |
| C6 | DG fault and warning flags | Yes, as parameters | `gt_under_fault`, `com_*_st` and others (section 2); always `null` so far; Q65 | **Build** as ordinary readings in the side panel and device card. Never turned into an alert or a status. |
| C7 | Running state | Yes (22 energy assets) | `status`: `connected`, `running`, `offline`, `stopped` | **Build** (shown as reported, colour through `status_map`) |
| C8 | Idle counts | No | No idle label among the statuses; the new categories have no status | **Do not build.** DATOMS's own `calculated_idle_hour` (Idle Run Hour, DG) is a parameter and is shown as one. |
| C9 | Hoists | No | No hoist category (Q33) | **Do not build** (no row, no icon). A hoist category, if DATOMS adds one, appears as a new asset type through the data. |
| C10 | Tower crane count | Yes | 5 assets in category Tower Crane (id 135) | **Build.** Counted per project once an admin assigns them; no site link from DATOMS. |
| C11 | Tower crane parameters (utilisation, load, lifts, idle time) | Unknown | No parameter list (Q51) and no bulk rows recorded (Q63). The four crane sub-meters (for example "TC-14") give electrical readings only | **Ask** DATOMS (Q51, Q63). Whatever keys cranes send appear as raw keys in the device card and explorer; no crane-specific figure is built. |
| C12 | Device card "today's running timeline" | Yes | Stored DATOMS status history (`asset_status_history`, written on change from the Asset List) | **Build**, labelled "observed by Nexus", precision about 60 s (the Asset List interval) |
| C13 | Trends | Yes | Nexus rollups of DATOMS values (ADR 0007) | **Build** |
| C14 | Weather, CCTV, gallery, drone, BIM, manpower, materials | No | Future sources (`13`) | **Do not build** in phase 1 (out of scope; see `13-roadmap-future.md`) |
| C15 | Equipment utilisation rate (brief) | No | Would be computed from status history | **Do not build.** DATOMS's own `load_percentage` (DG) is shown as reported. |
| C16 | Vehicle positions (Car, Bus, Truck) | Unknown | Withheld until Innovo decides on privacy (Q55) | **Ask** Innovo (Q55, existing) |
| C17 | Fuel tanks in the energy box and table | Yes | Fuel Tank parameters `fuel`, `fuel_litre`, `fuel_consumption` | **Build** (Q36, decided by Ahmed 2026-11-27 with the energy list) |
| C18 | DG count with the four "Channel n" assets (Q45) | Yes | 8 DG Set assets | **Build:** counted as reported; Q45 stays open |
| C19 | Project state, district, type, client / consultant / PM | No (admin-held) | No site record (section 2); Q2, Q18 | **Ask** Ahmed (Q62) |
| C20 | Loads by area | Partly | No area field; each AC sub-meter is named for what it meters | **Build partly.** Built: each sub-meter's load under its DATOMS name. Dropped: grouping by area and area totals. |

## 6. Counts

| Table | Build | Build partly | Do not build | Ask | Rows |
|---|---|---|---|---|---|
| Requirements (section 3) | 32 | 4 | 1 | 2 | 39 |
| Backlog S4 to S10 (section 4) | 31 | 11 | 0 | 1 | 43 |
| **Requirements + backlog** | **63** | **15** | **1** | **3** | **82** |
| Specific items (section 5) | 8 | 1 | 8 | 3 | 20 |

Recounted 2026-12-04 for ADR 0015. S6-04 and S6-08 ("Replaced" by the D21 tasks) are counted as Build.

## 7. Shown nowhere yet

DATOMS fields and values that no planned screen shows, and where they should appear. Generic places come first: the device card, the equipment table's optional columns and the explorer.

| # | Field or value | From | Where it should appear | Note |
|---|---|---|---|---|
| 1 | `site_id` (`site_name` is shown since Q67) | Asset List | Device card ("DATOMS site"), equipment table optional column | **Q67 (2026-11-30):** both are stored per asset (`core.asset.source_site_id`, `source_site_name`) and the equipment and device card APIs return `siteName`. `site_id` is stored but no endpoint returns it yet; the web screens still have to show `siteName`. A scoped user sees the name only when the site is linked to the asset's current project (`08` §4, default deny). |
| 2 | `category_name` as reported (and `category_id`) | Asset List | Equipment table type column (as reported, next to the Nexus type), device card, explorer asset picker | Users see only the Nexus asset type today. |
| 3 | `lifecycle_status` | Asset List | Device card, equipment table optional column | Display only (Q40). Deactivated assets are kept and show `inactive` as reported (Q80, D21-07). |
| 4 | `created_at` of the asset | Asset List | Device card ("In DATOMS since") | |
| 5 | Energy nameplate: `kva`, `capacity`, `system_capacity_kwp`, `phase`, `emission_norm`, `panel_sl_no`, `sl_no`, `max_current` and the other `asset_info` keys | Asset List | Energy table optional columns (S5-02, S5-07) and the device card | The energy table has fixed columns today; the equipment table already plans optional nameplate columns. **Q67:** `make`, `model`, `sl_no`, `kva` and `capacity` now also fill the typed `nameplate` fields of the equipment and device card APIs; every other key is only in `nameplate.info`. |
| 6 | Position values and read time (`latitude`, `longitude`, `asset_location_current.observed_at`) | Asset List | Device card, as text with "read at", only for categories that are reviewed and not withheld (Q55, Q71) | Only the map pin uses them today. |
| 7 | Position changes (`asset_location_history`) | Nexus storage of the Asset List | Device card: "position changed at" | Stored, never shown; track playback stays in `13`. |
| 8 | Status changes on days other than today | `asset_status_history` | Device card timeline with a date picker (`GET /assets/{id}/timeline?date=` already takes a date, `10`) | The plan shows today only. |
| 9 | Values of assets with no project (63 of 74 today, for example the 36 Construction Equipment and 5 Tower Crane assets) | Bulk, Asset List | Admin assignment screen (R-63) for admins; the explorer for all-projects roles if Q66 says so | `core.v_asset_live` needs a project, so users see none of them. |
| 10 | DATOMS-calculated DG figures outside the energy list: `calculated_idle_hour` (Idle Run Hour), `calculated_energy_p_fuel_consumption` (Fuel Efficiency), `no_of_trips`, `ser_due_hr`, `mc_st` (Machine Status) | Bulk | Energy table optional columns; device card "pinned first" order from config (`11` rule 2) | The device card lists them generically among 103 keys. `calculated_idle_hour` is the only DATOMS idle figure. |
| 11 | DG fault and warning flags as one group | Bulk | Side panel and device card: a "Flags" group driven by `telemetry.parameter.category` (data, seeded like the energy list, not a key list in code) | Shown generically today, mixed with all other keys (Q65). |
| 12 | DATOMS asset count (`pagination.total`) and the Asset List request window | Asset List | Integration health (R-61) | Check that S3-06 shows both. |

## 8. Web navigation (recommendation for the frontend task)

Current nav (`apps/web/src/app/navigation.ts`, `router.tsx`): Portfolio, Notifications, Data explorer, the open project's Project / Equipment / Energy, and the Admin menu. Equipment, Energy, Notifications and Data explorer render their real pages (`router.tsx`).

| Item | Route | Keep? | Why |
|---|---|---|---|
| Portfolio | `/` | Keep | Projects and DATOMS site links exist. |
| Project | `/projects/:projectId` | Keep | Positions, statuses and values exist. No "coming later" slots on the page (R-26). |
| Equipment | `/projects/:projectId/equipment` | Keep | Asset List and bulk data exist for every asset (R-30). Built in S6-06; the placeholder is gone. |
| Energy | `/projects/:projectId/energy` | Keep | 22 energy assets with status and parameters (R-31). Built in S5-06 to S5-08; the placeholder is gone. |
| Data explorer | `/explorer` | Keep | The main place where every DATOMS value appears (R-50). Built in S7-03 (docs/11 "Data explorer screen"); the placeholder is gone. |
| Notifications | `/notifications` | **Keep** (restored by D21-04c, ADR 0015) | DATOMS Customer Events supply the data (R-40, R-41). |
| Header bell | (`NotificationBell`, S1-05) | **Keep** (restored) | Same reason. |
| Admin menu | `/admin/*` | Keep | Nexus functions (R-60 to R-63). |

Changes for the frontend task (backlog S6-08, step 3; branch for example `S6-08-remove-notifications`):
1. Remove `NOTIFICATIONS` from `app/navigation.ts`, its route block from `app/router.tsx` (a deep link then gets the not-found page) and `NotificationBell` from the header.
2. Keep the permission key `events.read` in `@nexus/shared` and the role seed (no migration), so a later alerts task can bring the item back.
3. Update `test/nav-by-role.test.tsx`, the `e2e-nav/` specs, `docs/11` "Navigation and route guards" (destinations; at 390 px the nav row has one item fewer) and the `docs/05` routes table.
4. Add no placeholder page, box, chip or nav item for anything marked "Do not build" above.

Steps 1 to 4 were done by S6-08 and are reversed by D21-04c.

## 9. Docs changed with this audit
- New: this file and `docs/adr/0014-api-only-scope.md`.
- `docs/02`: the "Do not build" requirements (R-26, R-40, R-41) and the dropped parts of R-21, R-23, R-24, R-25, R-31, R-33 are struck through and marked "Not available from DATOMS API (Ahmed 2026-11-27): not built in phase 1"; R-11 and R-13 are marked "under review (Q62)"; timing notes on R-22 and R-33.
- `docs/source/backlog.md`: a "Scope (ADR 0014)" step on the affected S4 to S8 tasks; S6-04, S6-08 and S8-04 blockers (the matching spreadsheet edits are listed in the S3-10 report).
- `docs/open-questions.md`: new Q62 to Q66; updates to Q3, Q22, Q33, Q47 and Q51.
- `docs/10` (events endpoints and `event.created` marked not built), `docs/11` (display rule 8, timeline precision, states, navigation), `docs/13` (no visible slots in phase 1), `docs/05` (`docs/scope/`, notifications route and folders), `docs/00-README.md` (this file, ADR 0014, question range).
