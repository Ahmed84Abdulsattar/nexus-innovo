# 0018 · BIM moves into phase 2: one model registry, three delivery routes, ArcGIS Online scene layers recommended

- **Status:** Proposed. The route (where models come from and how they are converted) is **pending the Autodesk API research**; decisions 11 and 12 and the delivery recommendation may change when it arrives. Decisions 1 to 5 and 8 to 10 do not depend on it.
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** ADR 0002 (map: ArcGIS) and `docs/13-roadmap-future.md` (BIM was phase 3). CLAUDE.md "Future" line.
- **Details:** `docs/proposals/phase2/02-3d-bim-autodesk-arcgis.md`, `docs/proposals/phase2/05-architecture.md` sections 7.2, 8.5, 8.6, 9.5, 9.6, 10.1, 12.4.

## Context
- Management asked for a mid-January 2027 demo with a "3D site layout with zoning, floor plans and model" for Ghaf Woods. The roadmap had the BIM digital twin in phase 3.
- The models are made in Autodesk Revit by Innovo's BIM team. Nexus shows maps with the ArcGIS Maps SDK and already has a SceneView (ADR 0002).
- The tables `core.building`, `core.level` and `core.zone` exist since migration 0001 and are empty. Assets already carry `building_id`, `level_id` and `zone_id` (hard rule 8).
- Ahmed, 2026-12-22: licences will be bought, so a licence is not a reason to pick a weaker route. Data should sit in Azure UAE North where it can, in a nearby region where it cannot, and outside when there is no choice. Legal is fine.
- Ahmed, 2026-12-22: the BIM team is not asked to rename or prepare files. Nexus must read the models where the team keeps them, most likely Autodesk Construction Cloud (Autodesk Docs, under the Autodesk Forma name), through the Autodesk Platform Services APIs (Data Management, Model Derivative, AEC Data Model, Webhooks). Access, cost and regions are being researched.

## Decision
1. **BIM is phase 2 work.** Viewing a model, its levels, floor plans and zones is in. Element-level live data (a sensor value on a model element) stays phase 3.
2. **One model registry in a new `bim` schema**: `bim.model`, `bim.model_version`, `bim.file`, `bim.floor_plan`, `bim.element_link`. A version is one upload set with a manifest. Its life is `draft → submitted → checking → ready → published → superseded`, with `failed` and `retired`. One version of a model is live at a time. Nothing is deleted.
3. **Publishing fills the spatial tables.** One transaction upserts `core.building`, `core.level` and `core.zone` by `external_id` with `source_system = 'bim'`, retires what is gone, and writes the audit row.
4. **Zones are GeoJSON polygons** in `core.zone.boundary`. **Floor plans are GeoJSON files per level**, stored by us and served by the API. Both are WGS 84. Both are the same whatever the 3D route.
5. **The 3D part has a delivery kind per version**, so the route can change without touching the rest:
   - `arcgis_scene_layer`: a building scene layer hosted by ArcGIS (routes A1 and A2 below);
   - `blob_glb` and `blob_3dtiles`: files in our own Blob Storage (route B);
   - `none`: a version with plans and zones only.
6. **Recommended route: A1, a private building scene layer in ArcGIS Online**, for production and for the demo. The model then sits in Esri's cloud, outside the UAE, in the region chosen when the organisation is created (pick the nearest one offered).
7. **Route B is built first and kept.** It needs nothing from anyone, so it proves the registry end to end. It stays for small site objects and whole-site meshes, and it is the demo's safety net if the ArcGIS Pro seat, the ArcGIS Online organisation or access to the model is not in hand on Monday 4 January 2027.
8. **One viewer wrapper in the web app**, inside the existing SceneView. Pages never import a viewer library. The wrapper branches on `delivery` only.
9. **Access.** Viewers are every role with `project.read`, inside their project scope (ADR 0022). The API hands out short-lived access: an ArcGIS token for a scene layer, or a 10-minute model ticket for our own files. Storage stays private. Original files are admin only and every download is audited.
10. **Uploads go through the API in 8 MiB blocks** into a private `bim-incoming` container. The worker checks the files and moves them to `bim-served`. The API never parses a model file.
11. **Models come from the BIM team's own storage through a bim connector.** A third connector interface, `ModelSourceConnector`, is implemented by `packages/connectors/autodesk-aps`. A worker job, `bim-source-sync`, copies hubs, projects, folders, model files and their versions into a source catalogue (`bim.source_project`, `bim.source_item`, `bim.source_version`). It polls on a timer. A webhook that wakes the job comes with the Azure stage. Nexus only reads. *(Pending the research.)*
12. **A file becomes a model when an admin tracks it.** Each new source version of a tracked file becomes a `draft` version with `origin = source`. An admin publishes; nothing is published by itself. The admin upload of decision 10 stays as the second door. The source step and the delivery step do not know about each other: the registry sits between them.
13. **The file checklist of `02` section 4 is "nice to have"**, never a requirement.

## Options considered

**Where models come from**

| Option | Why not, or why |
|---|---|
| **Read the BIM team's storage through the Autodesk APIs** | **Chosen, pending the research.** The team changes nothing in how it works. New versions arrive by themselves. |
| Ask the BIM team to export and name files for Nexus | Refused by Ahmed. It adds work for the team and breaks the first time somebody forgets. |
| Admin upload only | Kept as the second door, for files that are not in the Autodesk account and as the fallback if access is not approved in time. |

**How a version reaches the SceneView**

| | A1 · ArcGIS Online scene layer | A2 · ArcGIS Enterprise on Azure UAE North | B · our own Blob files (GLB, 3D Tiles) | C · Autodesk viewer (APS) |
|---|---|---|---|---|
| Picture quality | Best: levels, disciplines, picking, streaming | Same as A1 | Medium: meshes, a level picker from one file per level, no picking | Best for the model alone |
| Fits the map we have | Yes, a native layer | Yes | Yes | No. A second viewer beside the map, and the model is not on the map. |
| Where the data sits | Esri's cloud, outside the UAE, nearest region | Azure UAE North | Azure UAE North | Autodesk's cloud, outside the UAE |
| What we run | Nothing | A server product: portal, hosting server, data store | Nothing new | Nothing, but a second vendor and token system |
| Ready for mid-January | Yes, once bought | No. Weeks to stand up safely. | Yes | Possible, but throws away the map-first design |
| Limits | 100 items per OAuth credential. One app token opens every item on that credential. | Same, plus server upkeep for a team of two | Weak on large models and phones | Cost per translation, a second SDK to maintain |

- **A1 is chosen** on technical merit: the best picture in the viewer we already have, and nothing to run.
- **A2** gives the same picture in-country. It is the documented move if a client contract demands in-country hosting, or before the 100th model. The same scene layer package publishes to either, so the move is a republish and a setting (`bim.arcgis_host`).
- **B** alone is not enough for a large building. As a second route it costs little, because the registry is shared.
- **C** is refused: it splits the product into two viewers and adds a second cloud.

## Consequences
- New schema `bim`, migrations `0027_spatial_phase2` and `0028_bim`. `core.zone` uniqueness changes to (`project_id`, `level_id`, `name`) among live rows, because room names repeat across levels.
- New API modules `bim` and `spatial`, a worker job `bim-check`, a `BlobStore` and a `TicketSigner` in the API's common code. New audit actions `bim.*`.
- A person with ArcGIS Pro converts each model, reading the Revit file from the BIM team's storage. The steps and the script live in `scripts/bim/` and `docs/runbooks/bim-conversion.md`. Whether our own conversion through Model Derivative can replace that person is part of the research.
- A later migration (`0032_bim_source`) adds the source catalogue. An Autodesk account administrator at Innovo must approve read-only access for the Nexus application.
- To buy: one ArcGIS Pro seat and an ArcGIS Online organisation with a publisher user. The organisation must block public sharing.
- Model data for route A1 is held outside the UAE. `docs/08` section 6 is reworded to say so.
- The token limit is accepted for now: any signed-in viewer of one model holds a token that could open another model on the same credential, if they knew its address. If models must be separated per project, the next step is one credential per project or a proxy through the API.
- Not verified yet: which scene layer attribute is a stable element id (test T4 of `02`). Element links are built as a table and a read endpoint, and filled only after that test.
- The feature flag `project.bim` keeps the whole part switchable per environment.
