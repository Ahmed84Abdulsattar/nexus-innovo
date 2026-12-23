# Phase 2 · 06 · Fast loading of 3D models and floor plans

- **Status:** proposal for review, 2026-12-23. Nothing here is built.
- **Why:** Ahmed, 2026-12-23: "we want also to make sure that the models will work and read fast and we will not find it slow in loading".
- **Scope:** every Innovo project. Route A1 (ArcGIS building scene layer), route B (an uploaded GLB file), the floor plans, and a note for the later route D (the Autodesk viewer).
- **Author:** architect.
- **Goes with:** `05-architecture.md` sections 7.2, 9.5, 9.6, 11.5, 12.4 and 14 (V-13), ADR 0018, ADR draft 0023, the task P2-36 in `docs/sprints/P2.md`, questions Q400 to Q411 in `docs/open-questions.md`.
- **Who reads what:** Ahmed: sections 1, 2 and 9. Backend and worker builders: sections 3 to 8. The named person who publishes models: section 4. Frontend engineers: sections 4.4, 5.6, 6.6, 7.5 and 8.5. These are guidance for the frontend team. No agent writes `apps/web` code in this plan.
- **Rule:** if this file disagrees with `05-architecture.md`, the architecture file wins, except for the three points that ADR 0023 changes (section 10).

Contents

1. The short version
2. Budgets
3. Where the time goes
4. Route A1: the building scene layer
5. Route B: the GLB upload pipeline
6. Delivery
7. Floor plans
8. Measurement
9. Risks and open questions
10. What changes in other documents
11. Sources

---

## 1. The short version

- **We set numbers.** Section 2 has a budget for each thing a user waits for, at the 75th and the 95th percentile, on office broadband and on a slow site 4G profile. The headline: a model is visible within 3 seconds in the office and 6 seconds on site, and a floor plan within 1 second and 2.5 seconds.
- **We make the numbers reachable by limiting what is sent.** The first picture of anything must need at most 3 MB. That one rule drives most of the design.
- **Route A1.** Esri streams the model in small pieces, so speed depends on how the layer is published and on what the web app asks for. Section 4 is a publishing checklist and a list of rules for the viewer. Several facts about ArcGIS Online are not verified yet. Each one is marked "to verify" with the way to verify it.
- **Route B.** The worker no longer only checks an uploaded GLB file. It also makes it smaller before it is published: Draco mesh compression, smaller textures, an optional light preview. It refuses a file that is too heavy and writes a size report for the admin.
- **Delivery.** V-13 is resolved. The GLB address is stable and has the version in it. The ticket travels only in a header, on a download that our own viewer wrapper makes. The browser cache then works. The ticket is never in an address.
- **Floor plans.** The worker draws each drawing page once into small WebP tiles. The browser loads a dozen tiles, not a 30 MB PDF. The original PDF is kept and can be opened or downloaded.
- **We measure.** One new task, P2-36, adds a repeatable test with made-up models and drawings, a small check in CI, a full run on demand, and timing marks from real sessions.
- **A CDN is not recommended now.** The users and the hosting are both in the UAE, and Azure Front Door does not cache private content. This is a hosting cost question for Ahmed (Q406).

---

## 2. Budgets

### 2.1 The two profiles

Every budget is given for two profiles. The test (section 8) sets them exactly, so a run can be repeated.

| Profile    | Network                                         | Device                                                                                                                                        | Stands for                                     |
| ---------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| **Office** | 50 Mbit/s down, 10 Mbit/s up, 20 ms round trip  | A business laptop with built-in graphics and 16 GB of memory. No slow-down.                                                                   | Office broadband, and the demo laptop          |
| **Site**   | 9 Mbit/s down, 1.5 Mbit/s up, 170 ms round trip | A mid-range tablet: 3 to 4 GB of memory, a 2021 or newer mid-range chip. In the test: the reference laptop with the processor slowed 4 times. | A tablet on site 4G with a weak or busy signal |

- The site profile is slow on purpose. Mobile networks in the UAE are usually much faster than this. A site cabin, a basement or a tower core is not.
- "Slowed 4 times" is a stand-in until one real tablet has been measured once (Q409). The tablet's own numbers then replace the stand-in.

### 2.2 What the words mean

| Word              | Meaning                                                                                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Start**         | The user picks "3D model", picks a level, or opens a drawing. The project page is already open and the user is signed in.                                        |
| **First visible** | The first frame in which the model can be seen: the Overview of a scene layer, or the preview or the shell of a GLB version.                                     |
| **Full detail**   | Everything for the view the user asked for is drawn and nothing is still loading: the default view, or the chosen level.                                         |
| **Cold**          | The browser has nothing of this model or drawing in its cache. The 3D part of the app has not been used in this browser before.                                  |
| **Warm**          | The same user opened the same version before, in the same browser. For route A1: within the life of the same ArcGIS token, until TV-4 is answered (section 4.3). |
| **75th, 95th**    | Of 100 loads, 75 are at least this good, and 95 are at least this good. In the test: of 20 runs. In production: of the sessions of a week.                       |

### 2.3 Time budgets

Each cell is "75th percentile / 95th percentile".

| What the user waits for                            | Office, cold | Office, warm  | Site, cold  | Site, warm  |
| -------------------------------------------------- | ------------ | ------------- | ----------- | ----------- |
| **Model: first visible**                           | 3 s / 5 s    | 1.5 s / 2.5 s | 6 s / 10 s  | 3 s / 5 s   |
| **Model: full detail of the default view**         | 8 s / 12 s   | 4 s / 6 s     | 20 s / 30 s | 8 s / 12 s  |
| **Model: another level picked, to full detail**    | 2 s / 4 s    | 1 s / 2 s     | 5 s / 8 s   | 2 s / 4 s   |
| **Floor plan: the whole sheet readable on screen** | 1 s / 2 s    | 0.5 s / 1 s   | 2.5 s / 4 s | 1 s / 2 s   |
| **Floor plan: one zoom or pan step, sharp again**  | 0.5 s / 1 s  | 0.3 s / 0.5 s | 1.5 s / 3 s | 0.5 s / 1 s |

Why these numbers:

- **3 seconds in the office** is stricter than test T3 of `02`, which asked for a first view under 5 seconds on office Wi-Fi. T3's 5 seconds is our 95th percentile.
- **6 seconds on site** is what the byte budget allows. At 9 Mbit/s about 1.1 MB arrives each second. One second goes to the access call and the first answers. That leaves about 4 seconds of download before a slow device needs its last second to draw, so the first picture may cost at most **3 MB**.
- **20 seconds for full detail on site** allows about 15 MB after the first picture, plus unpacking. That is where the 15 MB file limit of route B comes from.
- **A floor plan in 1 second** is possible because the first view is about a dozen small tiles (section 7), not the file.
- The same budgets apply to a later route D. They are stated for the user, not for a technology.

### 2.4 Frame rate and memory

| Measure                                                                     | Office laptop                   | Site tablet                     |
| --------------------------------------------------------------------------- | ------------------------------- | ------------------------------- |
| **Frame rate while orbiting** (the average over a 10 second scripted orbit) | 50 fps or more / 30 fps or more | 30 fps or more / 20 fps or more |
| **Longest single frame during the orbit**                                   | 100 ms / 250 ms                 | 200 ms / 500 ms                 |
| **Memory the SceneView reports as used** (`performanceInfo.usedMemory`)     | not a limit                     | 500 MB or less / 700 MB or less |
| **Quality the SceneView reports** (`performanceInfo.quality`, 1 is full)    | 1 / 1                           | 1 / 0.8 or more                 |
| **Reloaded tabs or lost graphics contexts in a 5 minute session**           | none                            | none                            |

- Each cell is again "75th / 95th percentile". For a frame rate, the 95th percentile is the slow end: 95 of 100 sessions reach at least that rate.
- The SDK holds its own memory limit and lowers the detail when it is reached. `quality` below 1 says that happened (source S6). So the memory budget is checked together with `quality`.
- `performanceInfo` is marked experimental by Esri and is meant for debugging (S6). We read it in tests and as a telemetry number. Nothing in the app depends on it.
- The 500 MB figure is our working number for a tablet with 3 to 4 GB of memory. It is not from Esri. `02` (risk R4) notes that the SDK asks for 4 GB on mobile. It is checked on a real tablet (Q409).

### 2.5 Size limits for each route

These are the limits that make the time budgets reachable. "Refuse" means the version or the plan fails its check with a fixed code and is never shown. "Warn" means the admin sees a warning in the check report and may still publish.

**Route A1, building scene layer.** Esri builds and hosts the layer, so Nexus can check only what the layer description and the item say.

| What                                            | Warn                           | Refuse                                         |
| ----------------------------------------------- | ------------------------------ | ---------------------------------------------- |
| The layer has no Overview                       | Yes: "first view will be slow" | No                                             |
| The item's size, as ArcGIS reports it (TV-7)    | Over 2 GB                      | No                                             |
| Sublayers in the layer                          | Over 150                       | No                                             |
| Bytes before first visible, measured in test T3 | Over 3 MB                      | No. A finding for the publisher (section 4.1). |

**Route B, an uploaded GLB file.** The settings are deploy-only, like the other `bim.*` settings.

| What                                               | Setting                          | Warn         | Refuse                            |
| -------------------------------------------------- | -------------------------------- | ------------ | --------------------------------- |
| Uploaded file                                      | `bim.max_file_bytes`             | —            | Over 200 MB                       |
| Served file, after the pipeline                    | `bim.glb_max_served_bytes`       | Over 8 MB    | Over 15 MB                        |
| Preview file                                       | `bim.glb_preview_max_bytes`      | —            | Never over 2 MB                   |
| Triangles in one file                              | `bim.glb_max_triangles`          | Over 500,000 | Over 1,500,000                    |
| One texture, longest side, as uploaded             | `bim.glb_max_texture_px_in`      | —            | Over 8,192 px                     |
| One texture, longest side, as served               | `bim.glb_texture_px`             | —            | Resized to 2,048                  |
| All textures of one file together, as served       | `bim.glb_max_texture_megapixels` | —            | Over 16 megapixels after resizing |
| Nodes in one file                                  | `bim.glb_max_nodes`              | —            | Over 50,000                       |
| Draw calls (primitives) in one file, after joining | `bim.glb_warn_primitives`        | Over 1,000   | No                                |

- `bim.max_file_bytes` goes down from 500 MB to 200 MB. Route B is for small site objects (ADR 0018). A file that needs more than 200 MB is a building, and a building goes through route A1.
- `bim.max_version_bytes` (2 GiB) and `bim.max_files_per_version` (200) do not change. The viewer never loads a whole version at once: it loads the shell, then one level at a time.
- The numbers are starting values. P2-36 measures them and may change a setting. It does not change the budgets of section 2.3.

**Floor plans.**

| What                                       | Setting                         | Limit                                     |
| ------------------------------------------ | ------------------------------- | ----------------------------------------- |
| The PDF file                               | `bim.max_plan_bytes` (existing) | 50 MB. Over it: refused, `too_large`.     |
| Bytes for the first view                   | —                               | 500 KB, in at most 14 requests            |
| One tile                                   | `bim.plan_tile_px`              | 512 × 512 px, WebP                        |
| The sharpest level of a page, longest side | `bim.plan_max_px`               | 16,384 px                                 |
| Drawing resolution of the sharpest level   | `bim.plan_render_dpi`           | 200 dots per inch of paper                |
| Time to draw one page in the worker        | `bim.plan_render_timeout_s`     | 300 s. Over it: refused, `render_failed`. |

**Route D, later.** No limits are set now. Its ADR must show how it meets section 2.3 before it is built.

---

## 3. Where the time goes

A load has five parts. Each part has one owner and one lever.

| Part                             | Route A1                                            | Route B                                                 | Floor plan                          |
| -------------------------------- | --------------------------------------------------- | ------------------------------------------------------- | ----------------------------------- |
| 1. Our API says "you may"        | `POST …/access`: one cached ArcGIS token (ADR 0018) | `POST …/access`: one HMAC, no database call for content | The Entra token and one scope query |
| 2. The 3D part of the app starts | The frontend loads the SceneView only when asked    | The same                                                | Not needed                          |
| 3. Bytes travel                  | From ArcGIS Online, in small nodes. Esri's servers. | From our API, which reads private Blob storage          | From our API, small tiles           |
| 4. The device unpacks            | Draco and textures, done by the SDK                 | Draco and textures, done by the SDK                     | The browser's own image decoder     |
| 5. The device draws              | The SDK, with levels of detail                      | The SDK, with no levels of detail                       | A tile viewer                       |

- For route A1 we control parts 1 and 2, and we influence 3 to 5 through the publishing settings and through what the viewer switches on.
- For route B and the plans we control all five. Section 5 makes parts 3 and 4 small. Section 6 makes part 3 happen once.
- A model loaded directly as glTF has no levels of detail: Esri says "the geometry is loaded and rendered at maximum detail" and that this can slow navigation when many models are drawn (S3). That is why route B has hard limits and route A1 has only warnings.

---

## 4. Route A1: the building scene layer

A building scene layer is delivered as I3S. The layer is a set of sublayers. Each sublayer has pages of nodes, and each node has its own geometry, attribute and texture resources at its own address (S9). The viewer asks only for the nodes it needs for the current view. Nothing downloads the whole model.

### 4.1 Publishing settings that matter (for the named person, in ArcGIS Pro)

These go into `docs/runbooks/bim-conversion.md` with P2-21.

| #   | Setting or step                                                                                                                                                                                          | Why                                                                                                                                                                                                                                                   | Source     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| A   | **Publish a building scene layer, not a 3D object scene layer.** Use "Create Building Scene Layer Content" on the building layer.                                                                        | A building scene layer keeps the model as disciplines and categories, each a sublayer that loads on its own. A single 3D object layer has no such parts, so nothing can be left out.                                                                  | S4, S5, S8 |
| B   | **Make sure the model has an Overview.** The Overview is built from the model's exterior shell elements. If the source has none, no Overview is made.                                                    | The Overview is the fast first picture: "a faster preview of the whole building without loading all interior features". Without it, the first view must load full categories.                                                                         | S5, S8     |
| C   | **Texture Optimization: `ALL`.** The choices are `ALL` (JPEG, DXT and KTX2, for desktop, web and mobile), `DESKTOP` (the default: JPEG and DXT), `MOBILE` (JPEG and KTX2) and `NONE` (JPEG only).        | `ALL` is the only choice that Esri describes as made for desktop, web and mobile together. It takes longer to build: "Optimizations that include KTX2 may take significant time to process". Which texture the browser SDK picks on a tablet is TV-1. | S4, S7     |
| D   | **Output coordinate system: WGS 84 with a supported vertical system** for a global scene, as the tool's page says. Use the same choice for every model of a project.                                     | A layer in another system does not fit the scene and may not draw. One choice per project keeps models aligned.                                                                                                                                       | S4         |
| E   | **Leave out what nobody will look at.** Remove categories with nothing useful in them before publishing (for example detail lines and temporary objects). Empty category layers are removed by the tool. | Every sublayer has its own description, node pages and statistics. Fewer sublayers means fewer requests at the start.                                                                                                                                 | S4         |
| F   | **Keep the building layer's filters.** Filters of the building layer are written into the package.                                                                                                       | The viewer can use the same filters, for example phases.                                                                                                                                                                                              | S4         |
| G   | **Do not ask for a level-of-detail setting.** The tool has none: its parameters are the input, the output, the coordinate system, the transformation, the texture choice and a cloud connection.         | The node tree is built by the tool. We cannot tune it. How coarse the first nodes are is TV-5.                                                                                                                                                        | S4         |
| H   | **One layer per building.** Do not split a building into several layers by level.                                                                                                                        | Esri's advice is to keep the number of layers in a scene small ("a dozen or fewer") and not to split one layer into several. Levels are a filter on the layer (section 4.4), not sublayers.                                                           | S10        |
| I   | **Publish, then measure.** After each publish, open the layer in the test page of T3 and read the bytes and the time to first visible. Write them into the version's note.                               | A model that got heavier is seen at publish time, not by a user on site.                                                                                                                                                                              | Section 8  |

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

| #   | Rule                                                                                                                                                                                                                | Why                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| W-1 | **Load the 3D part only when the user picks it.** The SceneView, the model wrapper and their code are a lazy part of the app. Opening a project page never loads them.                                              | `01` section 6: heavy views load on the project page only, when asked. The 2D map stays fast. |
| W-2 | **Overview first.** Add the layer with the Overview on and the Full Model off. Count "first visible" from here.                                                                                                     | S5: the Overview is the faster preview.                                                       |
| W-3 | **Switch on only what the user asked for.** A level, a discipline or a category switches its sublayers on. The default on a phone is the Overview only (`02` section 6).                                            | A sublayer that is off should cost nothing (TV-2).                                            |
| W-4 | **Levels are a filter.** Use the layer's own filter with the level value from the API (`level.arcgisLevelValue`). Use one filter block per mode: Esri advises against several blocks with the same mode, for speed. | S5.                                                                                           |
| W-5 | **Ask for no attribute fields up front.** Do not set `outFields` to all fields. Read the attributes of one element when the user picks it.                                                                          | S5: "fetching all the values might lead to slower load times".                                |
| W-6 | **Never call anything that loads all sublayers or all features at the start.** `loadAll()` loads every sublayer's description. Call it, if needed for the discipline list, only after "first visible".              | It is one request per sublayer.                                                               |
| W-7 | **One SceneView, destroyed when the user leaves.** Shadows off. The quality profile is the SDK's default for the device (`low` on iPhones, `medium` elsewhere).                                                     | S6, S10: memory is finite per layer, and shadows slow scenes with many objects.               |
| W-8 | **Show progress.** A skeleton with "Loading model…" until first visible, then the picture with a thin "loading detail" bar while the view reports it is updating. For a GLB file the bar is real (section 6.6).     | `01` section 6.                                                                               |
| W-9 | **Send the timing marks** of section 8.5.                                                                                                                                                                           | Without them production cannot be compared with the budget.                                   |

---

## 5. Route B: the GLB upload pipeline

### 5.1 What changes

Today the plan says "Nexus only checks" a GLB file (`05` section 7.2). That stays true for what the model **is**: Nexus never makes a GLB from a Revit file. It changes for how the file is **packed**: the worker's `bim-check` job repacks an uploaded GLB file before it can be published. The uploaded file is never served. ADR 0023 records this.

```mermaid
flowchart LR
  UP["Uploaded GLB in bim-incoming"] --> R["1 Read with limits"]
  R --> M["2 Measure: the size report, part one"]
  M --> G{"3 Over a refuse limit?"}
  G -->|yes| F["Failed with a fixed code. Nothing is served."]
  G -->|no| C["4 Clean: remove duplicates and unused parts, weld, join"]
  C --> T["5 Textures: resize to the limit"]
  T --> P["6 Optional preview: simplified copy, small textures"]
  P --> D["7 Draco mesh compression"]
  D --> S["8 Measure again: the size report, part two"]
  S --> H{"9 Served file within the limits?"}
  H -->|no| F
  H -->|yes| W["Write to bim-served. Purge bim-incoming."]
```

### 5.2 Mesh compression: Draco

**Decision: Draco (`KHR_draco_mesh_compression`). Not meshopt.**

| Question                                                        | Draco                                                                                                 | Meshopt (`EXT_meshopt_compression`)                       |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Does the ArcGIS Maps SDK for JavaScript read it in a glTF file? | **Yes.** The SDK's list of supported glTF features names `KHR_draco_mesh_compression` (S1).           | **Not listed** (S1). A file that needs it would not load. |
| Since when                                                      | Reported by Esri staff as new in version 4.34 (S2). Nexus pins `@arcgis/core` 5.1.27, which is later. | —                                                         |
| Used elsewhere in our stack                                     | I3S compresses its geometry with Draco too (S9), so the SDK's decoder is the same kind of work.       | —                                                         |
| Other differences                                               | Not weighed. Only one of the two can be read.                                                         | —                                                         |
| Cost on the device                                              | The geometry is unpacked on the device. It does **not** lower memory use (S2).                        | —                                                         |

- So Draco is the only one of the two the viewer can read. The choice is made by the SDK, not by taste.
- Because Draco does not lower memory, the triangle limit of section 2.5 is counted on the unpacked mesh.
- Settings: `bim.glb_draco_position_bits` = 14, normals 10 bits, texture coordinates 12 bits. Fourteen bits on a 200 m object is a step of about 12 mm, which is finer than a site object needs. P2-36 checks the look on the test models.
- If a later SDK version lists meshopt, nothing forces a change. Draco stays.

### 5.3 Textures

| Step                         | Decision                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resize**                   | Every PNG and JPEG texture with a side over `bim.glb_texture_px` (2,048) is made smaller, keeping its shape. If all textures of a file together are still over 16 megapixels, the limit for that file drops to 1,024, then 512. If it is still over, the file is refused with `too_complex`.                  |
| **Format**                   | A texture stays what it was: JPEG stays JPEG, PNG stays PNG. A PNG with no transparency is written as JPEG. WebP and AVIF are not used: the SDK's list does not name them (S1).                                                                                                                               |
| **KTX2 / Basis, made by us** | **Not in the first version.** The SDK does read `KHR_texture_basisu` (S1), and KTX2 keeps textures compressed in graphics memory, which helps a tablet. But making KTX2 needs an encoder that is not a plain npm package on Windows and Linux alike, and the demo laptop runs the worker without a container. |
| **KTX2 / Basis, uploaded**   | **Accepted as it is.** A file that already carries KTX2 textures keeps them. They are measured from their headers and must already be within the size limits, because the worker does not unpack them.                                                                                                        |
| **Later**                    | The setting `bim.glb_ktx2` (off) is the switch. It is turned on only after TV-10 shows a real saving on a tablet and one encoder is pinned and licence-checked (Q404).                                                                                                                                        |

### 5.4 The optional preview

- A file with more than 200,000 triangles, or a served size over 3 MB, also gets a **preview**: a copy simplified to at most 100,000 triangles, with textures of at most 512 px, Draco-compressed, never over 2 MB.
- The viewer shows the preview first and swaps in the full file when it has arrived (section 6.6). This is what lets a 15 MB file meet "first visible in 6 seconds" on the site profile.
- The full file is **never** simplified. Its triangles are the uploaded ones, welded and quantised. The preview is a loading aid, shown for seconds, and the viewer must never leave it as the final picture without saying so (hard rule 1: we do not show a changed model as the real one).
- If the simplifier cannot reach 2 MB, there is no preview and the report carries the warning `no_preview`.
- Setting: `bim.glb_preview` (on).

### 5.5 What is refused, what is removed

| Found in the file                                                       | What happens                                                                                       | Code                                           |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Not glTF 2.0 binary, or the hash or size is wrong                       | Refused (as planned in P2-08)                                                                      | `bad_glb_header`, `hash_mismatch`, `too_large` |
| A buffer or an image that lives outside the file (an address or a path) | Refused. A served GLB is one self-contained file.                                                  | `unsupported_feature`                          |
| More than one scene                                                     | Refused. The SDK needs a single scene (S1).                                                        | `unsupported_feature`                          |
| A required extension the SDK's list does not name (meshopt among them)  | Refused                                                                                            | `unsupported_feature`                          |
| Over a refuse limit of section 2.5, before or after the pipeline        | Refused                                                                                            | `too_complex`                                  |
| The pipeline fails on the file                                          | Refused. If the job runs out of attempts instead, the version ends with `check_timeout`, as today. | `optimise_failed`                              |
| Animations, skins, cameras                                              | Removed, with a warning. The SDK does not support them (S1).                                       | warning `removed_unsupported`                  |
| Points and lines                                                        | Removed, with a warning. The SDK does not draw them from glTF (S1).                                | warning `removed_points_lines`                 |
| Unused nodes, materials, textures, duplicate data                       | Removed silently. The picture does not change.                                                     | —                                              |

The three new reject codes (`unsupported_feature`, `too_complex`, `optimise_failed`) are added to `MODEL_REJECT_REASONS` in `@nexus/shared` and to the OpenAPI file by P2-36. They are fixed words. No file content is ever put into a code or a log.

### 5.6 The size report

The worker writes it into the version's `check_report` (the column exists). The admin sees it before publishing. P2-36 also prints it in the demo CLI.

```json
{
  "files": [
    {
      "relativePath": "shell.glb",
      "uploaded": {
        "bytes": 148200344,
        "triangles": 912340,
        "vertices": 1630022,
        "primitives": 4310,
        "nodes": 5120,
        "materials": 38,
        "textures": 12,
        "textureMegapixels": 88.1
      },
      "served": {
        "bytes": 9120344,
        "sha256": "…",
        "triangles": 912340,
        "vertices": 688120,
        "primitives": 38,
        "textures": 12,
        "textureMegapixels": 15.2,
        "brotliBytes": null
      },
      "preview": { "bytes": 1380112, "triangles": 99870 },
      "steps": ["dedup", "prune", "weld", "join", "textureResize:2048", "preview", "draco"],
      "warnings": ["served_over_8mb"],
      "durationMs": 41200
    }
  ],
  "limits": { "servedBytes": 15728640, "triangles": 1500000, "textureMegapixels": 16 },
  "tools": { "gltfTransform": "4.5.1", "draco3dgltf": "1.5.9", "sharp": "0.35.6" }
}
```

- The numbers in the example are made up.
- **No new database column for route B.** The served size and hash, and the preview, are in `check_report`. The viewer answer (`parts[]`) gains `sizeBytes` (the served size) and `preview { sizeBytes } | null`, read from the report, so the frontend can draw a real progress bar.
- `bim.file.sha256` stays the hash of the uploaded file, as the admin declared it. The served file has its own hash in the report and as the blob's ETag.

### 5.7 Libraries

All are added to the worker only. Versions are the newest on the npm registry on 2026-12-23. P2-36 pins the exact versions in the pnpm catalogue, lists them in `docs/04-tech-stack.md`, and checks advisories first.

| Library                      | Version | Licence    | Used for                                                                                  |
| ---------------------------- | ------- | ---------- | ----------------------------------------------------------------------------------------- |
| `@gltf-transform/core`       | 4.5.1   | MIT        | Read and write GLB in Node (S11)                                                          |
| `@gltf-transform/extensions` | 4.5.1   | MIT        | The glTF extensions, Draco among them                                                     |
| `@gltf-transform/functions`  | 4.5.1   | MIT        | `dedup`, `prune`, `weld`, `join`, `simplify`, `textureCompress`, `draco`, `inspect` (S11) |
| `draco3dgltf`                | 1.5.9   | Apache-2.0 | The Draco encoder and decoder that glTF Transform calls                                   |
| `meshoptimizer`              | 1.3.0   | MIT        | Only its simplifier, for the preview. Not its compression.                                |
| `sharp`                      | 0.35.6  | Apache-2.0 | Resize textures (S11, S12). Also cuts the floor plan tiles (section 7).                   |

- `sharp` ships a prebuilt copy of the image library libvips, which is under LGPL-3.0. It is used as a separate library and is not changed. P2-36 writes this into the licence list.
- No library here is copyleft in a way that reaches our code. `mupdf` (AGPL-3.0) was looked at for section 7 and is **not** used.
- The glTF Transform command-line tool is not used. The worker calls the functions.

### 5.8 Running it safely

- The file is untrusted, even from an admin. The pipeline runs in a **child process** of the worker with a memory limit (`--max-old-space-size=2048`), a time limit (`bim.glb_optimise_timeout_s` = 600) and no network. One file at a time.
- The Draco code is WebAssembly and runs inside the JavaScript sandbox. `sharp` is native code that reads the PNG and JPEG textures inside the file. That is the reason for the separate process.
- A crash or a kill leaves the version to be picked up again from `bim-incoming`. After three attempts it fails with `check_timeout`. Both are the existing rule of `05` section 11.3.
- A version with many files takes longer than the 10-minute claim of that rule. So the job renews its claim (`check_claimed_at`) after each file.
- A 200 MB GLB needs roughly three times its size in memory while it is open. So the worker needs 2 GiB free for this job. That is a hosting item (Q410). On the demo laptop the job is run with nothing else heavy.
- The same input and the same pinned versions should give the same output bytes. P2-36 tests that (TV-12). If it does not hold, nothing breaks: the served hash is whatever the run produced.

---

## 6. Delivery

### 6.1 V-13 is resolved

**The problem.** `05` planned that the SDK sends our ticket in a header, through a request interceptor. Nobody had proved the SDK does that for GLB files (V-13, Q366). The fallback put the ticket in the address. A ticket lasts 10 minutes, so the address changed every 10 minutes and the browser threw its copy away. "Immutable" was true on paper only.

**The options.**

| #   | Option                                                                                                                                                      | Cache                                                                              | Security                                                                                                                                    | Verdict    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1   | Ticket in the address (the old fallback)                                                                                                                    | Lost every 10 minutes                                                              | A ticket in addresses ends up in history, logs and proxies                                                                                  | Refused    |
| 2   | A signed address that stays the same for a longer window (for example a day)                                                                                | Works inside the window only. A new download every day.                            | A longer-lived secret in an address. Leaks the same ways as option 1, for longer.                                                           | Refused    |
| 3   | A cookie for the content path, set by the access call                                                                                                       | Works                                                                              | The API has no cookies today. It needs the web app and the API on one site, which is a hosting decision. Safari blocks third-party cookies. | Refused    |
| 4   | A link straight to Blob storage (a shared access signature)                                                                                                 | Lost: the signature is part of the address                                         | Storage would need a public endpoint. ADR 0018 keeps storage private.                                                                       | Refused    |
| 5   | An unguessable address with no check at all                                                                                                                 | Works                                                                              | Anyone who gets the address has the file for ever. Access can never be taken away.                                                          | Refused    |
| 6   | **A stable address with the version in it. The ticket only in the `Authorization` header. The download is made by our own viewer wrapper, not by the SDK.** | **Works.** The address never changes for a version, so the browser keeps the file. | **The ticket is never in an address.** Every download from the server is checked. Storage stays private.                                    | **Chosen** |

**How option 6 works.**

1. The wrapper calls `POST …/access` as today and gets `baseUrl`, `ticket` and `expiresAt`. Nothing changes in that answer.
2. The wrapper itself downloads `baseUrl + part.path` with the browser's `fetch`, sending `Authorization: Bearer <ticket>`. The address has no ticket and no query. It is the same for every user and every day, for as long as the version exists.
3. The wrapper hands the bytes to the SDK as a local object address (`blob:`). A served GLB is one self-contained file (section 5.5), so the SDK needs nothing else from the network.
4. The API answers with `Cache-Control: private, max-age=31536000, immutable`. On the next visit the browser's own cache answers the `fetch` without touching the network.

So the SDK never has to send our header, and V-13 no longer matters. Two ways exist to give the SDK the bytes, and the frontend team picks by a ten-minute test (TV-8):

- **The object address**, as in step 3. Simple. Not documented by Esri for this use, so it is "to verify".
- **A request interceptor whose `before` function returns the bytes.** Esri documents this: "A returned value will be used as the response data, which would prevent the request from being sent" (S13). It works only if the SDK's glTF loader goes through the SDK's request function, which is the same doubt as V-13 itself.

If neither worked, the wrapper could not hand its own download to the SDK, and route B would wait for a fix (risk R-3). We do not expect this. The query ticket does not come back in any case.

**What the content route does now.** It accepts the ticket **only** in the `Authorization` header. The "ticket as a query value" fallback is removed from the design and from the OpenAPI file.

**The weighing.**

- **Gained:** the cache works, and a ticket can no longer leak through an address, a log line, a `Referer` header or browser history.
- **Kept:** every request that reaches the server is checked: HMAC, expiry, version. A user who lost access gets no new ticket, so they get no new download.
- **Accepted:** a file that is already in a browser's cache stays there until the browser drops it. A person who had access keeps the bytes they already downloaded. That is true of every file any system ever sends, and the old design had it too for 10 minutes at a time.
- **Accepted, with a note:** on a **shared tablet with one shared browser profile**, a second person could read the first person's cached file with the browser's developer tools, if they know the version's address. The address holds a random version id that only people in the project's scope are ever given. The same shared profile would also share the first person's sign-in, which is the bigger problem. `docs/guide/user-guide.md` gets one line for site tablets: one browser profile per person, or sign out and clear site data on shared devices. A model is project information, not personal data.
- **Not done:** `Vary: Authorization`. It would tie the cached copy to one ticket and bring the 10-minute loss back.

### 6.2 Response headers of the content routes

One table for the three kinds of file our API serves.

| Header or behaviour         | GLB (`/v1/model-content/{versionId}/{path}`)                                                                            | Plan tile                                     | Original PDF                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------ |
| Who may                     | Model ticket in the header                                                                                              | Entra token, `project.read`, project scope    | Entra token, `project.read`, project scope             |
| `Cache-Control`             | `private, max-age=31536000, immutable`                                                                                  | The same (the plan version is in the address) | The same with `?v=`. Without it `private, max-age=60`. |
| `ETag`                      | Strong: the SHA-256 of the served bytes                                                                                 | Strong: from the blob                         | Strong: the stored SHA-256                             |
| `If-None-Match`             | 304 with no body                                                                                                        | 304                                           | 304                                                    |
| `Accept-Ranges: bytes`, 206 | Yes                                                                                                                     | Not needed. Tiles are small.                  | **Yes. Needed** by a PDF reader that loads in parts.   |
| `Content-Length`            | Always. Never chunked.                                                                                                  | Always                                        | Always                                                 |
| `Content-Encoding`          | None, or `br` from a stored copy (section 6.3)                                                                          | **Never**                                     | **Never**                                              |
| `Content-Type`              | `model/gltf-binary`                                                                                                     | `image/webp`                                  | `application/pdf`                                      |
| `X-Content-Type-Options`    | `nosniff`                                                                                                               | `nosniff`                                     | `nosniff`                                              |
| `Content-Disposition`       | None                                                                                                                    | None                                          | `inline`, or `attachment` with `?download=1`           |
| Cross-origin                | The web origin only. `Access-Control-Max-Age: 7200`. Expose `Content-Length`, `Content-Range`, `Accept-Ranges`, `ETag`. | The same                                      | The same                                               |
| `Server-Timing`             | `blob;dur=<ms>` (how long the storage read took)                                                                        | The same                                      | The same                                               |
| `?variant=preview`          | Serves the preview copy. Stable, so it caches.                                                                          | —                                             | —                                                      |

- **`private`** is deliberate. A shared cache or a CDN must never keep these files, because the check is per user.
- **`immutable`** is honest now: a version's file never changes. A new version is a new address.
- **The preflight.** A request with an `Authorization` header from another origin makes the browser ask first. `Access-Control-Max-Age` lets it remember the answer for two hours, so a view of twelve tiles costs one extra request, not twelve.
- **The API streams.** It never holds a whole file in memory. A read is one storage call.
- **Tiles check the scope on every request** (hard rule 6). It is one indexed query. If P2-36 measures it as a cost, the fix is a 30-second in-memory memo of "this user may read this plan", decided then, not now.

### 6.3 Compression

| File                                 | Decision                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GLB**                              | **Brotli, made once, only if it pays.** After the pipeline the worker also makes a Brotli copy (level 11). It is kept only if it is at least 5% smaller. The API serves it when the browser sends `Accept-Encoding: br`, with `Vary: Accept-Encoding` and its own ETag. A Draco file with JPEG textures is already packed, so for most files no copy is kept. The size report says which. |
| **GLB, on the fly**                  | **Never.** Compressing 15 MB per request costs processor time on the API, removes `Content-Length`, and makes byte ranges mean something else.                                                                                                                                                                                                                                            |
| **gzip for GLB**                     | Not stored. Every browser Nexus supports sends `br`. A client that does not gets the plain file.                                                                                                                                                                                                                                                                                          |
| **PDF**                              | **Never compressed in transit.** A PDF is already compressed inside, and a reader that loads in parts asks for byte ranges of the real file.                                                                                                                                                                                                                                              |
| **WebP tiles**                       | **Never.** Already compressed.                                                                                                                                                                                                                                                                                                                                                            |
| **JSON** (models, plan descriptions) | As the rest of the API. Small.                                                                                                                                                                                                                                                                                                                                                            |

The API has no response compression plugin today. If one is added later, these three routes must be excluded from it, and P2-36 adds a test that fails when a content answer arrives with a `Content-Encoding` it should not have.

### 6.4 HTTP/2

- **In Azure:** the Container Apps ingress should serve browsers over HTTP/2, so a dozen tiles travel together on one connection. This is to verify when Ahmed opens the hosting stage (TV-11, Q410). Nothing in the app depends on a setting we cannot check today.
- **On the demo laptop:** the API is reached over plain HTTP/1.1 on the same machine. A browser opens six connections to one host, and a first plan view is at most 14 requests. It is fast enough, and the test of section 8 runs exactly this.
- **So the design does not lean on HTTP/2.** The first view of anything is kept to few requests.

### 6.5 A CDN or Azure Front Door: a proposal for Ahmed (Q406)

**Recommendation: not now.** The reasons:

| Point                             | Fact                                                                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where the users are               | In the UAE, on office networks and UAE phone networks. The hosting is Azure UAE North, in Dubai.                                                                                                                                |
| Where the nearest edge is         | Azure Front Door lists one metro in the UAE: Dubai (S14). So the edge would sit in the same city as the origin. There is no distance to save.                                                                                   |
| Can it cache our files            | **No.** Front Door does not cache an answer marked `private`, and does not cache a request that carries an `Authorization` header unless the answer says it is shared (S15). Our files are both, on purpose.                    |
| Could we make the files cacheable | Only by taking the per-user check off the file, or by moving the check to the edge. Front Door has no built-in check of our ticket. That is option 5 of section 6.1, which we refused.                                          |
| What it would still give          | A web application firewall, one public entry point, and caching for the public parts of the web app (scripts, styles, the ArcGIS SDK assets). Those are reasons for Q20, not for model speed.                                   |
| Cost                              | A monthly base fee for the profile, plus fees per request and per GB sent. The price differs by tier. The prices must be read from the Azure price list when the question is opened. We did not look them up for this proposal. |
| Route A1                          | Not affected either way. Esri serves scene layers from ArcGIS Online. Our CDN would not be in that path.                                                                                                                        |

**When to look again:** if users outside the UAE get access, if the telemetry of section 8.5 shows the site 95th percentile missing its budget because of network time to our API, or if Front Door arrives anyway for the firewall (Q20, deferred by ADR 0008). In the last case the static web app and the SDK assets should use its cache. The model content routes still should not.

### 6.6 The browser cache (guidance for the frontend team)

**Decision: the browser's own HTTP cache is the cache. No IndexedDB and no Cache API in the first version.**

| Choice                  | For                                                                                                                     | Against                                                                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **HTTP cache** (chosen) | No code. Works for `fetch`, for images and for byte ranges. The browser manages the space. Section 6.2 is all it needs. | The browser decides when to drop a file. We cannot list or clear it from code.                                                                          |
| Cache API               | We decide what is kept, and can clear it at sign-out.                                                                   | Code to write and test in the wrapper. Its own space limits, and some browsers remove script-written storage of sites that are not visited for a while. |
| IndexedDB               | The same control                                                                                                        | The same cost, and large binary values are slower to read back than a cache entry                                                                       |

- The Cache API is the next step **only if** the telemetry shows that fewer than 80% of repeat visits are warm. The cache state is one of the telemetry fields for exactly this reason.
- Whether tablet browsers keep a 15 MB entry between sessions is TV-9. The 15 MB limit was also chosen to stay far below any single-entry limit we know of.

**What the wrapper does for a GLB version:**

1. `POST …/access`. Keep the ticket in memory only. Never in the page address, in storage or in a log (`05` section 12.4, unchanged).
2. If a part has a preview, download `…?variant=preview` first and show it. Count "first visible" here.
3. Download the full file with `fetch` and read the body as a stream, so the progress bar is real: the answer has `Content-Length`, and `parts[].sizeBytes` says the same before the download starts.
4. Give the SDK the bytes (section 6.1), swap the preview out, and release the object address so the browser can free the memory.
5. Load the shell first, then the level the user picked. Never every level.
6. Ask for access again one minute before `expiresAt`, as today. A file already shown is not downloaded again.

---

## 7. Floor plans

### 7.1 The problem

A floor plan is a PDF sheet from Forma, often A1 or A0 paper, drawn as tens or hundreds of thousands of lines. Two things can be slow: getting the file, and drawing it. A browser that draws the PDF itself draws it again at every zoom step, on the user's device.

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
| Storage                  | The PDF                                                                                                                                                                                                                                                                  | The PDF plus roughly 5 to 15 MB of tiles for an A0 page                                                                                                     |

### 7.3 Decision

**B: the worker draws each plan page once into a pyramid of WebP tiles. The original PDF is kept and offered as "Open original" and "Download".**

- The reason is the word "make sure". Way A is fast for most sheets and slow for some, and nobody can say which before a user on site opens one. Way B costs the same for every sheet, and that cost fits the budget.
- The original PDF is still stored exactly as today (`bim.floor_plan.blob_path`), with range requests (section 6.2). "Open original" gives it to the browser's own PDF reader. That covers text search, printing and very deep zoom.
- A plan becomes `ready` only when its tiles exist. Until then the old version of the plan keeps being shown. A user never waits for a drawing step.

### 7.4 How the worker draws

1. The worker has the PDF (the existing fetch step of P2-32). It checks the header and the size as planned.
2. In a **child process** with a memory and a time limit, it opens the PDF and draws **only the page the admin gave to the level** (`page_no`).
3. The top level is the page at 200 dots per inch of paper, capped at 16,384 px on the long side. It is drawn in strips, so no picture of the whole page at full size is ever held in memory.
4. `sharp` cuts the pyramid: each level is half the one above, down to a level that fits one tile. Tiles are 512 px WebP. Blank tiles are not stored.
5. It writes the tiles and a small description to `bim-served`, next to the PDF, under the plan's version:
   `projects/<project id>/plans/<plan id>/v<plan version>/original.pdf`, `…/tiles.json`, `…/p<page>/<level>/<column>_<row>.webp`.
6. It sets the plan `ready`, raises `plan_version`, and writes a short render record (the page size in points, the levels, the tile count, the bytes, the time).

**Libraries.**

| Library           | Version | Licence    | Used for                                                                                                  |
| ----------------- | ------- | ---------- | --------------------------------------------------------------------------------------------------------- |
| `pdfjs-dist`      | 6.5.438 | Apache-2.0 | Open and draw the PDF page in Node. The same engine a browser reader would use.                           |
| `@napi-rs/canvas` | 1.2.1   | MIT        | The canvas that `pdfjs-dist` draws on in Node. Prebuilt for Windows and Linux.                            |
| `sharp`           | 0.35.6  | Apache-2.0 | Cut and encode the tiles. Its `tile` output takes the size and layout, and WebP as the tile format (S12). |

- Both run as plain npm packages on the Windows demo laptop and in the Linux worker image. No system program is installed. That is why Poppler and Ghostscript (system programs, GPL and AGPL) were not chosen, and `mupdf` (AGPL-3.0) was refused.
- **To verify (TV-14, Q408):** the drawing time and the look of `pdfjs-dist` on a dense A0 sheet, on both systems. The second candidate is PDFium through `@hyzyla/pdfium` (3.0.1, MIT; PDFium itself is BSD-style). P2-36 draws the test sheet with both and keeps one. The tile layout and the API do not depend on which.
- Drawing settings that matter for safety: no script evaluation, no network, fonts and character maps only from the package's own folder.
- WebP quality starts at 80 (`bim.plan_tile_quality`). Line drawings may be smaller and cleaner as lossless WebP. P2-36 compares the two on the test sheet and sets the default.

**Contract additions** (made by P2-36 in the shared package and the OpenAPI file):

| Where                       | Addition                                                                                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FloorPlan` answer          | `tiles { tileSize, format, widthPx, heightPx, levels[] { level, columns, rows } }`, or null for a plan stored before tiles existed                                       |
| New route                   | `GET /v1/projects/{projectId}/plans/{planId}/tiles/{planVersion}/{level}/{column}_{row}.webp`, `project.read`, project scope, flag `project.bim`                         |
| `FLOOR_PLAN_REJECT_REASONS` | `render_failed`                                                                                                                                                          |
| `bim.floor_plan`            | A column `render` (jsonb, null until tiles exist), written by the worker. It goes into migration `0030_bim_source` if that is not merged yet. Otherwise a new migration. |
| Plan content route          | `?download=1` for the attachment form                                                                                                                                    |

### 7.5 What the web app does (guidance for the frontend team)

- Show a plan with a **deep-zoom image viewer** in the drawing panel. It is not a map and not ArcGIS (hard rule 7 is not touched: the panel has no coordinates).
- A suitable library is OpenSeadragon (6.1.1, BSD-3-Clause). It can load tiles with requests that carry headers (`loadTilesWithAjax`, `ajaxHeaders`), which the Entra token needs, and it takes a custom tile source from a function that builds the tile address (S18). The frontend team chooses the library. Any viewer that can send a header works.
- First draw the level that fits the panel. Never start at the top level.
- The token is renewed during a long session. How the chosen viewer takes a new header without reloading the picture is for the frontend team to check (TV-13).
- "Open original" downloads the PDF with the Entra token and opens it in the browser's own reader. "Download" uses `?download=1`.
- A plan with `tiles: null` shows only "Open original".
- Send the timing marks of section 8.5.

---

## 8. Measurement

### 8.1 Principles

- **No real Innovo data in the repository.** Every test model and drawing is made by a script, from a fixed seed, at test time. Nothing large is committed.
- **CI gates on things that do not wobble:** bytes, request counts, headers, cache hits, limits. A shared CI machine cannot time a frame honestly.
- **Times are gated in the full run**, on the reference machine (the demo laptop), with the network and processor slowed exactly as section 2.1 says.
- **One set of timing marks** serves the test and production (section 8.5).

### 8.2 The made-up test files

Made by `tests/perf/generate/` with the same libraries the pipeline uses, plus `pdf-lib` (1.17.1, MIT) for drawings.

| Name            | What                                                                                                      | Size, roughly   | Used in      |
| --------------- | --------------------------------------------------------------------------------------------------------- | --------------- | ------------ |
| `glb-small`     | A site object: 50,000 triangles, two 1,024 px textures                                                    | 3 MB uploaded   | CI           |
| `glb-large`     | A heavy object: 1,200,000 triangles in 4,000 parts, eight 4,096 px textures, a shell and five level files | 150 MB uploaded | Full run     |
| `glb-too-heavy` | 2,000,000 triangles                                                                                       | —               | CI (refused) |
| `glb-bad`       | One file each: an outside image address, two scenes, a required meshopt extension, a 10,000 px texture    | Small           | CI (refused) |
| `plan-small`    | One A1 page, 20,000 line segments and 500 text labels                                                     | 1 MB            | CI           |
| `plan-large`    | Forty A0 pages, 250,000 line segments and 5,000 labels on each                                            | 40 MB           | Full run     |
| `plan-bad`      | Not a PDF. A PDF with no page 3 when page 3 is asked.                                                     | Small           | CI (refused) |

**An I3S test service.** A building scene layer cannot be made by a script: it needs ArcGIS Pro. So:

- **The full run** uses a public sample building scene layer that Esri hosts for its SDK samples. Its address is a test setting. It holds no Innovo data and needs no credential. This run needs the internet and is not a CI gate.
- **Real numbers** for Innovo's own layers come from test T3 in P2-21 (the first published model) and from production telemetry.
- **CI** tests the access path against the fake ArcGIS of P2-21 only: one token call for many viewers, and the time of the access answer.
- Serving an unpacked scene layer from a plain file server (test T11 of `02`) is not verified, so the plan does not lean on it.

### 8.3 The two runs

| Run           | Command           | When                                                                                              | Time             | What it does                                                                                                                                                                                                                                                                                                                  |
| ------------- | ----------------- | ------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **CI, small** | `pnpm perf:check` | Every PR that touches `bim`, the content routes or the pipeline                                   | Under 4 minutes  | Makes the small files. Runs the pipeline and the plan drawing against Azurite. Checks every limit and reject code of sections 2.5 and 5.5, every header of section 6.2, that a second read is served from the browser cache, that no content answer is compressed wrongly, and the byte and request budgets for a first view. |
| **Full**      | `pnpm perf:full`  | On demand. Before the freeze, at each rehearsal, and before any release that touches these parts. | About 30 minutes | Makes the large files. Loads them through the real API and, once it exists, the real web app, 20 times per case, cold and warm, on both profiles. Measures every row of sections 2.3 and 2.4. Writes the report.                                                                                                              |

**Tools.**

- **Playwright** (already in the repository) drives Chromium. Through the browser's own debugging protocol the run sets the network profile and the processor slow-down of section 2.1. A Playwright trace is saved for every failed case.
- **Not Lighthouse.** Lighthouse scores a page load. Our waits start at a click inside a page that is already open, and end at an event of the 3D view. Timing marks measure that directly.
- **Two stages**, because the viewer is the frontend team's work:
  - **Stage 1, with P2-36, before the freeze.** No viewer is needed. A bare test page with no ArcGIS downloads the GLB files and the tiles through the real routes under both profiles. It measures bytes, requests, cache hits and transfer time, and adds the worker's own pipeline times. Rule 7 is kept: nothing outside `apps/web/src/components/map/arcgis/` imports ArcGIS.
  - **Stage 2, when F-3 lands.** The same run drives the real web app (a production build) and reads the timing marks, the frame times during a scripted orbit, and `performanceInfo`. This is the run that measures "first visible", "full detail", frame rate and memory.

### 8.4 The report

`pnpm perf:full` writes `tests/perf/out/report.md` and `report.json` (not committed; kept as a CI artifact when run there).

| Case                 | Profile | Cache | Measure       | Budget 75th / 95th | Got 75th / 95th | Result |
| -------------------- | ------- | ----- | ------------- | ------------------ | --------------- | ------ |
| `glb-large`, shell   | Site    | Cold  | First visible | 6 s / 10 s         | …               | …      |
| `plan-large`, page 1 | Site    | Cold  | Whole sheet   | 2.5 s / 4 s        | …               | …      |

- A row fails when either percentile is over its budget.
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

Sent with each: the time since the matching `open` in milliseconds, and these fields only:

| Field                            | Values                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `delivery`                       | `arcgis_scene_layer`, `blob_glb`, `plan`                                                                                                    |
| `cache`                          | `cold`, `warm` (from the browser's own resource timing: nothing was transferred)                                                            |
| `network`                        | The browser's own network class when it gives one, else `unknown`                                                                           |
| `device`                         | `phone`, `tablet`, `desktop` (the existing breakpoints)                                                                                     |
| `bytes`                          | Bytes transferred until the mark                                                                                                            |
| `fps`, `usedMemoryMb`, `quality` | Once per model session: the average frame rate of the user's own first 10 seconds of movement, and the two SceneView numbers of section 2.4 |
| `resource`                       | The model version id, or the plan id and version. Random ids, no names.                                                                     |
| `app`                            | The web app's build version                                                                                                                 |

**How they travel.**

- The web app has no App Insights script today, and it does not get one. The marks go to our own API: `POST /v1/client-timings`, for any signed-in user, at most 20 marks a call, with its own small rate limit. The body is checked against a strict schema: unknown fields are refused.
- The API writes each mark as a metric to App Insights (or to its own log on the demo laptop). **It does not record who sent it.** No user id, no name, no email, no address of the device, no project name.
- This keeps the browser's content security policy unchanged and works the same on the laptop and in Azure.
- The API and the worker add their own numbers: the storage read time of each content answer (the `Server-Timing` value), the time of each pipeline and drawing step, and the sizes of every published file.

**How they are used.** One saved query per budget row gives the 75th and 95th percentile per week, per `delivery` and `device`. A row over its budget for a week is a finding. No alert is built now (Ahmed, 2026-12-22: no alerts yet).

---

## 9. Risks and open questions

### 9.1 Risks

| #    | Risk                                                                                                                  | Effect                                                                            | What we do                                                                                                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-1  | ArcGIS Online is slower from the UAE than we hope (region, TV-6), or its cache does not survive a token change (TV-4) | Route A1 misses the site budgets. We cannot fix Esri's servers.                   | Measure with the first real layer (P2-21). Overview first. If a contract needs it: route A2, in-country.                                                          |
| R-2  | A real Revit model has no exterior shell elements, so the layer has no Overview                                       | A slow first view for that model                                                  | The check job warns. The publisher fixes it in the model or accepts the warning.                                                                                  |
| R-3  | The SDK accepts neither a `blob:` address nor interceptor bytes for a GLB file (TV-8)                                 | Route B cannot show a file from our own download                                  | Tested in ten minutes by the frontend team before F-3 builds on it. If it fails, route B waits for a fix and route A1 is not affected. Route B is the small door. |
| R-4  | `pdfjs-dist` in Node is too slow or draws a real sheet wrongly (TV-14)                                                | Plans take long to become ready, or look wrong                                    | The second candidate (PDFium). "Open original" always shows the true PDF.                                                                                         |
| R-5  | The 4-times processor slow-down does not match a real tablet                                                          | The site numbers are too kind or too harsh                                        | Measure one real tablet once (Q409) and correct the factor.                                                                                                       |
| R-6  | The pipeline changes how a model looks (quantising, texture resize)                                                   | A site object looks coarser than the upload                                       | The limits are settings. The size report shows what was done. The full mesh is never simplified.                                                                  |
| R-7  | The pipeline's libraries read untrusted files with native code (`sharp`)                                              | A crafted texture could crash or attack the worker                                | A child process with limits and no network. Pinned versions. Security review of P2-36. Uploads are admin-only.                                                    |
| R-8  | The lane has no slack left after P2-36 (section 10)                                                                   | Any slip moves the Forma connector past the demo                                  | The plan's own rule: P2-29 gives way first. Nothing shown in the demo depends on it unless Forma access has arrived.                                              |
| R-9  | The demo room's network is slow                                                                                       | Route A1 is slow in the demo. GLB files and plans are local and are not affected. | The pre-demo checklist: test on the room's network, and open every model once so it is warm.                                                                      |
| R-10 | A shared tablet with one browser profile keeps another person's cached model                                          | A person with physical access and the tools could read it                         | Section 6.1. One line in the site tablet guidance.                                                                                                                |

### 9.2 To verify: route B, delivery and the plans

Section 4.3 has TV-1 to TV-7 for route A1. These are the rest. They are written into Q408 and Q410.

| #     | Not verified                                                                                                                                         | How to verify                                                                                      | If the answer is bad                                         |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| TV-8  | That the SDK loads a GLB file from a `blob:` address, or from bytes that a request interceptor returns, under the production content security policy | A ten-minute test page by the frontend team, with a file from `glb-small`                          | Risk R-3                                                     |
| TV-9  | That tablet browsers keep a 15 MB cache entry between sessions                                                                                       | The warm case of the full run on one real tablet, a day apart                                      | The Cache API of section 6.6                                 |
| TV-10 | That a KTX2 texture in a GLB file lowers memory on a tablet in the SDK                                                                               | Load one public sample glTF file that exists with and without KTX2 textures, and read `usedMemory` | `bim.glb_ktx2` stays off for good                            |
| TV-11 | That the Container Apps ingress serves HTTP/2 to browsers and passes `Range`, `ETag` and `Content-Length` untouched                                  | One request of each kind against the first Azure deployment                                        | Section 6.4 already assumes HTTP/1.1 is enough               |
| TV-12 | That the pipeline gives the same bytes for the same input                                                                                            | Run it twice in the CI check and compare the hashes                                                | Nothing breaks. The served hash is per run.                  |
| TV-13 | How the chosen tile viewer takes a renewed token without reloading the picture                                                                       | The frontend team, with the viewer they choose                                                     | Tiles already drawn stay. Only new tiles need the new token. |
| TV-14 | The drawing time and the look of `pdfjs-dist` in Node on a dense A0 sheet, on Windows and Linux                                                      | Draw `plan-large` with both candidates in P2-36                                                    | The second candidate, PDFium                                 |

### 9.3 Questions

They are in `docs/open-questions.md` under the same numbers.

| #    | Question                                                                                                                                                                                                                               | For                      | Status                                    |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------- |
| Q400 | V-13 and Q366: how is a GLB file fetched so that the cache works? Option 6 of section 6.1.                                                                                                                                             | Architect                | Answered (architect, 2026-12-23)          |
| Q401 | Which budgets and size limits apply? Section 2.                                                                                                                                                                                        | Architect                | Answered (architect, 2026-12-23)          |
| Q402 | Draco or meshopt? Draco: the SDK lists it and does not list meshopt.                                                                                                                                                                   | Architect                | Answered (architect, 2026-12-23)          |
| Q403 | PDF.js in the browser or tiles from the worker? Tiles. The PDF is kept.                                                                                                                                                                | Architect                | Answered (architect, 2026-12-23)          |
| Q404 | Does the pipeline make KTX2 textures? Not in the first version. Uploaded KTX2 passes through.                                                                                                                                          | Architect                | Answered (architect, 2026-12-23)          |
| Q405 | Which browser cache? The HTTP cache. The Cache API only if under 80% of repeat visits are warm.                                                                                                                                        | Architect                | Answered (architect, 2026-12-23)          |
| Q406 | **A CDN or Azure Front Door in front of the API for model content?** Recommended: no (section 6.5). It costs a monthly fee and cannot cache private files.                                                                             | **Ahmed (hosting cost)** | Open                                      |
| Q407 | Not verified for route A1: TV-1 to TV-7 of section 4.3.                                                                                                                                                                                | Team (P2-21)             | Open. Answered with the first real layer. |
| Q408 | Not verified for route B and the plans: TV-8 (bytes into the SDK), TV-9 (15 MB cache entries on tablets), TV-10 (KTX2 on a tablet), TV-12 (same output twice), TV-13 (a new token in the tile viewer), TV-14 (the PDF drawing engine). | Team (P2-36), frontend   | Open                                      |
| Q409 | Which device is the reference tablet? Any one mid-range tablet the team can borrow for an hour. Until then: the laptop slowed 4 times.                                                                                                 | Architect                | Answered (architect, 2026-12-23)          |
| Q410 | **Hosting stage, when Ahmed opens it:** the worker needs 2 GiB of memory for the GLB pipeline, and the ingress should serve HTTP/2 and pass byte ranges and ETags untouched (TV-11). Both may change the monthly cost a little.        | **Ahmed (hosting cost)** | Open. Not needed for the laptop demo.     |
| Q411 | How do timing marks reach App Insights? Through `POST /v1/client-timings` on our API, with no user data.                                                                                                                               | Architect                | Answered (architect, 2026-12-23)          |

---

## 10. What changes in other documents

| Document                               | Change                                                                                                                                                                       | Done by              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `05-architecture.md`                   | A pointer to this file in section 7.2, and V-13 marked resolved in section 14                                                                                                | This change          |
| ADR 0023 (new, proposed)               | Three decisions: the worker repacks GLB files and draws plan tiles; the ticket travels only in a header on a download the wrapper makes; the budgets are acceptance criteria | This change          |
| `docs/sprints/P2.md`                   | Performance lines on P2-08, P2-09, P2-12, P2-21, P2-24, P2-28, P2-30 and P2-32. The new task P2-36. The schedule and the estimate.                                           | This change          |
| `docs/open-questions.md`               | Q400 to Q411. Q366 answered.                                                                                                                                                 | This change          |
| `openapi-phase2.yaml`, `@nexus/shared` | The additions of sections 5.5, 5.6, 6.2, 7.4 and 8.5. The query ticket removed from the content route.                                                                       | P2-36                |
| `05-architecture.md`, the rest         | Sections 7.2 ("Nexus only checks"), 8.6 (settings, `bim.floor_plan.render`), 9.6 and 12.4 (the wrapper downloads; drawings are tiles) follow ADR 0023 once it is accepted    | P2-36, with the code |
| `docs/04-tech-stack.md`                | The libraries of sections 5.7 and 7.4, pinned                                                                                                                                | P2-36                |
| `docs/14-testing-quality.md`           | The two runs and the newest report                                                                                                                                           | P2-36                |
| `docs/runbooks/bim-conversion.md`      | The checklist of section 4.1                                                                                                                                                 | P2-21                |
| `docs/runbooks/laptop-demo.md`         | The pre-demo lines of P2-24                                                                                                                                                  | P2-24                |

**A note on the task number.** The request for this design named the new task P2-35. `P2.md` already has a P2-35 ("BIM team answers, then design check"), and P2-29 and Q356 point at it. So the new task is **P2-36**.

**A note on the schedule.** P2-36 has three parts (`P2.md` section 5). Two are before the 12 January freeze: the measurement (in the QA slot) and the GLB pipeline (one lane day, which uses the plan's last day of slack). The third, the plan tiles, starts on 18 January, or earlier in place of P2-29 if Forma access arrives by 2 January. Until it lands, a plan is shown through "Open original" only.

---

## 11. Sources

Read on 2026-12-23. Where a line in this file rests on something that is not in these pages, it is marked "to verify".

| #   | Source                                                                                                                                                                                                                                                                          | Used for                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | Esri, ArcGIS Maps SDK for JavaScript, `meshUtils`, "Supported glTF features": <https://developers.arcgis.com/javascript/latest/references/core/geometry/support/meshUtils/>                                                                                                     | glTF 2.0 only, a single scene, Draco, KTX2 / Basis, texture transform, unlit; no animations, skins, cameras, points or lines; meshopt not listed |
| S2  | Esri Community, "Rendering Draco Compressed GLTF models" (staff reply): <https://community.esri.com/t5/arcgis-online-questions/rendering-draco-compressed-gltf-models/m-p/1660922>                                                                                              | Draco in glTF since version 4.34; it does not lower memory use. Read through a search result, not the page itself.                               |
| S3  | Esri, "3D object workflows": <https://developers.arcgis.com/javascript/latest/3d-object-workflows/>                                                                                                                                                                             | Only glTF loads directly; a directly loaded model has no levels of detail                                                                        |
| S4  | Esri, ArcGIS Pro, "Create Building Scene Layer Content": <https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/create-building-scene-layer-package.html>                                                                                                    | The tool's parameters, the four texture choices, filters in the package, empty categories removed                                                |
| S5  | Esri, ArcGIS Maps SDK for JavaScript, `BuildingSceneLayer`: <https://developers.arcgis.com/javascript/latest/references/core/layers/BuildingSceneLayer/> and `BuildingFilter`: <https://developers.arcgis.com/javascript/latest/references/core/layers/support/BuildingFilter/> | Overview and Full Model, disciplines and categories, filters, `outFields`, `loadAll`                                                             |
| S6  | Esri, `SceneView`: <https://developers.arcgis.com/javascript/latest/references/core/views/SceneView/> and `SceneViewPerformanceInfo`: <https://developers.arcgis.com/javascript/latest/references/core/views/3d/support/SceneViewPerformanceInfo/>                              | Quality profiles, the memory limit, `usedMemory`, `totalMemory`, `quality`; marked experimental                                                  |
| S7  | Esri, ArcGIS Pro, "Create 3D Object Scene Layer Content": <https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/create-3d-object-scene-layer-package.html>                                                                                                  | The same texture choices; the KTX2 time warning                                                                                                  |
| S8  | Esri, ArcGIS Pro help, "Building scene layer": <https://doc.esri.com/en/arcgis-pro/3.8/help/mapping/layer-properties/building-scene-layer-in-arcgis-pro.html>                                                                                                                   | The Overview is optional and comes from exterior shell elements; category layers are 3D object layers. Read through a search result.             |
| S9  | Esri, I3S specification: <https://github.com/Esri/i3s-spec> and its building scene layer page: <https://github.com/Esri/i3s-spec/blob/master/docs/1.8/BSL_ReadMe.md>                                                                                                            | Sublayers, node pages, per-node resources, Draco geometry, Basis textures in KTX2                                                                |
| S10 | Esri, ArcGIS Online, "Best practices for scene performance": <https://doc.esri.com/en/arcgis-online/latest/reference/best-practices-scene-performance.html>                                                                                                                     | A dozen layers or fewer, do not split a layer, shadows, memory per layer                                                                         |
| S11 | glTF Transform: <https://gltf-transform.dev/>, its functions: <https://gltf-transform.dev/functions.html>, its source: <https://github.com/donmccurdy/glTF-Transform>                                                                                                           | The function list, MIT licence, Draco, texture resize with sharp                                                                                 |
| S12 | sharp, output options: <https://sharp.pixelplumbing.com/api-output/>                                                                                                                                                                                                            | The `tile` output and the WebP options                                                                                                           |
| S13 | Esri, request types (`RequestInterceptor`): <https://developers.arcgis.com/javascript/latest/references/core/request/types/> and `config`: <https://developers.arcgis.com/javascript/latest/references/core/config/>                                                            | What an interceptor's `before` may return; headers on a request                                                                                  |
| S14 | Microsoft, "Azure Front Door POP locations by region": <https://learn.microsoft.com/en-us/azure/frontdoor/edge-locations-by-region>                                                                                                                                             | Dubai is the listed metro in the UAE                                                                                                             |
| S15 | Microsoft, "Caching with Azure Front Door": <https://learn.microsoft.com/en-us/azure/frontdoor/front-door-caching>                                                                                                                                                              | `private` is not cached; requests with an `Authorization` header are not cached                                                                  |
| S16 | Mozilla, PDF.js, "Frequently Asked Questions": <https://github.com/mozilla/pdf.js/wiki/Frequently-Asked-Questions>                                                                                                                                                              | Range requests; a document can be shown before it is fully loaded                                                                                |
| S17 | Mozilla, PDF.js API (`getDocument` parameters): <https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib.html>                                                                                                                                                               | `rangeChunkSize` (65,536), `disableRange`, `disableStream`, `disableAutoFetch`                                                                   |
| S18 | OpenSeadragon, options: <https://openseadragon.github.io/docs/OpenSeadragon.html>                                                                                                                                                                                               | `loadTilesWithAjax`, `ajaxHeaders`, custom tile sources                                                                                          |
| —   | The npm registry (`npm view`, 2026-12-23)                                                                                                                                                                                                                                       | Versions and licences in sections 5.7, 7.4, 7.5 and 8.2                                                                                          |
