# 0025 · Models and floor plans are streamed from Autodesk, in the Autodesk viewer, on the project page

- **Status:** Accepted (orchestrator, 2026-12-23), together with ADR 0024 (open visibility, branch OPEN-VIEW)
- **Amended by:** ADR 0026 (2026-12-24). Decision 4: the worker makes the plan link, not an admin. Decision 10: route B is no longer the fallback; it leaves the plan. Decision 11: see the note there. Decision 2 ("Nexus starts no conversion") stays, unless Q493 is answered otherwise.
- **Date:** 2026-12-23
- **Deciders:** Ahmed
- **Depends on:** ADR 0024 (open visibility: every signed-in user sees every project and model; on branch OPEN-VIEW).
- **Amends:** ADR 0018, decisions 6, 9, 10, 11 and 15 and its options table (route D is chosen). ADR 0023, decision 5 (PDF tiles are only for drawings that are not in Forma) and decision 3 (repacking is built when asked). `docs/proposals/phase2/05-architecture.md` sections 7.2, 8.6, 8.6a, 9.6 and 12.4. Hard rule 7 gets a twin for the Autodesk viewer.
- **Details:** `docs/proposals/phase2/08-autodesk-viewer-drawings-captures.md`.

## Context

- Ahmed, 2026-12-23:
  - the load on Nexus and on devices must be as light as possible, even at a higher price. The models take about 10 minutes to open in Revit. He wants them shown live from Autodesk;
  - the ArcGIS maps stay as they are. The project page gets the model: the building from the top, a click on a floor, and a flip to that floor's 2D plan;
  - roles and permissions are not settled, because who the users are is not decided. For now everyone who is signed in sees all projects and all models, and nothing in the app is sensitive (the open-visibility decision, ADR 0024, written by another task).
- ADR 0018 chose an ArcGIS building scene layer (route A1) for the 3D model. A named person publishes every version by hand from ArcGIS Pro. It kept the Autodesk viewer as "route D, later", and showed floor plans as PDF copies in our storage. ADR 0023 added PDF tiles drawn by the worker.
- Facts read on 2026-12-23 (sources in `08` section 19):
  - A file in a Forma workspace is converted to the viewer's format (SVF2) by Autodesk, with no job from us.
  - The viewer needs only the file version's URN and a token. Its script must be loaded from Autodesk's address.
  - Since 8 December 2025, a Revit conversion costs 4.50 US dollars. Calls that start no conversion cost 1 token (3 dollars) per 300,000. Viewing has no price per user.
  - A token for the browser must be limited to the scope `viewables:read`. A scope for one file exists (`data:read:<urn>`); it is documented for two-legged tokens.
  - The viewer draws in its own canvas. It cannot be an ArcGIS layer, and no Esri product makes it one without an Autodesk sign-in for every user.
  - The 2D views and sheets of a Revit model are part of its converted result. PDF and DWG files in Forma are converted too.
  - Viewer version 8 becomes the default on 1 February 2027. Version 7 gets no fixes after 31 July 2027. Version 8 retires the sensor extension `Autodesk.DataVisualization`.
  - Forma has no region in the UAE.

## Decision

1. **A new delivery kind, `aps_viewable`, is the default for models.** A version points at one Forma file version (`provider_ref` holds the URN, the region and the source version). The browser streams it from Autodesk in the Autodesk viewer. Nexus stores no model bytes and serves none.
2. **Nexus still starts no conversion.** It reads what Forma has already made. The worker's service account keeps `data:read`. The token that reaches a browser carries only the scope chosen in decision 7: first the one-file scope alone (`data:read:<urn>`), and `viewables:read` only as the third choice. No `data:write`, and no tokens spent on conversions, ever, by the API or the worker.
3. **The ArcGIS maps do not change.** The model is in a panel on the project page. It opens on the building seen from the top. The floor list comes from our API. A floor click isolates the level, and a flip shows that floor's 2D plan in the same viewer. A click on a zone that belongs to a building opens the same panel; that is frontend work on data that exists.
4. **A floor's plan is a link, not a file.** `bim.floor_plan` links a level to a 2D view of a model, or to a drawing file in Forma, by URN and view id. An admin makes the link. Nexus no longer downloads, stores, tiles or serves a drawing that is in Forma.
5. **Levels, sheets and views are read from the model, read-only.** The worker's source sync reads them for each tracked file version into the catalogue, through the connector: the manifest, its sheets and views, and the level data (`AECModelData.json`). It copies no file. A level or view that is gone is retired, never deleted (hard rule 8). An admin sees them before publishing and links a level to **a sheet or a view**. Publishing upserts `core.building` and `core.level` as in ADR 0018 decision 10. No level name, view name or sheet number is in code.
6. **A second written, bounded exception to "only the worker calls outside".** The API asks Autodesk for a viewer token.
   - **All Autodesk knowledge stays in `packages/connectors/autodesk-forma`** (hard rule 2): the signed assertion, the token address and the scopes are exported from there. The API keeps only the cache, the timeout and the 503, in `apps/api/src/modules/bim/autodesk/`, under the lint rule of ADR 0018 decision 9.
   - One cached token per model version, shared by all its viewers. **As built (P2-38, Q570):** with the default choice `service_account_viewables` it is one token shared by every viewer of every model, kept by the connector's sign-in client; a token per model version comes only with a one-file choice (Q430). A timeout (`bim.autodesk_token_timeout_ms`, 5 s). A 503 `model_host_unavailable` on failure.
   - **The API never returns a token with less than 15 minutes left.**
   - User count does not change the call volume.
7. **A viewer token is short-lived and should open one model.** This protects Innovo's Autodesk account. The choices, in order; the first that passes against real Autodesk is used. The two-legged choice is tested in P2-41a on a bucket file, the service-account choices in P2-41b on a Forma file:
   1. the one-file scope alone on the service account's token. The pass test: another URN gives 401 or 403, and the token cannot download the source Revit file;
   2. a two-legged token with the one-file scope, for the browser only;
   3. the service account's token with `viewables:read` alone. Accepted for the demo, and while visibility is open (ADR 0024);
   4. one service account per project (over 10 needs Autodesk's agreement, and may have a cost);
   5. a pass-through of model bytes in our API, which brings the load back to Nexus.
8. **Access follows the rule in force (ADR 0024: every signed-in user).** This ADR adds no role, permission key, project check or per-model rule. User permissions are decided later, when the users are decided.
9. **The frontend wrapper has its own folder.** `apps/web/src/components/model-viewer/aps/` is the only place that loads the Autodesk script or uses `Autodesk.*`. Pages use `<ModelViewer>` from `components/model-viewer/`. It uses only what is safe in viewer version 8, and not `Autodesk.DataVisualization`. Floors are isolated with `Autodesk.AEC.LevelsExtension`, driven by our own level list. The demo runs on whichever of the version 8 preview and a pinned version 7 passes the spike. The version 8 preview is API-stable and needs a secure context (HTTPS, or `localhost` in development). At general availability its address is the standard `/viewers/8.*` path.
10. **Route A1 is deferred and optional**, per project, for a client who wants the real building in 3D on the map. **Route B stays as built, as the Autodesk-unreachable fallback** and for a small object that is not in Forma. Its repacking step (ADR 0023 decision 3, P2-36b) is built only when asked. So a fallback file is served as uploaded, within ADR 0023's numbers: at most 15 MB for a shell and 4 MB for a level file, with no preview, so a shell over 3 MB misses "first visible" on site 4G. **The PDF tiles (ADR 0023 decision 5, P2-36c) and the PDF copies of P2-32 are built only when asked, for a project whose drawings are not in Forma.** Such a project has no plan display until then.
11. **Photos, 360 captures, a building outline on the map, and equipment markers inside the model are not decided here.** They are after the freeze (`08` sections 10, 12 and 16.2) and get their own decision where they add an outbound call per user action.
    - **Note, 2026-12-24:** the building outline is now decided. It is task P2-48 (`docs/sprints/P2.md`, `05` section 7.2a): light building shapes with floor slices, filled by the worker from the model (ADR 0026).

## Options considered

**Where the model is shown:**

| Option                                                        | Device load                                  | Work for Innovo per version      | Decision                   |
| ------------------------------------------------------------- | -------------------------------------------- | -------------------------------- | -------------------------- |
| ArcGIS building scene layer on the map, a PDF panel for plans | Heavy: the 3D layer is drawn for every visit | A person publishes in ArcGIS Pro | Deferred, optional         |
| **Autodesk viewer panel on the project page, 3D and 2D flip** | **Only when the panel is opened**            | **None**                         | **Chosen**                 |
| The same, and a click on a building's zone opens the panel    | The same                                     | None                             | **Chosen** (frontend only) |
| The same, plus a drawn building outline on the map            | A polygon more                               | An admin draws it once           | Later, if wanted. **Decided on 2026-12-24: P2-48, read from the model.** |

**How the model's picture is made:**

| Option                                       | Why not, or why                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Read Forma's own converted result**        | **Chosen.** No job, no copy, no cost per version.                                            |
| Nexus uploads files to a bucket and converts | 27,000 to 540,000 dollars a year at 500 sites, a write scope, and a copy of the source file. |
| ArcGIS GeoBIM                                | Every user must sign in to Autodesk. It is an app, not something to embed.                   |
| Autodesk Tandem as the hub                   | Nexus would have to write live data into Autodesk. Tandem is for running finished buildings. |

**How the browser's token is limited:**

| Option                                              | Load on Nexus             | Decision                                           |
| --------------------------------------------------- | ------------------------- | -------------------------------------------------- |
| **The one-file scope alone, service account token** | A token call              | **First choice, to prove on real Autodesk**        |
| A two-legged token with the one-file scope          | A token call              | Second                                             |
| `viewables:read` alone, service account token       | A token call              | Accepted for the demo and while visibility is open |
| One service account per project                     | A token call              | Fourth                                             |
| A pass-through of all model bytes                   | Every byte of every model | Last                                               |

## Consequences

- **The demo needs one outside thing for the model and the plans: Forma access (Q357) by 2 January.** It no longer needs the ArcGIS Pro seat, the ArcGIS Online organisation or a named publisher.
- **Nobody publishes a model version by hand.** An admin picks the Forma version to show. "Newer source version available" works as before.
- **New work:** a spike on day one or two (P2-41a, on a sample file that is not Innovo's, converted by a dev-only script), then P2-37, P2-38, P2-39, P2-40 and P2-41b before the freeze, with P2-29 amended and moved before P2-39. In the build lanes: 3 new days (P2-37, P2-38, P2-39) against 3 freed (the P2-21 code part, P2-32, and the trim of P2-28 less the growth of P2-29). So the lanes still use 25 of their 26 days. The one free day was also the day held for the A1 publish, which is no longer needed before the freeze, so it is real slack now. P2-41a, P2-40 and P2-41b are in the QA slot (2.5 days). P2-41b runs on the spike page the day Forma access arrives and depends only on P2-41a and Q357. P2-42 to P2-47 after the demo.
- **Day one needs Ahmed:** he creates the APS application and its service account, and sends Q357.
- **One request to the BIM team:** add each floor plan view to the Revit publish set. By default only sheets and the default 3D view are published.
- **The demo depends on the network to Autodesk, and on WebSockets.** It is tested on the demo network and a hotspot, the device cache is warmed, and one small GLB through route B and a screen recording are the fallback. The fallback file is at most 15 MB as uploaded. The fallback also needs the GLB part of the frontend's F-3 and the test TV-8 (`06` section 9.2) before the freeze, with TV-8 run in the spike days. Without them the only fallback is the screen recording.
- **The Autodesk viewer keeps its own cache on the device (OPFS).** ADR 0023's cache rule and sign-out clear do not cover it. Accepted while every signed-in user may see every model (ADR 0024).
- **Less to run:** no PDF copies, no tiles, no plan content route, and one security review fewer (serving fetched files).
- **Cost:** nothing on the free tier until production. Then about 300 dollars a year of prepaid tokens (the smallest pack), up to about 2,400 in the high case. The UAE has no pay-as-you-go, so tokens are prepaid and expire after a year. Cost and hosting questions are Q436 and Q438, for Ahmed.
- **A token lives an hour and cannot be taken back.** What the device has cached stays cached. Accepted, as for route A1.
- **The model is beside the map, not on it.** Asset icons stay on the ArcGIS map. A project that needs the real building on the map uses route A1 as well.
- **Autodesk decides the viewer.** Version 8 arrives in 2027; the wrapper is the only code that changes. The content security policy of the web app must allow Autodesk's hosts.
- **Model data stays in Autodesk's cloud, outside the UAE**, where it already is. Nexus adds no copy. With A1 there were two copies outside the UAE.
- **Not verified until the spike (P2-41a):** the levels extension on viewer 8, the token order on a bucket file, a tablet, the number of metered calls per opening, the list of hosts. **Not verified until Forma access (P2-41b):** the token on a Forma URN, and the level data download for a Forma URN. If that download fails, the levels come from the Model Properties index or from the admin screen.
- **One question for Autodesk or the reseller (Q437):** may Forma-hosted content be shown to up to 5,000 staff without Forma seats through one service account? It does not block the demo.
- **To reverse:** the delivery kind is a setting (`bim.delivery_allowed`). Routes A1 and B still exist. The PDF copy and tiles of ADR 0023 can be built later for a project whose drawings are not in Forma.
