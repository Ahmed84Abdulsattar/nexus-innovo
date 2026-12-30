# Phase 2 · 06 · Fast loading of 3D models and floor plans

- **Status:** proposal, 2026-12-23. Revised the same day after the independent review and the orchestrator's decisions (section 10.2). ADR 0023 and ADR 0025 were accepted on 2026-12-23 (orchestrator); section 4a was added then. Nothing here is built.
- **Amended:** ADR 0026 (accepted 2026-12-24, "automation first") wins over this file: nobody uploads, draws, types or links project data in phase 2. Route B (an uploaded GLB file), stored drawings and the publish steps are not built; route D (the Autodesk viewer) is the only live route, and route A1 needs its own decision. See `docs/adr/0026-automation-first-no-manual-data-entry.md` and section 0 of `docs/sprints/P2.md`.
- **Why:** Ahmed, 2026-12-23: "we want also to make sure that the models will work and read fast and we will not find it slow in loading".
- **Scope:** every Innovo project. Route A1 (ArcGIS building scene layer), route B (an uploaded GLB file), the floor plans, and route D (the Autodesk viewer, section 4a), which is the default since ADR 0025.
- **Author:** architect.
- **Goes with:** `05-architecture.md` sections 7.2, 9.5, 9.6, 11.5, 12.4 and 14 (V-13), ADR 0018, ADR 0023, ADR 0025 and `08-autodesk-viewer-drawings-captures.md`, the tasks P2-36a, P2-36b and P2-36c in `docs/sprints/P2.md`, questions Q400 to Q411 in `docs/open-questions.md`.
- **Who reads what:** Ahmed: sections 1, 2 and 9. Backend and worker builders: sections 3 to 8. The named person who publishes models: section 4. Frontend engineers: sections 4.4, 5.6, 6.6, 7.5 and 8.5. These are guidance for the frontend team. No agent writes `apps/web` code in this plan.
- **Rule:** if this file disagrees with `05-architecture.md`, the architecture file wins, except for the points that ADR 0023 changes (section 10).

Contents

1. The short version
2. Budgets
3. Where the time goes
4. Route A1: the building scene layer (4a: route D, the Autodesk viewer)
5. Route B: the GLB file, checked now and repacked later
6. Delivery
7. Floor plans
8. Measurement
9. Risks and open questions
10. What changes in other documents
11. Sources

---

## 1. The short version

- **We set numbers.** Section 2 has a budget for each thing a user waits for, at the 75th and the 95th percentile, in the office and on a common site 4G profile. The headline: a model is visible within 3 seconds in the office and 6 seconds on site, and a floor plan within 1 second and 2.5 seconds.
- **We make the numbers reachable by limiting what is sent.** The first picture of anything must need at most 3 MB. That one rule drives most of the design.
- **Route D is the default (ADR 0025, section 4a).** Models, and drawings that are in Forma, are streamed from Autodesk in the Autodesk viewer. Nexus sends no model bytes. The budgets of section 2 apply, and they are measured in P2-41a and P2-41b. Route A1 is optional per project, after the demo. Route B is the fallback for when Autodesk cannot be reached.
- **Route A1.** Esri streams the model in small pieces, so speed depends on how the layer is published and on what the web app asks for. Section 4 is a publishing checklist and a list of rules for the viewer. Several facts about ArcGIS Online are not verified yet. Each one is marked "to verify" with the way to verify it.
- **Route B, before the demo.** The worker checks an uploaded GLB file against size limits before any library opens it, and refuses a file that is too heavy. The file is served as it was uploaded, so the limit is 15 MB.
- **Route B, when asked (P2-36b, no date).** The worker also repacks the file: Draco mesh compression, smaller textures, an optional light preview, a size report. Uploads of up to 200 MB are then possible.
- **Delivery.** V-13 is resolved. The GLB address is stable and has the version in it. The ticket travels only in a header. The browser keeps the file and **asks the server before every use**: the server checks the ticket and answers "not changed" with no body. So the bytes travel once, and access is checked every time.
- **Floor plans that are not in Forma, when asked (P2-32 and P2-36c).** The worker draws each drawing page once into small WebP tiles. The browser loads a dozen tiles, not a 30 MB PDF. The original PDF is kept. Until the tiles exist, a drawing is opened as the original PDF, and the floor plan budgets do not apply yet.
- **We measure.** P2-36a adds a repeatable test with made-up files, a small check in CI and a full run on demand. Before the 12 January freeze it gates bytes, requests and the "not changed" answers. The headline times are first measured when the frontend's viewer exists.
- **A CDN is not recommended now.** The users and the hosting are both in the UAE, and Azure Front Door does not cache private content. This is a hosting cost question for Ahmed (Q406).

---

## 2. Budgets

### 2.1 The profiles

Every budget is given for two profiles. A third is reported and not gated. The test (section 8) sets them exactly, so a run can be repeated.

| Profile       | Network                                           | Device                                                                                                                                        | Stands for                                                                | Gated                           |
| ------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------- |
| **Office**    | 50 Mbit/s down, 10 Mbit/s up, 20 ms round trip    | A business laptop with built-in graphics and 16 GB of memory. No slow-down.                                                                   | Office broadband, and the demo laptop                                     | Yes                             |
| **Site 4G**   | 9 Mbit/s down, 1.5 Mbit/s up, 170 ms round trip   | A mid-range tablet: 3 to 4 GB of memory, a 2021 or newer mid-range chip. In the test: the reference laptop with the processor slowed 4 times. | A tablet on ordinary site 4G. This is the common case, not the worst one. | Yes                             |
| **Weak site** | 1.6 Mbit/s down, 750 kbit/s up, 300 ms round trip | The same                                                                                                                                      | A cabin, a basement or a tower core with a weak signal                    | No. Reported in every full run. |

- Mobile networks in the UAE are often faster than the site 4G profile. We do not design for the best case.
- On the weak profile a 3 MB first picture alone takes about 15 seconds. No design of ours can make that fast. The report shows the numbers so nobody is surprised.
- "Slowed 4 times" stands in for a tablet's processor only. It does not stand in for a tablet's graphics chip, memory or heat (section 8.1). The rows that depend on those are marked "real tablet only".

### 2.2 What the words mean

| Word              | Meaning                                                                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Start**         | The user picks "3D model", picks a level, or opens a drawing. The project page is already open and the user is signed in.                                                                                                                                                    |
| **First visible** | The first frame in which the model can be seen: the Overview of a scene layer, or the preview or the shell of a GLB version.                                                                                                                                                 |
| **Full detail**   | Everything for the view the user asked for is drawn and nothing is still loading: the default view, or the chosen level.                                                                                                                                                     |
| **Cold**          | The app's own code, the 3D part included, is already in the browser's cache. Nothing of this model or drawing is.                                                                                                                                                            |
| **Warm**          | The bytes of this version are in the browser's cache. Each file still costs one short question to our server ("not changed", no body), because access is checked at every use (section 6.1). For route A1: within the life of the same ArcGIS token, until TV-4 is answered. |
| **First 3D use**  | The very first time this browser opens any 3D view. The 3D part of the app and the SDK files it needs are downloaded once. Budgeted on its own (section 2.3).                                                                                                                |
| **75th, 95th**    | Of 100 loads, 75 are at least this good, and 95 are at least this good.                                                                                                                                                                                                      |

### 2.3 Time budgets

Each cell is "75th percentile / 95th percentile".

| What the user waits for                                          | Office, cold | Office, warm  | Site 4G, cold | Site 4G, warm |
| ---------------------------------------------------------------- | ------------ | ------------- | ------------- | ------------- |
| **Model: first visible**                                         | 3 s / 5 s    | 1.5 s / 2.5 s | 6 s / 10 s    | 3 s / 5 s     |
| **Model: full detail of the default view**                       | 8 s / 12 s   | 4 s / 6 s     | 20 s / 30 s   | 8 s / 12 s    |
| **Model: another level picked, to full detail**                  | 2 s / 4 s    | 1 s / 2 s     | 5 s / 8 s     | 2 s / 4 s     |
| **Floor plan: the whole sheet readable on screen** (from P2-36c) | 1 s / 2 s    | 0.5 s / 1 s   | 2.5 s / 4 s   | 1 s / 2 s     |
| **Floor plan: one zoom or pan step, sharp again** (from P2-36c)  | 0.5 s / 1 s  | 0.3 s / 0.5 s | 1.5 s / 3 s   | 0.5 s / 1 s   |

Why these numbers:

- **3 seconds in the office** is stricter than test T3 of `02`, which asked for a first view under 5 seconds on office Wi-Fi. T3's 5 seconds is our 95th percentile.
- **6 seconds on site** is what the byte budget allows. At 9 Mbit/s about 1.1 MB arrives each second. One second goes to the access call and the first answers. That leaves about 4 seconds of download before a slow device needs its last second to draw, so the first picture may cost at most **3 MB**.
- **20 seconds for full detail on site** allows about 15 MB after the first picture, plus unpacking. That is where the 15 MB limit of a served file comes from.
- **5 seconds for another level on site** allows about 3.5 seconds of download, which is about 4 MB. So **a level file is capped at 4 MB**. We chose the cap over "the preview counts as the level": the row promises full detail, and a preview is not that. Counting it would hide the real wait.
- **Warm is not zero.** A warm load still asks the server once per file. On site 4G that is one round trip of about 170 ms, and several files share it over HTTP/2.
- **A floor plan in 1 second** is possible because the first view is about a dozen small tiles (section 7), not the file. The two floor plan rows apply only once P2-36c is built. Before that a drawing is the original PDF, and no budget is promised for it.
- The same budgets apply to route D (section 4a). They are stated for the user, not for a technology. For route D the two floor plan rows do not wait for P2-36c: the plan is a sheet or a view in the same viewer.

**First 3D use, budgeted apart.** The first time a browser opens a 3D view, the lazy 3D part of the app and the SDK files it needs come down once. That wait is the frontend build's, not the model's, so it is not hidden inside "cold".

| Measure                                                                     | Budget                                          | Status                                                                                                      |
| --------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Bytes for the 3D part of the app and the SDK files needed for a first frame | 5 MB transferred                                | A target. The real number is not known until the frontend's build exists. Measured and reported in stage 2. |
| Time it adds to "first visible", once per browser                           | 3 s office, 6 s site 4G, at the 75th percentile | The same                                                                                                    |

**What is gated when.**

| When                                        | Gated                                                                                                   | Reported only                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Before the freeze (stage 1, no viewer)      | Bytes and requests for a first view, the headers, and that a repeat use gets "not changed" with no body | Transfer times under each profile                              |
| When the frontend's viewer exists (stage 2) | The 75th percentile of every row above                                                                  | The 95th percentile, the weak site profile, first 3D use       |
| In production                               | Nothing is gated                                                                                        | Both percentiles per week, from the timing marks (section 8.5) |

### 2.4 Frame rate and memory

| Measure                                                                     | Office laptop                   | Site tablet                                            |
| --------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------ |
| **Frame rate while orbiting** (the average over a 10 second scripted orbit) | 50 fps or more / 30 fps or more | 30 fps or more / 20 fps or more. **Real tablet only.** |
| **Longest single frame during the orbit**                                   | 100 ms / 250 ms                 | 200 ms / 500 ms. **Real tablet only.**                 |
| **Memory the SceneView reports as used** (`performanceInfo.usedMemory`)     | not a limit                     | 500 MB or less / 700 MB or less. **Real tablet only.** |
| **Quality the SceneView reports** (`performanceInfo.quality`, 1 is full)    | 1 / 1                           | 1 / 0.8 or more. **Real tablet only.**                 |
| **Reloaded tabs or lost graphics contexts in a 5 minute session**           | none                            | none. **Real tablet only.**                            |

- Each cell is again "75th / 95th percentile". For a frame rate, the 95th percentile is the slow end: 95 of 100 sessions reach at least that rate.
- **"Real tablet only"** means the row is measured on a real tablet (Q409) and from production telemetry. A slowed laptop has a laptop's graphics chip and a laptop's memory, so it cannot fail these rows honestly. Until a tablet has been measured they are targets, not results.
- The SDK holds its own memory limit and lowers the detail when it is reached. `quality` below 1 says that happened (S6). So the memory budget is read together with `quality`.
- `performanceInfo` is marked experimental by Esri and is meant for debugging (S6). We read it in tests and as a telemetry number. Nothing in the app depends on it.
- The 500 MB figure is our working number for a tablet with 3 to 4 GB of memory. It is not from Esri. **To verify (Q409):** it is not established that `usedMemory` counts meshes loaded from a glTF file. If it does not, this row says nothing about route B, and the tablet test reads the browser's own memory figure. `02` (risk R4) notes that the SDK asks for 4 GB on mobile.

### 2.5 Size limits for each route

These are the limits that make the time budgets reachable. "Refuse" means the version or the plan fails its check with a fixed code and is never shown. "Warn" means the admin sees a warning in the check report and may still publish.

**Route A1, building scene layer.** Esri builds and hosts the layer, so Nexus can check only what the layer description and the item say.

| What                                            | Warn                           | Refuse                                         |
| ----------------------------------------------- | ------------------------------ | ---------------------------------------------- |
| The layer has no Overview                       | Yes: "first view will be slow" | No                                             |
| The item's size, as ArcGIS reports it (TV-7)    | Over 2 GB                      | No                                             |
| Sublayers in the layer                          | Over 150                       | No                                             |
| Bytes before first visible, measured in test T3 | Over 3 MB                      | No. A finding for the publisher (section 4.1). |

**Route B, an uploaded GLB file.** The settings are deploy-only, like the other `bim.*` settings. The column "From" says which task starts to enforce the line.

| What                                                 | Setting                          | Warn         | Refuse              | From   |
| ---------------------------------------------------- | -------------------------------- | ------------ | ------------------- | ------ |
| Served file: the shell, or a whole model in one file | `bim.glb_max_served_bytes`       | Over 8 MB    | Over 15 MB          | P2-08  |
| Served file: one level                               | `bim.glb_max_level_served_bytes` | Over 2 MB    | Over 4 MB           | P2-08  |
| The JSON part of the file                            | `bim.glb_max_json_bytes`         | —            | Over 32 MB          | P2-08  |
| Triangles in one file                                | `bim.glb_max_triangles`          | Over 500,000 | Over 1,500,000      | P2-08  |
| Nodes in one file                                    | `bim.glb_max_nodes`              | —            | Over 50,000         | P2-08  |
| Textures in one file                                 | `bim.glb_max_textures`           | —            | Over 64             | P2-08  |
| One texture, longest side, as uploaded               | `bim.glb_max_texture_px_in`      | —            | Over 8,192 px       | P2-08  |
| All textures of one file together, as uploaded       | `bim.glb_max_input_megapixels`   | —            | Over 256 megapixels | P2-08  |
| All textures of one file together, as served         | `bim.glb_max_texture_megapixels` | —            | Over 16 megapixels  | P2-08  |
| Uploaded file                                        | `bim.max_file_bytes`             | —            | Over 200 MB         | P2-36b |
| One texture, longest side, as served                 | `bim.glb_texture_px`             | —            | Resized to 2,048    | P2-36b |
| Preview file                                         | `bim.glb_preview_max_bytes`      | —            | Never over 2 MB     | P2-36b |
| Draw calls (primitives) in one file, after joining   | `bim.glb_warn_primitives`        | Over 1,000   | No                  | P2-36b |

- **Until P2-36b lands, a file is served as it was uploaded.** So the served limits are checked on the upload itself: 15 MB for a shell, 4 MB for a level, 16 megapixels of texture. An admin who has a heavier file compresses it first (the SDK reads Draco files, section 5.2) or waits for P2-36b.
- **From P2-36b**, an upload may be up to 200 MB (`bim.max_file_bytes` goes down from 500 MB), and the served limits are checked after repacking.
- Route B is for small site objects (ADR 0018). A file that needs more than this is a building, and a building goes through route A1.
- `bim.max_version_bytes` (2 GiB) and `bim.max_files_per_version` (200) do not change. The viewer never loads a whole version at once: it loads the shell, then one level at a time.
- The numbers are starting values. The full run measures them and may change a setting. It does not change the budgets of section 2.3.

**Floor plans.** The first line applies from P2-32. The rest apply from P2-36c.

| What                                       | Setting                         | Limit                                                                                                                 |
| ------------------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The PDF file                               | `bim.max_plan_bytes` (existing) | 50 MB. Over it: refused, `too_large`.                                                                                 |
| Bytes for the first view                   | —                               | 500 KB, in at most 14 requests. A browser may add one preflight per address (section 6.2), so at most 27 on the wire. |
| One tile                                   | `bim.plan_tile_px`              | 512 × 512 px, WebP                                                                                                    |
| The sharpest level of a page, longest side | `bim.plan_max_px`               | 16,384 px                                                                                                             |
| Drawing resolution of the sharpest level   | `bim.plan_render_dpi`           | 200 dots per inch of paper                                                                                            |
| Time to draw one page in the worker        | `bim.plan_render_timeout_s`     | 300 s. Over it: refused, `render_failed`.                                                                             |
| Memory of the drawing process              | `bim.plan_render_max_rss_mb`    | 1,536 MB. Over it: killed, then `render_failed`.                                                                      |

**Route D, later.** No limits are set now. Its ADR must show how it meets section 2.3 before it is built.

---

## 3. Where the time goes

A load has five parts. Each part has one owner and one lever.

| Part                             | Route A1                                            | Route B                                                 | Floor plan                                                     |
| -------------------------------- | --------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| 1. Our API says "you may"        | `POST …/access`: one cached ArcGIS token (ADR 0018) | `POST …/access`: one HMAC, no database call for content | The Entra token and one scope query, remembered for 30 seconds |
| 2. The 3D part of the app starts | The frontend loads the SceneView only when asked    | The same                                                | Not needed                                                     |
| 3. Bytes travel                  | From ArcGIS Online, in small nodes. Esri's servers. | From our API, which reads private Blob storage          | From our API, small tiles                                      |
| 4. The device unpacks            | Draco and textures, done by the SDK                 | Draco and textures, done by the SDK                     | The browser's own image decoder                                |
| 5. The device draws              | The SDK, with levels of detail                      | The SDK, with no levels of detail                       | A tile viewer                                                  |

- For route A1 we control parts 1 and 2, and we influence 3 to 5 through the publishing settings and through what the viewer switches on.
- For route B and the plans we control all five. Section 5 makes parts 3 and 4 small. Section 6 makes the bytes of part 3 travel once.
- A model loaded directly as glTF has no levels of detail: Esri says "the geometry is loaded and rendered at maximum detail" and that this can slow navigation when many models are drawn (S3). That is why route B has hard limits and route A1 has only warnings.

---

## 4. Route A1: the building scene layer

A building scene layer is delivered as I3S. The layer is a set of sublayers. Each sublayer has pages of nodes, and each node has its own geometry, attribute and texture resources at its own address (S9). The viewer asks only for the nodes it needs for the current view. Nothing downloads the whole model.

### 4.1 Publishing settings that matter (for the named person, in ArcGIS Pro)

These go into `docs/runbooks/bim-conversion.md` with P2-21.

| #   | Setting or step                                                                                                                                                                                                                                                                                      | Why                                                                                                                                                                                                                                                   | Source     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| A   | **Publish a building scene layer, not a 3D object scene layer.** Use "Create Building Scene Layer Content" on the building layer.                                                                                                                                                                    | A building scene layer keeps the model as disciplines and categories, each a sublayer that loads on its own. A single 3D object layer has no such parts, so nothing can be left out.                                                                  | S4, S5, S8 |
| B   | **Make sure the model has an Overview.** The Overview is built from the model's exterior shell elements, and if the source has none, no Overview is made. **To verify with the first real layer (Q407):** this was read through search-result summaries of Esri's help (S8), not on the page itself. | The Overview is the fast first picture: "a faster preview of the whole building without loading all interior features". Without it, the first view must load full categories.                                                                         | S5, S8     |
| C   | **Texture Optimization: `ALL`.** The choices are `ALL` (JPEG, DXT and KTX2, for desktop, web and mobile), `DESKTOP` (the default: JPEG and DXT), `MOBILE` (JPEG and KTX2) and `NONE` (JPEG only).                                                                                                    | `ALL` is the only choice that Esri describes as made for desktop, web and mobile together. It takes longer to build: "Optimizations that include KTX2 may take significant time to process". Which texture the browser SDK picks on a tablet is TV-1. | S4, S7     |
| D   | **Output coordinate system: WGS 84 with a supported vertical system** for a global scene, as the tool's page says. Use the same choice for every model of a project.                                                                                                                                 | A layer in another system does not fit the scene and may not draw. One choice per project keeps models aligned.                                                                                                                                       | S4         |
| E   | **Leave out what nobody will look at.** Remove categories with nothing useful in them before publishing (for example detail lines and temporary objects). Empty category layers are removed by the tool.                                                                                             | Every sublayer has its own description, node pages and statistics. Fewer sublayers means fewer requests at the start.                                                                                                                                 | S4         |
| F   | **Keep the building layer's filters.** Filters of the building layer are written into the package.                                                                                                                                                                                                   | The viewer can use the same filters, for example phases.                                                                                                                                                                                              | S4         |
| G   | **Do not ask for a level-of-detail setting.** The tool has none: its parameters are the input, the output, the coordinate system, the transformation, the texture choice and a cloud connection.                                                                                                     | The node tree is built by the tool. We cannot tune it. How coarse the first nodes are is TV-5.                                                                                                                                                        | S4         |
| H   | **One layer per building.** Do not split a building into several layers by level.                                                                                                                                                                                                                    | Esri's advice is to keep the number of layers in a scene small ("a dozen or fewer") and not to split one layer into several. Levels are a filter on the layer (section 4.4), not sublayers.                                                           | S10        |
| I   | **Publish, then measure.** After each publish, open the layer in the test page of T3 and read the bytes and the time to first visible. Write them into the version's note.                                                                                                                           | A model that got heavier is seen at publish time, not by a user on site.                                                                                                                                                                              | Section 8  |

A building scene layer has **no sublayer per level**. Its structure is the Overview, then the Full Model with disciplines (architectural, structural, mechanical and so on), and categories inside each discipline (S5, S8). So "only the visible part streams" works by discipline and category. A level is shown with a filter on the level field (the SDK's own example filters on `BldgLevel`, S5). Whether a level filter also reduces what is downloaded is TV-3.

### 4.2 ArcGIS Online: what we can and cannot control

| We can                                                                     | We cannot                                                                                     |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Choose the publishing settings of section 4.1                              | Change the node tree, the node sizes or the levels of detail                                  |
| Choose which sublayers the viewer switches on, and when                    | Change the cache headers, the compression or the HTTP version of Esri's servers               |
| Choose the ArcGIS Online region once, when the organisation is made (Q365) | Move a layer closer to the UAE than the regions Esri offers. The in-country move is route A2. |
| Keep one token per credential, so viewers share it (ADR 0018)              | Put our own CDN or cache in front of a private layer without breaking the token               |
| Measure every load and warn at publish time                                | Promise a number for Esri's servers. We can only report what we measured.                     |

### 4.3 To verify

Nothing below is proved. Each line says how to prove it. All are done in P2-21 (tests T3 and T5 of `02`) with the first real layer, and written into Q407.

| #    | Not verified                                                                                                                                                                                             | How to verify                                                                                                             | If the answer is bad                                                                                                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| TV-1 | Which texture format the browser SDK asks for on a laptop and on a tablet, from a layer published with `ALL`                                                                                             | Open the layer with the browser's network panel on both devices. Read the texture requests and `usedMemory`.              | Publish with the choice the tablet really uses. Most Revit models carry colours, not pictures, so the effect may be small.       |
| TV-2 | That a sublayer that is switched off downloads nothing                                                                                                                                                   | Open with only the Overview on. Count requests and bytes. Switch one discipline on and count again.                       | Rule W-3 still helps drawing time. The first-view budget is then checked harder at publish.                                      |
| TV-3 | That a level filter reduces what is downloaded, not only what is drawn                                                                                                                                   | Same camera, filter on and off. Compare bytes.                                                                            | "Another level, to full detail" is measured without it. Models that miss the budget get fewer categories switched on by default. |
| TV-4 | How the token travels on node requests (in the address or in a header), which cache headers ArcGIS Online sends for a private layer, and whether the browser reuses cached nodes after the token changes | Read the request and response headers. Reload after the token has been renewed and see whether nodes come from the cache. | "Warm" for route A1 then means "within one token life". The token life (ADR 0018) is weighed against it in Q407.                 |
| TV-5 | That a category sublayer has coarse nodes that arrive first                                                                                                                                              | Read the node pages of the published layer. Watch the picture refine while zooming in.                                    | The Overview carries the first view alone. Rule W-2 becomes a hard rule.                                                         |
| TV-6 | The round-trip time from the UAE to the organisation's region, from the office and from a phone network                                                                                                  | Time the layer description request 20 times from each network.                                                            | Section 2.3 for route A1 on site is at risk. Route A2 (in-country) is the answer if a contract needs it.                         |
| TV-7 | That the item's size and the list of sublayers can be read by the check job with the project's credential                                                                                                | Read the item and the layer description of the real layer in P2-21.                                                       | The warnings of section 2.5 that need them are dropped. The publisher's own measurement (step I) stays.                          |

### 4.4 What the web app must do (guidance for the frontend team)

| #   | Rule                                                                                                                                                                                                                                                                                 | Why                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| W-1 | **Load the 3D part only when the user picks it.** The SceneView, the model wrapper and their code are a lazy part of the app. Opening a project page never loads them.                                                                                                               | `01` section 6: heavy views load on the project page only, when asked. The 2D map stays fast. |
| W-2 | **Overview first.** Add the layer with the Overview on and the Full Model off. Count "first visible" from here.                                                                                                                                                                      | S5: the Overview is the faster preview.                                                       |
| W-3 | **Switch on only what the user asked for.** A level, a discipline or a category switches its sublayers on. The default on a phone is the Overview only (`02` section 6).                                                                                                             | A sublayer that is off should cost nothing (TV-2).                                            |
| W-4 | **Levels are a filter.** Use the layer's own filter with the level value from the API (`level.arcgisLevelValue`). Use one filter block per mode: Esri advises against several blocks with the same mode, for speed (the `BuildingFilterBlock` page and the web scene specification). | S5.                                                                                           |
| W-5 | **Ask for no attribute fields up front.** Do not set `outFields` to all fields. Read the attributes of one element when the user picks it.                                                                                                                                           | S5: "fetching all the values might lead to slower load times".                                |
| W-6 | **Never call anything that loads all sublayers or all features at the start.** `loadAll()` loads every sublayer's description. Call it, if needed for the discipline list, only after "first visible".                                                                               | It is one request per sublayer.                                                               |
| W-7 | **One SceneView, destroyed when the user leaves.** Shadows off. The quality profile is the SDK's default for the device (`low` on iPhones, `medium` elsewhere).                                                                                                                      | S6, S10: memory is finite per layer, and shadows slow scenes with many objects.               |
| W-8 | **Show progress.** A skeleton with "Loading model…" until first visible, then the picture with a thin "loading detail" bar while the view reports it is updating. For a GLB file the bar is real (section 6.6).                                                                      | `01` section 6.                                                                               |
| W-9 | **Send the timing marks** of section 8.5.                                                                                                                                                                                                                                            | Without them production cannot be compared with the budget.                                   |

---

## 4a. Route D: the Autodesk viewer (ADR 0025)

Added on 2026-12-23, when ADR 0025 was accepted. Route D is the default for models, and for drawings that are in Forma. The design is in `08-autodesk-viewer-drawings-captures.md`.

- **Nexus sends no model bytes.** The browser streams the model and its sheets from Autodesk. Our API serves the model list, the level list and one access answer (`{ urn, region, token, expiresAt }`).
- **The budgets of section 2.3 apply as they are.** For this route the floor plan rows do not wait for P2-36c.
- **The byte limits of section 2.5 do not apply.** They are for files our API serves. Autodesk publishes no time and no size for a first picture (`08` sections 2 and 8), so we measure.
- **What we control:**
  - the access answer: within 100 ms at the 95th percentile when the token is cached, and never later than `bim.autodesk_token_timeout_ms` when it is not (the same line as route A1);
  - nothing of Autodesk's is loaded until the model panel is opened;
  - one viewer on the page, destroyed when the user leaves;
  - a token that never has less than 15 minutes left, so a long first load does not end on an expired token.
- **What we do not control:** Autodesk's servers, how far they are from the UAE (Q439), and how Forma converted the file.

**What to measure.**

| Step                         | On what                                               | What is written down                                                                                                                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P2-41a**, the spike        | A sample Revit file that is not Innovo's, in a bucket | On both profiles of section 2.1, cold and warm: "first visible", "full detail of the default view", "another level picked", and the flip to a sheet (the floor plan rows). The bytes, the requests and the metered Autodesk calls of one opening (Q433). The same on a real tablet. |
| **P2-41b**, the Forma checks | One real Innovo model, from Forma                     | The same rows, written beside the budgets.                                                                                                                                                                                                                                          |
| **Stage 2** of section 8.3   | The real web app                                      | The timing marks of section 8.5, sent for this viewer too.                                                                                                                                                                                                                          |

- A model that misses "first visible" is a finding, with the numbers, for the BIM team and for the choice of viewer version. It is not a failed build.
- **Section 6 does not cover this route.** The cache rule and the sign-out clear are for what our API serves. The Autodesk viewer keeps its own cache on the device (OPFS).
- **Section 7 (tiles) is only for drawings that are not in Forma.** P2-32 and P2-36c are built when asked, for such a project.
- **The fallback** when Autodesk cannot be reached is one small GLB file through route B, at most 15 MB (section 5). It needs TV-8 (section 9.2), run in the spike days.

---

## 5. Route B: the GLB file, checked now and repacked later

### 5.1 Two steps, two dates

| Step           | Task   | When              | What the worker does                                                                                                                                                                                    |
| -------------- | ------ | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Check only** | P2-08  | Before the freeze | Reads the file's JSON part and the first bytes of each texture, with no library, and refuses a file over the limits of section 2.5. A file that passes is served as it was uploaded. No new dependency. |
| **Repack**     | P2-36b | When asked        | After the same scan, makes the file smaller before it can be published: clean, resize textures, optional preview, Draco. The uploaded file is then never served.                                        |

**P2-36b is built when asked** (orchestrator, 2026-12-23). It has no date. Until then route B stays as built: a fallback for when the Autodesk viewer cannot be reached (ADR 0025), capped at 15 MB.

"Nexus only checks" (`05` section 7.2) stays true until P2-36b. From then it stays true for what the model **is**: Nexus never makes a GLB from a Revit file. It changes for how the file is **packed**. ADR 0023 records this.

```mermaid
flowchart LR
  UP["Uploaded GLB in bim-incoming"] --> R["1 Scan the JSON part. No library."]
  R --> G{"2 Over a refuse limit, or a thing we do not serve?"}
  G -->|yes| F["Failed with a fixed code. Nothing is served."]
  G -->|"no, P2-08"| W["Write to bim-served as uploaded. Purge bim-incoming."]
  G -->|"no, from P2-36b"| C["3 Child process: clean, weld, join"]
  C --> T["4 Textures: resize to the limit"]
  T --> P["5 Optional preview"]
  P --> D["6 Draco mesh compression"]
  D --> S["7 Measure again: the size report"]
  S --> H{"8 Served file within the limits?"}
  H -->|no| F
  H -->|yes| W2["Write the repacked file to bim-served. Purge bim-incoming."]
```

### 5.2 Step 1: the scan before any library opens the file

A GLB file is a 12-byte header, one JSON part and one binary part. The JSON part says everything the limits need. So the worker's own code reads it first, and no parser library sees a file that is too heavy or oddly built.

| The scan reads                                                                   | From                                                                                                                                                                        | Refuses when                                                                                                                 | Code                                 |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| The header: the magic word, version 2, the stated length against the real length | The first 12 bytes                                                                                                                                                          | Any is wrong                                                                                                                 | `bad_glb_header`                     |
| The size of the JSON part                                                        | The part's own header                                                                                                                                                       | Over `bim.glb_max_json_bytes`, or longer than the file                                                                       | `too_complex`, `bad_glb_header`      |
| Nodes                                                                            | The count of `nodes`                                                                                                                                                        | Over `bim.glb_max_nodes`                                                                                                     | `too_complex`                        |
| Triangles                                                                        | The sum, over every primitive, of its index accessor's `count` divided by 3 (its position count when it has no indices). A mesh used by several nodes counts once per node. | Over `bim.glb_max_triangles`                                                                                                 | `too_complex`                        |
| Accessors                                                                        | Every accessor's `count`, type and buffer view                                                                                                                              | A count or a view that points outside the binary part                                                                        | `bad_glb_header`                     |
| Sparse accessors                                                                 | The `sparse` key of any accessor                                                                                                                                            | Any is present. A small file can swell into a huge one through them.                                                         | `unsupported_feature`                |
| Textures                                                                         | The count of `images`                                                                                                                                                       | Over `bim.glb_max_textures`                                                                                                  | `too_complex`                        |
| Texture sizes                                                                    | The first bytes of each image inside the binary part: the PNG, JPEG or KTX2 header gives the width and height. The picture itself is not decoded.                           | One side over `bim.glb_max_texture_px_in`, all together over `bim.glb_max_input_megapixels`, or a header that cannot be read | `too_complex`, `unsupported_feature` |
| Outside addresses                                                                | A `uri` on any buffer or image                                                                                                                                              | Any is present. A served GLB is one self-contained file, and the worker follows no address.                                  | `unsupported_feature`                |
| Scenes                                                                           | The count of `scenes`                                                                                                                                                       | More than one. The SDK needs a single scene (S1).                                                                            | `unsupported_feature`                |
| Required extensions                                                              | `extensionsRequired`                                                                                                                                                        | Any that the SDK's list does not name (S1). Meshopt is one of them.                                                          | `unsupported_feature`                |

- The JSON is parsed with the platform's own `JSON.parse`, after the size check, inside a size and depth guard.
- The scan is the whole of the check-only step of P2-08. It needs no new package.
- Before P2-36b, the served limits (15 MB, 4 MB for a level, 16 megapixels) are applied to the scanned numbers of the upload itself.
- The scan trusts nothing it reads further than counting. A file that lies in its JSON (says 10 triangles, holds a million) is caught again in step 7, because the repacked file is measured from real data. Before P2-36b such a file can pass the triangle count. Its byte limit of 15 MB still holds, and that bounds what a browser can be sent.

### 5.3 Mesh compression: Draco (P2-36b)

**Decision: Draco (`KHR_draco_mesh_compression`). Not meshopt.**

| Question                                                        | Draco                                                                                                                                                                                                                      | Meshopt (`EXT_meshopt_compression`)                                                  |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Does the ArcGIS Maps SDK for JavaScript read it in a glTF file? | **Yes. Verified** (the reviewer, 2026-12-23, against S1): the SDK's list of supported glTF features names `KHR_draco_mesh_compression`.                                                                                    | **Not listed. Verified** against the same list. A file that needs it would not load. |
| Since when                                                      | **To verify:** "new in version 4.34" was read through a search-result summary of an Esri staff reply (S2), not on the page. It does not matter for the decision: the list of the pinned version, 5.1.27, names Draco (S1). | —                                                                                    |
| Used elsewhere in our stack                                     | I3S compresses its geometry with Draco too (S9).                                                                                                                                                                           | —                                                                                    |
| Cost on the device                                              | The geometry is unpacked on the device. It does **not** lower memory use (S2).                                                                                                                                             | —                                                                                    |
| Other differences                                               | Not weighed. Only one of the two can be read.                                                                                                                                                                              | —                                                                                    |

- Because Draco does not lower memory, the triangle limit is counted on the unpacked mesh.
- **Draco quantises over the whole scene, not per mesh.** One grid for all parts means neighbouring parts keep touching: per-mesh grids can open hairline gaps between them.
- Settings: `bim.glb_draco_position_bits` = 14, normals 10 bits, texture coordinates 12 bits. Fourteen bits over a scene 200 m wide is a step of about 12 mm. A wider scene has a coarser step, and the size report states the step it got.
- A file that an admin compressed with Draco already (allowed before and after P2-36b) is unpacked and packed again with our settings.

### 5.4 Textures (P2-36b)

| Step                         | Decision                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resize**                   | Every PNG and JPEG texture with a side over `bim.glb_texture_px` (2,048) is made smaller, keeping its shape. If all textures of a file together are still over 16 megapixels, the limit for that file drops to 1,024, then 512. If it is still over, the file is refused with `too_complex`.                                          |
| **Format**                   | A texture stays what it was. The one change: a **colour** texture (base colour or emissive) that is a PNG with no transparency is written as JPEG. Normal, roughness, metal and occlusion textures stay PNG, because JPEG's losses show as lighting faults there. WebP and AVIF are not used: the SDK's list does not name them (S1). |
| **KTX2 / Basis, made by us** | **Not in the first version.** The SDK reads `KHR_texture_basisu` (verified, S1), and KTX2 keeps textures compressed in graphics memory, which helps a tablet. But making KTX2 needs an encoder that is not a plain npm package on Windows and Linux alike, and the demo laptop runs the worker without a container.                   |
| **KTX2 / Basis, uploaded**   | **Accepted as it is.** A file that already carries KTX2 textures keeps them. They are measured from their headers and must already be within the size limits, because the worker does not unpack them.                                                                                                                                |
| **Later**                    | The setting `bim.glb_ktx2` (off) is the switch. It is turned on only after TV-10 shows a real saving on a tablet and one encoder is pinned and licence-checked (Q404).                                                                                                                                                                |

### 5.5 The optional preview (P2-36b)

- A shell with more than 200,000 triangles, or a served size over 3 MB, also gets a **preview**: a copy simplified to at most 100,000 triangles, with textures of at most 512 px, Draco-compressed, never over 2 MB.
- On a cold load the viewer shows the preview first and swaps in the full file when it has arrived. On a **warm** load it skips the preview: the full file is already in the cache (section 6.6).
- This is what lets a 15 MB file meet "first visible in 6 seconds" on site 4G. Before P2-36b there is no preview, so a shell over 3 MB cannot meet that row on site 4G. The check report says so with the warning `first_view_slow_on_site`.
- The full file is **never** simplified. Its triangles are the uploaded ones, welded and quantised. The preview is a loading aid, shown for seconds, and the viewer must never leave it as the final picture without saying so (hard rule 1).
- If the simplifier cannot reach 2 MB, there is no preview and the report carries the warning `no_preview`.
- A level file gets no preview. It is capped at 4 MB instead (section 2.3).
- Setting: `bim.glb_preview` (on).

### 5.6 What is refused, what is removed, and the size report

| Found in the file                                                            | What happens                                                                                       | Code                           | From                                                         |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------ |
| Anything in the table of section 5.2                                         | Refused                                                                                            | As listed there                | P2-08                                                        |
| The hash or the size differs from what was declared                          | Refused (as planned)                                                                               | `hash_mismatch`, `too_large`   | P2-08                                                        |
| Over a served limit after repacking                                          | Refused                                                                                            | `too_complex`                  | P2-36b                                                       |
| The repacking fails on the file, or its process is killed for memory or time | Refused. If the job runs out of attempts instead, the version ends with `check_timeout`, as today. | `optimise_failed`              | P2-36b                                                       |
| Animations, skins, cameras                                                   | Removed, with a warning. The SDK does not support them (S1).                                       | warning `removed_unsupported`  | P2-36b. Before it: a warning only, and the SDK ignores them. |
| Points and lines                                                             | Removed, with a warning. The SDK does not draw them from glTF (S1).                                | warning `removed_points_lines` | The same                                                     |
| Unused nodes, materials, textures, duplicate data                            | Removed silently. The picture does not change.                                                     | —                              | P2-36b                                                       |

- New fixed codes: `unsupported_feature` and `too_complex` are added to `MODEL_REJECT_REASONS` by **P2-08**. `optimise_failed` is added by P2-36b. No file content is ever put into a code or a log.
- **The size report** is written into the version's `check_report` (the column exists), and the admin sees it before publishing. P2-08 writes the `uploaded` block from the scan. P2-36b adds the rest.

```json
{
  "files": [
    {
      "relativePath": "shell.glb",
      "uploaded": {
        "bytes": 148200344,
        "triangles": 912340,
        "nodes": 5120,
        "primitives": 4310,
        "textures": 12,
        "textureMegapixels": 88.1
      },
      "served": {
        "bytes": 9120344,
        "triangles": 912340,
        "primitives": 38,
        "textures": 12,
        "textureMegapixels": 15.2,
        "quantisationStepMm": 9.4,
        "brotliBytes": null
      },
      "preview": { "bytes": 1380112, "triangles": 99870 },
      "steps": ["scan", "dedup", "prune", "weld", "join", "textureResize:2048", "preview", "draco"],
      "warnings": ["served_over_8mb"],
      "durationMs": 41200,
      "peakRssMb": 1210
    }
  ],
  "limits": { "servedBytes": 15728640, "triangles": 1500000, "textureMegapixels": 16 }
}
```

- The numbers in the example are made up. Before P2-36b, `served` equals `uploaded` and `preview` is null.
- **No new database column for route B.** The viewer answer (`parts[]`) already has `sizeBytes` in the OpenAPI file. It is the served size. P2-36b adds `preview { sizeBytes } | null`.
- `bim.file.sha256` stays the hash of the uploaded file, as the admin declared it.

### 5.7 Libraries (P2-36b)

All are added to the worker only, and only with P2-36b.

| Library                      | Newest on 2026-12-23 | Licence    | Used for                                                                                  |
| ---------------------------- | -------------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `@gltf-transform/core`       | 4.5.1                | MIT        | Read and write GLB in Node (S11)                                                          |
| `@gltf-transform/extensions` | 4.5.1                | MIT        | The glTF extensions, Draco among them                                                     |
| `@gltf-transform/functions`  | 4.5.1                | MIT        | `dedup`, `prune`, `weld`, `join`, `simplify`, `textureCompress`, `draco`, `inspect` (S11) |
| `draco3dgltf`                | 1.5.9                | Apache-2.0 | The Draco encoder and decoder that glTF Transform calls                                   |
| `meshoptimizer`              | 1.3.0                | MIT        | Only its simplifier, for the preview. Not its compression.                                |
| `sharp`                      | 0.35.6               | Apache-2.0 | Resize textures (S11, S12). Also cuts the floor plan tiles (section 7).                   |

- **Which version is pinned.** The table shows the newest version on the registry on the day of writing. The repository's package rule decides the pin: **the newest version that is at least 7 days old on the day it is installed, with no exclusions, and the same for every package it pulls in.** So the pinned versions may be older than the table. The task records what it pinned in `docs/04-tech-stack.md`, with the advisories checked.
- **Two systems.** `sharp` (and `@napi-rs/canvas` in section 7) ship one prebuilt binary per system. `supportedArchitectures` in `pnpm-workspace.yaml` must list Windows x64 and Linux x64, so one lockfile serves the demo laptop and the worker image.
- `sharp` ships a prebuilt copy of the image library libvips, which is under LGPL-3.0. It is used as a separate library and is not changed. The task writes this into the licence list.
- No library here is copyleft in a way that reaches our code. `mupdf` (AGPL-3.0) was looked at for section 7 and is **not** used.
- The glTF Transform command-line tool is not used. The worker calls the functions.

### 5.8 Running it safely (P2-36b, and the same rules for the PDF process of section 7.4)

The file is untrusted, even from an admin. The repacking runs in a **child process** of the worker.

| Rule                                  | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **No credentials**                    | The child gets **an allow-list of environment variables with nothing of ours**: on Windows `SystemRoot` and a temporary path, which a Node process needs to start; on Linux a temporary path. No database address, no storage setting, no identity variable, no token. It could not reach our data if it tried.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **No addresses followed**             | The scan already refused a file with an outside address. The child's code never fetches. We say "no credentials and no addresses followed", not "no network": a child process on the laptop or in a container is not cut off from the network by the system, and we do not claim it is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Files only**                        | The parent copies the upload from Blob storage into a fresh temporary folder and passes two file paths: read this, write that. The child sees nothing else of ours. The parent uploads the result and removes the folder, also after a crash.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Memory, watched from outside**      | The parent reads the child's resident memory every second and kills it over `bim.glb_optimise_max_rss_mb` (2,048). **How it is read, by operating system, with no new dependency:** on Linux (the container) the `VmRSS` line of `/proc/<pid>/status`; on Windows (the demo laptop) the working set from `tasklist /FI "PID eq <pid>" /FO CSV /NH`; on macOS (a developer machine) `ps -o rss= -p <pid>`. The output of `tasklist` is formatted for the machine's locale: the thousands separator and the unit text differ. So the parser takes the last CSV field and keeps only its digits; it never assumes a separator. A reading that fails three times in a row kills the child. P2-36b proves each reading against a child of a known size. The Node heap flag (`--max-old-space-size`) is set too, but it does not count the native memory of `sharp` or the WebAssembly memory of Draco, so it is not the limit we rely on. |
| **Time**                              | Killed after `bim.glb_optimise_timeout_s` (600) per file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Attempts counted before the start** | The attempt number is written to the row **before** the child starts (the existing claim of `05` section 11.3 does this). So a file that kills the process every time is counted each time, and fails with `check_timeout` after three attempts and does not loop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **The claim is renewed on a timer**   | The parent renews `check_claimed_at` every 60 seconds while a child runs. A version with many files, or one slow file, then never looks abandoned at the 10-minute mark.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **One at a time**                     | One child at a time, per worker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

- The Draco code is WebAssembly and runs inside the JavaScript sandbox. `sharp` is native code that reads the PNG and JPEG textures. That is the reason for the separate process and the outside memory watch.
- A 200 MB GLB needs roughly three times its size in memory while it is open. So the process needs about 2 GiB and one processor core for minutes. In production the right home is **its own Container Apps job**, started per file, so a heavy file never starves the poll loop. That is a hosting decision for Ahmed (Q410). On the demo laptop it is a child process, run with nothing else heavy.
- The same input and the same pinned versions should give the same output bytes. P2-36b tests that (TV-12). If it does not hold, nothing breaks: a re-pack gets a new pack revision and so a new address (section 6.2).

---

## 6. Delivery

### 6.1 V-13 is resolved, and access is checked at every use

**The problem.** `05` planned that the SDK sends our ticket in a header, through a request interceptor. Nobody had proved the SDK does that for GLB files (V-13, Q366). The fallback put the ticket in the address. A ticket lasts 10 minutes, so the address changed every 10 minutes and the browser threw its copy away.

**The options.**

| #   | Option                                                                                                                                                                                          | Cache                                                                      | Security                                                                                                                                      | Verdict                                                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1   | Ticket in the address (the old fallback)                                                                                                                                                        | Lost every 10 minutes                                                      | A ticket in addresses ends up in history, logs and proxies                                                                                    | Refused                                                                                     |
| 2   | A signed address that stays the same for a longer window                                                                                                                                        | Works inside the window only                                               | A longer-lived secret in an address                                                                                                           | Refused                                                                                     |
| 3   | A cookie for the content path, set by the access call                                                                                                                                           | Works                                                                      | The API has no cookies today. It needs the web app and the API on one site, which is a hosting decision.                                      | Refused                                                                                     |
| 4   | A link straight to Blob storage (a shared access signature)                                                                                                                                     | Lost: the signature is part of the address                                 | Storage would need a public endpoint. ADR 0018 keeps storage private.                                                                         | Refused                                                                                     |
| 5   | An unguessable address with no check at all                                                                                                                                                     | Works                                                                      | Access can never be taken away                                                                                                                | Refused                                                                                     |
| 6   | A stable address, the ticket in a header, and a year-long "immutable" cache                                                                                                                     | Works, with no request at all on a repeat                                  | A copy in the cache is handed out **without any check**: to a user whose access was removed, and to the next person on a shared tablet.       | Refused (the first draft of this file chose it; the review and the orchestrator refused it) |
| 7   | **A stable address with the version in it. The ticket only in the `Authorization` header. The browser keeps the bytes but must ask before every use (`private, no-cache` with a strong ETag).** | **Works.** The bytes travel once. Each later use costs one short question. | **Every use is checked.** The ticket is never in an address. A user with no valid ticket gets 401 and the browser does not hand out its copy. | **Chosen** (orchestrator, 2026-12-23)                                                       |

**How option 7 works.**

1. The wrapper calls `POST …/access` as today and gets `baseUrl`, `ticket` and `expiresAt`. Nothing changes in that answer.
2. The file is asked for at `baseUrl + part.path`, with `Authorization: Bearer <ticket>`. The address has no ticket and no query that changes. It is the same for every user and every day, for as long as the version exists.
3. The first answer carries the bytes, `Cache-Control: private, no-cache` and an `ETag`. The browser keeps the bytes.
4. On every later use the browser sends `If-None-Match` with the ETag, and the wrapper's request carries a fresh ticket. The API checks the ticket first. Then it compares the ETag and answers **304, with no body**. The browser uses its own copy.
5. If the ticket is missing, wrong or expired, the answer is 401 with `Cache-Control: no-store`, and the browser does not release its copy to the page.

**How the bytes reach the SDK.** The SDK does not have to send our header.

- **Primary: a request interceptor whose `before` function returns the bytes.** The wrapper registers an interceptor for the content address. Its `before` downloads the file itself (with the header, through the browser's `fetch`, so the browser cache and the 304 work) and returns the bytes. Esri documents that a value returned from `before` "will be used as the response data, which would prevent the request from being sent". **Verified** (the reviewer, 2026-12-23, against S13). The content security policy does not change.
- **The gap.** This works only if the SDK's glTF loader asks through the SDK's own request function. That is still not proved (TV-8). The frontend team proves it with a ten-minute test before F-3 builds on it. The test is run in the days of the Autodesk spike (P2-41a of `08`), because the GLB file is the fallback when Autodesk cannot be reached.
- **If the loader does not use the request function:** the other way is to hand the SDK a local object address (`blob:`). That needs `blob:` in the `connect-src` of the content security policy. **It is not allowed without a change to the policy that the security reviewer has reviewed.** Until then route B would wait (risk R-3). The query ticket does not come back in any case.

**What the content route does now.** It accepts the ticket **only** in the `Authorization` header. A ticket in the query is refused with 401. The fallback is removed from the design and from the OpenAPI file.

**The weighing.**

- **Gained against the old fallback:** the bytes are cached, and a ticket can no longer leak through an address, a log line, a `Referer` header or browser history.
- **Gained against a year-long cache:** removing a user's access works at the next use, not when the browser happens to drop a file. A second person on the same tablet gets nothing from the first person's cache through the app.
- **The price:** one short request per file per use. On site 4G that is about one round trip (170 ms) for all files of a view together, with HTTP/2 (section 6.4). The warm budgets of section 2.3 include it.
- **What remains:** the bytes still sit in the first person's browser cache on the device's disk. Someone with the device and the right tools could read the cache store directly. Two things answer that: the sign-out call that empties the cache (section 6.6, rule C-7), and one line in `docs/guide/user-guide.md` for site tablets (one browser profile per person, sign out on a shared device). A model is project information, not personal data.

### 6.2 Response headers of the content routes

One table for the three kinds of file our API serves.

| Header or behaviour                                            | GLB (`/v1/model-content/{versionId}/{path}`)                                                             | Plan tile (from P2-36c)                                                                                | Original PDF                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Who may                                                        | Model ticket in the header                                                                               | Entra token, `project.read`, project scope                                                             | Entra token, `project.read`, project scope                                                                     |
| `Cache-Control` on 200 and 304                                 | **`private, no-cache`**                                                                                  | **`private, no-cache`**                                                                                | **`private, no-cache`**                                                                                        |
| `Cache-Control` on 401, 403 and 404                            | **`no-store`**                                                                                           | **`no-store`**                                                                                         | **`no-store`**                                                                                                 |
| `ETag`                                                         | Strong. Made from the address alone: the version id, the path and the variant.                           | Strong. Made from the address alone: the plan id, the plan version, the level, the column and the row. | Strong. Made from the plan id and the plan version.                                                            |
| `If-None-Match`                                                | 304, no body, **no storage call**                                                                        | 304, no body, no storage call                                                                          | 304, no body, no storage call                                                                                  |
| Byte ranges                                                    | **No.** The wrapper always fetches the whole file. `Accept-Ranges: none`.                                | No                                                                                                     | **Yes.** `Accept-Ranges: bytes`, 206. For a reader that loads in parts and for a broken download that resumes. |
| `Content-Length`                                               | Always. Never chunked.                                                                                   | Always                                                                                                 | Always                                                                                                         |
| `Content-Encoding`                                             | None, or `br` from a stored copy (section 6.3)                                                           | **Never**                                                                                              | **Never**                                                                                                      |
| `Content-Type`                                                 | `model/gltf-binary`                                                                                      | `image/webp`                                                                                           | `application/pdf`                                                                                              |
| `X-Content-Type-Options`                                       | `nosniff`                                                                                                | `nosniff`                                                                                              | `nosniff`                                                                                                      |
| `Content-Disposition`                                          | None                                                                                                     | None                                                                                                   | `inline`, or `attachment` with `?download=1`                                                                   |
| Cross-origin, on 200, 206, **304** and the error answers alike | The web origin only. Expose `Content-Length`, `Content-Range`, `Accept-Ranges`, `ETag`, `Server-Timing`. | The same                                                                                               | The same                                                                                                       |
| Preflight answer                                               | `Access-Control-Max-Age: 7200`, `Access-Control-Allow-Headers: Authorization, If-None-Match`             | The same                                                                                               | The same, with `Range`                                                                                         |
| `Timing-Allow-Origin`                                          | The web origin                                                                                           | The web origin                                                                                         | The web origin                                                                                                 |
| `Server-Timing`                                                | `auth;dur=<ms>`, `blob;dur=<ms>` (absent on a 304)                                                       | The same                                                                                               | The same                                                                                                       |
| `?variant=preview`                                             | Serves the preview copy (from P2-36b). Its own ETag.                                                     | —                                                                                                      | —                                                                                                              |

Rules that go with the table:

- **Never `must-revalidate`, `public` or `s-maxage`** on any of these answers. Each of them tells a shared cache it may keep an answer to a request that carried `Authorization` (Front Door says so in as many words, S15). `private, no-cache` is the whole header.
- **Why the ETag comes from the address.** A version's file never changes, and the version is in the address. So the address names the bytes. The API can answer 304 by comparing two short strings, after the access check, without asking storage for anything. A stored Brotli copy has its own ETag (the same with `-br`), because it is a different set of bytes.
- **Served bytes under one address never change.** A 304 from the address alone is only right if that holds. So any re-derivation changes the address, with a render or pack revision in the path and in the ETag:
  - A re-render of a plan's tiles raises `plan_version`, which is in the tile path (section 7.4).
  - A re-pack of a GLB file (new settings or a new library version, P2-36b) gets a pack revision in the path, `/v1/model-content/{versionId}/r{packRevision}/{path}`. The viewer answer gives the `baseUrl`, so the web app follows with no change. Before P2-36b nothing is re-packed, so the path has no revision.
  - A new Brotli copy or a new preview of the same file is a re-pack too.
- **Scope: plans in Forma.** The "Plan tile" and "Original PDF" columns, and the scope memo below, apply only to a project whose drawings are not in Forma. A drawing in Forma is shown from Autodesk (ADR 0025), and P2-32 returns with P2-36c only for the other case.
- **Scope: route D.** This table and the sign-out clear (C-7) do not cover the Autodesk viewer. It keeps its own cache on the device (OPFS), which our headers do not reach.
- **Why the old `?v=` trick is gone.** `05` gave the PDF a year-long cache when the address carried `?v=<planVersion>`. `?v=` stays in the address, because it names the version, but the answer is `private, no-cache` like the others.
- **The 30-second scope memo, built with the tile route.** A plan request checks the project scope (hard rule 6). One view asks for a dozen tiles at once. So the API remembers "this user may read this plan, and its current version is N" for 30 seconds, per process, keyed by user and plan. A dozen tile questions then cost one scope query. The memo holds only a yes, never a no: a refusal is always asked again. Losing access takes effect within 30 seconds.
- **A tile of a version that is not the plan's current one is 404**, and so is a GLB path that is not a checked file of the ticket's version.
- **Preflights.** A request from the web origin with an `Authorization` header makes the browser ask permission first. The browser remembers the answer **per address**, not per site. So the first time a browser sees a tile's address, it sends two requests for it. A cold first view of 13 tiles is up to 27 requests on the wire. Over HTTP/2 they share one connection and cost about one extra round trip, not thirteen. A revisit within two hours sends no preflight.
- **Preflights could be removed entirely** by serving the API under the web app's own origin. That is a hosting choice, listed in Q410.
- **`Timing-Allow-Origin`** lets the web app read how many bytes really travelled. Without it the browser hides that for another origin, and the `cache` field of the timing marks (section 8.5) could not be filled.
- **The API streams.** It never holds a whole file in memory. A 200 answer is one storage read.
- **The GLB content route still makes no database call** (`05` section 9.6). The ETag comes from the address. The `Content-Length`, and whether a Brotli copy exists, come from the blob's own metadata, read with the blob. A 304 needs neither.

**The fallback for tiles only.** If the full run shows the warm "zoom or pan step" row missing on site 4G because of the questions, tiles (and only tiles) change to `Cache-Control: private, max-age=600`: ten minutes with no question, then a question again. Access removed would then take up to ten minutes to reach tiles already loaded. It is not switched on now. ADR 0023 lists it under "To reverse".

### 6.3 Compression

| File                                 | Decision                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GLB** (from P2-36b)                | **Brotli, made once, only if it pays.** After repacking, the worker also makes a Brotli copy (level 11). It is kept only if it is at least 5% smaller. The API serves it when the browser sends `Accept-Encoding: br`, with `Vary: Accept-Encoding` and its own ETag. A Draco file with JPEG textures is already packed, so for most files no copy is kept. The size report says which. |
| **GLB, on the fly**                  | **Never.** Compressing 15 MB per request costs processor time on the API and removes `Content-Length`.                                                                                                                                                                                                                                                                                  |
| **gzip for GLB**                     | Not stored. Every browser Nexus supports sends `br`. A client that does not gets the plain file.                                                                                                                                                                                                                                                                                        |
| **PDF**                              | **Never compressed in transit.** A PDF is already compressed inside, and a reader that loads in parts asks for byte ranges of the real file.                                                                                                                                                                                                                                            |
| **WebP tiles**                       | **Never.** Already compressed.                                                                                                                                                                                                                                                                                                                                                          |
| **JSON** (models, plan descriptions) | As the rest of the API. Small.                                                                                                                                                                                                                                                                                                                                                          |

The API has no response compression plugin today. If one is added later, these routes must be excluded from it. `pnpm perf:check` fails when a content answer arrives with a `Content-Encoding` it should not have.

### 6.4 HTTP/2 is required at the ingress

- **In Azure, HTTP/2 from the browser to the ingress is a requirement, not a hope.** Asking before every use means a view of a dozen tiles sends a dozen short questions. Over HTTP/2 they travel together on one connection in one round trip. Over HTTP/1.1 a browser sends six at a time, so the same view takes two or three round trips, and the warm rows of section 2.3 are at risk on site 4G.
- It is checked on the first Azure deployment (TV-11) and it is an item of the hosting stage (Q410). If the ingress cannot do it, the tile fallback of section 6.2 is switched on.
- **On the demo laptop** the API is reached over HTTP/1.1 on the same machine. A round trip there costs almost nothing, so the demo is not affected. The full run measures exactly this set-up, and also the site profile with its 170 ms.

### 6.5 A CDN or Azure Front Door: a proposal for Ahmed (Q406)

**Recommendation: not now.** The reasons:

| Point                             | Fact                                                                                                                                                                                                                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where the users are               | In the UAE, on office networks and UAE phone networks. The hosting is Azure UAE North, in Dubai.                                                                                                                                                                                                                |
| Where the nearest edge is         | Azure Front Door lists one metro in the UAE: Dubai. **Verified** (the reviewer, 2026-12-23, against S14). So the edge would sit in the same city as the origin. There is no distance to save.                                                                                                                   |
| Can it cache our files            | **No. Verified** (the reviewer, 2026-12-23, against S15): Front Door does not cache an answer marked `private`, and does not cache a request that carries an `Authorization` header unless the answer carries `must-revalidate`, `public` or `s-maxage`. Our answers are `private` and never carry those three. |
| Could we make the files cacheable | Only by taking the per-user check off the file, or by moving the check to the edge. Front Door has no built-in check of our ticket. That is option 5 of section 6.1, which we refused.                                                                                                                          |
| What it would still give          | A web application firewall, one public entry point, HTTP/2 and HTTP/3 to browsers, and caching for the public parts of the web app (scripts, styles, the ArcGIS SDK assets). Those are reasons for Q20, not for model speed.                                                                                    |
| Cost                              | A monthly base fee for the profile, plus fees per request and per GB sent. The price differs by tier. The prices must be read from the Azure price list when the question is opened. We did not look them up for this proposal.                                                                                 |
| Route A1                          | Not affected either way. Esri serves scene layers from ArcGIS Online. Our CDN would not be in that path.                                                                                                                                                                                                        |

**When to look again:** if users outside the UAE get access, if the telemetry of section 8.5 shows the site 95th percentile missing its budget because of network time to our API, if the ingress cannot serve HTTP/2, or if Front Door arrives anyway for the firewall (Q20, deferred by ADR 0008). In the last case the static web app and the SDK assets should use its cache. The model content routes still must not.

### 6.6 The browser cache (guidance for the frontend team)

**Decision: the browser's own HTTP cache is the cache. No IndexedDB and no Cache API in the first version.**

| Choice                  | For                                                                                                            | Against                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP cache** (chosen) | No code. It does the asking and the 304 by itself. The browser manages the space. Section 6.2 is all it needs. | The browser decides when to drop a file.                                                                                                          |
| Cache API               | We decide what is kept.                                                                                        | Code to write and test. Its own space limits. **It would hand out bytes with no question to the server**, unless we rebuild the asking ourselves. |
| IndexedDB               | The same control                                                                                               | The same cost and the same hole                                                                                                                   |

- The Cache API is looked at again **only if** the telemetry shows that fewer than 80% of repeat visits are warm, and then only with the same ask-first rule.
- Whether tablet browsers keep a 15 MB entry between sessions is TV-9.

**Rules for the wrapper and the app:**

| #   | Rule                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-1 | `POST …/access` first. Keep the ticket in memory only. Never in the page address, in storage or in a log (`05` section 12.4, unchanged).                                                                                                                                                                                                                                                                                         |
| C-2 | Download with the browser's `fetch` and the default cache mode. Do not set `cache: "force-cache"` or `"only-if-cached"`: they skip the question. Do not add a cache-busting query.                                                                                                                                                                                                                                               |
| C-3 | Cold, and the part has a preview (from P2-36b): download `…?variant=preview` first and show it. Count "first visible" here. **Warm: skip the preview.** The wrapper knows it is warm when the full file's answer arrives within the first moments with nothing but headers on the wire. A simple way: start both downloads, and drop the preview if the full file finishes first.                                                |
| C-4 | Read the full file's body as a stream, so the progress bar is real: the answer has `Content-Length`, and `parts[].sizeBytes` says the same before the download starts.                                                                                                                                                                                                                                                           |
| C-5 | Give the SDK the bytes through the interceptor (section 6.1). Load the shell first, then the level the user picked. Never every level.                                                                                                                                                                                                                                                                                           |
| C-6 | Ask for access again one minute before `expiresAt`, as today. A file already shown is not downloaded again. A 401 or 404 on a later use means access is gone: remove the model from the view.                                                                                                                                                                                                                                    |
| C-7 | **At sign-out, call `POST /v1/session/sign-out` before the Microsoft sign-out.** The API answers 204 with `Clear-Site-Data: "cache"`, and the browser empties its cache for the API's origin: every model, tile and PDF that our API served. It does not empty the Autodesk viewer's own cache (route D, OPFS). It is one call. Browsers that do not know the header ignore it, so the user-guide line for shared tablets stays. |

---

## 7. Floor plans

### 7.1 The problem, and what is true before P2-36c

A floor plan is a PDF sheet from Forma, often A1 or A0 paper, drawn as tens or hundreds of thousands of lines. Two things can be slow: getting the file, and drawing it. A browser that draws the PDF itself draws it again at every zoom step, on the user's device.

**This section is only for a project whose drawings are not in Forma** (ADR 0025). A drawing in Forma is a sheet or a view in the Autodesk viewer (section 4a). P2-32 and P2-36c are built when asked.

**Until P2-36c is built, a drawing that is not in Forma is shown as the original PDF only**, through "Open original". The floor plan rows of section 2.3 do not apply in that time, and nothing is promised for them. P2-32 builds the PDF route with the headers of section 6.2.

### 7.2 The two ways

| Question                 | A: PDF.js in the browser, loading in parts                                                                                                                                                                                                                               | B: the worker draws tiles once                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How it loads             | PDF.js can use HTTP range requests to fetch only the parts it needs for the visible page, and can show a page before the whole file has arrived (S16). It asks in chunks of 65,536 bytes by default, and keeps fetching the rest unless `disableAutoFetch` is set (S17). | The browser fetches a short description and about a dozen WebP tiles of 512 px for the first view. More tiles as the user zooms.                            |
| Bytes for the first view | Depends on the file. One dense sheet is one page object: the whole page must arrive, often several MB.                                                                                                                                                                   | At most 500 KB, whatever the sheet (section 2.5)                                                                                                            |
| Who draws                | The user's device, at every zoom step                                                                                                                                                                                                                                    | The worker, once per plan version                                                                                                                           |
| Time on a tablet         | Depends on the drawing. A dense sheet can take many seconds per step. **We cannot bound it**, because we do not control the drawings.                                                                                                                                    | Decoding small pictures. Bounded and the same for every sheet.                                                                                              |
| Memory on a tablet       | A large canvas per zoom step. Browsers limit canvas size.                                                                                                                                                                                                                | A fixed number of tiles in memory                                                                                                                           |
| Sharpness                | Sharp at any zoom, because it draws lines                                                                                                                                                                                                                                | Sharp up to the top level: 200 dots per inch of paper, at most 16,384 px on the long side. Small text on an A0 sheet stays readable. Deeper zoom gets soft. |
| Select or search text    | Yes                                                                                                                                                                                                                                                                      | No. The original PDF gives that.                                                                                                                            |
| Work for us              | None in the worker. A viewer in the frontend.                                                                                                                                                                                                                            | A drawing step in the worker and a tile route. A tile viewer in the frontend.                                                                               |
| Risk on our side         | A script parses the PDF in every user's browser                                                                                                                                                                                                                          | The worker parses the PDF once, in a child process with limits                                                                                              |
| Storage                  | The PDF                                                                                                                                                                                                                                                                  | The PDF plus roughly 5 to 15 MB of tiles for an A0 page (section 7.6)                                                                                       |

### 7.3 Decision

**B: the worker draws each plan page once into a pyramid of WebP tiles. The original PDF is kept and offered as "Open original" and "Download".**

- The reason is the word "make sure". Way A is fast for most sheets and slow for some, and nobody can say which before a user on site opens one. Way B costs the same for every sheet, and that cost fits the budget.
- The original PDF is still stored exactly as today (`bim.floor_plan.blob_path`).
- From P2-36c a plan becomes `ready` only when its tiles exist. Until then the earlier version of the plan keeps being shown. A user never waits for a drawing step.

### 7.4 How the worker draws (P2-36c)

1. The worker has the PDF (the existing fetch step of P2-32). It checks the header and the size as planned.
2. In a **child process** under the rules of section 5.8, it opens the PDF and draws **only the page the admin gave to the level** (`page_no`).
3. The top level is the page at 200 dots per inch of paper, capped at 16,384 px on the long side.
4. **Strips.** The page is drawn in horizontal strips of at most 2,048 px, one at a time, so no picture of the whole page at full size is ever held in memory. Each strip is written to the temporary folder as a plain uncompressed picture file.
5. **Joining.** `sharp` reads the strips one after another, **streamed from the files**, joins them top to bottom into one temporary picture file on disk, and cuts the pyramid from that file, also streamed. Each level is half the one above, down to a level that fits one tile. Tiles are 512 px WebP. Blank tiles are not stored. Peak memory is a few strips, not the page.
6. The parent uploads the tiles and a small description to `bim-served`, next to the PDF, under the plan's version:
   `projects/<project id>/plans/<plan id>/v<plan version>/original.pdf`, `…/tiles.json`, `…/p<page>/<level>/<column>_<row>.webp`.
7. It sets the plan `ready`, raises `plan_version`, and writes a short render record (the page size in points, the levels, the tile count, the bytes, the time, the peak memory).

**The drawing process: settings and limits.**

| Setting                                                       | Value                                | Why                                                             |
| ------------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------- |
| Script evaluation in the PDF engine (`isEvalSupported`)       | Off                                  | A PDF must never make the engine build code.                    |
| Forms and scripts inside the PDF (`enableXfa`, any scripting) | Off                                  | A drawing needs none.                                           |
| Fonts loaded from the system (`useSystemFonts`)               | Off                                  | The result must be the same on the laptop and in the container. |
| Fonts from the PDF as browser fonts (`disableFontFace`)       | On (so: not used)                    | There is no browser. The engine draws the glyphs itself.        |
| Standard fonts and character maps                             | Only from the package's own folder   | No address is followed (section 5.8).                           |
| Pages opened                                                  | The one page asked for               | A 40-page file costs one page.                                  |
| Time                                                          | `bim.plan_render_timeout_s` (300)    | Then killed, `render_failed`.                                   |
| Memory, watched by the parent                                 | `bim.plan_render_max_rss_mb` (1,536) | Then killed, `render_failed`.                                   |
| Environment, files, attempts, the claim timer                 | As section 5.8                       | The same reasons.                                               |

These option names are PDF.js's own, as we know them. The task checks each against the pinned version before relying on it.

**Libraries.**

| Library           | Newest on 2026-12-23 | Licence    | Used for                                                                                                                   |
| ----------------- | -------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| `pdfjs-dist`      | 6.5.438              | Apache-2.0 | Open and draw the PDF page in Node. The same engine a browser reader would use.                                            |
| `@napi-rs/canvas` | 1.2.1                | MIT        | The canvas that `pdfjs-dist` draws on in Node. Prebuilt for Windows and Linux.                                             |
| `sharp`           | 0.35.6               | Apache-2.0 | Join the strips, cut and encode the tiles. Its `tile` output takes the size and layout, and WebP as the tile format (S12). |

- The pin and the two-system rule of section 5.7 apply here too.
- Both run as plain npm packages on the Windows demo laptop and in the Linux worker image. No system program is installed. That is why Poppler and Ghostscript (system programs, GPL and AGPL) were not chosen, and `mupdf` (AGPL-3.0) was refused.
- **To verify (TV-14, Q408):** the drawing time and the look of `pdfjs-dist` on a dense A0 sheet, on both systems, **and what it draws when a PDF does not carry its own fonts.** The engine then uses a substitute font, and letter widths can differ from the original. Construction sheets usually carry their fonts, but not always. The test sheet set has one page without them. The second candidate is PDFium through `@hyzyla/pdfium` (3.0.1, MIT; PDFium itself is BSD-style). The task draws the test sheets with both and keeps one. The tile layout and the API do not depend on which.
- WebP quality starts at 80 (`bim.plan_tile_quality`). Line drawings may be smaller and cleaner as lossless WebP. The task compares the two on the test sheet and sets the default.

**Contract additions** (made by P2-36c in the shared package and the OpenAPI file):

| Where                       | Addition                                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FloorPlan` answer          | `tiles { tileSize, format, widthPx, heightPx, levels[] { level, columns, rows } }`, or null for a plan with no tiles yet                                                        |
| New route                   | `GET /v1/projects/{projectId}/plans/{planId}/tiles/{planVersion}/{level}/{column}_{row}.webp`, `project.read`, project scope, flag `project.bim`, with the 30-second scope memo |
| `FLOOR_PLAN_REJECT_REASONS` | `render_failed`                                                                                                                                                                 |
| `bim.floor_plan`            | A column `render` (jsonb, null until tiles exist), written by the worker. P2-28 creates it with the table, so P2-36c needs no migration for it.                                 |

`?download=1` on the plan content route is built by P2-32.

### 7.5 What the web app does (guidance for the frontend team)

**Before P2-36c, and always for "Open original":**

- "Open original" downloads the **whole** PDF with the Entra token (a plain `fetch`, the whole file, with a progress bar from `Content-Length`; up to 50 MB) and opens it in the browser's own PDF reader **in a new tab**. A new tab is a navigation, so the content security policy needs no change. Do not show it in a frame inside the page.
- **Safari and other browsers that block pop-ups:** a tab opened after a download has finished is no longer "from the user's click", and it is blocked. Open the new tab **at once, inside the click**, with a short "Loading drawing…" page, and point it at the file when the download is done.
- "Download" uses `?download=1`.
- The byte ranges of the PDF route are not used by this path. They are there for a broken download that resumes, and for a reader that loads in parts if one is ever added.

**From P2-36c:**

- Show a plan with a **deep-zoom image viewer** in the drawing panel. It is not a map and not ArcGIS (hard rule 7 is not touched: the panel has no coordinates).
- A suitable library is OpenSeadragon (6.1.1, BSD-3-Clause). It can load tiles with requests that carry headers (`loadTilesWithAjax`, `ajaxHeaders`), which the Entra token needs, and it takes a custom tile source from a function that builds the tile address (S18). The frontend team chooses the library. Any viewer that can send a header works.
- OpenSeadragon turns each tile it fetched this way into a `blob:` image. The content security policy already allows `blob:` in `img-src`, so no change is needed.
- First draw the level that fits the panel. Never start at the top level.
- The token is renewed during a long session. How the chosen viewer takes a new header without reloading the picture is for the frontend team to check (TV-13).
- A plan with `tiles: null` shows only "Open original".
- Send the timing marks of section 8.5.

### 7.6 Storage, old versions and plans from before the tiles

**How much.** `05` section 8.12 counts about 10 plans per building.

| Item                           | Estimate at the design target (500 sites)                                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Plans                          | 500 sites × about 2 buildings × about 10 plans = about 10,000                                                                       |
| Tiles, current version only    | 10,000 × 5 to 15 MB = **50 to 150 GB**                                                                                              |
| Original PDFs, current version | 10,000 × about 5 MB (at most 50 MB each) = about **50 GB**                                                                          |
| Together                       | **Roughly 100 to 200 GB** of Blob storage. The buildings-per-site figure is a guess. The real number comes from the first projects. |

It is a hosting cost line, small beside the database, and it is named in Q410.

**Old tiles are purged.** When a plan gets a new version, the tiles of the version before it are deleted after 7 days (`bim.plan_tiles_keep_days`), by the maintenance job. This does not touch hard rule 8: a tile is a **derived file** that the worker can draw again from the PDF, not a synced row. No row is deleted. What happens to the PDFs of older plan versions is as `05` already has it and is not changed here.

**Plans stored before P2-36c.** They are `ready` with `render` null. A backfill step in the maintenance job draws them, oldest first, one at a time, a few per run, and fills `render`. Nothing changes for the user until a plan's tiles exist: it keeps showing "Open original", then shows tiles. The step ends by itself when no such plan is left.

---

## 8. Measurement

> **As built (P2-36a, stage 1, 2026-12-30; ADR 0026, Q678 to Q681).** With no GLB file and no content route, stage 1 measures the first view of the site layout (the buildings and the zones of one level) on a made-up large site, and the timing route takes the marks of section 8.5 with `delivery` = the model delivery (`aps_viewable`, `arcgis_scene_layer`). The code is in `apps/api/test/perf/`, the reports in `apps/api/test/perf/out/`. The GLB and plan rows below are kept for the day route B or the tiles come back. docs/14 "Loading performance" is the current description.

### 8.1 Principles, and what the test cannot show

- **No real Innovo data in the repository.** Every test model and drawing is made by a script, from a fixed seed, at test time. Nothing large is committed.
- **CI gates on things that do not wobble:** bytes, request counts, headers, 304 answers, limits. A shared CI machine cannot time a frame honestly.
- **Times are gated in the full run**, on the reference machine (the demo laptop), at the 75th percentile only. With 20 runs per case the 95th percentile is the second-worst run, which is too few to gate on. It is reported. A reported 95th percentile over its budget is a finding, not a failure. The 95th percentile is judged from production telemetry, where there are enough loads.
- **One set of timing marks** serves the test and production (section 8.5).

**What slowing a laptop does not show.** The full run slows the network and the processor through the browser's own debugging tools. That is honest about some things only:

| The throttle              | Shows                                                  | Does not show                                                                                                                                  |
| ------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Network (speed and delay) | Download time, the cost of many small requests         | Lost packets, a signal that comes and goes, a phone network's own delays                                                                       |
| Processor, 4 times slower | Slower script work: parsing, Draco unpacking in script | A tablet's graphics chip, its memory limit, its heat. The browser's own picture decoding and the graphics work are not slowed in the same way. |

So: download and unpacking times on the site profile are estimates until one tablet has been measured (Q409). Frame rate, memory and tab reloads are **not measured at all** on a slowed laptop (section 2.4).

### 8.2 The made-up test files

Made by `tests/perf/generate/`. The GLB files for stage 1 are written by a small script of our own (a GLB is a header, a JSON part and a binary part), so **P2-36a adds no dependency**. The files that need a library come with the task that brings the library.

| Name            | What                                                                                                                          | Size, roughly | Used in      | From                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------ | -------------------------------------------- |
| `glb-small`     | A site object: 50,000 triangles, two 1,024 px textures                                                                        | 3 MB          | CI           | P2-36a                                       |
| `glb-limit`     | A shell just under 15 MB and a level file just under 4 MB                                                                     | 19 MB         | Full run     | P2-36a                                       |
| `glb-too-heavy` | One file each: over 15 MB, 2,000,000 triangles, 60,000 nodes, 70 textures, a 10,000 px texture                                | —             | CI (refused) | P2-36a                                       |
| `glb-bad`       | One file each: an outside image address, two scenes, a required meshopt extension, a sparse accessor, a JSON length that lies | Small         | CI (refused) | P2-36a                                       |
| `glb-large`     | A heavy object for repacking: 1,200,000 triangles in 4,000 parts, eight 4,096 px textures                                     | 150 MB        | Full run     | P2-36b                                       |
| `plan-small`    | One A1 page, 20,000 line segments and 500 text labels                                                                         | 1 MB          | CI           | P2-36c                                       |
| `plan-large`    | Forty A0 pages, 250,000 line segments and 5,000 labels on each, one page with no fonts inside                                 | 40 MB         | Full run     | P2-36c                                       |
| `plan-bad`      | Not a PDF. A PDF with no page 3 when page 3 is asked.                                                                         | Small         | CI (refused) | P2-36a for the PDF route, P2-36c for drawing |

`plan-*` files are made with `pdf-lib` (1.17.1, MIT), a development dependency of `tests/perf` only, under the same pin rule.

**An I3S test service.** A building scene layer cannot be made by a script: it needs ArcGIS Pro. So:

- **The full run, stage 2,** uses a public sample building scene layer that Esri hosts for its SDK samples. Its address is a test setting. It holds no Innovo data and needs no credential. This part needs the internet and is not a CI gate.
- **Real numbers** for Innovo's own layers come from test T3 in P2-21 (the first published model) and from production telemetry.
- **CI** tests the access path against the fake ArcGIS of P2-21 only: one token call for many viewers, and the time of the access answer.
- Serving an unpacked scene layer from a plain file server (test T11 of `02`) is not verified, so the plan does not lean on it.

### 8.3 The two runs

| Run           | Command           | When                                                                                              | Time             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ----------------- | ------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CI, small** | `pnpm perf:check` | On every push, in its own CI job. Part of the definition of done of every `bim` task.             | Under 4 minutes  | Makes the small files. Runs the check (and later the repacking and the drawing) against Azurite. Gates on: every limit and reject code of sections 2.5, 5.2 and 5.6; every header of section 6.2; **a repeat request gets 304 with no body and makes no storage call**; a missing or wrong ticket gets 401 with `no-store`, also when the browser already holds the file; no content answer is compressed wrongly; the byte and request budgets for a first view. |
| **Full**      | `pnpm perf:full`  | On demand. Before the freeze, at each rehearsal, and before any release that touches these parts. | About 30 minutes | Loads the larger files through the real API 20 times per case, cold and warm, on the office and site 4G profiles, and once more on the weak site profile. Gates on the 75th percentile, reports the 95th. Writes the report.                                                                                                                                                                                                                                      |

**The CI job.**

- It is its own job in `.github/workflows/ci.yml`, so it does not slow the main job.
- It is **skipped only when the very same inputs have already passed**, with the content-hash marker pattern that the mock API checks use (P2-34): an empty marker in the Actions cache whose key is the hash of the inputs, looked up by exact key only, and saved by the last step of a green run. The inputs here are `apps/api/src/modules/bim/**`, `apps/api/src/common/blob/**`, `apps/api/src/common/tickets/**`, `apps/worker/src/jobs/bim-check/**`, `apps/worker/src/jobs/bim-source-sync/**`, `packages/shared/src/schemas/bim.ts`, `tests/perf/**`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.nvmrc` and the workflow file.
- A changed input is another key, so a change can never look unchanged. A miss runs the checks.

**Tools.**

- **Playwright** (already in the repository) drives Chromium. Through the browser's own debugging protocol the run sets the network profile and the processor slow-down of section 2.1. A Playwright trace is saved for every failed case.
- **Not Lighthouse.** Lighthouse scores a page load. Our waits start at a click inside a page that is already open, and end at an event of the 3D view. Timing marks measure that directly.
- `tests/perf` becomes a workspace package (one line in `pnpm-workspace.yaml`) when P2-36a builds it.

**Two stages**, because the viewer is the frontend team's work:

| Stage       | When                      | Needs                                                                                                                                                                                                        | Measures                                                                                                      | Gates                                                                                                                           |
| ----------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **Stage 1** | P2-36a, before the freeze | No viewer. A bare test page with no ArcGIS downloads the GLB files (and later the tiles) through the real routes. Hard rule 7 is kept: nothing outside `apps/web/src/components/map/arcgis/` imports ArcGIS. | Bytes, requests, preflights, 304 answers, transfer times per profile                                          | **Bytes, requests and 304 answers only.** The headline rows of section 2.3 are not measured yet, because nothing draws a model. |
| **Stage 2** | When F-3 lands            | The real web app, a production build                                                                                                                                                                         | Every row of section 2.3 through the timing marks, first 3D use, and on the office laptop the frame rate rows | The 75th percentile of section 2.3. The tablet rows of section 2.4 stay "real tablet only".                                     |

### 8.4 The report

`pnpm perf:full` writes `tests/perf/out/report.md` and `report.json` (not committed; kept as a CI artifact when run there).

| Case               | Profile   | Cache | Measure                | Budget 75th / 95th | Got 75th / 95th | Result |
| ------------------ | --------- | ----- | ---------------------- | ------------------ | --------------- | ------ |
| `glb-limit`, shell | Site 4G   | Cold  | Bytes to first visible | 3 MB               | …               | …      |
| `glb-limit`, shell | Site 4G   | Warm  | Body bytes on a repeat | 0 (a 304)          | …               | …      |
| `glb-limit`, shell | Weak site | Cold  | Transfer time          | reported           | …               | —      |

- A row fails when its gated value is over its budget.
- The summary of the newest full run is copied into `docs/14-testing-quality.md` by the person who ran it, with the date, the machine and the commit.
- A failed row before the freeze is a finding for the orchestrator, with the trace.

### 8.5 Production telemetry

**The marks** (guidance for the frontend team; the names are fixed so the test and production agree):

| Mark                  | When                                             |
| --------------------- | ------------------------------------------------ |
| `model.open`          | The user picks "3D model"                        |
| `model.access`        | The access answer has arrived                    |
| `model.first_visible` | The Overview, the preview or the shell is drawn  |
| `model.full_detail`   | The view reports it is no longer updating        |
| `model.level`         | A level was picked, and its full detail is drawn |
| `plan.open`           | The user opens a drawing                         |
| `plan.first_view`     | The tiles of the fitting level are all drawn     |
| `plan.zoom`           | A zoom or pan step is sharp again                |

Sent with each: the time since the matching `open`, and these fields only. Every number has a bound, and a value outside it is refused.

| Field                     | Values and bounds                                                                                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ms`                      | A whole number, 0 to 600,000                                                                                                                                                           |
| `delivery`                | `arcgis_scene_layer`, `blob_glb`, `plan`                                                                                                                                               |
| `cache`                   | `cold`, `warm`, `first_3d_use`. Warm means the browser's resource timing shows that fewer bytes travelled than the body holds (a 304). This needs `Timing-Allow-Origin` (section 6.2). |
| `network`                 | The browser's own network class when it gives one, else `unknown`. One of a fixed list.                                                                                                |
| `device`                  | `phone`, `tablet`, `desktop` (the existing breakpoints)                                                                                                                                |
| `bytes`                   | Bytes transferred until the mark. A whole number, 0 to 2,147,483,647.                                                                                                                  |
| `fps`                     | Once per model session: the average frame rate of the user's own first 10 seconds of movement. 0 to 240.                                                                               |
| `usedMemoryMb`, `quality` | Once per model session, from the SceneView. 0 to 16,384, and 0 to 1.                                                                                                                   |
| `resource`                | The model version id, or the plan id and version. A UUID and a whole number. No names.                                                                                                 |
| `app`                     | The web app's build version. At most 40 characters of a fixed pattern.                                                                                                                 |

**How they travel.**

- The web app has no App Insights script today, and it does not get one. The marks go to our own API: `POST /v1/client-timings`, at most 20 marks a call, with its own small rate limit. The body is checked against a strict schema: an unknown field is refused, and so is a number outside its bound.
- The route is `@AnySignedIn`. `docs/10-api-design.md` lists which routes may be that, so P2-36a adds this route to that list, with the reason: a timing mark belongs to no project.
- **The API does not record who sent a mark.** No user id, no name, no email, no address of the device, no project name: not in the metric, **not in the request log line of this route, and not in the log lines of its rate limit**. The rate limit counts per user in memory and logs only that a limit was hit.
- The API writes each mark as a metric to App Insights (or to its own log on the demo laptop).
- This keeps the browser's content security policy unchanged and works the same on the laptop and in Azure.
- The API and the worker add their own numbers: the `Server-Timing` values of each content answer, how many answers were 304, the time and peak memory of each repacking and drawing step, and the sizes of every published file.

**How they are used.** One saved query per budget row gives the 75th and 95th percentile per week, per `delivery` and `device`. A row over its budget for a week is a finding. No alert is built now (Ahmed, 2026-12-22: no alerts yet).

---

## 9. Risks and open questions

### 9.1 Risks

| #    | Risk                                                                                                                  | Effect                                                                                                                                             | What we do                                                                                                                                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-1  | ArcGIS Online is slower from the UAE than we hope (region, TV-6), or its cache does not survive a token change (TV-4) | Route A1 misses the site budgets. We cannot fix Esri's servers.                                                                                    | Measure with the first real layer (P2-21). Overview first. If a contract needs it: route A2, in-country.                                                                                                                   |
| R-2  | A real Revit model has no exterior shell elements, so the layer has no Overview                                       | A slow first view for that model                                                                                                                   | The check job warns. The publisher fixes it in the model or accepts the warning.                                                                                                                                           |
| R-3  | The SDK's glTF loader does not ask through the SDK's request function, so the interceptor never runs (TV-8)           | Route B cannot show a file from our own download until the content security policy allows `blob:`, after a security review                         | Tested in ten minutes by the frontend team before F-3 builds on it. Route A1 is not affected. Route B is the small door.                                                                                                   |
| R-4  | `pdfjs-dist` in Node is too slow, draws a real sheet wrongly, or swaps fonts visibly (TV-14)                          | Plans take long to become ready, or look wrong                                                                                                     | The second candidate (PDFium). "Open original" always shows the true PDF.                                                                                                                                                  |
| R-5  | The slowed laptop does not match a real tablet                                                                        | The site numbers are too kind or too harsh, and the tablet rows of section 2.4 are not measured at all                                             | Measure one real tablet once (Q409) and correct the factor. Until then those rows are targets.                                                                                                                             |
| R-6  | Repacking changes how a model looks (quantising, texture resize)                                                      | A site object looks coarser than the upload                                                                                                        | The limits are settings. The size report shows what was done, with the quantisation step. The full mesh is never simplified.                                                                                               |
| R-7  | The repacking and drawing libraries read untrusted files, partly with native code                                     | A crafted file could crash or attack the process                                                                                                   | Section 5.8: the scan first, a child process with no credentials, memory watched from outside, attempts counted first. Pinned versions under the 7-day rule. Security review of P2-36b and P2-36c. Uploads are admin-only. |
| R-8  | Before P2-36b a shell over 3 MB has no preview                                                                        | "First visible in 6 seconds" on site 4G is missed for such a file                                                                                  | The check report warns (`first_view_slow_on_site`). The demo runs on the laptop, where it does not show. P2-36b fixes it.                                                                                                  |
| R-9  | The demo room's network is slow                                                                                       | Route A1 is slow in the demo. GLB files and plans are local and are not affected.                                                                  | The pre-demo checklist: test on the room's network, and open every model once so it is warm.                                                                                                                               |
| R-10 | A shared tablet with one browser profile                                                                              | Through the app, the second person gets nothing: every use is checked. With the device and the tools, the cache store on disk could still be read. | The sign-out call clears the cache (rule C-7). One line in the site tablet guidance.                                                                                                                                       |
| R-11 | Asking before every use costs too much on a slow network or without HTTP/2                                            | The warm rows miss, most likely "zoom or pan step"                                                                                                 | HTTP/2 is required (section 6.4). The tile-only fallback of section 6.2.                                                                                                                                                   |
| R-12 | The Autodesk viewer (route D) is proposed as the default in ADR 0025, with A1 optional and B the fallback             | Parts of sections 4, 5 and 7 then apply to fewer projects                                                                                          | The budgets, the delivery rules and the test are stated for the user and hold for any route. P2-36b is built when asked.                                                                                                   |

### 9.2 To verify: route B, delivery and the plans

Section 4.3 has TV-1 to TV-7 for route A1. These are the rest. They are written into Q408 and Q410.

| #     | Not verified                                                                                                                                                                                           | How to verify                                                                                                           | If the answer is bad                                            |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| TV-8  | That the SDK's glTF loader asks for a GLB address through the SDK's request function, so an interceptor's `before` runs. (That a value returned from `before` is used as the answer is verified, S13.) | A ten-minute test page by the frontend team, with a file from `glb-small`, under the production content security policy | Risk R-3                                                        |
| TV-9  | That tablet browsers keep a 15 MB cache entry between sessions under `private, no-cache`                                                                                                               | The warm case of the full run on one real tablet, a day apart                                                           | The Cache API of section 6.6, with the same ask-first rule      |
| TV-10 | That a KTX2 texture in a GLB file lowers memory on a tablet in the SDK. (That the SDK reads `KHR_texture_basisu` is verified, S1.)                                                                     | Load one public sample glTF file that exists with and without KTX2 textures, and read `usedMemory`                      | `bim.glb_ktx2` stays off for good                               |
| TV-11 | That the Container Apps ingress serves **HTTP/2** to browsers, and passes `ETag`, `If-None-Match`, a 304, `Range` and `Content-Length` untouched. **Required.**                                        | One request of each kind against the first Azure deployment                                                             | The tile fallback of section 6.2, and Q410 is reopened          |
| TV-12 | That repacking gives the same bytes for the same input                                                                                                                                                 | Run it twice in the CI check and compare the hashes                                                                     | Nothing breaks. The cache key is the address.                   |
| TV-13 | How the chosen tile viewer takes a renewed token without reloading the picture                                                                                                                         | The frontend team, with the viewer they choose                                                                          | Tiles already drawn stay. Only new tiles need the new token.    |
| TV-14 | The drawing time, the look and the font substitution of `pdfjs-dist` in Node on dense A0 sheets, on Windows and Linux                                                                                  | Draw `plan-large` with both candidates in P2-36c                                                                        | The second candidate, PDFium                                    |
| TV-15 | That `Clear-Site-Data: "cache"` empties the HTTP cache of the API's origin in the browsers Nexus supports                                                                                              | One sign-out per browser in stage 2, then a repeat load that must be cold                                               | The user-guide line for shared tablets carries the weight alone |

### 9.3 Questions

They are in `docs/open-questions.md` under the same numbers.

| #    | Question                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | For                           | Status                                    |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------- |
| Q400 | V-13 and Q366: how is a GLB file fetched so that the cache works? Option 7 of section 6.1: a stable address, the ticket in a header, `private, no-cache` and a 304 at every use.                                                                                                                                                                                                                                                                                                                                     | Orchestrator                  | Answered (orchestrator, 2026-12-23)       |
| Q401 | Which budgets and size limits apply? Section 2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Architect                     | Answered (architect, 2026-12-23)          |
| Q402 | Draco or meshopt? Draco: the SDK lists it and does not list meshopt.                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Architect                     | Answered (architect, 2026-12-23)          |
| Q403 | PDF.js in the browser or tiles from the worker? Tiles, from P2-36c. The PDF is kept.                                                                                                                                                                                                                                                                                                                                                                                                                                 | Architect                     | Answered (architect, 2026-12-23)          |
| Q404 | Does the repacking make KTX2 textures? Not in the first version. Uploaded KTX2 passes through.                                                                                                                                                                                                                                                                                                                                                                                                                       | Architect                     | Answered (architect, 2026-12-23)          |
| Q405 | Which browser cache? The HTTP cache, asking before every use. The Cache API only if under 80% of repeat visits are warm, and then with the same rule.                                                                                                                                                                                                                                                                                                                                                                | Architect                     | Answered (architect, 2026-12-23)          |
| Q406 | **A CDN or Azure Front Door in front of the API for model content?** Recommended: no (section 6.5). It costs a monthly fee and cannot cache private files.                                                                                                                                                                                                                                                                                                                                                           | **Ahmed (hosting cost)**      | Open                                      |
| Q407 | Not verified for route A1: TV-1 to TV-7 of section 4.3.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Team (P2-21)                  | Open. Answered with the first real layer. |
| Q408 | Not verified for route B and the plans: TV-8, TV-9, TV-10, TV-12, TV-13, TV-14 and TV-15 of section 9.2.                                                                                                                                                                                                                                                                                                                                                                                                             | Team (P2-36a, b, c), frontend | Open                                      |
| Q409 | Which device is the reference tablet? Any one mid-range tablet the team can borrow for an hour. Until then the site processor is the laptop slowed 4 times, and the tablet rows of section 2.4 are targets.                                                                                                                                                                                                                                                                                                          | Architect                     | Answered (architect, 2026-12-23)          |
| Q410 | **Hosting stage, when Ahmed opens it.** (1) HTTP/2 at the ingress is required (TV-11). (2) Repacking and drawing need about 2 GiB of memory and one processor core for minutes: proposed as their own Container Apps job, started per file, not inside the polling worker. (3) The worker image may need the jemalloc allocator for `sharp`, to be checked. (4) Roughly 100 to 200 GB of Blob storage for plans at 500 sites. (5) Optional: serve the API under the web app's origin, which removes every preflight. | **Ahmed (hosting cost)**      | Open. Not needed for the laptop demo.     |
| Q411 | How do timing marks reach App Insights? Through `POST /v1/client-timings` on our API, with no user data.                                                                                                                                                                                                                                                                                                                                                                                                             | Architect                     | Answered (architect, 2026-12-23)          |

---

## 10. What changes in other documents

### 10.1 The list

| Document                          | Change                                                                                                                                                                                                  | Done by              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `05-architecture.md`              | A pointer in section 7.2. V-13 marked resolved in section 14. **Sections 9.6 and 12.4: the delivery parts** (the cache header, the header-only ticket, who downloads the file). ADR 0023 in section 15. | This change          |
| `openapi-phase2.yaml`             | **The delivery parts:** the cache header of the two content routes, `sizeBytes` described as the served size, no ticket in the query, `no-store` on the error answers, no byte ranges for GLB.          | This change          |
| ADR 0023 (new, proposed)          | The decisions of this file                                                                                                                                                                              | This change          |
| `docs/sprints/P2.md`              | Performance lines on P2-08, P2-09, P2-12, P2-21, P2-24, P2-28, P2-30 and P2-32. The tasks P2-36a, b and c. The schedule and the estimate.                                                               | This change          |
| `docs/open-questions.md`          | Q400 to Q411. Q366 answered.                                                                                                                                                                            | This change          |
| `@nexus/shared` (the zod schemas) | The same delivery parts. **Left for P2-09**, which builds the routes, and noted there. `unsupported_feature` and `too_complex` by P2-08.                                                                | P2-09, P2-08         |
| `openapi-phase2.yaml`, the rest   | The sign-out route (P2-09), the timing route (P2-36a), `preview` and `optimise_failed` (P2-36b), `tiles`, the tile route and `render_failed` (P2-36c)                                                   | Each task            |
| `05-architecture.md`, the rest    | Sections 7.2 ("Nexus only checks") and 8.6 (settings, `bim.floor_plan.render`) follow ADR 0023                                                                                                          | P2-08, P2-28, P2-36b |
| `docs/04-tech-stack.md`           | The libraries of sections 5.7 and 7.4, as pinned                                                                                                                                                        | P2-36b, P2-36c       |
| `docs/10-api-design.md`           | The timing route in the `@AnySignedIn` list. The sign-out route.                                                                                                                                        | P2-36a, P2-09        |
| `docs/14-testing-quality.md`      | `pnpm perf:check` in the definition of done of `bim` tasks. The two runs and the newest report.                                                                                                         | P2-36a               |
| `docs/guide/user-guide.md`        | One line for shared site tablets                                                                                                                                                                        | P2-27                |
| `docs/runbooks/bim-conversion.md` | The checklist of section 4.1                                                                                                                                                                            | P2-21                |
| `docs/runbooks/laptop-demo.md`    | The pre-demo lines of P2-24                                                                                                                                                                             | P2-24                |

### 10.2 What the review changed (2026-12-23)

The first draft of this file was reviewed the day it was written. The orchestrator decided the points below.

| Point             | Before                        | Now                                                                                                                                                                                                                                                 |
| ----------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cache rule        | A year-long `immutable` cache | `private, no-cache` with a strong ETag from the address: asked and checked at every use (sections 6.1, 6.2)                                                                                                                                         |
| HTTP/2            | Nice to have                  | Required at the ingress (section 6.4)                                                                                                                                                                                                               |
| The child process | "No network", a heap limit    | No credentials, memory watched from outside, attempts counted first, a claim timer, a Container Apps job proposed (section 5.8)                                                                                                                     |
| The first step    | A library read the file       | Our own scan of the JSON part before any library (section 5.2)                                                                                                                                                                                      |
| The schedule      | Repacking before the freeze   | Repacking (P2-36b) when asked (orchestrator, 2026-12-23). The tiles (P2-36c) only for drawings that are not in Forma. Before the freeze: the headers, the scan with check-only limits in P2-08, and the stage 1 test. The lane's slack day is back. |
| What is gated     | Every row, both percentiles   | Before the freeze: bytes, requests and 304 answers. Later: the 75th percentile. Tablet rows: a real tablet only.                                                                                                                                    |
| Who decides       | Ahmed                         | The orchestrator decides application ADRs. Ahmed keeps the two hosting cost questions, Q406 and Q410.                                                                                                                                               |

**A note on the task number.** The request for this design named the new task P2-35. `P2.md` already has a P2-35 ("BIM team answers, then design check"). So the tasks are **P2-36a, P2-36b and P2-36c**.

---

## 11. Sources

Read on 2026-12-23. Where a line in this file rests on something that is not in these pages, it is marked "to verify".

| #   | Source                                                                                                                                                                                                                                                                                                                                                                                                                                              | Used for                                                                                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | Esri, ArcGIS Maps SDK for JavaScript, `meshUtils`, "Supported glTF features": <https://developers.arcgis.com/javascript/latest/references/core/geometry/support/meshUtils/>                                                                                                                                                                                                                                                                         | glTF 2.0 only, a single scene, Draco, KTX2 / Basis, texture transform, unlit; no animations, skins, cameras, points or lines; meshopt not listed. **Checked again by the reviewer, 2026-12-23.** |
| S2  | Esri Community, "Rendering Draco Compressed GLTF models" (staff reply): <https://community.esri.com/t5/arcgis-online-questions/rendering-draco-compressed-gltf-models/m-p/1660922>                                                                                                                                                                                                                                                                  | Draco in glTF since version 4.34; it does not lower memory use. Read through a search result, not the page itself.                                                                               |
| S3  | Esri, "3D object workflows": <https://developers.arcgis.com/javascript/latest/3d-object-workflows/>                                                                                                                                                                                                                                                                                                                                                 | Only glTF loads directly; a directly loaded model has no levels of detail                                                                                                                        |
| S4  | Esri, ArcGIS Pro, "Create Building Scene Layer Content": <https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/create-building-scene-layer-package.html>                                                                                                                                                                                                                                                                        | The tool's parameters, the four texture choices, filters in the package, empty categories removed                                                                                                |
| S5  | Esri, ArcGIS Maps SDK for JavaScript, `BuildingSceneLayer`: <https://developers.arcgis.com/javascript/latest/references/core/layers/BuildingSceneLayer/> and `BuildingFilter`: <https://developers.arcgis.com/javascript/latest/references/core/layers/support/BuildingFilter/> and `BuildingFilterBlock` (the advice on one block per mode): <https://developers.arcgis.com/javascript/latest/references/core/layers/support/BuildingFilterBlock/> | Overview and Full Model, disciplines and categories, filters, `outFields`, `loadAll`                                                                                                             |
| S6  | Esri, `SceneView`: <https://developers.arcgis.com/javascript/latest/references/core/views/SceneView/> and `SceneViewPerformanceInfo`: <https://developers.arcgis.com/javascript/latest/references/core/views/3d/support/SceneViewPerformanceInfo/>                                                                                                                                                                                                  | Quality profiles, the memory limit, `usedMemory`, `totalMemory`, `quality`; marked experimental                                                                                                  |
| S7  | Esri, ArcGIS Pro, "Create 3D Object Scene Layer Content": <https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/create-3d-object-scene-layer-package.html>                                                                                                                                                                                                                                                                      | The same texture choices; the KTX2 time warning                                                                                                                                                  |
| S8  | Esri, ArcGIS Pro help, "Building scene layer": <https://doc.esri.com/en/arcgis-pro/3.8/help/mapping/layer-properties/building-scene-layer-in-arcgis-pro.html>                                                                                                                                                                                                                                                                                       | The Overview is optional and comes from exterior shell elements; category layers are 3D object layers. Read through a search result.                                                             |
| S9  | Esri, I3S specification: <https://github.com/Esri/i3s-spec> and its building scene layer page: <https://github.com/Esri/i3s-spec/blob/master/docs/1.8/BSL_ReadMe.md>                                                                                                                                                                                                                                                                                | Sublayers, node pages, per-node resources, Draco geometry, Basis textures in KTX2                                                                                                                |
| S10 | Esri, ArcGIS Online, "Best practices for scene performance": <https://doc.esri.com/en/arcgis-online/latest/reference/best-practices-scene-performance.html>                                                                                                                                                                                                                                                                                         | A dozen layers or fewer, do not split a layer, shadows, memory per layer                                                                                                                         |
| S11 | glTF Transform: <https://gltf-transform.dev/>, its functions: <https://gltf-transform.dev/functions.html>, its source: <https://github.com/donmccurdy/glTF-Transform>                                                                                                                                                                                                                                                                               | The function list, MIT licence, Draco, texture resize with sharp                                                                                                                                 |
| S12 | sharp, output options: <https://sharp.pixelplumbing.com/api-output/>                                                                                                                                                                                                                                                                                                                                                                                | The `tile` output and the WebP options                                                                                                                                                           |
| S13 | Esri, request types (`RequestInterceptor`): <https://developers.arcgis.com/javascript/latest/references/core/request/types/> and `config`: <https://developers.arcgis.com/javascript/latest/references/core/config/>                                                                                                                                                                                                                                | What an interceptor's `before` may return; headers on a request. **Checked again by the reviewer, 2026-12-23.**                                                                                  |
| S14 | Microsoft, "Azure Front Door POP locations by region": <https://learn.microsoft.com/en-us/azure/frontdoor/edge-locations-by-region>                                                                                                                                                                                                                                                                                                                 | Dubai is the listed metro in the UAE. **Checked again by the reviewer, 2026-12-23.**                                                                                                             |
| S15 | Microsoft, "Caching with Azure Front Door": <https://learn.microsoft.com/en-us/azure/frontdoor/front-door-caching>                                                                                                                                                                                                                                                                                                                                  | `private` is not cached; a request with an `Authorization` header is not cached unless the answer has `must-revalidate`, `public` or `s-maxage`. **Checked again by the reviewer, 2026-12-23.**  |
| S16 | Mozilla, PDF.js, "Frequently Asked Questions": <https://github.com/mozilla/pdf.js/wiki/Frequently-Asked-Questions>                                                                                                                                                                                                                                                                                                                                  | Range requests; a document can be shown before it is fully loaded                                                                                                                                |
| S17 | Mozilla, PDF.js API (`getDocument` parameters): <https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib.html>                                                                                                                                                                                                                                                                                                                                   | `rangeChunkSize` (65,536), `disableRange`, `disableStream`, `disableAutoFetch`                                                                                                                   |
| S18 | OpenSeadragon, options: <https://openseadragon.github.io/docs/OpenSeadragon.html>                                                                                                                                                                                                                                                                                                                                                                   | `loadTilesWithAjax`, `ajaxHeaders`, custom tile sources                                                                                                                                          |
| —   | The npm registry (`npm view`, 2026-12-23)                                                                                                                                                                                                                                                                                                                                                                                                           | Versions and licences in sections 5.7, 7.4, 7.5 and 8.2                                                                                                                                          |
