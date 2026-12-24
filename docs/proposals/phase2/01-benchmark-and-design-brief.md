# Phase 2 · 01 · Benchmark and design brief

Status: **proposal** (planning only, 2026-12-22). Nothing here is built. Nothing here changes `docs/01` to `docs/14` until the orchestrator accepts it.

> **Amended:** ADR 0026 (accepted 2026-12-24, "automation first") wins over this file: nobody uploads, draws, types or links project data in phase 2. Every admin form in this brief for models, zones, plans, materials and the source catalogue is not built, and so are the upload, publish and placing steps. See `docs/adr/0026-automation-first-no-manual-data-entry.md` and section 0 of `docs/sprints/P2.md`.

Audience: the frontend engineers who build every screen, and the architect who plans the API behind them. This file contains no code. Where it names data, it names what the API must return, not how.

Contents:

1. What was asked
2. Benchmark: Flinker and WhiteHelmet
3. Design principles for the new parts
4. Screen 1: UAE map with blinking pins
5. Screen 2: the panel under the map
6. Screen 3: the project page (stage and tabs)
7. The tabs, one by one
8. States shared by every box
9. Desktop, tablet and phone
10. Access: admin and viewer
11. Diagrams
12. Data we do not have yet
13. Suggested build order for the demo
14. Open questions

---

## 1. What was asked

Management wants a working version by mid-January that shows:

| # | Item from the email | Source named in the email |
|---|---|---|
| 1 | UAE map with blinkers for some active Innovo Build projects | Nexus (built), blink is new |
| 2 | Project level view of Ghaf Woods | Nexus (built), layout changes |
| 3 | 3D site layout with zoning, floor plans and model | Autodesk model (David and Marwan) |
| 4 | Live equipment status | DATOMS (built) |
| 5 | Live energy data | DATOMS (built) |
| 6 | Trip reporting: daily, weekly, monthly vehicle movement | SkadAI |
| 7 | CCTV | Hikvision |
| 8 | Manpower report | Biometric system for workers |
| 9 | Material tracking of long-lead items | Site store (source not chosen) |

Ahmed adds two things. Nexus should present projects like flinker.app and whitehelmet.sa. A click on a project on the map should show everything about that project **under the map**.

Ahmed also said: build it as production work, not as a throwaway prototype. The demo shows whatever is finished.

Items 4 and 5 exist. Items 1 and 2 exist and get a new layout. Items 3 and 6 to 9 are new and each needs a new data source.

---

## 2. Benchmark

### 2.1 How this was studied, and its limits

- Only public pages were read: the product pages, the case studies and the public developer pages of both sites. Nothing was signed up for and nobody was contacted.
- **Neither site has a public demo video.** On WhiteHelmet every "Watch demo" button is an on-page anchor with no video address. The platform tour shows still posters only.
- The screens could not be looked at directly. What the screenshots show is taken from their text descriptions (alt text) and the page copy. Treat layout details below as "described by the vendor", not "seen".
- The email says WhiteHelmet has "integrated the model very well with floor plans, CCTV and 360 feeds". The public pages confirm the model, the floor plans and the 360 captures. They mention cameras only as a data input. **No public page shows a CCTV screen.** That part of the email could not be checked.

### 2.2 Flinker (flinker.app/products)

Flinker is **not a site monitoring platform**. It is a set of openBIM apps for Microsoft 365. It has no map, no project panel, no CCTV, no manpower, no materials and no trips. It is useful to us for one thing only: how a BIM model is viewed and tied to data.

| What it shows | How |
|---|---|
| IFC model viewer | Runs in the browser (WebGL 2). Files are parsed in the browser and are not uploaded to Flinker. Opens IFC 2x3, 4 and 4x3, several models at once. |
| Finding things in the model | "Tree, classes, storeys, search, isolate". The storey list is a main way to move around. |
| Review tools | "Sections, clipping, measurements, floor plans". DXF drawings open. A PDF drawing can be laid over the 3D model. |
| Element details | Properties, quantities and classifications of the picked element, as the model holds them. |
| Model inside a dashboard | In Power BI: "Report-to-model and model-to-report". Pick rows and the model isolates those elements. Pick an element and the report shows its records. Elements can be coloured by a data field. |
| Where it lives | SharePoint, Teams, Power BI, Excel, a web viewer and an SDK that embeds the viewer in another web app. |

| Worth copying | Why |
|---|---|
| **Storeys as the main control.** A level list beside the model; picking a level isolates it. | This is exactly "floor plans by level". It is simple and it works on a phone. |
| **Two-way selection between model and data.** Click an element or zone and the boxes show its records. Click a row and the model highlights where it is. | This is the feeling Ahmed wants: the model and the data are one thing. |
| **Properties shown as the model holds them.** | It matches our rule: show data as the source reports it. |
| **A drawing laid over the model or the map.** | A floor plan image over the site map is the cheapest "floor plan" we can ship. |
| **The model viewed in the browser with our own sign-in in front.** | No second login for users. |

| Not for us | Why |
|---|---|
| BCF issue topics, IDS checks, approval flows, CDE | They are review and write workflows. Nexus is read-only. |
| IFC Copilot | AI. Not now. |
| Section, clipping and measure tools | Nice for designers. Not needed to monitor a site. Leave them out of the first version. |
| "Colour by any field" | Only safe when the colour is a value the source reports. Never colour by a figure Nexus makes up. |

### 2.3 WhiteHelmet (whitehelmet.sa)

WhiteHelmet is a full construction management platform. It has two "pillars": Field Intelligence (360 capture, GIS, observations, live virtual visit, QHSE, audits) and Project Management Intelligence (cost, schedule, documents, reporting). It also has facility management and an AI agent group.

| Topic | What the public pages show | How |
|---|---|---|
| Map | A "GIS digital twin of your construction site". 2D and 3D on one map. | Layers switched on and off: 2D CAD, 3D BIM, point cloud, drone 3D model, masterplan. The alt text says layers can be "spread apart in 3D and stacked back together". |
| Project panel | Not shown on any public page. | — |
| 3D / BIM | BIM (IFC, RVT) and CAD on the map with drone models. As-built against planned, "deviating parts marked in red". | Layer list plus a 3D scene. |
| Floor plans | A level "lifts out of the building". Capture points appear on the plan along the walk route. | Pick a level, see its plan, see pins on the plan. A marker on the plan follows you as you move in the 360 view. |
| Zoning | "Create zones, polygons, and locations on a GIS engine". A 2D masterplan with "each work package coloured by status". | Polygons on the map, coloured by a status held in their own system. |
| 360 photos | Walks captured with a 360 camera, by zone and date. Split-screen compare of two dates. | Plan on one side, 360 view on the other. A date switch. |
| Live video | "Live Virtual Visit": a person on site streams from a 360 camera on a phone. Sessions are recorded. | A video call, not fixed CCTV. |
| CCTV | Only as an input: "integrates IoT devices, cameras, fleet tracking, and worker wearables into live GIS dashboards". | No screen shown. |
| Equipment and vehicles | "Construction equipment tracked live on the 3D map, with an alert for a speeding truck." | Moving icons on the 3D map. The alert comes from a zone speed limit. |
| Manpower | Only "worker wearables" as an input, and LTIFR inside a monthly HSE index that people type in. | No manpower screen shown. |
| Materials | Not shown. | — |
| Trips | Not shown as a report. Only fleet tracking on the map. | — |
| Dashboards | Executive dashboards, KPI dashboards, "live GIS dashboards" for a control room. Quality and HSE index scores banded Poor / Needs Improvement / Excellent. | Charts and scores. Many are typed in or made by AI. |
| AI | Hazard detection in 360 captures, progress detection from drone images, design and bid analysis, an AI assistant. | — |

| Worth copying | Why |
|---|---|
| **One stage, many layers.** The map is the stage. The model, the plans, the zones and the live icons are layers on it, switched on and off. | The user never leaves the site view. It also fits our ArcGIS choice. |
| **Level picker that "lifts out" one floor**, with pins on that floor's plan. | This is the clearest way to show floor plans, cameras and equipment together. |
| **Pins on the plan that open the thing itself** (a 360 view there; a camera or an asset for us). | A camera pin on a floor plan that opens its live picture is the "model + floor plan + CCTV" moment the email asks for. |
| **A marker that shows where you are looking from.** | When a camera is open, highlight its pin on the plan. |
| **Live equipment on the 3D map.** | We already draw DATOMS assets. Keep the same pins on the new stage. |
| **Zones as polygons.** | We have `zone` in the data model. Draw them as the source defines them. |
| **Everything on one project screen.** | Matches "everything related to the project under the map". |

| Not for us | Why |
|---|---|
| Zone or work-package colours by "construction status" | Nexus holds no progress status. Colouring would be an invented status. Zones get a neutral colour by the zone type the source gives. |
| The speeding-truck alert, zone speed limits | Thresholds and alarms made by the platform. Our rule forbids them. If SkadAI reports an event, we show SkadAI's event as reported. |
| Quality and HSE index scores with bands | Calculated, weighted scores. Not source data. |
| AI hazard, progress and deviation detection, AI assistant | No AI now. |
| Observations, snags, punch lists, audits, comments, assignments | Write workflows. Nexus is read-only. |
| Live Virtual Visit (video calls from a phone) | It is a meeting tool. We show fixed Hikvision cameras instead. |
| Cost, schedule, document management, facility management | Outside Nexus. |
| 360 capture and date compare | Good idea, but we have no 360 source. Keep as a later item. Do not build a slot for it. |
| PDF and Excel report exports | Reports are out of scope for Nexus. |
| Drone models, point clouds, earthwork volumes | No source today. Later. |

### 2.4 What the two sites teach us, in five lines

1. The **site view is the stage**. Data hangs on it as layers and pins.
2. The **level list** is the simplest and strongest control for a building.
3. **Selection goes both ways**: stage to data, data to stage.
4. The best platforms feel rich because many sources share **one place model** (building, level, zone). We have those tables already. Phase 2 must fill them.
5. Much of what looks impressive there is **calculated, typed in or AI-made**. We copy the layout, not the invented numbers.

---

## 3. Design principles for the new parts

These restate our rules for the new sources. They decide every screen below.

1. **Read-only.** No camera control (no pan, tilt or zoom commands), no gate control, no write-back to any source.
2. **As the source reports it.** Each value shows the label, unit and time its source gave. This now applies to five sources, not one.
3. **Name the source.** Every box shows which system its data came from, using the source name the API sends. The web never types "DATOMS", "SkadAI" or "Hikvision" itself.
4. **Always show freshness.** Every box shows "Updated hh:mm" (Asia/Dubai) from the API. The web never works out staleness.
5. **No invented statuses.** No "delayed" worked out from dates. No "overcrowded". No "idle" unless a source says idle.
6. **Counting is allowed, guessing is not.** Counting rows the source reported (trips per day, workers per company) is fine when the box says so: "counted by Nexus from \<source> records". Ratios, scores, forecasts and targets are not.
7. **Missing is "—".** Never zero. A count of zero is shown only when the source reported zero or reported an empty period.
8. **Nothing hard-coded.** Tabs, vehicle classes, trades, companies, camera names, material status labels, zone types and level names all come from data.
9. **No placeholders.** A tab or box exists only when the project has that source connected. No "coming soon".
10. **Wrapped viewers.** The model viewer sits behind one wrapper component, like `<MapView>` does for ArcGIS. Pages never import a viewer library directly. Which viewer it is (ArcGIS scene layer, Autodesk viewer or an IFC viewer) is the architect's decision. This brief works with any of them.
11. **Brand.** Slate `#122023`, Aqua `#9EF3EE`, Poppins, the existing tokens and themes in `docs/11`. No new colours for statuses. New chart colours come from the support palette already in `tokens.css`.
12. **Refresh.** Boxes refresh every 60 s like phase 1 (ADR 0017). Live video is the only true stream.

---

## 4. Screen 1: UAE map with blinking pins

Route: `/` (unchanged). This extends the built portfolio map (`docs/09` section 3).

### 4.1 What a blink means

A blink must be a fact from data. Two facts are available. They are shown in two different ways, so each keeps one meaning.

| Visual | Meaning | Where it comes from |
|---|---|---|
| **Pin colour** (unchanged) | Project state: active, central store, finished, in bid, unknown (hollow) | `state` of the project, as stored |
| **Blink: a soft Aqua ring that pulses around the pin** (new) | **Nexus is receiving data from this site now.** At least one connected source delivered data inside the freshness window. | A new field on the project list item from the API, here called **live data flag**, with the **newest data time** and the list of **sources that are reporting**. The API applies the same freshness rule as ADR 0013. |
| **Short pulse, once** (as designed in `docs/09`, 2D only) | Something on this pin just changed | A changed value between two refreshes |

Rules:

- The web **never** decides to blink. It blinks when the API flag says so and stops when the flag goes false.
- A project that is "active" but has no connected source has a **steady** green pin. That is honest: it is active, but Nexus has no live feed from it.
- When data stops, the blink stops at the next refresh. The pin keeps its state colour.
- The blink is slow (about one pulse every 2 seconds) and soft. Only the ring moves. The pin itself is still, so its label stays readable.
- **Motion is never the only cue.** The legend has a row "Receiving data now" with the ring drawn beside it. The list row and the panel show a small "Live · updated 14:02" tag in text.
- **Reduced motion:** when the user's device asks for less motion, draw a steady double ring instead of a pulse. The text tag stays.
- Clusters do not blink. A cluster shows a small Aqua dot when at least one project inside it has the flag.
- In 3D mode there is no pulse (ADR 0008). The steady double ring is used.

This answers Q19 in a way that fits the rules: blink means live data, not decoration. Management's wish, "blinkers for some of the active projects", is met by the projects that really have sources connected. See open question O-1 for the alternative.

### 4.2 Layout

Desktop (1280 and up):

```text
+----------------------------------------------------------------------------------+
| Innovo  Nexus  UAE                                   [search] [bell] [theme] [me] |
+----------------------+-----------------------------------------------------------+
| Tiles: projects,     |                                                           |
| districts, types     |                     UAE MAP                               |
|----------------------|            (pins, clusters, legend)                       |
| Search  [........]   |                                                           |
| State chips          |      [ ] pin, state colour      (( )) receiving data now  |
| Type v   District v  |                                                           |
|----------------------|   Height: about 55% of the window when a project is       |
| Project list         |   selected, full height when none is selected.            |
|  Ghaf Woods  Active  |                                                           |
|   Live · 14:02       +-----------------------------------------------------------+
|  Project B   Active  |  PROJECT PANEL (section 5) — appears under the map         |
|  Project C   In bid  |  when a project is selected; the page scrolls to read it   |
|  ...                 |                                                           |
+----------------------+-----------------------------------------------------------+
```

- The list stays on the left. It is still the keyboard way to every project.
- With no project selected the map fills the height, as today.
- Selecting a project (pin or row) shrinks the map to about 55% of the window height and opens the panel under it. The map keeps the selected pin in view.
- The selection stays in the URL (`?project=<id>`), as today.

### 4.3 Data this screen needs

| Element | Data |
|---|---|
| Pins, list rows, filters, tiles | The existing project list and project summary (`GET /projects`, `GET /projects/summary`). |
| Blink ring and "Live" tag | **New on the project list item:** live data flag, newest data time, names of the sources reporting. |
| Legend | Project state keys and labels from `GET /config` (existing). The "receiving data now" row is fixed text. |

### 4.4 States

| State | What the user sees |
|---|---|
| Loading | Map skeleton, list skeleton rows. No pins until the first page arrives. |
| Empty | "No projects assigned to you." (existing). |
| Project without coordinates | In the list with "Not on map". Never placed. It can still be selected; the panel opens and the map does not move. |
| Flag missing (older API, or field null) | No blink, no tag. Never assume live. |
| Refresh failed | Pins and rings stay as last returned. The shared "Could not refresh; showing data as of hh:mm" note. |
| Access ended | Pins, rows and panel are removed at the next refresh (existing rule). |

---

## 5. Screen 2: the panel under the map

This replaces the small docked project card of phase 1. It is a summary of the project, not the project page. Its job: in one glance, show what Nexus knows about this project right now, and offer the way in.

### 5.1 Layout (desktop)

```text
+--------------------------------------------------------------------------------------+
| Ghaf Woods · GW-01 · [Active]   Dubai, Dubai       Live · updated 14:02      [x]     |
| Client: —   Consultant: —   Project manager: —                      [ Open project ] |
+--------------------------------------------------------------------------------------+
| +-------------+ +-------------+ +-------------+ +-------------+ +-------------+ +----+
| | Equipment   | | Energy      | | Manpower    | | Trips       | | Materials   | | CC |
| | 22 assets   | | 8 DG sets   | | 412 on site | | 137 today   | | 6 tracked   | | TV |
| | running 9   | | running 3   | | as reported | | counted by  | | by status   | | 12 |
| | stopped 11  | | stopped 5   | | by <source> | | Nexus from  | | as reported | | ca |
| | offline 2   | |             | |             | | <source>    | |             | | ms |
| | DATOMS      | | DATOMS      | | <source>    | | <source>    | | <source>    | |    |
| | Upd. 14:02  | | Upd. 14:02  | | Upd. 13:55  | | Upd. 14:00  | | Upd. 09:10  | |    |
| +-------------+ +-------------+ +-------------+ +-------------+ +-------------+ +----+
| +------------------------------------------+ +---------------------------------------+
| | Site layout                               | | Recent events (5)                     |
| | Model: Ghaf Woods rev C · 3 buildings     | | 13:58 DG-04 · rule name · message     |
| | 14 levels · 9 zones    [ Open 3D layout ] | | ...        [ See all in Notifications]|
| +------------------------------------------+ +---------------------------------------+
+--------------------------------------------------------------------------------------+
```

Rules:

- **One box per module the project has.** The list of modules comes from the API (a "modules" list on the project, see 5.3). A project with DATOMS only shows Equipment, Energy and Recent events, exactly as today. No empty boxes for missing sources.
- Each box shows: a title, one headline figure, up to four lines of detail, the source name, and "Updated hh:mm".
- Each box is one big link to its tab on the project page. The whole box is the target (at least 44 px high everywhere).
- The headline is always a figure the source reported or a plain count of reported rows. Section 7 defines the headline for each module.
- The header repeats what the old card had: name, code, state tag, place, and **Open project**. Close (x) and Esc return to the full-height map and return focus to the row or the map.
- The panel takes focus when it opens. It is a labelled region ("Project summary: Ghaf Woods").
- The panel does **not** hold the 3D model or video. It is light and fast. Heavy views load on the project page only.

### 5.2 Why a panel and not straight to the project page

- Leaders compare projects. They click pin after pin. The panel changes in place and the map stays.
- It is the literal request: click a project, see its things under the map.
- The project page stays the place for depth.

Double-click on a pin, or Enter on a selected row, goes straight to the project page.

### 5.3 Data this panel needs

| Element | Data |
|---|---|
| Header | Existing project detail (`GET /projects/{id}`): name, code, state, district, emirate, client, consultant, manager. Plus the new live data flag. |
| Which boxes to draw | **New: project modules list.** For each module: a key, a display name, the source name, connected or not, newest data time, stale flag. |
| Equipment box | Existing equipment summary. |
| Energy box | Existing energy summary (counts only in the panel; values stay on the tab). |
| Recent events | Existing events list for the project, newest 5. |
| Manpower, Trips, Materials, CCTV, Site layout boxes | **New: one small summary per module** (headline and detail lines defined in section 7). Best delivered as one "project overview" answer so the panel makes one request, not eight. |

### 5.4 States

| State | What the user sees |
|---|---|
| Loading | Header skeleton and grey boxes of the final size, so nothing jumps. |
| A module has no data yet | Its box shows "— No data yet" and the source name. No zero. |
| A module's source is stale | Its box greys its figures and shows the clock icon and "Stale · last data hh:mm". Other boxes are unaffected. |
| A module's summary failed | Only that box shows "Could not load" with "Try again". The others stay. |
| No modules at all | Header only, and one line: "No data sources are connected to this project yet." |
| Project left the user's scope | The panel closes and the pin disappears at the next refresh. |

---

## 6. Screen 3: the project page

Route: `/projects/:projectId` (unchanged). The page gets a new frame: a **stage** on top and **tabs** under it.

This changes the phase 1 layout (map on the left, boxes in a right column). The reason is the request "everything under the map", and the stage now has to hold a 3D model and floor plans, which need width. The boxes, tables and panels built in phase 1 are kept; they move into tabs.

### 6.1 Frame (desktop)

```text
+--------------------------------------------------------------------------------------+
| < Portfolio   Ghaf Woods · GW-01 · [Active] · Dubai       Live · updated 14:02       |
| DATOMS IoT Platform site: GHAFWOODS · type      Client — · Consultant — · PM —       |
+--------------------------------------------------------------------------------------+
| View: (o) Map  ( ) 3D model  ( ) Floor plans      Map style: 2D | Satellite | 3D     |
| +----------------------------------------------------------------------+ +---------+ |
| |                                                                      | | Layers  | |
| |                          STAGE                                       | | [x] Equ | |
| |     site map  /  3D model  /  floor plan of one level                | | [x] Cam | |
| |     pins: equipment, cameras, gates, tracked materials               | | [x] Zon | |
| |                                                                      | | [ ] Gat | |
| |                                                                      | |---------| |
| |                                                                      | | Levels  | |
| |                                                                      | |  Roof   | |
| |                                                                      | |  L03    | |
| |                                                                      | | >L02    | |
| |                                                                      | |  L01    | |
| +----------------------------------------------------------------------+ +---------+ |
+--------------------------------------------------------------------------------------+
| Overview | Site layout | Equipment | Energy | Manpower | Trips | Materials | CCTV     |
+--------------------------------------------------------------------------------------+
|                                                                                      |
|   TAB CONTENT (scrolls; the stage stays pinned at a reduced height while scrolling)  |
|                                                                                      |
+--------------------------------------------------------------------------------------+
```

### 6.2 The stage

- The stage is about 50% of the window height. A handle lets the user make it taller or collapse it to a thin strip. When the user scrolls the tab content, the stage shrinks to about 30% and stays pinned.
- **View switch** (radio group, three choices). Only the views the project has are offered:
  - **Map**: today's site map with its 2D / Satellite / 3D style switch. Always present.
  - **3D model**: the building model. Present only when a model is published for the project.
  - **Floor plans**: one level at a time, flat. Present only when levels with plans exist.
- **Layers box** (top right of the stage). Check boxes for pin layers: Equipment, Cameras, Gates, Tracked materials, Zones. Only layers the project has data for are listed. The choice is kept in the URL.
- **Levels list** (under Layers; in 3D model and Floor plans views). Level names exactly as the model gives them, top floor first. One building selector above it when the project has several buildings.
- The stage keeps one live view at a time. Switching view destroys the old one (existing rule for memory).
- Pins look the same in all three views: the round badge, the type glyph, the status colour from the source's status bucket, hollow for unknown.

### 6.3 Selection goes both ways

- Click a pin, a zone or a model element on the stage: the matching tab opens its detail (asset panel, camera player, zone summary). The URL holds the selection.
- Click a row in any tab (an asset, a camera, a gate, a material with a position): the stage centres on it, switches to its level when it has one, and rings its pin.
- A thing with no position, level or zone has a "No position" label and no "show on stage" action. It is never placed at a made-up point.

### 6.4 Tabs

| Tab | Route | Shown when |
|---|---|---|
| Overview | `/projects/:id` | Always |
| Site layout | `/projects/:id/layout` | A model, levels or zones exist for the project |
| Equipment | `/projects/:id/equipment` (existing) | The project has physical assets |
| Energy | `/projects/:id/energy` (existing) | The project has energy assets |
| Manpower | `/projects/:id/manpower` (reserved in `docs/05`) | A manpower source is connected |
| Trips | `/projects/:id/trips` | A trip source is connected |
| Materials | `/projects/:id/materials` (reserved) | Tracked materials exist or the module is enabled |
| CCTV | `/projects/:id/cctv` | Cameras are mapped to the project |

- The tab list comes from the project modules list (5.3). Order is fixed as above. A tab is not drawn when its module is absent.
- Each tab is a real route, so a link opens it and the browser Back button works.
- A tab label carries no count and no status dot. Counts live inside the tab.
- Keyboard: arrow keys move between tabs, as the accessible tab pattern requires.

---

## 7. The tabs, one by one

Each tab below lists its layout, the data it needs, and its own special states. The shared states are in section 8.

### 7.1 Overview

The same boxes as the panel under the map (section 5), plus the two things the panel leaves out.

```text
+-------------+ +-------------+ +-------------+ +-------------+ +-------------+ +-------------+
| Equipment   | | Energy      | | Manpower    | | Trips       | | Materials   | | CCTV        |
+-------------+ +-------------+ +-------------+ +-------------+ +-------------+ +-------------+
+---------------------------------------------+ +---------------------------------------------+
| Recent events (DATOMS, as reported)         | | Sources                                     |
| newest 5, "See all in Notifications"        | | DATOMS IoT Platform   Updated 14:02         |
|                                             | | <trip source>         Updated 14:00         |
|                                             | | <manpower source>     Stale · last 11:40    |
+---------------------------------------------+ +---------------------------------------------+
```

- **Sources box (new):** one line per connected source with its newest data time and its stale label. It answers "can I trust this page right now?" in one place.
- Boxes open their tab. The Equipment and Energy boxes are the phase 1 Box 2 and Box 3, unchanged in content.
- Data: the project overview answer (5.3), the existing summaries and events.

### 7.2 Site layout (3D model, floor plans, zoning)

This is the screen for "3D Site Layout with zoning, floor plans and Model". The stage does the showing. The tab under it does the explaining.

```text
STAGE (3D model view, level L02 picked)
+----------------------------------------------------------------------+ +-----------+
|              building, level L02 isolated,                           | | Layers    |
|              other levels ghosted                                    | | Levels    |
|              zones drawn as flat tinted areas with their names       | | Building  |
|              pins: DG-04, CAM-12, Gate 2                             | |  A  B  C  |
+----------------------------------------------------------------------+ +-----------+

TAB: Site layout
+--------------------------------+ +-------------------------------------------------+
| Model                          | | On this level: L02                              |
| Name, revision, published date | | Zones (3)    Zone A · type     [show]           |
| Source file name               | |              Zone B · type     [show]           |
| Buildings 3 · Levels 14        | | Equipment (2) DG-04 · running  [show]           |
| Updated 12 Jan 09:10           | | Cameras (4)   CAM-12 · online  [open]           |
+--------------------------------+ | Materials (1) Façade panels    [show]           |
+--------------------------------+ +-------------------------------------------------+
| Selected: Zone B               |
| Type, building, level          |
| Properties as the model holds  |
| them (name: value)             |
+--------------------------------+
```

**Three ways to look at the site, one data set:**

| View | What it draws | Use |
|---|---|---|
| Map | The site on the basemap. The site boundary. Zone outlines for outdoor zones. Building footprints if the model is georeferenced. All pins. | Where things are on the ground. |
| 3D model | The model. Pick a level: that level is shown solid, the others are ghosted or hidden. Zones on that level are tinted. Pins sit at their position on that level. | The "wow" view. Orientation inside a building. |
| Floor plans | One level, flat, from above: the plan drawing of that level. Zones tinted. Pins on the plan. | The clearest working view. Best on a phone. |

**Levels:**

- The level list is the main control. Names, order and elevations come from the model data. Nexus does not rename "L02" to "Second floor".
- "All levels" shows the whole building. It is the default in the 3D model view. The Floor plans view always has one level picked; it starts on the lowest level that has a plan.
- A level with no plan drawing is listed, greyed, with "No plan" and cannot be picked in the Floor plans view.

**Zoning:**

- Zones are drawn exactly as the source defines them: the outline, the name, and the zone type.
- Zone tint is a **neutral colour per zone type**, taken from the support palette, with the type name in the legend. It is not a status. There are no red or green zones.
- Click a zone: it is outlined in Aqua, and the "Selected" box lists its name, type, building, level and the things linked to it (equipment, cameras, materials), each with the status its own source reports.
- A zone with no outline is listed in the tab only, with "No outline".

**Model element selection:**

- Click an element: the "Selected" box shows its name, category and properties **as the model holds them**. No Nexus wording.
- If the element is linked to a live asset (a generator, a crane), the box shows a link "Open equipment card" and the asset's DATOMS status tag.
- No measuring, no sectioning, no mark-up in the first version.

**Navigation in 3D:**

- Orbit, pan, zoom. A "Home" button returns to the default camera. On a phone: one finger orbits, two fingers pan and zoom.
- The 3D model view can be heavy. It loads only when the user picks it. While it loads, show a determinate progress bar if the viewer reports progress, else a skeleton with "Loading model…".
- If the device cannot draw the model (no WebGL 2, or the model is too large for a phone), show "The 3D model can't be shown on this device. Floor plans are available." with a button to the Floor plans view. Never a blank stage.

**Data this tab needs (all new):**

| Element | Data |
|---|---|
| Model box | Per project: model name, revision, source file name, published time, who published, building count, level count. |
| Stage, 3D model | A viewable form of the model that the chosen viewer can open, with a short-lived, scoped address. Whether the model is georeferenced. |
| Levels list | Per building: levels with name, order, elevation, and whether a plan drawing exists. |
| Stage, Floor plans | Per level: a plan drawing (image or vector) with its scale and, where possible, its position on the map. |
| Zones | Per zone: name, type, building, level, outline, and the source it came from. |
| Pins by level | For every asset, camera, gate and tracked material: building, level, zone and a position on the plan or model, when known. These are the nullable links phase 1 already keeps on assets. |
| Element details | Properties of a picked element, as stored in the model. A link from an element to a Nexus asset, when one exists. |

**Special states:**

| State | What the user sees |
|---|---|
| No model published | The 3D model view is not offered. The tab still shows levels and zones if they exist. If nothing exists, the tab is not shown. |
| Model published, not georeferenced | The 3D model view works. The Map view shows no footprint. No message needed. |
| Model is being processed after an upload | "A new model revision is being prepared. Showing revision B (10 Jan)." The old revision stays in use. |
| Model failed to load | "The model could not be loaded." with "Try again" and the correlation id. The Map view stays usable. |
| Pin has no level | It appears in the Map view only, and in lists with "No level". |

### 7.3 Equipment (existing, moved into a tab)

- Content unchanged from phase 1: the equipment table (`docs/11`, "Equipment table"), the asset side panel and the device card.
- New: a "Show on stage" action per row for assets with a position. A "Level" and "Zone" column, shown only when at least one asset has that link.
- New: the asset side panel opens beside the tab content on desktop instead of in the right column.
- Data: existing equipment list, equipment summary, asset detail. New optional fields on the asset: building, level, zone names.
- Headline in the overview box: total physical assets, and the count per DATOMS status label, as today.

### 7.4 Energy (existing, moved into a tab)

- Content unchanged: ribbon, energy equipment table, Load and Solar generation trends.
- Nothing is summed over the site (ADR 0014 stays).
- Data: existing energy summary, energy assets, asset trend.
- Headline in the overview box: energy asset count and the count per DATOMS status label.

### 7.5 Manpower

Source: the biometric attendance system (name comes from the API).

```text
+--------------------------------------------------------------------------------------+
| On site now        Checked in today     Checked out today     Source: <name>         |
|   412                  455                   43               Updated 13:55          |
| (as reported)      (as reported)         (as reported)                               |
+--------------------------------------------------------------------------------------+
| By company (as reported)                  | By trade (as reported)                   |
|  Innovo Build            188              |  Carpenter            64                 |
|  Subcontractor A         121              |  Steel fixer          58                 |
|  Subcontractor B         103              |  ...                                     |
+--------------------------------------------------------------------------------------+
| Headcount per day      Range: [Week] [Month] [Year]                                  |
|  bar chart, one bar per Dubai day, gaps left empty                                   |
|  note: "Daily figures as reported by <source>" or "counted by Nexus from <source>    |
|         attendance records"                                                          |
+--------------------------------------------------------------------------------------+
| By gate / reader (if the source reports it)                                          |
|  Gate 1 turnstile    in 301   out 20    last record 13:54   [show on stage]          |
+--------------------------------------------------------------------------------------+
```

Rules:

- **Counts only. No worker names, photos, IDs or individual check-in rows.** Biometric data is personal data. The first version shows groups: totals, by company, by trade, by gate. See open question O-6.
- Which figures appear depends on what the source reports. If it reports only daily totals, the page shows only daily totals. If it gives no "on site now", that tile is not drawn.
- "Direct" and "Subcontractor" appear only if the source has that field. Nexus does not sort companies into the two groups itself.
- **Man-hours, safe man-hours and LTIFR are not shown** unless a source reports them as figures. A biometric system does not hold safety figures. They stay out.
- The chart leaves gaps empty. A day with no records and a day with zero workers are different: the first is a gap, the second is a bar of zero height with "0" only if the source reported zero.
- Today and yesterday are shown side by side in the tiles row on desktop ("Yesterday 438"), as the structure sheet asks. No arrow, no percentage change, no colour: a comparison is a judgement.

Data (all new): the source name and newest data time; current and daily headcount figures as reported; breakdowns by each grouping field the source has (company, trade, labour type, gate), with the field's display name from data; a daily series for a date range; per reader or gate: name, counts, last record time, and its position or level if mapped.

Headline in the overview box: the headcount figure the source reports for today, with "as reported by \<source>".

Special states: "No attendance records yet today" (source connected, zero rows today, last record time shown). Source stale: figures greyed with "Stale · last data hh:mm".

### 7.6 Trips (vehicle movement)

Source: SkadAI (name comes from the API). The email asks for daily, weekly and monthly movement.

```text
+--------------------------------------------------------------------------------------+
| Range: [Day] [Week] [Month]     < 14 Jan 2027 >          Source: <name>  Upd. 14:00  |
+--------------------------------------------------------------------------------------+
| Trips in range     Entries     Exits      By vehicle class (as reported)             |
|     137              71          66        Truck 58 · Mixer 31 · Pickup 40 · Bus 8   |
+--------------------------------------------------------------------------------------+
| Trips over time                                                                      |
|  Day: bars per hour.  Week: bars per day.  Month: bars per day.                      |
|  stacked by vehicle class when the source gives a class; legend with names           |
|  gaps left empty; "counted by Nexus from <source> trip records" unless the source    |
|  sends the totals itself                                                             |
+--------------------------------------------------------------------------------------+
| By gate                                                                              |
|  Gate 1   in 40  out 37   last trip 13:58   [show on stage]                          |
|  Gate 2   in 31  out 29   last trip 13:51   [show on stage]                          |
+--------------------------------------------------------------------------------------+
| Trip records (newest first)        Filter: gate v  class v  direction v              |
|  Time     Gate    Direction  Vehicle class  Plate     Duration on site   Snapshot    |
|  13:58    Gate 1  In         Mixer          as reported     —              [img]     |
|  ...                                                                                 |
+--------------------------------------------------------------------------------------+
```

Rules:

- The three ranges are the three reports the email asks for. Day shows one Dubai day. Week and Month show whole Dubai weeks and months. Arrows move one period back and forward. The range and date are in the URL.
- Columns of the trip table are whatever the source reports. Plate, duration, weight, load, driver or snapshot appear only if the source has them. No empty columns.
- Vehicle classes, gate names and direction labels are the source's own words.
- If SkadAI raises its own events (for example an unknown vehicle), they are listed **as SkadAI reports them**. Nexus adds no rule of its own. Whether they also go to Notifications is an app decision (O-8).
- No "peak hour", no "busiest gate", no average. The chart shows it; the user reads it.
- Plates may be sensitive. See O-6.

Data (all new): the source name and newest data time; trip records for a project and time range (time, gate, direction, class, and any other reported field, each with a display name); the grouping fields available; counts per period, either as the source sends them or counted from the records, with a flag saying which; per gate: name, counts, last trip time, position; snapshot images through Nexus, never straight from the source.

Headline in the overview box: trips today, with the "counted by" or "as reported by" line.

Special states: "No trips recorded in this period." when the source answered with none. A period before the source was connected shows "No data for this period" (a gap, not zero).

### 7.7 Materials (long-lead tracking)

Source: not chosen yet (see section 12 and O-4). The design works for a tracker, a system feed or entry by an admin.

```text
+--------------------------------------------------------------------------------------+
| Tracked materials: 6        By status (as reported / as entered)                     |
|                             On time 3 · Possible delay 2 · Delayed 1                 |
|                             Source: <name>   Updated 09:10        [ Add ] (admin)    |
+--------------------------------------------------------------------------------------+
| Serial  Package description   Supplier   LPO no.   Order date   Required on site     |
|         Current status   Last update   Status   Last known position                  |
|--------------------------------------------------------------------------------------|
| 001     Façade panels T1      Supplier X  LPO-123   02 Nov 26    20 Jan 27           |
|         In transit       12 Jan 09:10  [On time]   Jebel Ali · 12 Jan 08:40 [show]   |
| ...                                                                                  |
+--------------------------------------------------------------------------------------+
| Selected material: timeline of updates as recorded (time, status, note, position)    |
+--------------------------------------------------------------------------------------+
```

Rules:

- The columns are the ones on the structure sheet: Serial No, Package description, Supplier, LPO number, Order date, Required on site date, Current status, Last update, Status.
- **The Status (on time, possible delay, delayed) is never worked out by Nexus.** It is the value the source sends or the value a person entered. Nexus does not compare today's date with the required date. If nobody set a status, it shows "—".
- The status labels and their colours come from data, the same way DATOMS status labels are mapped to display buckets. An unmapped label is drawn hollow.
- Each row says where its values came from when sources are mixed: "entered by \<name>, 12 Jan" or the source name.
- If a material has a tracker, "Last known position" shows the place and its time, and "show" puts a pin on the Map view. The portfolio map can also show it when it is far from the site (later; not in the first version).
- **Add / edit** is offered to admins only, and only if the orchestrator decides materials are entered in Nexus (O-4). This would be the first write screen in Nexus. It is a plain form with the columns above. Every change is kept in the material's timeline and in the audit log. Viewers never see the buttons.
- On a phone the table becomes cards: package, status tag, required date, last update.

Data (all new): per project, the tracked materials with the columns above; the origin of each record; the status label and its display bucket; an update timeline per material; a last known position with its time when tracked.

Headline in the overview box: the number of tracked materials and the count per status label.

Special states: "No materials are tracked for this project." (module enabled, no rows; admins also see "Add"). Tracker silent: position greyed with "Stale · last position dd Mon hh:mm".

### 7.8 CCTV

Source: Hikvision (name comes from the API).

```text
+--------------------------------------------------------------------------------------+
| Cameras: 12     online 10 · offline 2 (as reported by <source>)      Updated 14:02   |
| Layout: [1] [4] [9]        Filter: building v  level v  zone v        [ List | Grid ]|
+--------------------------------------------------------------------------------------+
| +---------------------------+ +---------------------------+                          |
| | CAM-01 Gate 1             | | CAM-02 Tower crane 1      |                          |
| |                           | |                           |                          |
| |   snapshot 14:01          | |   LIVE                    |                          |
| |        ( play )           | |   (video)                 |                          |
| | Level: Ground · Zone: —   | | Level: Roof · Zone B      |                          |
| | [show on stage]           | | [show on stage] [stop]    |                          |
| +---------------------------+ +---------------------------+                          |
| +---------------------------+ +---------------------------+                          |
| | CAM-07 Basement ramp      | | CAM-09 Store              |                          |
| |   Offline (as reported)   | |   snapshot 14:00          |                          |
| |   last picture 11:20      | |        ( play )           |                          |
| +---------------------------+ +---------------------------+                          |
+--------------------------------------------------------------------------------------+
```

Rules:

- **Tiles show a still picture first, not video.** Each tile shows the newest snapshot with its time and a Play button. Video starts only when the user presses Play. This keeps the page light, protects site bandwidth and keeps hard rule 4 in spirit: opening a page must not start twelve streams.
- At most 4 streams play at once on desktop, 1 on a phone. Starting one more stops the oldest and says so ("Stopped CAM-02 to play CAM-09").
- A stream stops by itself after a set idle time (a setting; suggest 5 minutes) with "Paused to save bandwidth. Play again." It also stops when the tab is hidden or the user leaves the page.
- A playing tile shows a "LIVE" tag in text and the camera's clock time if the stream carries it. If the stream is delayed, do not claim otherwise: the tag reads "LIVE" only while frames are arriving.
- **No controls that command the camera.** No pan, tilt, zoom, no presets, no talk-back. Digital zoom inside the browser picture is fine.
- **No recording, no download, no playback of past footage** in the first version. A "full screen" button is allowed.
- Camera online or offline is Hikvision's own status, shown as reported. Nexus does not decide a camera is down.
- "Show on stage" rings the camera's pin. Clicking a camera pin on the stage opens that camera here and starts nothing until Play is pressed. When a camera is playing, its pin on the stage is ringed. This is the floor plan and CCTV link the email admires.
- The browser never talks to the cameras or to Hikvision. All pictures and video come through Nexus, like DATOMS data does.
- Every "Play" is written to the audit log (who, which camera, when). Tell the user once, in the tab header: "Viewing is logged."

Data (all new): the camera list for the project (name, source status as reported, status time, building, level, zone, position, facing direction if known); a snapshot per camera with its capture time; a short-lived, scoped stream address for one camera on request; the limits (maximum streams, idle time) as settings from the API.

Headline in the overview box: the number of cameras and the count per source status label. No picture in the overview box.

Special states:

| State | What the user sees |
|---|---|
| Camera offline (as reported) | Tile greyed, the source's label, and the last picture with its time if one exists. No Play button. |
| No snapshot yet | Slate tile with the camera icon and "— No picture yet". Play is still offered if the source says online. |
| Stream failed to start | "Could not start the video." with "Try again". The snapshot stays. |
| Stream dropped | "The video stopped." with "Play again". Never a frozen frame that looks live. |
| Camera not mapped to a level | Listed normally, "No level", no "show on stage". |
| Too many viewers (a source limit) | "This camera has no free viewer slot. Try again shortly." Only if the source reports such a limit. |

---

## 8. States shared by every box

These follow `docs/11` ("States every screen must handle") and apply to every new box, tile, table and chart.

| State | Rule |
|---|---|
| Loading | A skeleton of the final size. No spinner in the middle of an empty page. Boxes load on their own; one slow source never blocks the page. |
| Empty | One plain sentence that says what is empty and for which period. Never a zero dressed up as data. |
| Missing value | "—". If the box knows when it last had a value, add the time: "— · last data 11:40". |
| No data yet | "— No data yet" when a source is connected but has never delivered. |
| Stale | Greyed figure, clock icon, "Stale · last data hh:mm". Decided by the API per source. The web never works it out. |
| Refresh failed | Keep the last good data with its own time and show the shared note: "Could not refresh; showing data as of hh:mm (Dubai)." with "Try again". |
| First load failed | The shared error state with "Try again" and the correlation id, inside that box only. |
| No access to the project | The not-found page (404), exactly as today. The project's existence is never revealed. |
| No access to a module | The tab and box are not drawn and no request is made. No "you can't see this" teaser. With two roles this should not happen; it is the default-deny safety net. |
| Module not connected | The tab and box are not drawn. No placeholder. |
| Time | Every time is Asia/Dubai. Day, week and month are Dubai days, weeks and months. |
| Source name | Shown from the API on every box. |

---

## 9. Desktop, tablet and phone

Breakpoints are the existing ones: phone under 768, tablet 768 to 1279, desktop 1280 and up.

### 9.1 Portfolio

| | Desktop | Tablet | Phone |
|---|---|---|---|
| List | Left column | Drawer behind a button (as today) | "List" tab (as today) |
| Map | Right, full height; about 55% when a project is selected | Same | "Map" tab |
| Panel under the map | Under the map; boxes in one row of six, then a row of two | Under the map; boxes three per row | A bottom sheet. First stop: header and "Open project". Pull up: the boxes, one per row, each with title, headline, source and time. |
| Blink | Ring pulse | Ring pulse | Ring pulse; steady ring when reduced motion is on |

Phone sketch:

```text
+---------------------------+      pull up      +---------------------------+
| [ Map ] [ List ]          |                   | Ghaf Woods  [Active]  [x] |
|                           |                   | Live · updated 14:02      |
|        UAE MAP            |                   | [ Open project ]          |
|      (( pin ))            |                   |---------------------------|
|                           |                   | Equipment   22 assets   > |
|---------------------------|                   | Energy      8 DG sets   > |
| Ghaf Woods  [Active]  [x] |                   | Manpower    412         > |
| Live · updated 14:02      |                   | Trips       137 today   > |
| [ Open project ]          |                   | Materials   6 tracked   > |
+---------------------------+                   | CCTV        12 cameras  > |
                                                +---------------------------+
```

### 9.2 Project page

| | Desktop | Tablet | Phone |
|---|---|---|---|
| Stage | About 50% of the height, resizable, pinned at 30% while scrolling | About 45%, not pinned | A "Stage" button in the header opens the stage full screen; inside it, Layers and Levels are bottom sheets |
| View switch | Radio group above the stage | Same | Inside the full-screen stage. **Default view on a phone is Floor plans** when they exist, else Map. The 3D model is offered but never opened by default. |
| Tabs | One row | One row, scrolls sideways if needed | A scrollable tab row under the header; the Overview is the first screen |
| Tables | Full tables | Full tables | Card lists with the key columns (existing rule) |
| Charts | Full width | Full width | Full width, legend under the chart, with the data table alternative |
| Asset / camera detail | Panel beside the tab content | Panel under the stage | Bottom sheet |
| CCTV grid | 1, 4 or 9 tiles; up to 4 playing | 1 or 4 tiles; up to 2 playing | One column of tiles; 1 playing; full screen on tap |

General: touch targets at least 44 px; no hover-only information; no sideways scroll of the page; focus ring on every control; axe clean in both themes. Long names from sources wrap and never widen the page.

---

## 10. Access: admin and viewer

Only two roles for the new parts.

| | Viewer | Admin |
|---|---|---|
| Portfolio map, blink, panel | Yes, for projects in scope | Yes |
| Project page, all tabs that exist for the project | Yes, read | Yes, read |
| CCTV live view | Yes (see O-6) | Yes |
| Trip records with plates | Yes (see O-6) | Yes |
| Manpower counts | Yes | Yes |
| Add or edit tracked materials (if decided, O-4) | No | Yes |
| Publish a model revision, map cameras, gates and readers to levels and zones | No | Yes (admin screens, section 12) |

- Project scope still applies: a user sees only the projects given to them. Out of scope is 404.
- The web shows or hides by the permissions the API returns in `GET /me`, as today. It never checks a role name.
- Viewers never see a disabled admin button. The button is simply not there.

---

## 11. Diagrams

### 11.1 User flow: from the UAE map to one camera

```mermaid
flowchart TD
    A["Sign in with Microsoft"] --> B["UAE map: pins by state, ring blinks where data is arriving"]
    B --> C{"Click a pin or a list row"}
    C --> D["Panel opens under the map: one box per connected module"]
    D --> E{"What next?"}
    E -->|"Another pin"| D
    E -->|"Close"| B
    E -->|"Open project"| F["Project page: stage on top, Overview tab"]
    E -->|"Click a box"| G["Project page, opened on that box's tab"]
    F --> H{"Pick a tab or a pin on the stage"}
    G --> H
    H -->|"Site layout"| I["3D model or floor plan, pick a level"]
    I --> J["Click a camera pin on the level"]
    J --> K["CCTV tab: that camera's tile, snapshot with time"]
    K --> L["Press Play: live video, viewing is logged"]
    H -->|"Equipment"| M["Table, asset panel, device card"]
    H -->|"Energy"| N["Ribbon, table, trends"]
    H -->|"Manpower"| O["Counts and daily chart"]
    H -->|"Trips"| P["Day, week or month report"]
    H -->|"Materials"| Q["Tracked list and timeline"]
    M --> R["Show on stage: pin ringed, level switched"]
    Q --> R
```

### 11.2 Screen navigation

```mermaid
stateDiagram-v2
    [*] --> Portfolio
    Portfolio --> PortfolioSelected: select project
    PortfolioSelected --> Portfolio: close panel or Esc
    PortfolioSelected --> PortfolioSelected: select another project
    PortfolioSelected --> ProjectPage: Open project or click a box

    state ProjectPage {
        [*] --> Overview
        Overview --> SiteLayout
        Overview --> Equipment
        Overview --> Energy
        Overview --> Manpower
        Overview --> Trips
        Overview --> Materials
        Overview --> CCTV
        SiteLayout --> CCTV: camera pin
        SiteLayout --> Equipment: asset pin
        Equipment --> DeviceCard
        Energy --> DeviceCard
        DeviceCard --> Equipment
    }

    ProjectPage --> Portfolio: back to portfolio
    ProjectPage --> NotFound: project left the user's scope
    Portfolio --> Notifications
    ProjectPage --> Notifications
    Notifications --> ProjectPage: open an event's project
```

### 11.3 The stage: views, layers and levels

```mermaid
stateDiagram-v2
    [*] --> MapView
    MapView --> ModelView: pick "3D model" (only if a model is published)
    MapView --> PlanView: pick "Floor plans" (only if plans exist)
    ModelView --> MapView
    ModelView --> PlanView
    PlanView --> MapView
    PlanView --> ModelView

    state MapView {
        [*] --> TwoD
        TwoD --> Satellite
        Satellite --> ThreeD
        ThreeD --> TwoD
    }
    state ModelView {
        [*] --> AllLevels
        AllLevels --> OneLevel: pick a level
        OneLevel --> AllLevels: pick "All levels"
        OneLevel --> OneLevel: pick another level
    }
    state PlanView {
        [*] --> LowestLevelWithPlan
        LowestLevelWithPlan --> OtherLevel: pick a level
    }

    ModelView --> PlanView: model can't be drawn on this device
```

### 11.4 Which data feeds which box

```mermaid
flowchart LR
    subgraph Sources["Sources (read by the Nexus worker only)"]
        S1["DATOMS"]
        S2["Trip source (SkadAI)"]
        S3["Camera source (Hikvision)"]
        S4["Biometric attendance"]
        S5["Materials: tracker, feed or admin entry"]
        S6["Autodesk model, published by an admin"]
    end

    subgraph Nexus["Nexus database and API"]
        D1["Projects, state, live data flag"]
        D2["Assets, status, values, events"]
        D3["Trip records and period counts"]
        D4["Cameras, snapshots, stream on request"]
        D5["Headcount figures and groups"]
        D6["Tracked materials and timeline"]
        D7["Buildings, levels, zones, plans, model"]
        D8["Modules per project, source freshness"]
    end

    subgraph Screens["Boxes and tabs"]
        B1["UAE map pins and blink"]
        B2["Panel under the map"]
        B3["Stage: map, 3D model, floor plans"]
        B4["Equipment tab"]
        B5["Energy tab"]
        B6["Trips tab"]
        B7["CCTV tab"]
        B8["Manpower tab"]
        B9["Materials tab"]
        B10["Site layout tab"]
        B11["Overview tab and Sources box"]
    end

    S1 --> D2
    S1 --> D1
    S2 --> D3
    S3 --> D4
    S4 --> D5
    S5 --> D6
    S6 --> D7
    S1 --> D8
    S2 --> D8
    S3 --> D8
    S4 --> D8
    S5 --> D8

    D1 --> B1
    D8 --> B1
    D8 --> B2
    D8 --> B11
    D2 --> B2
    D3 --> B2
    D4 --> B2
    D5 --> B2
    D6 --> B2
    D7 --> B2
    D2 --> B4
    D2 --> B5
    D3 --> B6
    D4 --> B7
    D5 --> B8
    D6 --> B9
    D7 --> B10
    D7 --> B3
    D2 --> B3
    D4 --> B3
    D3 --> B3
    D6 --> B3
```

### 11.5 When does a pin blink?

```mermaid
flowchart TD
    A["API builds the project list item"] --> B{"Any source connected to the project?"}
    B -->|"No"| C["live data flag = false, no newest data time"]
    B -->|"Yes"| D{"Newest data from any source inside the freshness window? (ADR 0013 rule, a setting)"}
    D -->|"No"| E["flag = false, newest data time sent"]
    D -->|"Yes"| F["flag = true, newest data time and reporting sources sent"]
    C --> G["Web: steady pin in the state colour"]
    E --> H["Web: steady pin, list shows 'Last data hh:mm'"]
    F --> I{"Device asks for reduced motion, or 3D mode?"}
    I -->|"Yes"| J["Web: steady double ring and 'Live' text tag"]
    I -->|"No"| K["Web: pulsing Aqua ring and 'Live' text tag"]
```

### 11.6 One camera tile

```mermaid
stateDiagram-v2
    [*] --> Snapshot: camera listed, picture available
    [*] --> NoPicture: camera listed, no picture yet
    [*] --> Offline: source reports offline
    Snapshot --> Starting: press Play
    NoPicture --> Starting: press Play
    Starting --> Live: frames arrive
    Starting --> StartFailed: no frames
    StartFailed --> Starting: Try again
    Live --> Snapshot: press Stop
    Live --> Paused: idle limit reached or tab hidden
    Live --> Dropped: stream lost
    Live --> Snapshot: stopped to make room for another camera
    Paused --> Starting: Play again
    Dropped --> Starting: Play again
    Snapshot --> Offline: source reports offline at a refresh
    Offline --> Snapshot: source reports online at a refresh
```

---

## 12. Data we do not have yet

Nothing in this list exists in Nexus today. Each line is needed by a screen above.

| # | Need | Needed by | Notes |
|---|---|---|---|
| G-1 | **Live data flag, newest data time and reporting sources** on each project list item | Blink, panel header | Built from data Nexus already stores for DATOMS; extended as sources are added. |
| G-2 | **Modules per project** with source name and freshness per source | Panel boxes, tab list, Sources box | Decides what is drawn. Without it the web would have to hard-code the tabs. |
| G-3 | **One project overview answer** with a small summary per module | Panel, Overview tab | So the panel is one request. |
| G-4 | **The Autodesk model in a form a web viewer can open**, plus revision facts | 3D model view | The team must learn from David and Marwan what exists: Revit, Navisworks, IFC export, or a model already in Autodesk Construction Cloud. The viewer choice follows (architect, ADR). |
| G-5 | **Buildings and levels** with names, order and elevations | Levels list | The tables exist and are empty. They must be filled from the model, not typed by guesswork. |
| G-6 | **A floor plan drawing per level** | Floor plans view | Either 2D sheets exported from the model or plan images. If neither exists, the Floor plans view can be a flat top view of the isolated level in the model viewer. |
| G-7 | **Zones** with name, type and outline, and who defines them | Zoning | The model's rooms or spaces, a site logistics drawing, or a GIS layer. Somebody at Innovo must own the zone list. Nexus does not invent zones. |
| G-8 | **Where the model sits on the earth** (georeference) | Footprints on the Map view, pins shared between map and model | Without it the model and the map stay two separate views. Still usable. |
| G-9 | **Level, zone and position for each asset, camera, gate and reader** | Pins on levels, "show on stage", "On this level" list | DATOMS gives latitude and longitude only, and not for every asset. Levels and zones will need an admin mapping screen. That screen is a new admin write feature. |
| G-10 | **SkadAI access and its data shape** | Trips tab | Unknown today: is there an API, what is one trip record, does it send daily, weekly and monthly totals, classes, plates, snapshots, its own events, and which gates of Ghaf Woods are covered. |
| G-11 | **Hikvision access** | CCTV tab | Unknown today: the platform in use (a central Hikvision server or separate recorders), how video can reach a browser through Nexus, whether snapshots are available, the camera list and status, any limit on viewers, and the network path from the site to Azure. |
| G-12 | **Biometric system access and its data shape** | Manpower tab | Unknown today: the vendor, API or export, which fields exist (company, trade, direct or subcontractor, gate), whether it gives "on site now", and how often it updates. |
| G-13 | **A source for tracked materials** | Materials tab | No system is named. The email only asks the site store for candidate long-lead items. Options: entry by an admin in Nexus, a spreadsheet import, a procurement system feed, or GPS trackers. Each gives different columns. |
| G-14 | **Material status labels and who sets them** | Materials status | Must be reported or entered. Never calculated by Nexus. |
| G-15 | **Coordinates and state for the other "active Innovo Build projects"** | The map showing more than Ghaf Woods | They can be created by an admin today (R-63). Only projects with a connected source will blink. |
| G-16 | **Privacy position** on live video, number plates and attendance data | CCTV, Trips, Manpower | Who may see what, and whether viewing must be logged. The design assumes counts only for people and logging for video. |
| G-17 | **360 photos, drone models, site photo gallery** | Not designed here | WhiteHelmet's strongest feature. No source at Innovo yet. Left out on purpose. |

---

## 13. Suggested build order for the demo

Frontend work can start on items 1 and 2 at once, because they need only data Nexus already has plus two small API additions (G-1, G-2).

| Order | Frontend piece | Depends on |
|---|---|---|
| 1 | Blink ring, legend row, "Live" tag | G-1 |
| 2 | Panel under the map, with the Equipment, Energy and Recent events boxes | G-2, existing summaries |
| 3 | Project page frame: stage on top, tab row, Overview tab, Equipment and Energy moved into tabs | G-2 |
| 4 | Stage wrapper for a model viewer, Levels list, Layers box, Site layout tab | G-4, G-5; the viewer ADR |
| 5 | Floor plans view and zones | G-6, G-7 |
| 6 | CCTV tab (snapshot tiles first, then Play) | G-11 |
| 7 | Trips tab | G-10 |
| 8 | Manpower tab | G-12 |
| 9 | Materials tab (read first; the admin form only if O-4 says so) | G-13 |
| 10 | Pins by level, "show on stage" across tabs, the admin mapping screen | G-9 |

Each piece is useful alone. If a source is not connected by the demo, its tab is simply absent, and nothing on screen is fake.

---

## 14. Open questions

Marked **orchestrator** for app decisions and **Ahmed** for access, people, hosting and cost only.

| # | For | Question | Recommendation |
|---|---|---|---|
| O-1 | orchestrator | What does a blink mean? (a) Nexus is receiving data from the site now, or (b) the project state is "active". | (a). The colour already says "active". With (b) the blink adds nothing and every green pin blinks forever. With (a) it is a fact that can stop. |
| O-2 | orchestrator | Does the project page move from "map left, boxes right" to "stage on top, tabs under"? This changes a built phase 1 layout. | Yes. The model and floor plans need the width, and it is what Ahmed asked for. Keep the phase 1 components; only the frame changes. |
| O-3 | orchestrator | Which model viewer sits behind the stage wrapper: ArcGIS scene layers in the existing 3D view, the Autodesk viewer, or an in-browser IFC viewer? | An architect decision with an ADR (`docs/13` already lists the first two). This brief works with any of them. The design needs: a level list, isolate one level, pick an element and read its properties, pins at positions, zone tints. |
| O-4 | orchestrator | Are tracked materials entered in Nexus by admins? That would be the first write feature in a read-only product. | Decide after G-13 is known. If entry is chosen, keep it to admins, keep every change in a timeline and in the audit log, and never compute the status. |
| O-5 | orchestrator | May Nexus count reported rows (trips per day, workers per company) and show the count labelled "counted by Nexus from \<source>"? | Yes. It matches the equipment counts of phase 1 and the "observed by Nexus" label. No ratios, averages or scores. |
| O-6 | orchestrator | With only two roles, may every viewer of a project watch live CCTV and see number plates? Are worker names ever shown? | Viewers may watch video and it is logged. Plates are shown only if the source reports them and can be hidden by one setting. Worker names are not shown at all in this phase. |
| O-7 | orchestrator | Stream limits: how many videos at once, and the idle time before a stream pauses. | 4 on desktop, 1 on a phone, pause after 5 minutes. Make them settings. |
| O-8 | orchestrator | Do events from the new sources (a SkadAI event, a camera going offline) appear in Notifications with DATOMS events? | Yes, later, as reported and with the source named. Not needed for the demo. |
| O-9 | orchestrator | Is the admin screen that maps cameras, gates, readers and assets to levels and zones in scope for January? | Needed for "pins on floor plans". Without it only the Map view has pins. A small first version is enough: pick a level and click the plan to place a pin. |
| O-10 | orchestrator | Should the panel under the map replace the docked project card everywhere, or only on desktop and tablet? | Replace it everywhere. On a phone it is the same bottom sheet with more inside. |
| O-11 | Ahmed | Who gives access to SkadAI, and is there an API or only reports? A sample of one day of Ghaf Woods trips is enough to finish the Trips design. | — |
| O-12 | Ahmed | Hikvision: which platform is on site, who gives access, and can the site network reach Nexus in Azure? This decides whether live video is possible by January or only snapshots. | — |
| O-13 | Ahmed | Biometric system: which vendor, who gives access, and can it send data by API or only by export? | — |
| O-14 | Ahmed | The model: what can David and Marwan hand over (file types, where it is stored, how often it changes), and who at Innovo owns the zone list and the level names? | — |
| O-15 | Ahmed | Materials: who at the site store will own the list of long-lead items, and do they expect to type it into Nexus or to send a sheet? | — |
| O-16 | Ahmed | Which other active Innovo Build projects should be on the map for the demo, and who supplies their coordinates? | — |
| O-17 | Ahmed | Is there an Innovo privacy or legal owner who must approve showing live video and attendance figures in Nexus? | — |
