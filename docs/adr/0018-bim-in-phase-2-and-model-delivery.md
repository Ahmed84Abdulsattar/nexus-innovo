# 0018 · BIM moves into phase 2: models read from Autodesk Forma, one model registry, ArcGIS Online scene layers

- **Status:** Proposed. Revised 2026-12-22 after the Autodesk API research and the plan review (orchestrator answers B1, B2, B4, B5, S8, S9, S16, N2).
- **Amended by ADR 0026 (accepted 2026-12-24, "automation first"):** no upload, no publish step, no admin registry forms, no CLI and no route B. The worker makes models, versions, levels, zones and shapes from Autodesk Forma, and the API only reads them.
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** ADR 0002 (map: ArcGIS), `docs/13-roadmap-future.md` (BIM was phase 3), the CLAUDE.md "Future" line, and hard rule 2 (one written exception, decision 9).
- **Amended by:** ADR 0023 (decisions 7, 11 and 15: how content is checked and cached) and **ADR 0025, accepted 2026-12-23** (decisions 6, 9, 10, 11 and 15 and the options table: the Autodesk viewer, route D, is the default). Each amended decision below carries a note. Where a note and the older text differ, the note wins.
- **Details:** `docs/proposals/phase2/02-3d-bim-autodesk-arcgis.md`, `docs/proposals/phase2/05-architecture.md` sections 7.2, 8.5, 8.6, 8.6a, 9.5, 9.6, 9.8a, 10.1, 12.4.

## Context

- Management asked for a "3D site layout with zoning, floor plans and model" in the project page. The roadmap had the BIM digital twin in phase 3. The mid-January 2027 demo uses Ghaf Woods as its example. The design is for every Innovo project.
- The models are made in Autodesk Revit by Innovo's BIM team and kept in **Autodesk Forma** (the new name of Autodesk Construction Cloud; Docs is now Forma Data Management). Nexus shows maps with the ArcGIS Maps SDK and already has a SceneView (ADR 0002).
- The tables `core.building`, `core.level` and `core.zone` exist since migration 0001 and are empty. Assets already carry `building_id`, `level_id` and `zone_id` (hard rule 8).
- Ahmed, 2026-12-22: licences will be bought. Data should sit in Azure UAE North where it can, nearby where it cannot, and outside when there is no choice. The BIM team is not asked to rename or prepare files.
- The research (2026-12-22) found:
  - The Data Management API lists hubs, projects, folders, files and versions, and downloads source files, with the scope `data:read`. It is not metered.
  - Model Derivative converts Revit to Autodesk's own viewer formats, IFC and DWG. **It does not make glTF.** Starting a conversion needs `data:write` and is metered.
  - A server-to-server application can act through a **Secure Service Account**. With one, the application sees nothing until the account is invited to a project.
  - Forma has no region in the UAE or the Middle East.
  - ArcGIS Pro can read a Revit file straight from Forma, signed in as a person, and publish it as a building scene layer.

## Decision

1. **BIM is phase 2 work.** Viewing a model, its levels, its floor plans and the site's zones is in. Element-level live data stays phase 3.
2. **Models and drawings are read from Autodesk Forma by a bim connector.** A third connector interface, `ModelSourceConnector` (ADR 0020), is implemented by `packages/connectors/autodesk-forma`. Only the worker runs it. Nexus only reads.
3. **Access is one application and one service account.**
   - One server-to-server application with one Secure Service Account, scope `data:read` only.
   - The Forma hub admin adds the application as a custom integration. The service account is then invited to each project Nexus should see, with View and Download. Many projects is the normal case.
   - The client secret and the account's private key live in Key Vault (or `.env.demo` on the demo laptop). Tokens stay in memory.
   - **The connector refuses to start without a service account.** Without one, the integration would act as a hub admin over every project.
   - **Nexus never starts a Model Derivative job**, so it never needs `data:write` and never spends Autodesk tokens.
   - Every call sends the hub's region header.
4. **The worker fills only a source catalogue**: `bim.source_project`, `bim.source_item`, `bim.source_version`. It syncs every project the service account can see. Tracked files are checked for new versions every 15 minutes. Folder trees are walked once a day, or when an admin asks. Each Autodesk endpoint class has its own budget, and Nexus uses a share of it.
5. **One model registry**: `bim.model`, `bim.model_version`, `bim.file`, `bim.element_link`. **Only an admin creates a version**, with an optional `sourceVersionId` that says which Forma version it shows. The worker never creates or publishes a version. There is no automatic publishing. The admin sees "newer source version available".
6. **The 3D model is an ArcGIS Online building scene layer (route A1), for production and for the demo.** A named Innovo person signs ArcGIS Pro in to Forma, opens the Revit model and publishes the layer. The version's `delivery` is `arcgis_scene_layer`. Nexus converts nothing.
   - **Amended by ADR 0025 (2026-12-23).** Route A1 is no longer "the" 3D route. The default is a new delivery kind, `aps_viewable`: the browser streams the model from Autodesk in the Autodesk viewer, in a panel on the project page. Route A1 is optional per project, for a client who wants the real building in 3D on the map. It is built after the demo (P2-21). The maps do not change.
7. **Route B stays as a small second door**: an admin uploads a ready GLB file (`delivery = blob_glb`) for a small site object. Nexus does not make GLB files. `blob_3dtiles` is cut.
   - **Note (ADR 0025).** Route B also is the fallback for when Autodesk cannot be reached. A file is at most 15 MB as uploaded (ADR 0023).
8. **One ArcGIS credential per Nexus project.** A version's `provider_ref` holds `{ host, itemId, serviceUrl, credentialRef }`. The secret sits in Key Vault under that reference. A token of one project cannot open another project's layer. The 100-items-per-credential limit then applies per project.
9. **A written, bounded exception to "only the worker calls outside".** The API asks ArcGIS for an application token, because the browser needs one to load the layer. The bounds: one cached token per credential, shared by all viewers of that project; a timeout (`bim.arcgis_token_timeout_ms`, 5 s); on failure a 503 `model_host_unavailable`; no other outbound call from the API; the code lives in one folder, and a lint rule keeps HTTP clients out of the rest. User count does not change the call volume.
   - **Amended by ADR 0025 (2026-12-23): a second bounded exception, of the same shape.** The API asks Autodesk for a viewer token. The bounds: one cached token per model version, shared by all its viewers; a timeout (`bim.autodesk_token_timeout_ms`); on failure a 503 `model_host_unavailable`; a token is never handed out with less than 15 minutes left; the code lives in one folder (`apps/api/src/modules/bim/autodesk/`) under the same lint rule. The Autodesk sign-in knowledge (the signed assertion, the token address, the scopes) stays in `packages/connectors/autodesk-forma`, and the API imports it from there (hard rule 2).
10. **Levels are read from the published layer** by the worker's check job and shown to the admin before publishing. Publishing upserts `core.building` and `core.level` with `source_system = 'bim'` and retires what is gone, in one transaction with the audit row.
   - **Amended by ADR 0025 (2026-12-23).** For an `aps_viewable` version the levels are read from the model as Forma converted it (its `AECModelData.json`), by the worker's source sync through the connector. The rest of this decision holds: the admin sees them before publishing, and publishing upserts and retires in one transaction.
11. **Floor plans are drawings from Forma.** The catalogue lists the drawing files. An admin gives a drawing to a level. The worker fetches the PDF and stores a copy in our Blob Storage (`bim.floor_plan`). The copy follows new versions of the file. Nexus shows it in a drawing panel per level and does not place it on the map. A DWG, or a sheet that exists only inside a Revit model, is listed and not shown (see route D).
   - **Amended by ADR 0025 (2026-12-23).** For a drawing that is in Forma, a floor plan is a **link, not a file**: `bim.floor_plan` links a level to a sheet or a 2D view of a model, or to a drawing file in Forma. The Autodesk viewer shows it, flipped from the 3D view of the same floor. Nexus downloads, stores and serves no copy of it. A sheet inside a Revit model and a DWG can now be shown. The stored PDF copy (P2-32) is built only when asked, for a project whose drawings are not in Forma.
12. **Zones are drawn by an admin, once, in Nexus.** A polygon on the map with a name and a type word, stored in `core.zone.boundary` as GeoJSON. Each change is audited.
13. **Nexus never holds or serves source files** (RVT, IFC, DWG). There is no "original file" role and no download route.
14. **A version's life** is `draft → submitted → checking → ready → published → superseded`, with `failed`, `retired` and `expired`. A draft that is not submitted in 7 days expires, and its uploaded blocks are purged. Nothing else is deleted.
15. **Access for viewers.** Every role with `project.read`, inside its project scope (ADR 0022). The API hands out a short ArcGIS token for a scene layer, or a 10-minute model ticket (an HMAC) for a GLB file. Storage stays private. Content routes send `nosniff`.
   - **Amended by ADR 0025 (2026-12-23): a third access shape.** For an `aps_viewable` version the API hands out `{ urn, region, token, expiresAt }`: a short Autodesk token that should open one model only (ADR 0025 decision 7). Who may ask follows the rule in force (ADR 0024: every signed-in user). ADR 0025 adds no role and no permission key.
16. **Forma has no UAE region.** The models stay where the BIM team keeps them. Nexus copies only metadata, and the drawings it shows, to Azure UAE North. Scene layers sit in ArcGIS Online, in the nearest region offered.

## Options considered

**How a model reaches the map:**

| Route | What it is | Decision |
|---|---|---|
| **A1 · ArcGIS Online building scene layer** | A person publishes from Forma with ArcGIS Pro. Levels, disciplines, picking, streaming, in the viewer we have. | **Optional per project, built after the demo** (amended by ADR 0025). It was "chosen and built". |
| A2 · ArcGIS Enterprise on Azure UAE North | The same picture, in-country. A server product to run. | Documented. The move is a republish and a credential. Only if a contract demands in-country hosting. |
| B · a ready GLB file uploaded by an admin | Meshes in our own storage. No levels from the model, no picking. | Kept as the small second door, and as the fallback when Autodesk cannot be reached (ADR 0025). |
| D · Forma's own viewables in the Autodesk viewer | The model and its sheets as Forma already converts them, in a second viewer beside the map. No conversion cost for versions Forma has already processed. | **Chosen and built: the default** (ADR 0025, accepted 2026-12-23). It was "a later option". It is the way to show Revit-only sheets and DWG drawings. |
| Nexus converts the files itself | Model Derivative makes no glTF. A conversion job needs write scope and is metered. Any other converter is a product of its own. | Refused. |

**How the application signs in to Autodesk:**

| Option | Why not, or why |
|---|---|
| **Server-to-server with a Secure Service Account** | **Chosen.** Read-only, per project, no person's login in a server. |
| Server-to-server without a service account | Acts as a hub admin over every project. Too wide. Adding the account later means re-creating the integration. |
| A person's login (three-legged) held by the worker | A person's token in a server, and it stops when the person leaves. |

**Where versions come from:**

| Option | Why not, or why |
|---|---|
| **The worker fills a catalogue; an admin creates versions** | **Chosen.** Publishing a layer is a person's act in ArcGIS Pro, so a version cannot appear by itself. |
| The worker creates a draft per new source version | Drafts with nothing to show, and a write grant the worker does not need. |
| Ask the BIM team to export and name files | Refused by Ahmed. |

## Consequences

- New schema `bim`. Migrations in demo order: `0027_spatial_phase2`, `0028_bim`, `0030_bim_source` (the catalogue and `bim.floor_plan`).
- The unique name rules of `core.zone`, `core.building` and `core.level` become unique among live rows only, so a retired name can be used again.
- New API modules `bim` and `spatial`. New worker jobs `bim-source-sync` and `bim-check`. A `BlobStore`, a ticket helper and an `ArcGisTokenBroker` in the API.
- **A person publishes each model version.** That person, the ArcGIS Pro seat and the ArcGIS Online organisation are needed before any real model can be shown. The steps live in `docs/runbooks/bim-conversion.md`. Whether Pro can publish on a schedule is not verified.
- To buy: one ArcGIS Pro seat, an ArcGIS Online organisation with a publisher user. The organisation must block public sharing.
- One ArcGIS credential per project is a set-up step for each project that gets a model.
- Model data for route A1 is held outside the UAE. `docs/08` section 6 is reworded to say so.
- Drawings that are not PDF files are shown through route D (ADR 0025).
- Not verified yet: which scene layer attribute is a stable element id; that the check job can read level values from the layer; whether Forma already holds a PDF per sheet for a model. Element links are a table and a read endpoint, filled only after the first test.
- The feature flag `project.bim` keeps the whole part switchable per environment.
