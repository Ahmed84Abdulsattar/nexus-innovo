# 0025 · Models and floor plans are streamed from Autodesk, in the Autodesk viewer, on the project page

- **Status:** Proposed
- **Date:** 2026-12-23
- **Deciders:** Ahmed
- **Amends:** ADR 0018, decisions 6, 9, 10, 11 and 15 and its options table (route D is chosen). ADR 0023, decision 4 (PDF tiles are deferred). `docs/proposals/phase2/05-architecture.md` sections 7.2, 8.6, 8.6a, 9.6 and 12.4. Hard rule 7 gets a twin for the Autodesk viewer.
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
2. **Nexus still starts no conversion.** It reads what Forma has already made. The scopes stay `data:read` and `viewables:read`. No `data:write`, and no tokens spent on conversions, ever, by the API or the worker.
3. **The ArcGIS maps do not change.** The model is in a panel on the project page. It opens on the building seen from the top. The floor list comes from our API. A floor click isolates the level, and a flip shows that floor's 2D plan in the same viewer. A click on a zone that belongs to a building opens the same panel; that is frontend work on data that exists.
4. **A floor's plan is a link, not a file.** `bim.floor_plan` links a level to a 2D view of a model, or to a drawing file in Forma, by URN and view id. An admin makes the link. Nexus no longer downloads, stores, tiles or serves a drawing that is in Forma.
5. **Levels and views are read from the model, read-only.** The worker's source sync reads the level list and the 2D and 3D views of each tracked file version into the catalogue. It copies no file. An admin sees them before publishing. Publishing upserts `core.building` and `core.level` as in ADR 0018 decision 10. No level name, view name or sheet number is in code.
6. **A second written, bounded exception to "only the worker calls outside".** The API asks Autodesk for a viewer token. The bounds are those of ADR 0018 decision 9: one cached token per model version, shared by all its viewers; a timeout (`bim.autodesk_token_timeout_ms`, 5 s); a 503 `model_host_unavailable` on failure; the code in one folder (`apps/api/src/modules/bim/autodesk/`) under the same lint rule. User count does not change the call volume.
7. **A viewer token is short-lived and opens one model.** This protects Innovo's Autodesk account: a token can never open another project's, hub's or bucket's content. First choice: the one-file scope together with `viewables:read`. If the test with a real model (task P2-41) shows it does not work with the service account, then one service account per project. A pass-through of model bytes in our API is the last choice, because it brings the load back to Nexus.
8. **Sign-in is the only check.** Every signed-in user may open every model, so the access route has no project check and no permission key. This amends the access rule of ADR 0018 decision 15 for this route. User permissions are decided later, when the users are decided.
9. **The frontend wrapper has its own folder.** `apps/web/src/components/model-viewer/aps/` is the only place that loads the Autodesk script or uses `Autodesk.*`. Pages use `<ModelViewer>` from `components/model-viewer/`. It is built against viewer version 8 and does not use `Autodesk.DataVisualization`.
10. **Route A1 is deferred and optional**, per project, for a client who wants the real building in 3D on the map. **Route B stays as built** and gets no new work now; its repacking step (ADR 0023 decision 2, P2-36 part b) moves after the demo. **The PDF tiles (ADR 0023 decision 4, P2-36 part c) are deferred** and built only for drawings that are not in Forma.
11. **Photos, 360 captures, a building outline on the map, and equipment markers inside the model are not decided here.** They are after the freeze (`08` sections 10, 12 and 16.2) and get their own decision where they add an outbound call per user action.

## Options considered

**Where the model is shown:**

| Option                                                            | Device load                                   | Work for Innovo per version      | Decision                    |
| ----------------------------------------------------------------- | --------------------------------------------- | -------------------------------- | --------------------------- |
| ArcGIS building scene layer on the map, a PDF panel for plans     | Heavy: the 3D layer is drawn for every visit  | A person publishes in ArcGIS Pro | Deferred, optional          |
| **Autodesk viewer panel on the project page, 3D and 2D flip**     | **Only when the panel is opened**             | **None**                         | **Chosen**                  |
| The same, and a click on a building's zone opens the panel        | The same                                      | None                             | **Chosen** (frontend only)  |
| The same, plus a drawn building outline on the map                | A polygon more                                | An admin draws it once           | Later, if wanted            |

**How the model's picture is made:**

| Option                                       | Why not, or why                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Read Forma's own converted result**        | **Chosen.** No job, no copy, no cost per version.                                            |
| Nexus uploads files to a bucket and converts | 27,000 to 540,000 dollars a year at 500 sites, a write scope, and a copy of the source file. |
| ArcGIS GeoBIM                                | Every user must sign in to Autodesk. It is an app, not something to embed.                   |
| Autodesk Tandem as the hub                   | Nexus would have to write live data into Autodesk. Tandem is for running finished buildings. |

**How the browser's token is limited:**

| Option                                       | Load on Nexus             | Decision                             |
| -------------------------------------------- | ------------------------- | ------------------------------------ |
| **`viewables:read` plus the one-file scope** | A token call              | **Chosen, to verify in P2-41**       |
| One service account per project              | A token call              | Second choice                        |
| A pass-through of all model bytes            | Every byte of every model | Last choice                          |
| `viewables:read` alone                       | A token call              | Refused: it reaches everything the account can see |

## Consequences

- **The demo needs one outside thing for the model and the plans: Forma access (Q357) by 2 January.** It no longer needs the ArcGIS Pro seat, the ArcGIS Online organisation or a named publisher.
- **Nobody publishes a model version by hand.** An admin picks the Forma version to show. "Newer source version available" works as before.
- **New work:** tasks P2-37 to P2-41 before the freeze (5 lane days and 1 day in the QA slot), in place of the P2-21 code and publish parts, P2-32 and P2-36 part (b) (5 lane days). P2-42 to P2-47 after the demo.
- **Less to run:** no PDF copies, no tiles, no plan content route, and one security review fewer (serving fetched files).
- **Cost:** nothing on the free tier until production. Then about 300 dollars a year of prepaid tokens (the smallest pack), up to about 2,400 in the high case. The UAE has no pay-as-you-go, so tokens are prepaid and expire after a year. Cost and hosting questions are Q436 and Q438, for Ahmed.
- **A token lives an hour and cannot be taken back.** What the device has cached stays cached. Accepted, as for route A1.
- **The model is beside the map, not on it.** Asset icons stay on the ArcGIS map. A project that needs the real building on the map uses route A1 as well.
- **Autodesk decides the viewer.** Version 8 arrives in 2027; the wrapper is the only code that changes. The content security policy of the web app must allow Autodesk's hosts.
- **Model data stays in Autodesk's cloud, outside the UAE**, where it already is. Nexus adds no copy. With A1 there were two copies outside the UAE.
- **Not verified until P2-41:** the one-file token with a service account, reading levels on the server, the time to first picture on a tablet, the number of metered calls per opening, the list of hosts. If the level read fails on the server, the admin screen sends the levels it read in the viewer.
- **To reverse:** the delivery kind is a setting (`bim.delivery_allowed`). Routes A1 and B still exist. The PDF copy and tiles of ADR 0023 can be built later for a project whose drawings are not in Forma.
