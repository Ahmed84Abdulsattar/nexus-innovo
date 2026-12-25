# Phase 2 · 08 · Models, floor plans and site captures live from Autodesk (APS)

- **Status:** study and proposal, 2026-12-23. Revised the same day after the independent review (orchestrator decisions B1 to B3, S1 to S12). **ADR 0025 was accepted on 2026-12-23 (orchestrator), and the changes of section 17 were applied the same day.** Nothing here is built.
- **ADR 0026 (accepted 2026-12-24): automation first.** Nobody links, tracks, publishes, draws or uploads; the worker syncs everything from Autodesk, and Nexus records nothing of its own. Where this document has an admin doing one of those things, or has route B (an uploaded GLB file) as the fallback, ADR 0026 and `docs/sprints/P2.md` section 0 win. The fallback when Autodesk cannot be reached is now the building shapes on the map and a "Model unavailable" message.
- **Why:** Ahmed, 2026-12-23:
  - "there is something called Autodesk Forge or APS to show the models live which will be easier i think and will not put the load on us; study it and the tokens price and everything";
  - "they can upload the 360 capture on autodesk and the 2d drawings and use all these things together";
  - "make the load as light as we can even if we will pay more because the models take around 10 mins on revit to load";
  - "i want to show them like white helmet website";
  - "i just want the building in the home page to view it from top and click to see each floor 2D view";
  - "make the mix if you see it the best or make the ArcGIS as it is and make the page of the project has the model and flipping the 2d view from the top at the project page";
  - "forget about permissions and roles … it's not settled yet who will be the users of this app";
  - "anyone signed in can see the models and all projects and everything … it does not have something sensitive on the app".
- **Scope:** every Innovo project. The Autodesk viewer, Autodesk's conversion service, drawings, 360 photos, ArcGIS, Tandem, the cost, and a plan.
- **User permissions: later, when the users are decided.** Ahmed's rule for now: everyone who is signed in sees all projects and all models, and nothing in the app is sensitive. So this study designs no role, permission key, project check or per-model rule. Every new route needs the sign-in and nothing more.
- **Author:** architect.
- **Goes with:** ADR draft 0025, ADR 0018 (its "route D" is this route), ADR 0023, `05-architecture.md` sections 7.2 and 12.4, `06-model-loading-performance.md`, `docs/sprints/P2.md`, questions Q430 to Q441 in `docs/open-questions.md`.
- **Facts were read on 2026-12-23** from Autodesk and Esri pages. Each fact has a source number like [S3]; the list is in section 19. What could not be read is in section 18.
- **Numbers:** ADR 0024 and migration 0027 belong to the open-visibility task, so this work uses ADR 0025. Migration numbers are given at merge (`P2.md` section 3). This file is 08. `docs/sprints/P2.md` gives the gateway spike (P2-16) a findings file in this folder, so 07 is left for it.

Contents

1. The short answer
2. In plain words: APS, the Viewer, and the 10 minutes
3. The core: the model on the project page, from the top, with a 2D plan for each floor
4. What APS is
5. Prices, and what it costs us in a year
6. Sign-in and security for people with no Autodesk account
7. Where the data sits
8. Speed and load
9. ArcGIS: can the model be on our map?
10. Live DATOMS equipment on the model
11. 2D drawings
12. 360 site captures
13. All of it together, Tandem, and the role of Forma
14. WhiteHelmet as the reference
15. APS against routes A1 and B
16. The plan
17. What changes in other documents
18. What could not be verified
19. Sources

---

## 1. The short answer

1. **Yes: show models and drawings live from Autodesk.** Innovo's files are already in Autodesk Forma. Forma converts each file to its viewer format by itself [S7, S8]. Nexus only has to give the browser the file's id and a short token. The browser then streams from Autodesk. Nexus stores no model, converts nothing and serves nothing.
2. **The 10 minutes are not a viewing time.** Revit opens the whole editable file. Autodesk converts a version once, in its cloud, and the viewer then streams a light picture piece by piece [S9]. Nobody waits for the conversion when they open the page.
3. **The plan, as Ahmed set it:**
   - **The ArcGIS maps stay exactly as they are**: the portfolio map, and the project's site map with Satellite, 2D and 3D and the live asset icons.
   - **The project page gets a model panel** with the Autodesk viewer. It opens on the building seen from the top. The user picks a floor from a list that comes from the model's own levels, and flips between the 3D view and that floor's 2D plan. Both stream from Autodesk.
   - **The mix: yes, in its cheap form.** A click on a zone of the site map that belongs to a building opens the same panel on that building. That is frontend work only and needs nothing new from the API. A drawn building outline on the map is left for later.
4. **The Autodesk viewer cannot be a layer on the ArcGIS map.** It draws in its own box [S7]. No Esri product changes that (section 9).
5. **Cost: small.** Viewing files that Forma has converted needs no conversion job. The only metered calls are "basic interactions", at 1 token (3 US dollars) per 300,000 calls [S1, S2]. Our estimate is **about 300 dollars a year** (the smallest token pack) in the likely case and **about 2,400 dollars** in the high case (section 5). If we had to convert the files ourselves it would be 27,000 to 540,000 dollars a year at 500 sites, so we do not.
6. **The choice asked for: (b), with APS as the main route.** The Autodesk viewer is added now (ADR 0018 called it "route D, later") and is the default for models and drawings. Route A1 (ArcGIS scene layer) is deferred and optional. Route B (GLB upload) is kept as built and gets no more work. The PDF copies and the PDF tiles are dropped for drawings that are in Forma.
7. **360 photos and the WhiteHelmet-style views are after the freeze.** Forma Build has a 360 photo viewer and a read-only Photos API [S20, S21, S22]. It has no API field that places a photo on a sheet [S21, S24]. A 360 "walk" along a plan needs a capture product (section 14).
8. **A spike on day one or two proves the risky parts before anything is promised** (task P2-41a): the viewer version, the floor isolation, the flip to a sheet, a tablet, the hosts and the call count. It uses a sample Revit file that is not Innovo's, so it does not wait for Forma access. The Forma-only checks follow when access arrives (P2-41b).
9. **One date to know:** viewer version 8 becomes the default on 1 February 2027, and version 7 gets no more fixes after 31 July 2027 [S10]. The frontend should build against version 8.

---

## 2. In plain words: APS, the Viewer, and the 10 minutes

| Word                                        | What it is                                                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **APS** (Autodesk Platform Services)        | The platform: Autodesk's web APIs for developers. "Forge" is its old name.                                                       |
| **Viewer SDK**                              | A JavaScript library, part of APS. It draws 2D sheets and 3D models in a web page [S7].                                          |
| **Model Derivative**                        | The conversion service, part of APS. It turns a Revit, IFC, Navisworks, DWG or PDF file into the viewer's format, **SVF2** [S6]. |
| **SVF2**                                    | Autodesk's own streaming format. It shares repeated shapes, so big building models are smaller and load in steps [S9].           |
| **Forma** (was Autodesk Construction Cloud) | Where Innovo's BIM team keeps its files. Forma converts each file to SVF2 by itself [S7, S8].                                    |
| **URN**                                     | The id of one file version. The viewer needs the URN and a token, nothing else [S11].                                            |

So the answer to "will it be from the Viewer or from APS?" is: both. APS is the platform, and the Viewer is the part of it that runs in our page.

**Is the 10-minute Revit open time a viewing time? No.**

- Revit loads every element, family, link and view so that it can be edited.
- Autodesk's conversion runs once per version, on Autodesk's servers. For files in Forma it runs when the file is uploaded [S7, S8]. It can take minutes. One published example: a 92.8 MB Revit file took 488 seconds to convert to SVF2 (a search summary of an Autodesk conference paper; not read directly).
- The viewer then streams the result. It shows a first picture early and fills in the rest.

**The real time to first picture for a large model: Autodesk publishes no absolute number.** What it does publish:

| Fact                                                                                                                           | Source |
| ------------------------------------------------------------------------------------------------------------------------------ | ------ |
| SVF2 "enables incremental loading" and "handles larger models better"                                                          | [S9]   |
| In 2024 the SVF2 streaming was made 8 to 16 times faster, tested on 10 Navisworks models of up to 2 GB at 250 Mbps on a Mac M1 | [S12]  |
| A cache on the device (OPFS) is on by default since viewer 7.98. Loading is 2 to 7 times faster for a medium cache             | [S13]  |
| "Large models" means 50,000 to over a million different shapes                                                                 | [S13]  |
| Version 8 has one loading path (the "Large Model Experience"), also on mobile, and draws with WebGPU                           | [S10]  |

So we measure it ourselves in the spike on a sample model (P2-41a) and then on one real Innovo model (P2-41b), against the budgets of `06` section 2: a model first visible within 3 s (office) and 6 s (site tablet), a floor plan within 1 s and 2.5 s.

---

## 3. The core: the model on the project page, from the top, with a 2D plan for each floor

### 3.1 The three ways that were compared

|                                         | (a) ArcGIS only                                                                                         | (b) Autodesk viewer panel on the project page (chosen)                                                           | (c) Mix: (b), and a click on the map opens the panel                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| What the user sees                      | The real building as a 3D layer on the site map (a building scene layer).                               | The site map as today. Beside it, a model panel: the building from the top.                                      | The same as (b).                                                                  |
| Click a floor                           | The layer's level filter cuts the model. The 2D plan is a second thing (a PDF panel).                   | The floor list isolates the floor in 3D. "2D" flips to that floor's plan in the same viewer.                     | The same. Also: a click on a zone of a building on the map opens the panel there. |
| Where the floor list comes from         | The published layer's level values, read by the check job (ADR 0018 decision 10).                       | The Revit levels inside the converted model (its "AEC model data") [S14, S15], read by the worker.               | The same as (b).                                                                  |
| Where the floor-to-plan link comes from | An admin gives a PDF to a level (ADR 0018 decision 11).                                                 | The 2D views and sheets are listed in the converted file [S6, S16]. An admin picks the view for each level once. | The same as (b).                                                                  |
| Load on Nexus                           | A token per project. Nothing else.                                                                      | A token per model. Nothing else.                                                                                 | The same as (b).                                                                  |
| Load on the device                      | Heavy: the 3D layer is drawn on the map at once, for everybody who opens the page.                      | Only when the panel is opened. 2D is light; 3D streams in steps.                                                 | The same as (b).                                                                  |
| Time to first picture                   | Not verified (TV-1 to TV-7 of `06`).                                                                    | Not published (section 2). To measure in P2-41a and P2-41b.                                                      | The same as (b).                                                                  |
| Cost                                    | An ArcGIS Pro seat, an ArcGIS Online organisation, storage credits.                                     | About 300 dollars a year of Autodesk tokens (section 5).                                                         | The same as (b).                                                                  |
| Work for the Innovo team per model      | **A person opens ArcGIS Pro and publishes every new version by hand.**                                  | **None per version.** The file is already in Forma. Once per project: invite our service account.                | The same, and zones drawn once (already in the plan, P2-31).                      |
| Work for us before 12 January           | In the plan today (P2-21). The real model needs the seat, the organisation and the person by 2 January. | About 5 days of backend work, in place of other tasks (section 16). The real model needs only Forma access.      | **Nothing more in the backend.** A click handler in the frontend.                 |
| Fits "live from Autodesk"               | No. It is a copy in Esri's cloud, made by hand.                                                         | Yes.                                                                                                             | Yes.                                                                              |

### 3.2 Recommendation

- **Build (b).** It is what Ahmed described, it needs nothing from the BIM team for each new version, and it removes the ArcGIS Pro seat, the ArcGIS Online organisation and the named publisher from the demo's critical path.
- **The mix (c): yes, in its cheap form.** `core.zone` already links a zone to a level, and so to a building. When the user clicks such a zone on the site map, the page opens the model panel on that building and level. That is a click handler in the frontend. It needs no new table, route or outline.
- **Not now:** a building outline drawn on the map (a new column and a drawing step), and the outline on the portfolio map at zoom. Both are small and can follow after the demo (P2-46) if Ahmed wants them. The portfolio map stays a map of pins.
- **Changed on 2026-12-24 (orchestrator, from Ahmed): the outline is built before the freeze, as light 3D building shapes with floor slices.** It is task **P2-48** in `docs/sprints/P2.md`, and it replaces P2-46. The design is `05` section 7.2a. Since ADR 0026 (the same day) the worker fills the shapes from the model; nobody draws them. A click on a floor slice opens this document's model panel at that floor's 2D view. Nothing else in this document changes: the map still opens no model.
- **Is anything lighter than the Autodesk viewer?** For the 3D model, no: every other way makes Nexus or a person convert and host the model. For the 2D plan, the viewer's 2D view is already the light option. To keep devices light, the panel loads nothing until the user opens it, and on a small screen the frontend may open the 2D plan first.

### 3.3 How it works, step by step

```mermaid
sequenceDiagram
  participant U as Browser
  participant API as Nexus API
  participant AD as Autodesk
  U->>API: GET models and buildings of the project
  API-->>U: model, version, levels, the 2D view of each level
  Note over U: The page shows the floor list. No Autodesk call yet.
  U->>API: POST access for the model (when the panel opens)
  API-->>U: urn, region, a short token for this model only
  U->>AD: load the viewer script, then stream the 3D view from the top
  AD-->>U: the model, straight from Autodesk
  Note over U: A floor click isolates the level. "2D" loads that level's view with the same token.
```

1. **The top view.** The wrapper sets the camera above the model, looking down, when it opens. That is a camera setting of the viewer, not data.
2. **The floor list.** The converted result of a Revit file holds a small file, `AECModelData.json`, with the level names and elevations [S14, S15]. It is listed in the manifest and is fetched through the manifest's signed cookies, a call that is a "basic interaction" [S1]. The worker reads it through the `autodesk-forma` connector when it syncs a tracked file, and the admin sees the levels before publishing (ADR 0018 decision 10 with a different reader). **Only one thing is left to confirm (P2-41b, Q432):** that the same download works for a Forma file's URN with the service account. If it does not, the levels come from the Forma Model Properties index [S17], or the admin screen sends the levels it read in the viewer.
3. **Isolating a floor in 3D.** The mechanism is Autodesk's own `Autodesk.AEC.LevelsExtension`, loaded only inside the `aps/` folder. It is **driven by our level list**: the wrapper matches our level to the extension's level by the name and the elevation from the AEC data, and tells the extension which one to show. The extension's own panel is not shown. This is the **first check of the spike** (P2-41a), on viewer 8 and on a pinned version 7. If it fails on version 8, the demo runs on the pinned version 7.
4. **The 2D plan of a floor.** The worker lists the file's sheets and 2D views (name, view id). The admin gives one to each level; **the link accepts a sheet or a view.**
   - **What is in a published model by default: its sheets and its default 3D view only.** A floor plan view is there only if the BIM team adds it to the Revit publish set. So there is **one request to the BIM team**: "add each floor plan view to the Revit publish set". Without it, a level is linked to a sheet.
   - A separate PDF or DWG file in Forma can be linked the same way, because Forma converts those too [S6].
   - This answers Q364 and Q368 (A-6): a sheet that lives only inside a Revit model **can** now be shown.
   - **Linked discipline models** (architecture, structure and services as separate files): which file gives the levels and the plans is part of the BIM team's answers and the design check, P2-35.
5. **The flip.** "3D" and "2D" are two views of one document in one viewer. The same token serves both.
6. **Nothing is hard-coded.** Levels, view names and sheet numbers are read from the model. The link is a row an admin makes. Names are suggested to the admin, never assumed.
7. **Nothing synced is deleted** (hard rule 8). A level or a view that is gone from a newer version is retired with `retired_at`, and its links stay readable.

---

## 4. What APS is

### 4.1 Viewer SDK

- A JavaScript library for 2D and 3D in a page [S7].
- "The Autodesk Viewer SDK JavaScript must be delivered from an Autodesk hosted URL." [S7, S8]. We may not copy it into our own bundle. The page loads `https://developer.api.autodesk.com/modelderivative/v2/viewers/7.*/viewer3D.min.js` and its style sheet [S11].
- It shows only SVF (old) or SVF2 [S7, S9].
- It "is subject to Autodesk Platform Services Terms of Service" [S7].
- **Version 8** [S10]:
  - **It is a preview** since 30 October 2026. "The preview is API-stable; from here until the general availability release we'll only ship bug fixes". It is the default from 1 February 2027. Version 7 gets security fixes only until 31 July 2027, then none (it stays online, so a pinned address keeps working).
  - Its script and style sheet, while in preview: `…/modelderivative/v2/viewers/7.*/viewer3D-v8.min.js` and `…/style-v8.min.css`. At general availability: the standard `/viewers/8.*` path.
  - It needs a **secure context**: HTTPS, or `localhost` during development. It draws with WebGPU (WebGL is a fallback a developer can force), and no longer exposes three.js.
  - It has one loading path, which streams over **WebSockets. They are required**, so a network that blocks WebSockets shows no model. The change log of 28 October 2026 (7.131.0) says: "Remove SVF2 Geometry download fallback via HTTP if the WebSockets fail. WebSockets are now required." [S49].
  - It finds the model's region by itself (region routing) [S11, S30].
  - It **retires `Autodesk.DataVisualization`** (sprites and heatmaps for sensors). The post says only: "we're planning to add general support for heatmaps to the SDK". No replacement exists yet.
  - Its model data comes from `vds.*.autodesk.com` hosts. The change log of 25 November 2026 (7.133.0) says so, and that a Content Security Policy "may need to include them" [S49]. The same log (7.124.0) names `api.aps.autodesk.com` for an allow-list.
- **Which version the demo uses:** whichever of version 8 and a pinned version 7 passes the spike (P2-41a). The wrapper uses only the subset that is safe in version 8, so moving later is a change of one address.

### 4.2 Model Derivative

- Converts to SVF2 from, among others: RVT, IFC, NWD, NWC, DWG, PDF, DWF, DGN, FBX, OBJ, GLB, glTF, 3DM, SKP, STP [S6]. The table was "current as of 2026-12-15".
- It does **not** make glTF [S6]. So it cannot feed route B or the ArcGIS SDK.
- A conversion job needs the scopes `data:read` and `data:write` [S18]. Revit options include the 2D views as PDF for Revit 2022 and newer, and "master views" per phase [S18].
- "SVF2 derivatives cannot be downloaded for offline viewing" [S9].

### 4.3 OSS buckets

- Autodesk's own file storage for applications. A bucket is `transient` (24 hours), `temporary` (30 days) or `persistent` [S19].
- We do not need it: Innovo's files are in Forma. It is only the fallback for a file that is not in Forma.

### 4.4 Data Management API and Forma

- Lists hubs, projects, folders, files and versions of Forma (and BIM 360) [S25]. This is what the planned `autodesk-forma` connector uses (P2-28, P2-29). It is not on the list of paid APIs [S1, S2].
- **Can models in Forma be viewed without our copying them? Yes.**
  - Viewer 7 guide: "If the file is in a BIM 360 or Forma workspace, the SVF/SVF2 file is automatically generated." [S7]
  - Viewer 8 guide: "If the file is in a Forma workspace, the SVF2 file is automatically generated." [S8]
  - So the viewer opens the existing result by the version's URN. We start no job, so we need no `data:write`. ADR 0018 decision 3 ("Nexus never starts a Model Derivative job") stays true.

---

## 5. Prices, and what it costs us in a year

### 5.1 What Autodesk states now

The model changed on 8 December 2025 [S1]. The numbers below are from the rate chart image in that announcement [S2]. The date 11/12/2025 is from the image's file name and caption, not from the chart itself.

| Item                                                     | Free tier, each month | Paid tier                                       |
| -------------------------------------------------------- | --------------------- | ----------------------------------------------- |
| Model Derivative, complex conversion                     | 20                    | 3 tokens or 9 dollars for 2 (4.50 dollars each) |
| Model Derivative, simple conversion                      | 60                    | 1 token or 3 dollars for 3 (1 dollar each)      |
| Model Derivative, "basic interactions"                   | 300,000 calls         | 1 token or 3 dollars for 300,000 calls          |
| Automation API for Revit                                 | 5 hours               | 1 token or 3 dollars for 12 minutes             |
| Reality Capture API (photos to a 3D mesh, not 360 views) | 100 photos            | 1 token or 3 dollars for 50 photos              |

- **Which APIs are paid:** Automation, Model Derivative, Flow Graph Engine and Reality Capture. "All other APS APIs will not be rated" [S1]. So the Viewer SDK, the Data Management API, OSS storage, the sign-in API and the Forma APIs (Sheets, Photos, Issues) have no APS charge. Autodesk's own list of free APIs could not be opened (section 18).
- **A token is 3 dollars** by the chart's own wording ("1 token or $3"). That is the US chart price. **The price of a Flex token in the UAE was not read** (Q436), so every dollar figure here is at the US price.
- **Complex or simple?** The chart does not define them. Autodesk's older rule was: Revit, IFC and Navisworks are complex, everything else is simple (seen only in a search summary of a 2023 Autodesk post; the post itself is gone).
- **"Basic interactions"** are the calls that start no conversion: reading a manifest, a thumbnail, the metadata, the properties, the signed cookies [S1]. The viewer makes such calls when it opens a model.
- **Is there a charge per view or per user?** No per-user price exists. A view costs only its basic interactions, which is about 0.00001 dollars a call.
- **Free tier:** each month, with no end date. When a cap is reached, that API stops until the next month, or until we move to the paid tier [S1]. On the paid tier there is no free amount. The announcement's own question and answer: "When I opt into the Paid tier, do I still get free monthly usage caps for paid APIs? No. Once you're on a Paid tier, usage of paid APIs is metered and billed based on actual consumption." [S1]
- **How tokens are bought** [S1]:
  - **Prepay (Flex):** tokens bought in advance. Minimum 100 tokens. They expire one year after purchase. Volume discounts exist.
  - **Pay as You Go:** billed monthly, card or PayPal. Only in the US, Canada, Australia, New Zealand, Japan, the European Economic Area, the UK and Switzerland. **The UAE is not on the list**, so Innovo would prepay.
- **Storage:** OSS is not a rated API [S1]. Files in Forma are part of Innovo's Forma subscription.
- **AEC Data Model API:** its "Data Out" has been charged since 6 October 2026, by the megabyte [S48]. **Nexus does not use it and will not.** The level list and the views come from the manifest, which is not that API.
- **Passthrough billing** (usage charged to a customer's own Autodesk account) does not apply: the application is Innovo's own and Innovo pays. This is the review's note; we read no page on it.
- **Rate limits:**
  - sign-in tokens: 500 calls a minute [S26];
  - OSS: 1,000 requests a minute for one application [S25];
  - Data Management: 50, 300 or 800 requests a minute per endpoint, for one application [S25];
  - Model Derivative: no numbers are published. A 429 answer carries `Retry-After` [S27];
  - a service account: at most 10 for one application by default [S28].

### 5.2 Our yearly cost at the design target

**The recommended way: view what Forma has already converted.** Conversions by us: 0. Paid calls: the viewer's basic interactions.

Assumptions (ours, to be replaced by the P2-41a measurement): 22 working days a month. The number of metered calls for one opening is not published.

| Case   | People who open a model or plan | Openings per person per day | Metered calls per opening | Calls a month                    | Tokens a month | Dollars a year          |
| ------ | ------------------------------- | --------------------------- | ------------------------- | -------------------------------- | -------------- | ----------------------- |
| Low    | 500                             | 2                           | 3                         | 500 × 2 × 22 × 3 = 66,000        | 0.22           | 0.22 × 12 × 3 = **8**   |
| Likely | 2,000                           | 3                           | 10                        | 2,000 × 3 × 22 × 10 = 1,320,000  | 4.4            | 4.4 × 12 × 3 = **158**  |
| High   | 5,000                           | 6                           | 30                        | 5,000 × 6 × 22 × 30 = 19,800,000 | 66             | 66 × 12 × 3 = **2,376** |

- The smallest purchase is 100 tokens, which is 300 dollars at 3 dollars a token, and the tokens last a year. **So the low and likely cases cost 300 dollars a year in practice.** The high case needs about 800 tokens.
- The low case fits inside the free tier (300,000 calls a month). We still recommend the paid tier for production, because on the free tier a busy month would switch the viewer off for everybody until the next month.
- The worker's own calls (reading a manifest when a version is synced) are a few thousand a year and change nothing.

**The fallback we do not recommend: Nexus converts the files itself** (upload to OSS, start a job). Every new version of a Revit file is one complex conversion at 4.50 dollars.

| Case   | Sites | Models a site | Versions a model a month | Conversions a year         | Dollars a year               |
| ------ | ----- | ------------- | ------------------------ | -------------------------- | ---------------------------- |
| Low    | 500   | 1             | 1                        | 500 × 1 × 1 × 12 = 6,000   | 6,000 × 4.50 = **27,000**    |
| Likely | 500   | 2             | 3                        | 500 × 2 × 3 × 12 = 36,000  | 36,000 × 4.50 = **162,000**  |
| High   | 500   | 4             | 5                        | 500 × 4 × 5 × 12 = 120,000 | 120,000 × 4.50 = **540,000** |

This is why the design reads Forma's own result. It is also why Nexus must never start a conversion by itself when a new version appears.

**Other costs that are not APS tokens** (for Ahmed, Q436):

- Forma seats: the service account needs a Forma Build seat only if Sheets, Photos or Issues are read (Q357 already says so). The price was not readable.
- With this route, the ArcGIS Pro seat and the ArcGIS Online organisation are no longer needed for the demo. They are needed only if a project wants route A1 later.

---

## 6. Sign-in and security for people with no Autodesk account

**User permissions: later, when the users are decided.** This section is only about protecting Innovo's Autodesk account. It adds no role and no permission key.

### 6.1 The facts

- **Two-legged token:** the application signs in as itself, with its id and secret. No person is involved.
- **Three-legged token:** a person signs in to Autodesk and allows the application. Our users have no Autodesk account, so this is not for them.
- **Secure Service Account (SSA):** a robot user of our application. It signs a small proof with a private key and gets a three-legged ("user-context") token with no person involved [S28]. It sees only the projects it is invited to. ADR 0018 decision 3 already chose it.
- **The viewer accepts both kinds of token** [S11].
- **The viewer's token is visible in the browser.** Autodesk's own warning: the token must be "restricted for Viewer calls to the `viewables:read` scope", because otherwise "a malicious end user could use an unscoped token to take actions across the platform on the developer's behalf" [S3].
- **`viewables:read`:** "The application will only be able to read the end user's viewable data (e.g., PNG and SVF files)" [S3]. It cannot read the Revit file itself.
- **`viewables:read` is not limited to one model.** It reads every viewable the token's owner can reach [S3].
- **A token for one file exists:** the scope `data:read:<URN_OF_RESOURCE>`: "The application will be able to read only the resource with the URN/Object ID specified" [S3]. Autodesk's 2023 post shows it with a two-legged token, says the viewer "is blocked" for any other file, and says it "also works" for files in Forma and BIM 360, with the version id at the end [S4].
- **Lifetime:** the examples return `expires_in: 3599`, one hour [S26, S4]. No way to ask for a shorter life is documented.
- **Limits:** a token cannot be taken back before it ends. A file already in the device's cache stays there.

### 6.2 The design

1. **Nothing works without the Nexus sign-in, and the sign-in is all it needs.** Every signed-in user may open every model. The access route has no project check.
2. **Who holds the Autodesk knowledge (hard rule 2).** The Autodesk sign-in client (the signed assertion, the token address, the scopes) lives in `packages/connectors/autodesk-forma` and is exported from there. The API imports it and keeps only three things in `apps/api/src/modules/bim/autodesk/`: the cache, the timeout and the 503 `model_host_unavailable`.
3. The API returns `{ delivery, versionId, urn, region, token, expiresAt }` with `no-store`. The token is never logged and never in an address. **It never returns a token with less than 15 minutes left**: near the end it fetches a new one first, so a viewer never starts a long load on a token that is about to end.
4. **The token is short-lived and should open one model only**, so it cannot open other content of Innovo's Autodesk account. The choices, in order. The first one that passes on real Autodesk is used. **The two-legged choice (2) is tested in P2-41a on a bucket file. The service-account choices (1, 3 and 4) are tested in P2-41b on a Forma file**, because a service account reaches files through its invite to a Forma project:
   1. **The one-file scope alone, on the service account's token** (`data:read:<urn>`, with no `viewables:read`) [S3, S4]. The pass test, against real Autodesk and not a fake: the viewer opens the model; **the same token on another URN gives 401 or 403; and the token cannot download the source Revit file.**
   2. **A two-legged token with the one-file scope, for the browser only.** The worker keeps using the service account. This is the form Autodesk's post shows [S4].
   3. **The service account's token with `viewables:read` alone.** It can read the viewables of every project the account is invited to, and no source file. **Accepted for the demo, and for as long as every signed-in user may see everything** (ADR 0024).
   4. **One service account per Nexus project.** The default limit is 10 for one application [S28]. Going over it needs a request to Autodesk, and may need a paid Autodesk Developer Network membership (the review's note; to confirm when asked).
   5. **A pass-through in our API**, as in Autodesk's proxy sample [S5]. It hides the token completely, but every byte of every model then flows through Nexus. That is the load Ahmed wants to avoid.
5. The API keeps one token per model version in memory. A thousand viewers of one model make one call to Autodesk. User count does not multiply calls.
6. This is a **second bounded exception** to "only the worker calls outside", shaped like ADR 0018 decision 9: one folder, a timeout, a 503 on failure, a lint rule.

### 6.3 Do Autodesk's terms allow showing models to people without Autodesk accounts?

- The whole design of two-legged tokens and `viewables:read` exists so that an application can show models to its own users [S3, S11]. Autodesk's announcement says the terms cover "commercial applications and internal business use" [S29].
- **The terms page itself could not be opened by our tool** (section 18). Nothing in the pages we read forbids our use.
- **The exact question, to ask once to Autodesk or to Innovo's reseller (Q437):** "May content hosted in Forma be shown, read-only, to up to 5,000 Innovo staff who have no Forma seat, through one service account of our own application?" It does not block the demo.

### 6.4 What the browser must be allowed to reach (CSP)

- Scripts and styles: `https://developer.api.autodesk.com` [S11].
- Model data: the same host, Autodesk's derivative hosts, and a WebSocket (`wss:`) for SVF2 [S5, S12].
- 360 photos (later): the signed addresses of Autodesk's storage [S21].
- Version 8 loads model data from `vds.*.autodesk.com` and from `api.aps.autodesk.com`; Autodesk's change log names both for an allow-list [S49]. So `connect-src` needs them, with `wss:`.
- `worker-src blob:` (the viewer starts web workers from blobs) is the review's note. We found no page for it, so the spike confirms it.
- **Autodesk names hosts in its change log, not in one complete list** that we could find. The exact list is confirmed from the browser's network panel in the spike (P2-41a) and written into `docs/09-map-arcgis.md` beside the ArcGIS hosts. The web app's CSP then grows by those hosts. This is a hosting item (Q438).
- **The viewer keeps its own cache on the device (OPFS)**, under the web app's origin. The cache rule of ADR 0023 (ask before every use) and its sign-out clear (`Clear-Site-Data: "cache"` on the API's origin) do not cover it. A model a person opened stays on that device until the browser drops it or the viewer's own "Clear model cache" is used (in the viewer since 7.107.0 [S49]). Accepted while every signed-in user may see every model (ADR 0024); it is looked at again when user permissions are decided.
- **App Insights:** Autodesk's hosts are left out of the web app's dependency telemetry, so that no model address or token reaches our logs.

---

## 7. Where the data sits

- **Regions for Forma hubs, OSS and derivatives:** US (default), EMEA, AUS, CAN, DEU, IND, JPN, GBR [S18, S30]. Autodesk describes "EMEA" as the "data center for the European Union, Middle East, and Africa" [S18]. The page does not say in which country it is.
- **There is no UAE or Middle East data centre.** ADR 0018 decision 16 already says so. The nearest by distance are India and the EU.
- **Who chooses:** the region of a Forma hub is chosen when the hub is created [S30]. So Innovo's models already sit where the BIM team's hub is. Nexus does not move them. Which region that is: Q356 asks.
- **Derivatives:** for an OSS file the region is chosen per job with the `region` header, and a file can have derivatives in one region only [S18, S31]. For a Forma file, the result sits with the hub.
- **Where the viewer streams from:** from the region of the model. Since viewer 7.109.1 it finds the region from the URN by itself [S11, S30]. Whether Autodesk has a delivery point in or near the UAE is not published (Q439). We measure the round trip in P2-41a.
- **What Nexus stores in Azure UAE North:** ids, names, the level list and the links. No model, no sheet, no photo.
- This is the same residency position as route A1 (Esri's cloud, outside the UAE), and it removes one copy: with A1 the model is in Autodesk's cloud **and** Esri's.

---

## 8. Speed and load

| Question                         | Answer                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What stays on Nexus              | One token call per model version per hour, a few small reads from our database, and the worker reading a manifest once per version. No model bytes.                                                    |
| What stays on the device         | Everything the eye sees. The viewer downloads and draws the shapes on the device's graphics chip. A huge model is heavy on a tablet in any viewer.                                                     |
| How it loads                     | In steps. SVF2 shares repeated shapes and streams over WebSockets [S9, S12].                                                                                                                           |
| Levels of detail                 | Not a detail pyramid like I3S. It streams and draws step by step. Version 8's "Large Model Experience" gives "smooth navigation without mesh popping" [S10].                                           |
| Repeat visits                    | A cache on the device's disk, on by default since 7.98 [S13]. Safari has a limit with several viewers on one page [S13].                                                                               |
| Tablets and iPads                | The pages name fixes for iOS and Android tablets and WebGPU on Android Chrome [S32]. **No support table for mobile was found.** We test on a real tablet (P2-41a).                                     |
| Offline                          | No. SVF2 cannot be downloaded for offline use [S9]. A site with no signal shows nothing new, as today.                                                                                                 |
| Making it lighter for the device | Load nothing until the panel is opened. Open the 2D plan first on small screens. In 3D, show one level at a time. If a model is still too heavy, the BIM team can keep a light 3D view for publishing. |

**Keeping the demo safe.** The model now depends on a network path to Autodesk at demo time. So:

1. Test on the demo room's network and on a phone hotspot, before the rehearsal. WebSockets must pass.
2. Open the model and each plan once on the demo laptop before the demo, so the device cache (OPFS) is warm.
3. Keep **one small GLB file through route B** as the fallback, and a screen recording of the real flow. This is route B's role from now on: **the Autodesk-unreachable fallback**, and a door for a small object that is not in Forma. (It is not an offline mode: the file still comes from our own API.)
4. When Autodesk's script does not load, the panel shows the "model host unavailable" state with "Try again". It never shows an empty box or breaks the page.
5. **Know the limit of the fallback.** GLB repacking (P2-36b) is built only when asked. So the fallback file is served as uploaded and is capped by ADR 0023: 15 MB for a shell, 4 MB for a level file, and no preview, so a shell over 3 MB misses "first visible" on site 4G.
6. **The fallback needs two frontend things before the freeze** (section 16.1): the GLB part of the frontend's package F-3 (the wrapper that downloads a GLB file itself and hands it to the ArcGIS SDK), and the test TV-8 of `06` section 9.2 (does the SDK's glTF loader go through the request interceptor?). TV-8 is run during the spike days. **Without them the only fallback is the screen recording.**

**What this does to `06` and ADR 0023:** the budgets stay. They are now measured for this route too. The GLB repacking, the content route's cache headers and the PDF tiles matter only for route B and for PDFs that are not in Forma.

---

## 9. ArcGIS: can the model be on our map?

**The Autodesk viewer is its own canvas. It is not an ArcGIS layer, and the ArcGIS SDK cannot read SVF2.** Confirmed: the viewer shows only SVF or SVF2 [S7], and Model Derivative makes no I3S and no glTF [S6].

| Path                                                           | What it gives                                                                                                                                                                                                                                                   | Use for Nexus                                                                                                                                       |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ArcGIS GeoBIM**                                              | An Esri app, built from templates. It links Forma files and issues to map features and shows the Forma file "in the Autodesk Viewer, while concurrently analyzing map or scene content", side by side [S33]. The model itself is not drawn in the ArcGIS scene. | **No.** Each user "must sign in to an Autodesk Construction Cloud account" [S34]. It is an app, with no SDK or embed for our page [S33].            |
| GeoBIM "Add Document Models" (beta)                            | Makes a **simplified** 3D object layer from Revit and IFC files in Forma, placed on the map, and can be run again when files change [S35]. One object per model: no levels, no categories.                                                                      | A possible automatic "shell on the map" later. It is beta, it may need ArcGIS Enterprise, and it did not support Revit 2026 files when read (Q440). |
| **ArcGIS Pro, building scene layer (route A1)**                | Pro reads the Revit file from Forma and publishes an I3S layer with levels and categories. It can be scripted on a Windows machine with Pro (seen in Esri's search summary; the page refused our tool).                                                         | Optional per project, after the demo. A person or a scheduled Windows job per version.                                                              |
| Esri base map inside the Autodesk viewer                       | A community sample by an Autodesk engineer puts Esri imagery and terrain in the viewer [S36]. Not a product.                                                                                                                                                    | No. A sample with known limits.                                                                                                                     |
| The viewer's Geolocation extension                             | Converts longitude, latitude and height to model coordinates and back, for one model [S37].                                                                                                                                                                     | Yes, later: to place a DATOMS asset that has coordinates inside the model.                                                                          |
| **A direct path from Forma or APS into an ArcGIS scene layer** | None was found, other than the two Esri tools above.                                                                                                                                                                                                            |                                                                                                                                                     |

**The map approach**

| Option                                                     | Load on us                               | Load on the device         | Verdict                                            |
| ---------------------------------------------------------- | ---------------------------------------- | -------------------------- | -------------------------------------------------- |
| The maps as they are; a model panel on the project page    | A token                                  | Only what the user opens   | **Chosen.** Before the freeze.                     |
| The same, and a click on a building's zone opens the panel | Nothing more                             | Nothing more               | **Yes.** Frontend only.                            |
| The same, plus a drawn building outline on the map         | A polygon from our database              | A polygon                  | **Before the freeze, as P2-48** (2026-12-24): read from the model by the worker, not drawn. |
| The same, plus an A1 scene layer for a chosen project      | A token. A person publishes each version | A full 3D layer on the map | Optional, after the demo, where a client wants it. |
| The same, plus GeoBIM's simplified shell                   | An ArcGIS item per project               | One light 3D object        | Look again when the tool leaves beta (Q440).       |
| GeoBIM as the page                                         | None                                     | —                          | No: every user needs an Autodesk sign-in.          |

**How it fits the project page.** The site map keeps its 2D, 3D and satellite modes and its live asset icons, unchanged. The model panel sits beside or over the map (the frontend team chooses). The two are linked by ids (building, level, zone), not by a shared camera.

---

## 10. Live DATOMS equipment on the model

- **On the map: nothing changes.** The asset icons stay on the ArcGIS site map.
- **Beside the viewer, from day one:** when a floor is picked, the page lists the assets whose `level_id` is that floor, with their reported status, from our own API. No Autodesk feature is needed.
- **Inside the viewer, later (P2-43):**
  - Our own markers. The viewer lets a page draw on top of the model, and it gives each element a number (`dbId`) and a stable external id [S17]. `bim.element_link` (ADR 0018) already has the place for "this asset is that element".
  - An asset with coordinates can be placed with the Geolocation extension, if the model is georeferenced [S37].
  - **Do not build on `Autodesk.DataVisualization`.** It is retired in version 8 with no named replacement [S10]. Markers should be plain HTML placed with the viewer's own world-to-screen function, or version 8's render layers.
- **Hard rule 1 holds:** a marker shows the status DATOMS reports. No colour, threshold or heat map is made up by Nexus. Element-level live data stays phase 3 (ADR 0018 decision 1).

---

## 11. 2D drawings

| Where the drawing is                      | How the viewer gets it                                                                                               | What Nexus stores            |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| A sheet or plan view inside a Revit model | It is a 2D view in the model's converted result [S6, S18]. The viewer opens it by the model's URN and the view's id. | The URN and the view id      |
| A PDF or DWG file in Forma's Files        | Forma converts it like any file [S6, S7]. The viewer opens it by its URN.                                            | The URN                      |
| A sheet in Forma Build's Sheets tool      | The Sheets API lists sheets with number, title, version set and a `viewable` (URN and view id) for the viewer [S16]. | The sheet id and the two ids |

- **The Sheets API** [S16, S38]: reads sheets with a two-legged or a service account token, scope `data:read`. It gives `isCurrent` and version sets. It does not work for BIM 360 projects. It only takes PDFs as uploads. Sheet compare is a feature of the Forma screen; no compare call was found in the API.
- **Does this replace the PDF tile pyramid (P2-36 part c)? Yes, for every drawing that is in Forma.** The viewer streams vector sheets from Autodesk, so Nexus draws no tiles and stores no PDF. Part (c) would matter only for a PDF that is not in Forma, which no project needs today. **Deferred, not built.**
- **Does it replace the Forma PDF chain (P2-30, P2-32)?**
  - P2-28 (the catalogue), P2-29 (the connector) and P2-30 (the admin API to browse and track files) **stay**. They are how Nexus learns the URNs.
  - P2-32 **is replaced** by a link: it no longer downloads and stores a PDF. It stores the link from a level to a view. The "Open original" download is dropped. This removes a blob container, a content route and the security review of serving fetched files.
  - ADR 0018 decision 11 and ADR 0023 decision 5 are amended by ADR 0025.

---

## 12. 360 site captures

**Can Innovo upload 360 photos to Autodesk? Yes, to the Photos tool of Forma Build.**

- The Photos tool lists "360 photo viewer support" in both its old and its new form (the new one started on 24 March 2026) [S20].
- Photos are added by the mobile app or by bulk upload on the web [S20]. Supported formats and size limits were not on the page we could read.
- **360 video walks:** the API has a media type `VIDEO` [S21], so videos are stored. Nothing we read says Forma plays a 360 video as a walk, or places captures along a route on a plan.

**Can Nexus read them? Yes, read-only.**

- `POST …/construction/photos/v1/projects/:projectId/photos:filter` [S21]. Scope `data:read`. "User context required", a three-legged token. A service account token is three-legged [S28, S38], so it should work. **To verify (P2-44).**
- Each item has a media type (`NORMAL`, `INFRARED`, `PHOTOSPHERE`, `VIDEO`), the time taken, latitude and longitude, what it was added with (an issue, a form, the gallery…), and two short-lived signed addresses: the file and a thumbnail [S21]. The example address lives 60 seconds.
- **Can a capture be pinned to a sheet or a place in the model?** In Forma's own screens a photo can be added as a reference on a sheet. In the API, a photo has **no sheet, no level and no position on a plan**, only latitude and longitude [S21]. The Issues API reads pushpins on files (2D and 3D), but "we do not currently support creating, updating, or retrieving issues with pushpins on sheets" [S24].

**So in Nexus:**

- A "Site photos" list per project, newest first, with a filter for 360 photos. The browser loads the picture straight from Autodesk's signed address, so the image never passes through Nexus.
- A 360 photo is a wide flat image. The Autodesk viewer does not show it. The frontend shows it with a small panorama component of its own choice.
- A photo with coordinates can be a pin on the ArcGIS site map. A photo with none is only in the list.
- **Not possible from Autodesk's data:** a dot on the floor plan for each photo, and a walk from dot to dot.
- **A signed address lives about a minute**, so it must be asked for when the user opens the photo. That is one more call from the API to Autodesk per opening. It needs its own small decision (cache, limits), because here user count does change call volume a little (Q441).

**Price, storage and region:** the Photos API is not a rated APS API [S1]. Storage is part of Forma Build. The region is the hub's. The service account needs a Build seat (Q357 says so already).

---

## 13. All of it together, Tandem, and the role of Forma

**Can one Autodesk viewer show the 3D model, the 2D sheets and the 360 photos linked to each other?**

- **3D and 2D: yes.** One viewer loads both from the same file. Autodesk's extensions include a document browser, a split screen, a minimap and a levels panel [S14, S15, S39]. The levels and minimap extensions are described only in Autodesk blog posts, not in the reference, so the spike checks them on version 8 (P2-41a). The flip to 2D does not depend on them. The floor isolation uses the levels extension, driven by our own floor list (section 3.3).
- **360 photos: no.** They are not viewables. They sit in a panel beside the viewer, linked by project and date, and by place only when a photo has coordinates.
- **Our own page links them:** the level picked in Nexus chooses the plan, the level in 3D, the asset list and (later) the photos.

**Autodesk Tandem** [S40, S41, S42]

- A digital twin product for running a finished building: facilities, assets, "streams" of sensor data, a Data API.
- Free tier: up to 500 tagged assets, 3 facilities (the help page; a search summary of the price page says 1,000 assets and 200 streams). Paid: a search summary gives 3,540 dollars a year for 10,000 assets and 2,000 streams. The price page refused our tool.
- An embedded Tandem viewer exists as samples that the documents call a demonstration of an "un-released" SDK [S40].
- **Should Tandem be the hub? No.** To show live values in Tandem, Nexus would have to **write** DATOMS data into Autodesk. That breaks the read-only rule and puts Innovo's live data in a second cloud. Tandem is for the owner after handover, and Nexus monitors sites under construction. Look again only if a client asks for a Tandem handover.

**Forma's role.** Forma is and stays the **source of record for design and site documents**: models, sheets, photos, issues. Nexus is the hub for live site data and the map. Nexus reads Forma and links to it. It does not copy it.

---

## 14. WhiteHelmet as the reference

WhiteHelmet is a Saudi construction technology company. Only its public pages were read [S43, S44, S45, S46]. Two of the three addresses we were given did not open (one 404, one expired certificate), and no Capterra page or demo video was found. **No product screen was visible to our tool**, only text and captions. So the layouts below are from their words, not from screenshots.

### 14.1 What their pages describe

| Feature                    | What the page says                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 360 capture                | Walks recorded by zone with ordinary 360 cameras, kept by zone and date. Each capture appears on the floor plan, and a marker on the plan follows the user [S44]. |
| Timeline                   | A split screen with two capture dates side by side [S44].                                                                                                         |
| BIM comparison             | "Timelapse & BIM Comparison" is named. How it looks is not described [S44]. A side-by-side of 3D and 360 was **not seen**.                                        |
| Observations               | Issues pinned on the 360 image, with a form beside the pin and a workflow to closure [S44].                                                                       |
| AI                         | Hazards flagged in captures; progress detection from drone images [S44, S45].                                                                                     |
| Map and 3D                 | One 2D and 3D map with drone captures, CAD, BIM (IFC, RVT) and point clouds as layers [S45].                                                                      |
| Progress against the model | Scans or drone images compared with the BIM model, differences in red; work packages on a master plan coloured by status [S45].                                   |
| Live data                  | Site sensors give live alerts on the 3D map [S45].                                                                                                                |
| Live visit                 | A live 360 video tour from a phone, recorded [S46].                                                                                                               |
| Integrations               | The home page names Autodesk Construction Cloud among others [S43].                                                                                               |

### 14.2 What we can deliver, and when

| Feature                                                       | With what                                                                              | When                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| The model from the top, floors, the 2D plan of each floor     | Autodesk viewer, Forma (section 3)                                                     | **Before the freeze**, if Forma access arrives by 2 January  |
| A click on the map opens the model                            | Existing zones on the ArcGIS map                                                       | **Before the freeze** (frontend)                             |
| 2D and 3D side by side                                        | Autodesk viewer (split screen), or two viewer boxes                                    | After the freeze (frontend)                                  |
| Live equipment with the floor                                 | Our own data beside the viewer                                                         | Before the freeze as a list. Markers inside the model: after |
| Live sensor alerts on the map                                 | Already there: DATOMS events on the ArcGIS map                                         | Done in phase 1                                              |
| 360 photos in a list, opened in a panorama panel              | Forma Build Photos API, our own panel                                                  | After the freeze                                             |
| 360 photos as pins on the site map                            | Photo coordinates on ArcGIS, when a photo has them                                     | After the freeze                                             |
| 360 captures as dots on the floor plan, a marker that follows | Not in Autodesk's API [S21, S24]                                                       | **Needs another product**                                    |
| Two dates side by side                                        | For photos: two panels, by date. For walks: a capture product                          | After the freeze for photos. Walks: another product          |
| Drone map as a layer                                          | An ArcGIS image layer, if Innovo has drone maps (the roadmap's gallery and drone item) | After the freeze. Not studied here                           |
| Progress against the BIM model, differences in red            | Nobody gives it to us as data                                                          | **Not possible for Nexus.** See 14.3                         |
| AI hazard or progress detection                               | Not a display feature                                                                  | **Not possible.** Out of scope                               |
| Live 360 visit                                                | A video call product, or the CCTV plan of phase 2                                      | Not this study                                               |

**Capture products.** A 360 walk that is placed on the plan, with a timeline and a comparison with BIM, is what products such as OpenSpace, Cupix, HoloBuilder and Matterport sell. Autodesk lists capture partners in its integrations pages (Cupix is in the directory; a Matterport integration with Forma Build is described) [S47]. We did not study their APIs or prices. In general their captures live in the vendor's own cloud and appear in Forma as a link or a partner card, not as files Nexus could read from Forma. If Innovo wants walks, the question is "which capture product", and Nexus would then link out to it or embed its viewer, as a new connector (Q435).

### 14.3 Nexus is read-only monitoring

- Hard rule 1: Nexus shows what a source reports. **It never works out a progress percentage, a deviation or a hazard.** If a source (a capture product, the planning tool) reports progress, Nexus can show that number with its source and time.
- A status colour on a master plan would need a source for the status. Today there is none.

### 14.4 Layout ideas for the frontend team

Ideas only. Use Innovo's brand (Slate `#122023`, Aqua `#9EF3EE`, Poppins) and Nexus's own components. Do not copy WhiteHelmet's look, wording or branding.

1. **Map first.** The site map stays the first thing on the project page, as it is.
2. **A floor rail.** In the model panel: a narrow list of the floors, top floor first, as the model names them. One click changes the floor everywhere.
3. **One stage, a flip:** "3D" (from the top, the default) and "2D" (that floor's plan), and later "Photos". The stage sits beside the map on a desktop and over it on a tablet.
4. **Context stays put.** Beside the stage: the equipment on this floor with its reported status and time.
5. **Date is a filter, not a mode.** For photos: a date picker, and "compare" opens a second panel with another date.
6. **Always say where a picture comes from:** "From Autodesk Forma, version 12, published 3 January". When Autodesk does not answer: "Could not load the model" with "Try again", never an empty box.

---

## 15. APS against routes A1 and B

| Question                  | Autodesk viewer (this proposal)                                         | A1 · ArcGIS building scene layer             | B · uploaded GLB                                                     |
| ------------------------- | ----------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------------------------- |
| Our load                  | A token. No bytes.                                                      | A token. No bytes.                           | We store, repack and serve every byte. The worker needs about 2 GiB. |
| People's work per version | None                                                                    | A person publishes in ArcGIS Pro             | Somebody makes a GLB and uploads it                                  |
| Cost                      | About 300 dollars a year of tokens                                      | A Pro seat, an organisation, credits         | Azure storage and traffic                                            |
| Speed                     | Streams in steps. Not measured yet                                      | Streams with detail levels. Not measured yet | One file, no detail levels                                           |
| 2D drawings               | **Yes, every sheet, also Revit-only sheets and DWG**                    | No. A PDF panel beside it                    | No                                                                   |
| Security                  | A one-hour token in the browser, for one model only if the test passes  | A token per project credential               | Our own 10-minute ticket, every request checked                      |
| Where the data is         | Autodesk's cloud, where it already is. No new copy                      | A second copy in Esri's cloud                | Azure UAE North                                                      |
| On the map                | No. In a panel beside the map                                           | **Yes**                                      | Yes                                                                  |
| Work before 12 January    | About 5 lane days, swapped in                                           | In the plan. Needs three outside things      | In the plan, in build                                                |
| Lock-in                   | To Autodesk's viewer and format. Innovo's models are in Autodesk anyway | To Esri, which we have anyway                | None                                                                 |
| If the vendor changes     | Viewer 8 in 2027: the wrapper is changed in one folder                  | —                                            | —                                                                    |

**Against the CLAUDE.md rules**

- **Read-only:** kept. Scope `data:read` and viewables only. No job is started. Nothing is written to Autodesk.
- **Rule 1 (show what the source gives):** levels, sheet names and versions are shown as the model has them.
- **Rule 3 (nothing hard-coded):** no level names, no sheet numbers, no folder names in code.
- **Rule 4 (user count and call volume):** a token is cached per model version, so users do not multiply calls. The 360 photo address is the one exception to design carefully (Q441).
- **Rule 6:** the new routes are for any signed-in user (`@AnySignedIn`), as the open-visibility decision sets for phase 2 (its ADR is 0024, written by another task). No permission key and no project check are added here. User permissions: later, when the users are decided.
- **Rule 7 (`@arcgis/*` only in `components/map/arcgis/`):** kept, and copied. `05` section 12.4 puts the model viewer wrapper in the ArcGIS folder. The Autodesk viewer is not ArcGIS, so it gets its own home, to add to `docs/05-file-structure.md`:
  - `apps/web/src/components/model-viewer/ModelViewer.tsx`: the wrapper pages use;
  - `apps/web/src/components/model-viewer/types.ts`;
  - `apps/web/src/components/model-viewer/aps/`: **the only place that loads the Autodesk script or touches `Autodesk.*`**.
    The script comes from Autodesk's address at run time [S7]. There is no npm package to import, so the lint rule looks for the global name and the address.
- **Rule 10:** the application's secret and the service account's key come from Key Vault or `.env.demo`.

**The choice asked for.** (a) replace B, (b) add APS beside A1, (c) keep the plan. **We recommend (b), with APS as the main route.**

| Thing                          | Verdict                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Autodesk viewer (route D)**  | **Build now.** The default for models and drawings.                                                                                                                                                                      |
| **Route A1 (I3S)**             | **Defer.** Optional per project, after the demo (P2-45). Its code part (P2-21) is not built before the freeze.                                                                                                           |
| **Route B (GLB upload)**       | **Keep as built** by P2-07 to P2-09. Its role: **the Autodesk-unreachable fallback**, and a small site object that is not in Forma. Capped at 15 MB (4 MB for a level file; ADR 0023). No new backend work.              |
| **P2-36 (a) measurement**      | **Keep.** It now also measures the Autodesk viewer.                                                                                                                                                                      |
| **P2-36 (b) GLB repacking**    | **When asked** (orchestrator, 2026-12-23). Not scheduled. A GLB is served as uploaded, at most 15 MB.                                                                                                                    |
| **P2-36 (c) floor plan tiles** | **When asked**, together with P2-32, and only for a project whose drawings are not in Forma.                                                                                                                             |
| **P2-32 PDF copies**           | **Drop for drawings in Forma.** Replaced by the level link to a sheet or view. **A project with no drawings in Forma has no plan display until P2-32 and P2-36 (c) are built for it.** No project is in that case today. |

---

## 16. The plan

### 16.1 Before the 12 January freeze: the model on the project page

**Day one, for Ahmed (it involves keys, so no agent does it):**

1. Create a **Server-to-Server APS application** on the free tier, and **one service account** for it. Keep the secret and the private key in `.env.demo` on the demo laptop. Never paste them into a prompt or a log.
2. **Send Q357** to the Forma hub admin, with the application's **Client ID** and the **service account's email**. Q357 was on hold; it is ready to send once the application exists.

**Tasks that move out or shrink:**

| Change                                                                           | Lane days |
| -------------------------------------------------------------------------------- | --------- |
| P2-21 code part (the ArcGIS token broker) → after the demo                       | −1.5      |
| P2-32 (download and serve the PDF) → dropped for Forma drawings                  | −1.5      |
| P2-28 trimmed: no Blob streaming of downloads, no `bim.floor_plan.render` step   | −0.5      |
| P2-29 grows: the manifest, the views, the AEC level data, and the sign-in client | +0.5      |
| **Net freed in the lanes**                                                       | **3**     |

Two things are not in this table:

- **The P2-21 publish part (1 day)** also moves after the demo, for a project that wants A1. But in `P2.md` that day was the plan's one slack day (lane A on 11 and 12 January, "if access came"). So it frees no new day: it makes the slack day real.
- **P2-36 part (b) (GLB repacking).** The revised plan had already moved it out of the freeze. It is now "when asked".

**New tasks:**

| ID         | Task                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Agent                     | Depends on                    | Waiting on                           | Days          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------------------- | ------------------------------------ | ------------- |
| **P2-41a** | **Spike, on day one or two.** With the APS application on the free tier: a dev-only script converts **one sample Revit file that is not Innovo's** in an OSS bucket (Q431, decided: yes; the script alone has `data:write`, and it never touches `nexus_demo` data). A throwaway page outside `apps/`, not merged. It proves, in this order: floor isolation with `Autodesk.AEC.LevelsExtension` driven by a level list; the flip to a sheet; viewer 8 preview against a pinned version 7; a tablet; WebSockets; the host list for the CSP; the metered calls for one opening; **the two-legged token choice of section 6.2 on a bucket file** (the model opens, another URN is refused, the source file cannot be downloaded). **TV-8 of `06` is run in the same days** (the GLB fallback depends on it). The page is kept until P2-41b has run on it. **It gives the frontend a real dev URN.** Findings go into this file and `06`. | general agent, frontend   | The APS application (day one) | Ahmed's day-one task                 | 1 (QA slot)   |
| **P2-37**  | **Shared types, OpenAPI and the mock.** The delivery kind `aps_viewable`; the access answer `{ delivery, versionId, urn, region, token, expiresAt }`; `plan` on a level (a sheet or a view; `views[]` on a model version is left out for now, see the P2-37 note in `docs/sprints/P2.md`); problem code reuse (`model_host_unavailable`). zod schemas in `packages/shared`, `openapi-phase2.yaml`, and mock server entries the same day so the frontend can start. A small migration that needs only `0029_bim`: `delivery` accepts `aps_viewable`, and two settings. The views, the levels and `bim.floor_plan` as a link are in the migration of P2-28 (plan review F1).                                                                                                                                                                                                                                                                                                              | backend-api, database     | P2-05                         | ADR 0025 accepted                    | 1             |
| **P2-29**  | **`autodesk-forma` connector, amended.** As written, plus: read a version's manifest (state), its sheets and views, and its `AECModelData.json` (levels); and export the **Autodesk sign-in client** (the assertion, the token address, the scopes) for the API to import. No method can start a conversion. It moves **before** P2-39 and P2-30.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | datoms-integration        | P2-28, P2-35                  | Real run: Q357                       | 2.5 (was 2)   |
| **P2-39**  | **Read-only catalogue sync of models, levels and views.** A step in the worker's `bim-source-sync`: for each tracked file version, store the manifest state, the sheets and views and the levels in the catalogue, through the connector. **No file is downloaded or copied, and no conversion is ever started.** A level or view that is gone is retired, never deleted. Publishing upserts `core.level` as today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | datoms-integration        | **P2-29**, P2-37              | —                                    | 1             |
| **P2-38**  | **Viewer token endpoint.** Behind `POST …/models/{modelId}/access`, in `apps/api/src/modules/bim/autodesk/`: the cache per model version, the timeout, the 503 `model_host_unavailable`, and "never less than 15 minutes left". The sign-in client is imported from the connector. Access follows the rule in force (ADR 0024: every signed-in user). The lint rule that keeps HTTP clients out of the rest of the API covers this folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | backend-api               | P2-37, P2-09, P2-29           | —                                    | 1             |
| **P2-40**  | **Fixtures, tests and the frontend guide.** Autodesk-shaped synthetic fixtures (a manifest with sheets and views, `AECModelData.json`, a token answer, a 429 with `Retry-After`). Contract tests for the connector; integration tests for access against a fake (cache, expiry, the 15-minute rule, timeout, no sign-in gives 401, the scope string that is asked for, no token in logs); a guard test that no code path can start a conversion. **The fake proves what Nexus asks for, not that Autodesk isolates a model: that is proved only on real Autodesk, in P2-41a and P2-41b.** The guide moves into `05` section 12.4.                                                                                                                                                                                                                                                                                                      | qa, architect             | P2-38, P2-39                  | —                                    | 1 (QA slot)   |
| **P2-41b** | **The Forma checks, on the spike page, the day access arrives.** It waits for no build task. Only what a bucket file cannot show: the service account's invite works; **the service-account token choices of section 6.2 on a Forma URN**, with the pass test; `AECModelData.json` downloads for a Forma URN (Q432); what the BIM team's publish set gave (which sheets and views exist); the time to first picture of a real Innovo model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | general agent, with Ahmed | P2-41a                        | **Forma access by 2 January (Q357)** | 0.5 (QA slot) |
| **F-3b**   | **Frontend package** (the frontend engineers): the model panel on the project page, the `components/model-viewer/` wrapper, the top view, the floor rail, the 3D/2D flip, the "model host unavailable" state, and the click on a building's zone that opens the panel. It starts on the mock and on the spike's dev URN. **Also in scope before the freeze: the GLB part of F-3** (the wrapper downloads the file and hands it to the ArcGIS SDK, `06` section 6.6), because it is the Autodesk-unreachable fallback.                                                                                                                                                                                                                                                                                                                                                                                                                  | frontend engineers        | P2-37, P2-41a                 | —                                    | —             |

**The lane sum.**

- New lane days: P2-37 (1) + P2-39 (1) + P2-38 (1) = **3**. Net freed in the lanes: **3**. So the lanes still use **25 of their 26 days**, as before.
- **The one free lane day is real slack now.** In the old plan it was also the day held for the A1 publish. It is kept for what the spike finds. (An earlier draft of this section said 1.5 days of slack. That counted the publish day twice.)
- The QA and review slot had 13 days and used 7. It now also holds P2-41a (1), P2-40 (1) and P2-41b (0.5): 9.5 of 13.
- **Lane A:** P2-37 on Monday 28 December, and P2-38 on Friday 8 January, in the place of the P2-21 code part. P2-12 finishes on 11 and 12 January.
- **Lane B, in the new order:** P2-28 (1.5), **P2-29 (2.5)**, **P2-39 (1)**, P2-30 (1.5) = 6.5 days. In the revised `P2.md` it is P2-28 (2), P2-30 (1.5), P2-32 (1.5), P2-29 (2) = 7 days.
- If something slips, P2-30 gives way first (the demo CLI can make the links), then the level read of P2-39 ("the admin types the level list").

**Order:** the spike on 23 or 24 December, or the first day the APS application exists. P2-37 on Monday 28 December. Lane B as above from 4 January. P2-38 on Friday 8 January, after P2-29 (done Thursday 7) and P2-09. P2-41b on the day access arrives, on the spike page: it depends only on P2-41a and Q357.

**What the demo shows:** the maps as they are; on the project page the building from the top, streamed from Autodesk; the floor list from the model; the flip to a floor's 2D plan. **If Forma access has not arrived by 2 January,** the code is done against fixtures and proved on the sample file, and the demo shows no Innovo model, the same as the current plan. The sample file is never shown as Innovo's (no sample data in the demo).

**The frontend guide in short** (the full text moves to `05` section 12.4 in P2-40):

1. One wrapper, `<ModelViewer>`, in `components/model-viewer/`. Only its `aps/` folder loads Autodesk's script, from Autodesk's address, pinned to a version. Use only what is safe in viewer 8; the version itself (8 preview or a pinned 7) is set by the spike.
2. Load nothing until the panel is opened. Then call `POST …/access` and give the viewer the URN and the token through its token callback. Ask again one minute before `expiresAt`.
3. Open on the default 3D view with the camera above the model. The floor rail comes from our API (`levels[]`). The viewer's own levels panel is not shown.
4. A floor click isolates that level in 3D through `Autodesk.AEC.LevelsExtension`, inside `aps/`, matched to our level by name and elevation. "2D" loads `level.plan` (a sheet or a view) in the same viewer. A level with no plan shows "No plan for this floor yet".
5. Never put the token in the page address, in storage or in a log. A 503, or a script that does not load, shows "Could not load the model" with "Try again". A 404 means the model is gone: close the panel.
6. Do not use `Autodesk.DataVisualization`, `viewer.impl` or three.js objects: version 8 removes them [S10].
7. Send the timing marks of `06` section 8.5 for this viewer too.

### 16.2 After the freeze (from 18 January)

| ID        | Task                                                                                                                                                                                               | Depends on    | Waiting on                                                        | Days |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------- | ---- |
| **P2-42** | Sheets from Forma Build's Sheets tool in the catalogue (number, title, version set, the viewable), and "newer drawing available" for a level's plan.                                               | P2-29, P2-39  | A Build seat for the service account, if Innovo uses Sheets       | 1.5  |
| **P2-43** | Equipment inside the viewer: the element link read route for Autodesk ids, and the frontend guide for markers (no DataVisualization).                                                              | P2-41b, P2-09 | An asset-to-element list from the BIM team, or coordinates        | 2    |
| **P2-44** | Site photos, read-only: migration, the worker job that syncs photo records (not files), the list route with the 360 filter, the signed address on opening. A security review of the address route. | P2-29, P2-06  | Innovo uses the Photos tool; a Build seat for the service account | 3    |
| **P2-45** | Route A1 for a project that wants the building on the map as real 3D: this is P2-21, code and publish. `P2.md` keeps the number P2-21.                                                             | P2-09         | The Pro seat, the organisation, the person (Q358)                 | 2.5  |
| **P2-46** | A building outline on the site map, and on the portfolio map when zoomed in to a site: `core.building.footprint`, the admin draw route, the viewer list. Only if Ahmed wants it.                   | P2-31         | —                                                                 | 1    |
| **P2-47** | Hosting items: the CSP hosts in the web app, the Autodesk secret and key in Key Vault, the viewer's version pin. Docs: `05-file-structure`, `09-map-arcgis`, `08-security-privacy`.                | P2-41a        | Ahmed opens the hosting stage                                     | 1    |
| P2-36 (b) | GLB repacking: **when asked**, no date.                                                                                                                                                            | —             | —                                                                 | 1    |
| P2-36 (c) | PDF tiles, with P2-32: **when asked**, only if a project has drawings that are not in Forma.                                                                                                       | —             | —                                                                 | —    |

**P2-46 is replaced by P2-48** (2026-12-24): building shapes with floor slices, before the freeze. See `docs/sprints/P2.md` and `05` section 7.2a. The row above is kept as it was decided on 23 December.

Later, and only when asked for: a capture product for 360 walks (Q435), a drone map layer, Tandem. **User permissions for any of this: later, when the users are decided.**

### 16.3 What we need from Innovo and from Autodesk

The minimum. Process and detail questions are left out on purpose.

1. **From Ahmed, day one:** the APS application and its service account, then Q357 sent with the Client ID and the service account's email (section 16.1).
2. **From the Forma hub admin (through Ahmed):** add the Client ID as a custom integration, and invite the service account to the demo project with View and Download. This is Q357. It is now the **only** outside thing the 3D model and the floor plans need.
3. **From the BIM team, one request:** "add each floor plan view to the Revit publish set". By default only sheets and the default 3D view are published. Everything else is already asked in Q356.
4. **From Autodesk or the reseller, once:** the question of Q437. And only if the token tests fail: the service account limit above 10.
5. **From Ahmed:** the decisions of Q436, Q437 and Q438.

### 16.4 Costs, for Ahmed

| Item                                                        | Cost                                                                                               |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| APS, to the demo                                            | **0.** The free tier covers it: no conversions, and far fewer than 300,000 calls a month.          |
| APS, production                                             | 100 Flex tokens a year, about **300 dollars** at the US price. Up to about 2,400 in the high case. |
| A Forma Build seat for the service account (sheets, photos) | One seat. Price not readable (Q436).                                                               |
| ArcGIS Pro seat and ArcGIS Online organisation              | **No longer needed for the demo.** Only for a project that wants route A1.                         |
| Azure                                                       | Less than planned: no PDF copies, no tiles, no model bytes for this route.                         |

---

## 17. What changes in other documents

ADR 0025 was accepted on 2026-12-23 (orchestrator). The changes below were applied the same day, except where a line says "not yet".

| Document                              | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ADR 0018**                          | Decision 6: A1 is no longer "the" 3D route; it is optional per project. Decision 9: a second bounded exception (the Autodesk token). Decision 10: levels are read from the Forma viewable. Decision 11: a floor plan is a link to a view, not a stored PDF. Decision 15: a third access shape. The options table: route D is chosen and built.                                                                                                                                                |
| **ADR 0023**                          | **Already applied in the re-review (2026-12-23):** decision 5 (PDF tiles), the PDF column of the headers table and the 30-second scope memo apply only to a project whose drawings are not in Forma, and P2-32 returns with P2-36c in that case; decision 3 (repacking, P2-36b) is built when asked; the cache rule and the sign-out clear do not cover this route. Decisions 2, 3, 4 and 6 apply to route B only. On acceptance: decision 1 says that the budgets cover the Autodesk viewer. |
| **`05-architecture.md`**              | Section 7.2 (the delivery kinds), 8.6 and 8.6a (`delivery` check, `provider_ref`, the views of a source version, `bim.floor_plan` as a link, the settings `bim.delivery_allowed` and `bim.autodesk_token_timeout_ms`), 9.6 (the sequence of section 3.3), 12.4 (the wrapper's folder, the third access shape, the flip), 13 and 14.                                                                                                                                                           |
| **`06-model-loading-performance.md`** | A new section 4a for this route: the budgets, what to measure in P2-41a and P2-41b, and the note that section 7 (tiles) is only for drawings that are not in Forma.                                                                                                                                                                                                                                                                                                                           |
| **`docs/sprints/P2.md`**              | The tables of sections 16.1 and 16.2: P2-37 to P2-47 with P2-41a and P2-41b, the moves of P2-21, P2-32 and P2-36c (P2-36b is already "when asked" there), the amended P2-28 and P2-29 and the new order of lane B, Ahmed's day-one task, the F-3b package, and "what can be shown on 15 January" (the 3D model and floor plans now depend only on Q357).                                                                                                                                      |
| **`openapi-phase2.yaml`**             | **Not yet: it is the work of P2-37**, so the schemas, the zod types and the mock change in one PR: the access answer for `aps_viewable`, the views, the level's plan link. The PDF plan routes stay in the file; they are built only when asked (P2-32).                                                                                                                                                                                                                                      |
| **`docs/05-file-structure.md`**       | `components/model-viewer/` with its `aps/` folder; `apps/api/src/modules/bim/autodesk/` (cache, timeout, 503 only); the sign-in client in `packages/connectors/autodesk-forma`.                                                                                                                                                                                                                                                                                                               |
| **`CLAUDE.md`**                       | Hard rule 7 gets a second sentence for the Autodesk viewer folder. Only after Ahmed accepts the text (P2-27).                                                                                                                                                                                                                                                                                                                                                                                 |
| **Schedule**                          | Unchanged dates. Three lane days swap. The 2 January date now needs one thing (Forma access) and not three.                                                                                                                                                                                                                                                                                                                                                                                   |

---

## 18. What could not be verified

1. **Autodesk's price page and Flex page** (`autodesk.com/products/autodesk-platform-services/…`, `autodesk.com/buying/flex`) refused our tool. The prices here are from the rate chart inside Autodesk's own announcement [S1, S2]. The price of a Flex pack, any discount, and the list of free APIs were not read. Ahmed should open the page once (Q436).
2. **The APS Terms of Service text** refused our tool. Only Autodesk's summary of the December 2025 update was read [S29] (Q437).
3. **Which file types are "complex".** The current chart does not say.
4. **How many metered calls one viewer opening makes**, and whether opening a Forma file counts against our application at all. Measured in P2-41a.
5. **Time to first picture of a large model.** No absolute number is published. Measured in P2-41a.
6. **The one-file token scope with a service account token and with viewer 8** [S4 is from 2023 and shows a two-legged token]. The two-legged form is tested in P2-41a on a bucket file, the service account form in P2-41b on a Forma file.
7. **Reading the level list on the server for a Forma file.** `AECModelData.json` is in the manifest and is fetched through signed cookies; only the download for a Forma URN with the service account is left to confirm (P2-41b).
8. **The levels, minimap and split screen extensions in viewer 8.** They are not in the reference pages we could read. The floor isolation depends on the levels extension, so it is the spike's first check, with a pinned version 7 as the fallback.
9. **Tablet and iPad support.** No support table was found.
10. **The full list of hosts for the CSP.** `vds.*.autodesk.com` and `api.aps.autodesk.com` are named in the change log [S49]. The need for `worker-src blob:` is from the review, with no page found. Also not found: whether Autodesk serves from near the UAE.
11. **The Photos API with a service account**, photo formats and size limits, and whether Forma plays 360 video.
12. **Tandem's price**, and GeoBIM's price and whether its simplified models work in ArcGIS Online.
13. **Esri's page on scripting the building scene layer from Pro**, and Esri's Autodesk overview blog, refused our tool.
14. **WhiteHelmet's screens.** No screenshot, video or Capterra page could be read.
15. **The capture products** (OpenSpace, Cupix, HoloBuilder, Matterport): their APIs, prices and exactly how each appears in Forma.

---

## 19. Sources

All read on 2026-12-23.

| No. | Page                                                                                            | Address                                                                                                |
| --- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| S1  | APS Business Model Evolution (7 Dec 2025): tiers, paid APIs, Flex, basic interactions           | <https://aps.autodesk.com/blog/aps-business-model-evolution>                                           |
| S2  | The rate chart image in S1, "API Rate Chart 11/12/2025"                                         | <https://aps.autodesk.com/sites/default/files/inline-images/API%20Rate%20Chart_11-12-25-1.jpg>         |
| S3  | OAuth scopes, with "Scopes and Viewer Security Vulnerability"                                   | <https://aps.autodesk.com/en/docs/oauth/v2/developers_guide/scopes/>                                   |
| S4  | Scoped Tokens are Here (9 Feb 2023)                                                             | <https://aps.autodesk.com/blog/scoped-tokens-are-here>                                                 |
| S5  | Proxying APS Viewer (a sample)                                                                  | <https://aps.autodesk.com/blog/proxying-aps-viewer>                                                    |
| S6  | Model Derivative, supported translations                                                        | <https://aps.autodesk.com/en/docs/model-derivative/v2/developers_guide/supported-translations>         |
| S7  | Viewer SDK v7 overview                                                                          | <https://aps.autodesk.com/en/docs/viewer/v7/developers_guide/overview/>                                |
| S8  | Viewer SDK v8 overview                                                                          | <https://aps.autodesk.com/en/docs/viewer/v8/developers_guide/overview/>                                |
| S9  | Prepare models for online viewing (SVF and SVF2)                                                | <https://aps.autodesk.com/en/docs/model-derivative/v2/developers_guide/basics/preperation>             |
| S10 | APS Viewer v8 preview is here (30 Oct 2026)                                                     | <https://aps.autodesk.com/blog/aps-viewer-v8-preview-here>                                             |
| S11 | Viewer, getting started (script address, options, token, regions)                               | <https://aps.autodesk.com/en/docs/viewer/v7/developers_guide/viewer_basics/starting-html>              |
| S12 | Viewer performance update 1: speedier SVF2 loading (21 Feb 2024)                                | <https://aps.autodesk.com/blog/viewer-performance-update-part-1-3-speedier-svf2-loading>               |
| S13 | Viewer performance update 2: OPFS caching (7 Mar 2024)                                          | <https://aps.autodesk.com/blog/viewer-performance-update-part-2-3-opfs-caching>                        |
| S14 | Add Revit levels and 2D minimap to your 3D (21 Feb 2020)                                        | <https://aps.autodesk.com/node/1584>                                                                   |
| S15 | Explode along levels (17 Jun 2024)                                                              | <https://aps.autodesk.com/blog/explode-along-levels>                                                   |
| S16 | Forma Sheets API: GET sheets                                                                    | <https://aps.autodesk.com/en/docs/acc/v1/reference/http/sheets-sheets-GET>                             |
| S17 | Model Properties field guide (svf2Id, externalId)                                               | <https://aps.autodesk.com/en/docs/acc/v1/overview/field-guide/model-properties>                        |
| S18 | Model Derivative: POST job (scopes, region header, Revit and IFC options)                       | <https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/jobs/job-POST/>                   |
| S19 | OSS retention policies (seen through a search summary)                                          | <https://aps.autodesk.com/en/docs/data/v2/developers_guide/retention-policy>                           |
| S20 | Forma Build help: about Photos                                                                  | <https://help.autodesk.com/cloudhelp/ENU/Build-Gallery/files/Photos_About.html>                        |
| S21 | Photos API: POST photos:filter                                                                  | <https://aps.autodesk.com/en/docs/acc/v1/reference/http/photos-getfilteredphotos-POST>                 |
| S22 | Autodesk Forma Build Photos API (4 Jun 2021)                                                    | <https://aps.autodesk.com/blog/autodesk-build-photos-api>                                              |
| S23 | Forma APIs, introduction (the list of APIs)                                                     | <https://aps.autodesk.com/en/docs/acc/v1/overview/introduction/>                                       |
| S24 | Issues field guide (pushpins)                                                                   | <https://aps.autodesk.com/en/docs/acc/v1/overview/field-guide/issues/>                                 |
| S25 | Data Management rate limits                                                                     | <https://aps.autodesk.com/en/docs/data/v2/developers_guide/rate-limiting/dm-rate-limits/>              |
| S26 | OAuth: POST token                                                                               | <https://aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/>                              |
| S27 | Model Derivative rate limits                                                                    | <https://aps.autodesk.com/en/docs/model-derivative/v2/developers_guide/rate-limiting/>                 |
| S28 | Secure Service Accounts overview                                                                | <https://aps.autodesk.com/en/docs/ssa/v1/developers_guide/overview/>                                   |
| S29 | Updates to Autodesk's Terms of Use, APS Terms of Service and Acceptable Use Policy (8 Dec 2025) | <https://adsknews.autodesk.com/en/?p=55264>                                                            |
| S30 | Expanding regional offerings in UK, Germany, Japan, India and Canada (3 Jul 2025)               | <https://aps.autodesk.com/blog/expanding-regional-offerings-uk-germany-japan-india-and-canada>         |
| S31 | Data Management and Model Derivative regions (2020, updated 2024)                               | <https://aps.autodesk.com/blog/data-management-and-model-derivative-regions>                           |
| S32 | Viewer v7 changelog (seen through a search summary)                                             | <https://aps.autodesk.com/en/docs/viewer/v7/change_history/>                                           |
| S33 | Introduction to ArcGIS GeoBIM                                                                   | <https://doc.arcgis.com/en/geobim/latest/get-started/an-introduction-to-arcgis-geobim.htm>             |
| S34 | ArcGIS Experience Builder: Document Viewer widget                                               | <https://doc.arcgis.com/en/experience-builder/12.0/configure-widgets/document-viewer-widget.htm>       |
| S35 | ArcGIS GeoBIM: Add Document Models (beta)                                                       | <https://doc.arcgis.com/en/geobim/latest/sync/add-document-models-tool.htm>                            |
| S36 | Add Esri terrain to APS Viewer, part 1 (27 Nov 2025, a sample)                                  | <https://aps.autodesk.com/blog/add-esri-terrain-aps-viewer-part-1>                                     |
| S37 | Viewer reference: GeolocationExtension (seen through a search summary)                          | <https://aps.autodesk.com/en/docs/viewer/v7/reference/Extensions/GeolocationExtension>                 |
| S38 | Forma Sheets field guide and upload tutorial                                                    | <https://aps.autodesk.com/en/docs/acc/v1/overview/field-guide/sheets/>                                 |
| S39 | Viewer reference: Extensions (seen through a search summary)                                    | <https://aps.autodesk.com/en/docs/viewer/v7/reference/Extensions>                                      |
| S40 | Tandem Data API overview                                                                        | <https://aps.autodesk.com/en/docs/tandem/v1/developers_guide/overview/>                                |
| S41 | Access Autodesk Tandem Free                                                                     | <https://help.autodesk.com/cloudhelp/ENU/Tandem-About/files/Tandem_About_access_tandem_free_html.html> |
| S42 | Tandem pricing (seen only through a search summary; the page refused our tool)                  | <https://www.autodesk.com/products/tandem/overview>                                                    |
| S43 | WhiteHelmet, home page                                                                          | <https://whitehelmet.sa/>                                                                              |
| S44 | WhiteHelmet, 360° Capture                                                                       | <https://whitehelmet.sa/products/360-reality-capture>                                                  |
| S45 | WhiteHelmet, GIS                                                                                | <https://whitehelmet.sa/products/gis-3d>                                                               |
| S46 | WhiteHelmet, Live Virtual Visit; and the investor's page                                        | <https://whitehelmet.sa/products/live-virtual-visit>, <https://raed.vc/portfolio/whitehelmet/>         |
| S47 | Autodesk integrations directory and blog (seen through a search summary)                        | <https://www.autodesk.com/integrations>                                                                |
| S48 | Data Model APIs included with subscriptions (AEC Data Model pricing from 6 Oct 2026)            | <https://aps.autodesk.com/blog/data-model-apis-included-subscriptions-plus-flexible-ways-scale>        |
| S49 | Viewer change log, version 7 (7.124.0, 7.131.0, 7.133.0; newest entry 7.133.1, 29 Nov 2026)     | <https://aps.autodesk.com/en/docs/viewer/v8/change_history/changelog_v7/>                              |
