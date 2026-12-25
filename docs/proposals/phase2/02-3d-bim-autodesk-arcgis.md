# Phase 2 proposal 02 · 3D and BIM: from Autodesk files to the ArcGIS map

- **Status:** proposal for review. Nothing here is built yet.
- **Amended:** ADR 0026 (accepted 2026-12-24, "automation first") wins over this file: nobody uploads, draws, types or links project data in phase 2. The admin upload and replace of models, and the hand-made file list, are not built; models come only from Autodesk Forma by sync. See `docs/adr/0026-automation-first-no-manual-data-entry.md` and section 0 of `docs/sprints/P2.md`.
- **Date:** 2026-12-22
- **Goal:** show the 3D site layout of Ghaf Woods in Nexus, with zoning, floor plans and the model, for the mid-January demo. Build it as production work.
- **Scope of this file:** the route from Autodesk files to the map, the file list for David and Marwan, the data model, the pipeline and the risks. No frontend code. The frontend engineers build the viewer screens from this design.
- **Access:** two roles only. An **admin** may upload or replace models. A **viewer** may look at them.
- **Sources:** public Esri and Autodesk documentation, read on 2026-12-22. URLs are in section 10. Facts that the documents do not state are marked **"not verified"** and are in the test list.

> Note on names. Esri moved its help from `pro.arcgis.com` to `doc.esri.com`. Autodesk Construction Cloud (ACC, earlier BIM 360) is being renamed **Autodesk Forma** in Esri's current pages. This file says "ACC / Forma".

---

## 1. Short answer

1. **Use one route: Revit → ArcGIS Pro → building scene layer → the same ArcGIS `SceneView` Nexus already has.** This is "Option A" of `docs/13-roadmap-future.md`.
2. The model is hosted as a **private scene layer in ArcGIS Online** (or ArcGIS Enterprise on-prem later). Nexus stores the original files, the floor plans and the zones in **Azure Blob Storage** and PostgreSQL.
3. The Nexus API decides who may see a model. It gives the browser a short-lived ArcGIS token only after the Entra sign-in is checked.
4. **Zoning** is drawn from `core.zone.boundary` (GeoJSON polygons). **Floor plans** come two ways: the level filter of the model itself, and 2D plan polygons and lines per level, stored by Nexus.
5. The **Autodesk APS Viewer** is not chosen. It is good, but it is a second 3D engine on a separate page, the files must live in Autodesk's cloud, and it cannot run on-prem.
6. This needs two licences that Nexus does not have today: **ArcGIS Pro** (to convert) and an **ArcGIS Online organisation** (to host). Both are Ahmed's call. If they are not ready in time, section 3.3 gives a fallback that still stays in the same `SceneView`.
7. BIM was planned for phase 3. Pulling it forward is a long-lived decision, so it needs an **ADR** (`docs/adr/`, next free number) before the build starts.

---

## 2. The routes

### 2.1 What ArcGIS Pro can read

| Autodesk file | ArcGIS Pro reads it? | Notes |
|---|---|---|
| Revit `.rvt` | **Yes.** Revit file versions **2021 to 2026** in the current ArcGIS Pro. | Best input. Gives disciplines, categories, levels, phases, rooms, an exterior shell and a Floorplan dataset. |
| IFC `.ifc` | **Yes.** IFC2X3, IFC4, IFC4X1, IFC4X2, IFC4X3 (also IFC2X_FINAL, IFC2X2_FINAL). | Building and infrastructure elements only. **No floor plan feature classes** from IFC. |
| DWG / DXF | **Yes**, as CAD layers (2D and 3D lines, polygons). | Good for zoning and floor plans. Not a building model. |
| Navisworks `.nwd` / `.nwc` | **Not listed** in Esri's BIM documentation. | Use only for the APS route, or ask for the Revit or IFC files behind it. |
| ACC / Forma (BIM 360) | **Yes**, through a "BIM cloud connection" in ArcGIS Pro. | Files are **downloaded first**, then used like local files. Pro can check for newer versions. |

Two limits matter for David and Marwan:

- "ArcGIS Pro does not attempt to access linked BIM models." Each linked model must be bound, or sent as its own file.
- ArcGIS Pro places a Revit model with **the project base point coordinates and its angle to true north**, plus a matching coordinate system. Esri says: "ArcGIS Pro does not use Autodesk shared coordinates for geolocation." Since ArcGIS Pro 3.4 a projected coordinate system set in the Revit model is detected automatically. If the model has none, a `.prj` file or a manual georeference (saved as a `.wld3` file) is needed.

### 2.2 Routes compared

"Work for us" counts API, worker, database and pipeline work. Viewer screens are the frontend engineers' work in every route.

| # | Route | How it works | Licences and accounts | Cost drivers (names only) | Quality | Speed on phones | Offline / on-prem | Work for us |
|---|---|---|---|---|---|---|---|---|
| A | **Building scene layer (I3S), hosted by Esri** | Revit or IFC → ArcGIS Pro "Create Building Scene Layer Content" → `.slpk` → publish to ArcGIS Online → `BuildingSceneLayer` in our `SceneView` | ArcGIS Pro (the tool runs at Basic level). ArcGIS Online organisation with a publisher. OAuth credentials for the API. | ArcGIS Pro seat. ArcGIS Online user types. Storage credits (file and data storage, per GB per month). | **High.** Disciplines, categories, levels, phases, per-element attributes, an "Overview" exterior shell. Built-in level, phase and discipline filters. | **Good.** Streams by level of detail. Texture option "All" adds KTX2 for mobile. Show the Overview first. | On-prem with **ArcGIS Enterprise** (same `.slpk`). No fully offline web use. | **Medium.** Model registry, token endpoint, upload, level and zone sync. No converter to write. |
| B | **Scene layer content in our own Azure Blob** (`.i3sREST`) | Same tool writes `.i3sREST` straight to Azure Blob | Esri documents this only with **ArcGIS Enterprise**: the store is registered as a user-managed data store and published as a scene service. "Not supported in ArcGIS Online." | ArcGIS Enterprise licence and servers. Blob storage. | Same as A. | Same as A. | **Best on-prem fit.** | Large. We would run ArcGIS Enterprise. |
| C | **Static I3S files served by our API** (extracted `.slpk`, no ArcGIS server) | Unpack the package and serve the files ourselves | ArcGIS Pro only. | Blob storage and egress. | Same as A if it works. | Same as A if it works. | Good. | **Not verified.** Esri does not document a JS SDK client reading a building scene layer from a plain file server. Treat as an experiment, not a plan. |
| D | **glTF / GLB loaded in the browser** | Export GLB from Revit (add-in) or from IFC (converter) → Azure Blob → loaded as a mesh in `SceneView` | None from Esri beyond the SDK we use. An export tool. | Blob storage and egress. Export tool. | **Medium.** One mesh. No levels, no categories, no attributes unless we add them. | **Weak for large models.** The whole file downloads. No level of detail. Fine for a simplified site model. | **Good.** Fully self-hosted. | Small for display. Large if we want levels and picking. |
| E | **IFC / glTF as a hosted "3D object layer"** | Upload files into a hosted 3D object feature layer. The server converts them. | ArcGIS Online or Enterprise. | User types, feature storage credits. | Medium. One feature per model. Made for placing and editing objects, not for a full BIM. | Good. | Enterprise only. | Medium. It is an editing workflow, which Nexus (read-only) does not need. |
| F | **3D Tiles as integrated mesh** | A third-party tool makes 3D Tiles → `IntegratedMesh3DTilesLayer` reads a `tileset.json` URL | None from Esri. A converter. | Converter. Blob storage and egress. | Good look. **No elements:** an integrated mesh is one surface. No levels, no attributes. | Good. It streams. | **Good.** Self-hosted. | Medium. Right for a **drone mesh** of the site, not for a BIM. |
| G | **Integrated mesh from drone photos** | Drone survey → Esri reality tools → integrated mesh scene layer | ArcGIS reality software, or a survey supplier who delivers `.slpk` or 3D Tiles. | Survey, processing software, storage. | Real site as built. No BIM elements. | Good. | Enterprise, or route F. | Small. Later item (gallery / drone). |
| H | **ArcGIS GeoBIM** | An Esri web app that links ArcGIS features to ACC / Forma documents and opens them in the Autodesk viewer | Each user: an ArcGIS user type (Contributor or higher) **and** an Autodesk sign-in with access. Project creators: Creator or higher plus Autodesk licensing. | ArcGIS user types per person. Autodesk licences per person. | High, inside Esri's app. | Fair. | Enterprise 11.4+ for GeoBIM. The Autodesk part stays in the cloud. | **Does not fit.** It is a separate app with its own sign-ins. It cannot be the Nexus project page. Its tools may still help the BIM team make scene layers from cloud models. |
| I | **Autodesk APS Viewer** (separate page) | Upload RVT / IFC / NWD / DWG → Model Derivative makes SVF2 → Autodesk Viewer in a Nexus page | APS developer account ("developer hub"). 2-legged OAuth from the API. | Model Derivative jobs (Revit is charged per translation; free tier has monthly caps). Flex tokens on the paid tier. | **Very high.** Closest to Revit. 2D sheets and views come with the translation. Reads Navisworks. | Good. SVF2 streams. | **None.** "The Autodesk Viewer SDK JavaScript must be delivered from an Autodesk hosted URL." "SVF2 derivatives cannot be downloaded for offline viewing." Files sit in Autodesk's cloud. | Medium for the API (upload, translate, token). **Large overall:** a second 3D engine, no UAE map behind it, and asset pins must be built again inside it. |

### 2.3 ArcGIS route A against the APS Viewer (route I)

| Question | A · Building scene layer in `SceneView` | I · APS Viewer on its own page |
|---|---|---|
| Where the user sees it | On the project page map. Same camera, same basemap, same asset pins. | A separate page. No map. |
| Site context (terrain, satellite, neighbours) | Yes. | No. |
| Live asset pins on the model | The existing asset layer, with a height. | Must be rebuilt with the viewer's own tools. |
| Floor plans | Level filter in 3D. 2D plans from the Revit Floorplan dataset. | Revit sheets and 2D views, ready made. **Better here.** |
| Navisworks files | No. | Yes. |
| Conversion | A person runs ArcGIS Pro on Windows. | Automatic in the cloud after upload. **Better here.** |
| Where the model is stored | ArcGIS Online (Esri cloud), or ArcGIS Enterprise on-prem. | Autodesk cloud only. |
| On-prem later | Yes, with ArcGIS Enterprise. | No. |
| Fits rule 7 (`@arcgis/*` only in one folder, pages use `<MapView>`) | Yes. | Needs a second viewer folder and a second set of rules. |
| New ADR | Yes (BIM moved forward). | Yes, and it reverses the "same SceneView preferred" line of ADR 0002. |

---

## 3. Recommendation

### 3.1 Production: route A

Use **route A**: Revit → ArcGIS Pro → building scene layer → private item in ArcGIS Online → `BuildingSceneLayer` in the existing `SceneView`.

Why:

1. **One map, one viewer.** The model sits on the UAE map that the user already clicked through. Assets, zones and the model share one scene. This is what the email asks for: map → project → 3D site layout with zoning, floor plans and model.
2. **It is the route the docs already prefer** (ADR 0002, `docs/09` §6, `docs/13`).
3. **Levels and zones come with it.** The layer carries level, phase, discipline and category. These map to `core.building`, `core.level` and `core.zone`.
4. **It scales.** I3S streams by level of detail. 500 sites means 500 hosted layers, not 500 large downloads.
5. **It keeps on-prem open.** The same `.slpk` publishes to ArcGIS Enterprise.
6. **The frontend work is small.** The SDK has the layer, the level / phase / discipline filter (Building Explorer) and the slice tool.

What it costs us:

- A person with **ArcGIS Pro on Windows** must convert each model. This cannot run in our Linux containers. Models change rarely, so a scripted manual step is acceptable at first.
- The model lives in **Esri's cloud**, not in Azure UAE North. Ahmed must accept that, or choose ArcGIS Enterprise.

### 3.2 Demo (mid-January): the same route A

Do not build a throw-away prototype. Build the production pieces in this order:

1. Model registry tables and the admin upload (section 5).
2. One Ghaf Woods building converted by hand with ArcGIS Pro and published privately.
3. The token endpoint and the model metadata endpoint (section 6).
4. Zones from a DWG and levels from the model.
5. Floor plans per level.

The demo then shows real production code with one or two real models.

### 3.3 Fallback if the Esri licences are late

Date to decide: **Monday 4 January 2027**. If there is no ArcGIS Pro seat and no ArcGIS Online organisation by then, the demo uses **route D** for the model only:

- David and Marwan export a **simplified GLB** (exterior, structure, site) from Revit.
- Nexus stores it in Azure Blob and the same registry, with `provider = 'gltf'`.
- The frontend loads it in the same `SceneView`.
- Zones and floor plans do not change. They never depended on the scene layer.

This is not wasted work. The registry, upload, zones, floor plans and access checks are the same. Only the `provider` differs. Route D stays useful for small site objects.

### 3.4 Not chosen

- **APS Viewer (route I).** Keep it as the documented second option. Revisit only if management wants Revit sheets and Navisworks models inside Nexus and accepts a second viewer and Autodesk cloud storage.
- **GeoBIM (route H).** It cannot be embedded as the Nexus project page and needs two licences per user.
- **Routes B and C.** B needs ArcGIS Enterprise. C is not documented. Test C only if Ahmed wants no Esri hosting at all.

---

## 4. File checklist for David and Marwan

Ready to send. Ghaf Woods first. Start with **one building as a sample** before the full set.

**Subject: Ghaf Woods model files for the Nexus platform.**

Please send the files below. If something is not available, tell us what you have instead. Please send **one sample building first** so we can test the conversion.

**A. Models:**

- [ ] **Revit `.rvt`**, saved in **Revit 2021 to 2026**. Tell us the exact Revit version and build.
- [ ] One file per building and discipline (architecture, structure, MEP), or one combined file per building. Tell us which.
- [ ] **Detached from central**, saved as a normal file, audited and purged.
- [ ] **Linked models: bind them, or send each linked file separately.** Our converter does not read links.
- [ ] No password, no missing links, no cloud-only references.
- [ ] An **IFC export** of the same models as a backup: **IFC4** (Reference View) or **IFC2x3** (Coordination View 2.0), with site and building elements and base quantities.
- [ ] If the models are in **Autodesk Construction Cloud / Forma / BIM 360**: the hub name, project name and folder. Do not send passwords.
- [ ] A Navisworks `.nwd` is welcome as a reference, but it is **not enough alone**. We need the Revit or IFC files behind it.

**B. Coordinates (the most important part):**

- [ ] The **coordinate system name and EPSG code** used on the project. For Dubai this is often Dubai Local TM (DLTM, EPSG:3997). For other emirates it may be WGS 84 / UTM zone 40N (EPSG:32640) or zone 39N. **Please state it. We will not guess.**
- [ ] The **vertical datum** (for example Dubai Municipality Datum) and the level of ±0.00 in that datum.
- [ ] **Units: metres.**
- [ ] The **Project Base Point**: Easting, Northing, Elevation and **Angle to True North**, set to real values in every model. Our converter positions the model from the project base point.
- [ ] The **Survey Point** values as well, as a check.
- [ ] The **same** coordinates in every file (all buildings, all disciplines, all DWGs).
- [ ] If the coordinate system is assigned in Revit, keep it. If you have a **`.prj`** file, send it.
- [ ] **Three or more control points** of the site (Easting, Northing, Elevation, and what they are), so we can check the position.

**C. Levels:**

- [ ] The **same level names** in all disciplines of one building (for example `B1`, `GF`, `L01`, `L02`, `RF`).
- [ ] Real storeys marked as **Building Story**. No helper levels marked as storeys.
- [ ] A **level list** per building as CSV or Excel: building, level name, elevation in metres, order from bottom to top.

**D. Zones and rooms:**

- [ ] **Rooms** (or Areas) placed, bounded and named in the Revit model, with a zone or department parameter if you use one.
- [ ] A **site zoning drawing as DWG (and DXF)**: plots, building footprints, construction zones, laydown areas, gates, site offices, stores, roads, crane positions, the site boundary.
  - Each zone is a **closed polyline**.
  - **One layer per zone type**, with clear layer names.
  - The **zone name** as text inside the shape, or as an attribute.
  - Real coordinates (section B), metres, model space, scale 1:1, xrefs bound.
- [ ] A **zone list** as CSV or Excel: zone name, zone type, building and level if it is inside a building.

**E. Categories:**

- [ ] **Keep:** walls, floors, roofs, ceilings, curtain walls and panels, windows, doors, columns, structural framing, foundations, stairs, ramps, railings, site and topography, roads and parking, rooms, and main plant (generators, tanks, substations, chillers, lifts, tower cranes if modelled).
- [ ] **Remove or hide in the export view:** furniture, casework, planting detail, entourage, rebar, fasteners and connections, detail items, annotations, small MEP fittings.
- [ ] Set **Function = Exterior** on outside walls, roofs, windows and doors. The simple "overview" shell is built from these.
- [ ] If the model has **phases**, tell us which phase is "as planned" and which is "built so far".

**F. Floor plans:**

- [ ] **One plan per level per building**, as **DWG** (real coordinates, metres, model space, 1:1, xrefs bound) **and** as **vector PDF** (A1 or A0).
- [ ] Layers kept simple: walls, doors, stairs and cores, room boundaries, room names, grid.
- [ ] If the plans are Revit sheets, tell us the sheet numbers.

**G. Size:**

- [ ] Sample building: under **100 MB** if possible.
- [ ] Each Revit file under about **500 MB**. This is our working target, not a software limit. Tell us if a file is larger.

**H. Names:**

- [ ] `GHW_<Building>_<Discipline>_<Content>_<YYYYMMDD>_v<NN>.<ext>`
- [ ] Discipline: `ARC`, `STR`, `MEP`, `SITE`. Content: `MODEL`, `PLAN-<Level>`, `ZONING`, `LEVELS`, `ZONES`.
- [ ] Examples: `GHW_B01_ARC_MODEL_20270105_v01.rvt`, `GHW_B01_ARC_PLAN-L03_20270105_v01.dwg`, `GHW_SITE_ZONING_20270105_v01.dwg`.
- [ ] Only letters, digits, hyphen and underscore. No spaces.

**I. A one-page transmittal** (Excel or CSV)

- [ ] For each file: name, software and version, date, author, building, discipline, coordinate system, notes.
- [ ] How often the model changes, and who tells us when a new version is ready.

**J. Later, not needed for the first test:**

- [ ] Drone orthophoto or 3D mesh of the site, if a survey exists.
- [ ] Positions of CCTV cameras and 360 photo points on the floor plans.

---

## 5. How the model links to Nexus data

### 5.1 Tables

The spatial tables exist already (`core.building`, `core.level`, `core.zone`, with `bim_ref`, `source_system` + `external_id`, `retired_at`). Assets and events already carry `building_id`, `level_id` and `zone_id`. `db/schema.sql` reserves `bim.model` and `bim.element_link`, the flag `project.bim` and the permission `bim.view`.

New tables, in a **new migration** (rule 8: `0001_init.sql` is frozen):

```mermaid
erDiagram
  PROJECT ||--o{ BUILDING : has
  BUILDING ||--o{ LEVEL : has
  PROJECT ||--o{ ZONE : has
  LEVEL ||--o{ ZONE : "inside (optional)"
  PROJECT ||--o{ BIM_MODEL : has
  BUILDING ||--o{ BIM_MODEL : "shown by (optional)"
  BIM_MODEL ||--o{ BIM_MODEL_VERSION : "versions"
  BIM_MODEL_VERSION ||--o{ BIM_FILE : "files in Blob"
  BIM_MODEL ||--o{ BIM_ELEMENT_LINK : "links"
  BIM_ELEMENT_LINK }o--o| ZONE : "is zone"
  BIM_ELEMENT_LINK }o--o| ASSET : "is asset"
  BIM_ELEMENT_LINK }o--o| LEVEL : "on level"
  LEVEL ||--o{ BIM_FLOOR_PLAN : "plan per version"
  BIM_MODEL_VERSION ||--o{ BIM_FLOOR_PLAN : has
  ZONE ||--o{ ASSET : "located in (optional)"
```

| Table | Main columns | Purpose |
|---|---|---|
| `bim.model` | `id`, `project_id`, `building_id` (null for a whole-site model), `name`, `kind` (`building`, `site`, `mesh`), `provider` (`arcgis_i3s`, `gltf`, `tiles3d`, `aps`), `retired_at` | One row per model shown in Nexus. Stable over time. **There is no `current_version_id`** (P2-05 review, 2026-12-25): the current version of a model is its one `ready` version (`model_version_current_uq`; `docs/06-database.md` section 3 item 22). |
| `bim.model_version` | `id`, `model_id`, `version_no`, `status` (`uploaded`, `converting`, `ready`, `failed`, `retired`), `provider_ref` jsonb (ArcGIS item id, service URL, or Blob path), `authoring_tool`, `manifest` jsonb, `uploaded_by`, `uploaded_at`, `published_at`, `retired_at`, `note` | One row per upload. Old versions are retired, never deleted. (`crs_epsg` and `vertical_datum` were listed here; they are gone since P2-01d: the georeference is read from the model and what a team states is not stored.) |
| `bim.file` | `id`, `model_version_id`, `role` (`source_rvt`, `source_ifc`, `slpk`, `glb`, `plan_dwg`, `plan_pdf`, `zoning_dwg`, `manifest`), `blob_path`, `size_bytes`, `sha256`, `content_type` | Every stored file, with its hash. |
| `bim.floor_plan` | `id`, `model_version_id`, `level_id`, `format` (`geojson`, `pdf`), `blob_path`, `bbox` | The 2D plan of one level. |
| `bim.element_link` | `id`, `model_id`, `element_key`, `key_kind` (`revit_unique_id`, `ifc_guid`, `source_element_id`), `category`, `building_id`, `level_id`, `zone_id`, `asset_id`, `first_version_id`, `last_seen_version_id`, `retired_at` | Ties one model element to a zone, a level or an asset. |

Rules kept:

- `provider`, `kind`, `status` and `role` values are a short technical list owned by Nexus (like `core.asset.kind`). Zone types, level names and categories are **stored as the files report them** (rule 3).
- Every project-data query uses `withProjectScope` (rule 6).
- A new `core.source_system` row for model-fed rows (suggested code `bim`). Buildings, levels and zones made from a model get `source_system = 'bim'` and an `external_id`.

### 5.2 Buildings, levels and zones

| Nexus row | Filled from | `external_id` | `bim_ref` example |
|---|---|---|---|
| `core.building` | One per building model. Named by the admin at upload. | `<model id>` | `{"modelId": "...", "docName": "GHW_B01_ARC_MODEL"}` |
| `core.level` | The level list in the manifest (name, elevation, order). | `<model id>:<level name>` | `{"levelName": "L03", "levelNumber": 5}` |
| `core.zone` (inside a building) | Rooms of the model, if David and Marwan place them. | `<model id>:<room element key>` | `{"elementKey": "...", "category": "Rooms"}` |
| `core.zone` (site) | Closed polylines of the zoning DWG. `kind` = the DWG layer name as sent. `boundary` = GeoJSON polygon in WGS 84. | `<zoning file id>:<layer>:<name>` | `{"dwgLayer": "LAYDOWN"}` |

- `core.level.elevation_m` and `sort_order` come from the model. Nexus does not work them out.
- The level filter in the viewer uses the layer's own level field. `core.level.bim_ref` holds the value to filter by.
- Site zones are drawn by the frontend from `core.zone.boundary`, in 2D and in 3D. They do not need the scene layer at all.

### 5.3 Assets on the model

- An asset keeps the position DATOMS reports (`asset_location_current`). Nexus never moves it.
- An admin may set the asset's **building, level and zone** (the columns exist; `S3-09` already handles placement). This is the only write.
- In 3D the pin is drawn at the reported latitude and longitude, at the height of its level (`core.level.elevation_m`) when a level is set, else on the ground.
- An asset with no position stays in the "No position" list. It is never placed at a made-up point (rule 1).
- If a fixed machine is modelled (a generator, a tower crane), an admin may link the model element to the asset in `bim.element_link`. A click on that element then opens the same asset panel as a click on the pin.
- Model elements are **not** recoloured by status in the first version. Status stays on the pins, as DATOMS reports it.

### 5.4 Element ids

- A link is keyed by **model** and a **stable element key**, not by version. So links survive a model update.
- Preferred key: the Revit **UniqueId** or the IFC **GlobalId**. The plain Revit element id is a fallback.
- **Not verified:** which attribute of the published building scene layer carries the stable id, and whether it stays the same after a new export. Esri's Indoors import calls the source id `ExtId`. This is test T4 in section 8. Do not build the link screen before T4 passes.

### 5.5 A model update

1. The admin uploads the new files. A new `bim.model_version` row is created with `status = 'uploaded'`. The current version stays live.
2. The converter makes a new `.slpk` and manifest. It is published as a **new, separate** hosted layer first.
3. Checks: it opens, it is in the right place, the level list is read.
4. **Swap.** ArcGIS Online "Replace layer" puts the new content behind the **same item id and URL** and keeps an archive of the old content for a revert. Conditions from Esri: same layer type, same coordinate system, published from an `.slpk`, and **no associated feature layer**.
5. Nexus makes the new version the current one, in one transaction: the old version's status goes to `superseded` and the new one's to `ready` (there is no `current_version_id`; the current version is the one `ready` version). Nothing is deleted.
6. Levels and zones are upserted by `external_id`. A level or room that is gone gets `retired_at`. Assets that pointed to it keep the link and show it as retired until an admin moves them.
7. Element links whose key is not in the new manifest are listed for the admin ("element no longer in the model"). They are not removed.
8. The audit log gets one row per upload, publish, swap and revert.

---

## 6. The pipeline

### 6.1 Who does what

| Step | Who | Tool |
|---|---|---|
| Prepare and export the files (section 4) | David and Marwan | Revit |
| Upload the originals | Admin (Nexus admin screen) | Browser → Azure Blob |
| Convert to a building scene layer, floor plans, zones, manifest | A person with ArcGIS Pro (BIM team or Ahmed), using a Nexus script | ArcGIS Pro + a Python (`arcpy`) script kept in the repo |
| Publish as a private hosted scene layer | The same person, or the script | ArcGIS Online |
| Register the result in Nexus | Admin | Nexus admin screen → API |
| Serve to users | Nexus API | Entra JWT, ArcGIS app token |

The conversion script does the same steps every time: add the Revit file to a scene, drop empty and unwanted categories, run "Create Building Scene Layer Content" with texture optimisation "All", export the Floorplan dataset per level to GeoJSON, convert the zoning DWG to GeoJSON, and write `manifest.json` (levels, element keys, coordinate system, file hashes). **The worker does not convert.** ArcGIS Pro is a Windows desktop program and cannot run in our containers.

Later, if models change often: a Windows machine with ArcGIS Pro runs the script on a schedule, and reads the files through the ACC / Forma connection of ArcGIS Pro. Not for January.

### 6.2 Flowchart

```mermaid
flowchart TD
  subgraph BIM["Innovo BIM team"]
    A["Revit models, IFC backup"] --> B["Check: coordinates, levels, links bound"]
    Z["Zoning DWG"] --> B
    P["Floor plan DWG and PDF"] --> B
  end

  B --> C["Admin uploads the originals in Nexus"]
  C -->|short-lived upload link| D[("Azure Blob Storage, private container bim")]
  C --> E[("PostgreSQL: bim.model_version = uploaded")]

  D --> F["Conversion on a Windows PC with ArcGIS Pro and the Nexus script"]
  F --> G["Building scene layer package .slpk"]
  F --> H["Floor plans per level as GeoJSON"]
  F --> I["Zones as GeoJSON"]
  F --> J["manifest.json: levels, element keys, CRS, hashes"]

  G -->|publish, private item| K["ArcGIS Online hosted scene layer"]
  G --> D
  H --> D
  I --> L["Admin registers the version in Nexus"]
  J --> L
  K --> L

  L --> M[("PostgreSQL: building, level, zone, bim.floor_plan, version = ready")]
  M --> N["Nexus API /v1"]
  D --> N
  K -. streamed with a short-lived token .-> O["Browser: ArcGIS SceneView"]
  N -->|metadata, zones, plans, token| O
```

### 6.3 Storage

- One **private** Blob container, `bim`. No public access. No account keys in the app.
- Path: `projects/<project id>/models/<model id>/versions/<version no>/<role>/<file name>`.
- **Upload (admin only):** the API creates the version row and returns a **short-lived, write-only upload link** for that one blob path (user-delegation SAS through the API's managed identity). The browser uploads large files straight to Blob in blocks. Then the admin calls "complete". The API checks the size and the SHA-256 and records `bim.file`.
- **Download (signed-in users):** floor plan GeoJSON and PDFs are streamed by the API, or given as a short-lived read link to one blob. This matches `docs/03`: "Private. Short-lived SAS links only."
- The original `.rvt` files are **never** sent to viewers. Only admins may download them.
- The `.slpk` is also kept in Blob. It is the copy we can republish to another ArcGIS organisation or to ArcGIS Enterprise.

### 6.4 API design (for the backend; shapes only)

| Endpoint | Role | Returns |
|---|---|---|
| `GET /v1/projects/{id}/models` | viewer | The models of the project: name, kind, provider, current version, buildings and levels. |
| `GET /v1/projects/{id}/models/{modelId}/access` | viewer | `{ provider, serviceUrl, token, expiresAt }` for the current version. |
| `GET /v1/projects/{id}/zones` | viewer | Zones with `kind`, `boundary`, level and building. |
| `GET /v1/projects/{id}/levels/{levelId}/plan?version=` | viewer | The floor plan of a level (GeoJSON, or a link to the PDF). |
| `POST /v1/admin/projects/{id}/models` and `/versions` | admin | Creates a model or a version, returns upload links. |
| `POST /v1/admin/models/{modelId}/versions/{versionId}/complete` | admin | Checks the uploads and stores the manifest. |
| `POST /v1/admin/models/{modelId}/versions/{versionId}/publish` | admin | Sets the ArcGIS item reference and makes the version current. |
| `POST /v1/admin/models/{modelId}/versions/{versionId}/retire` | admin | Retires a version (never deletes). |

- Every endpoint has `@RequirePermission`. Suggested keys: the existing `bim.view` for both roles, and a new `bim.manage` for admins.
- Every query goes through `withProjectScope`. A project the user may not see gives **404**, and no token is issued.
- OpenAPI and `db/schema.sql` are updated in the same PR (rule 11).
- No DATOMS call is involved anywhere (rules 2 and 4).

### 6.5 How signed-in users get the model

- The scene layer item is **private** in ArcGIS Online. It is shared with nobody.
- The API holds **OAuth credentials for app authentication** (client id and secret in Key Vault). Their "item access" lists the model items.
- When a signed-in user asks for a model, the API returns a **short-lived ArcGIS token** (for example 30 to 60 minutes). The API keeps one token in memory and renews it before it ends, so user count does not multiply token requests.
- The frontend registers that token for that one service URL inside `components/map/arcgis/`. The basemap API key is not changed.
- Limits to know (see risks R5 and R6): Esri's guidance points to user sign-in for "sensitive or confidential" private items. One OAuth credential can list **at most 100 items**. One app token opens every item on its credential.

### 6.6 Sequence: loading a model in the browser

```mermaid
sequenceDiagram
  autonumber
  actor U as User (viewer)
  participant W as Web app (project page)
  participant A as Nexus API
  participant DB as PostgreSQL
  participant KV as Token cache in the API
  participant AG as ArcGIS Online
  participant BL as Azure Blob

  U->>W: Opens project, picks 3D
  W->>A: GET /v1/projects/{id}/models (Entra JWT)
  A->>DB: withProjectScope: models, buildings, levels
  DB-->>A: rows
  A-->>W: model list (ETag)
  W->>A: GET /v1/projects/{id}/zones
  A-->>W: zones with boundaries
  W->>A: GET .../models/{modelId}/access
  A->>DB: check scope and current version
  A->>KV: app token still valid?
  alt no valid token
    A->>AG: OAuth client credentials
    AG-->>A: token, expiry
    A->>KV: keep until 5 min before expiry
  end
  A-->>W: serviceUrl, token, expiresAt (no-store)
  W->>AG: layer description (token)
  AG-->>W: sublayers: Overview, Full Model, disciplines
  W->>AG: Overview nodes for the camera
  AG-->>W: geometry and textures (browser cache)
  Note over W: The exterior shell is shown first. Asset pins and zones are drawn on top.
  U->>W: Picks level L03
  W->>W: level filter on the layer
  W->>AG: Full Model nodes for that level
  AG-->>W: geometry
  W->>A: GET .../levels/{levelId}/plan?version=7
  A->>BL: read the plan blob
  BL-->>A: GeoJSON
  A-->>W: plan (private, immutable cache)
  Note over W,A: Before expiresAt the web app asks /access again.
```

### 6.7 Caching

| What | Where | Rule |
|---|---|---|
| Scene layer nodes and textures | Browser HTTP cache; ArcGIS Online | Controlled by ArcGIS Online. A private layer shows a replacement at once. A public layer may take up to an hour. Models stay private. |
| ArcGIS app token | API memory, one per credential | Renewed 5 minutes before expiry. Never logged. Never in a URL we log (same care as the API key in `docs/09` §5a). |
| `/models`, `/zones` | TanStack Query in the browser, `ETag` on the API | `Cache-Control: private, max-age=60`. Changes only when an admin publishes. |
| `/access` | Not cached | `Cache-Control: no-store`. |
| Floor plan of a version | Browser | The version is in the URL, so `private, max-age=31536000, immutable`. |
| GLB (fallback route D) | Browser | Same as floor plans: the version is in the URL. |

Model data is static between uploads. It adds no load to the 60-second poll, the worker or Web PubSub.

### 6.8 Notes for the frontend engineers (design only)

- The model, zones and plans are new props of the existing `<MapView>` wrapper. No page imports `@arcgis/*` (rule 7).
- Only one view exists at a time (`docs/09` §5). The model loads only in 3D mode.
- Show the **Overview** sublayer first. Load the **Full Model** when the user picks a level or zooms in. On a phone, start with the Overview only.
- Controls to plan: level picker, discipline and category switch, phase switch if the model has phases, a slice tool, zone on / off, a 2D plan view per level.
- A 2D plan is drawn as vector lines and polygons. A picture overlay (`MediaLayer`) is **not** suited to floor plans in 3D: it always lies on the ground, and the safe picture size is 2048 × 2048 pixels.
- CCTV and 360 photo points (WhiteHelmet style) are later items. They will be points with a `level_id` and a position on the plan, in the same scene. This design leaves room for them and builds none of them.

---

## 7. Risks

| # | Risk | Effect | What we do |
|---|---|---|---|
| R1 | No ArcGIS Pro seat or ArcGIS Online organisation in time | No building scene layer for the demo | Ask Ahmed now. Decide on 4 January. Fallback route D (section 3.3). |
| R2 | The model is not in real coordinates | It lands in the wrong place, or far away | Section 4 B. Test T1 with the sample. Georeference by hand in ArcGIS Pro (`.wld3`) if needed. |
| R3 | Dubai Local TM and heights | Small shifts between model, basemap and terrain. The model may float or sink against Esri's world elevation. | Test T1 and T2. Use the stated vertical datum. Offset the layer height once per model if needed, and record it in the manifest. |
| R4 | The model is too heavy for phones | Slow or crashing 3D on site | Category list in section 4 E. Overview first. KTX2 textures. Test T3 on a real phone. The SDK asks for 4 GB of memory on mobile. |
| R5 | One app token opens all models on its credential | A user could read a model of a project they may not open, if they know its URL | Acceptable while there are only admins and viewers who see every project. When project scope applies to models: one credential per access group, or a proxy through the API. Decide in the ADR. |
| R6 | 100 items per OAuth credential | A limit long before 500 sites | Several credentials, or ArcGIS Enterprise, or a proxy. Plan it before the 50th model. |
| R7 | Model data leaves Azure UAE North | Data residency or client contract issue | Ahmed decides. ArcGIS Enterprise on-prem or in Azure is the way out. |
| R8 | Linked models and worksharing | Half the building is missing after conversion | Section 4 A. Test T1 counts elements per category against Revit. |
| R9 | IFC gives no floor plans in ArcGIS Pro | No 2D plans if we only get IFC | Ask for Revit first. Plans from DWG as the second source. |
| R10 | Element ids are not stable between exports | Asset and zone links break on each update | Test T4 before any link screen is built. |
| R11 | "Replace layer" conditions | The swap fails (different type or coordinate system, or an associated feature layer) | Never add an associated feature layer. Fix the coordinate system per model. Test T6. |
| R12 | Manual conversion | A person is a bottleneck; steps can be skipped | One script, one manifest, hash checks. Automate later on a Windows machine. |
| R13 | Revit version newer than the ArcGIS Pro in use | "Unsupported BIM file" | Section 4 A asks for the version. Keep ArcGIS Pro current. IFC backup. |
| R14 | Very large uploads | Upload fails in the browser | Block upload straight to Blob with resume. An `.slpk` over 1 GB needs ArcGIS Pro's Share Package tool, not the browser. The ArcGIS Online limit is 500 GB. |
| R15 | Content security policy | The layer is blocked in production | `connect-src` and `img-src` already allow `https://*.arcgis.com`. Check the hosted layer's host name in T5. |
| R16 | Scope moved forward | BIM was "do not build" in phase 1 and planned for phase 3 | Write the ADR first. Keep the feature behind the `project.bim` flag. |

---

## 8. What to test first, with one small sample model

Use one Ghaf Woods building, under 100 MB. Each test has a pass rule.

| # | Test | Pass when |
|---|---|---|
| T1 | Open the sample `.rvt` in ArcGIS Pro. | It lands on its plot on the satellite basemap, within about 1 m of the three control points, with no manual move. Element counts per category match Revit. |
| T2 | Check heights in a scene with world elevation. | The ground floor sits on the terrain. If not, one fixed height offset fixes it. |
| T3 | Make the building scene layer (texture option "All"), publish it privately, open it in a plain `SceneView` test page on a laptop and on a mid-range phone. | First view under 5 s on office Wi-Fi. Smooth orbit on the phone with the Overview. The Full Model of one level loads without a crash. |
| T4 | Read the attributes of ten elements. Export the model again from Revit with one small change, convert again, compare. | A stable id field exists, and the ten elements keep the same id. |
| T5 | Load the private layer with a token from OAuth app credentials, from a page with the production CSP. | It loads with the token and fails without it. No CSP error. The token is in no log. |
| T6 | Publish a second version and use "Replace layer". | Same item id and URL. The page shows the new version after a reload. The archive can be restored. |
| T7 | Export the Floorplan dataset of two levels to GeoJSON and draw it under the model. | The plan lines sit under the walls of that level. |
| T8 | Convert the zoning DWG to GeoJSON polygons. | Each closed polyline becomes one polygon with its layer name and zone name. It lines up with the model. |
| T9 | The same sample as IFC. | It converts. Note what is missing against Revit (plans, rooms, attributes). |
| T10 | Fallback: export a simplified GLB and load it in the `SceneView` test page. | It sits in the right place. Note its size and its load time on the phone. |
| T11 | Only if Ahmed wants no Esri hosting: serve an unpacked scene layer from a plain file server. | It loads in the SDK, or we record that it does not. |

T1 to T4 need ArcGIS Pro. T3, T5 and T6 need an ArcGIS Online organisation. T7, T8 and T10 can also be tried with free tools if the licences are late.

---

## 9. Work items (for the sprint plan)

No code is proposed here. This is the list the architect can turn into tasks.

1. ADR: BIM moved to phase 2, route A chosen, APS and GeoBIM not chosen, the token design.
2. Migration: `bim` schema (section 5.1), the `bim` source system, the `bim.manage` permission, `db/schema.sql` updated, `pnpm db:check` green.
3. API: models, access token, zones, floor plans, admin upload and publish (section 6.4), with OpenAPI.
4. Blob: the private container, upload and read links, hash check. The storage account itself is DevOps (Ahmed's stage).
5. Conversion script and a one-page runbook for the person with ArcGIS Pro.
6. Docs: `06-database.md`, `09-map-arcgis.md` §6, `10-api-design.md`, `13-roadmap-future.md`.
7. Frontend (their team): the 3D model view, level picker, zones, plans. From section 6.8.

---

## 10. Sources

Esri:

- Introduction to BIM data (Revit 2021 to 2026, IFC versions, linked models, Floorplan dataset, ExteriorShell): <https://doc.esri.com/en/arcgis-pro/latest/help/data/revit/what-is-bim-data-.html>
- Essential BIM vocabulary (project base point, survey point, shared coordinates, levels, phases, rooms): <https://doc.esri.com/en/arcgis-pro/latest/help/data/revit/essential-bim-vocabulary.html>
- Georeference BIM data (`.wld3`, Define Projection): <https://doc.esri.com/en/arcgis-pro/latest/help/data/revit/georeference-bim-data.html>
- Coordinates in Revit for use in ArcGIS (blog): <https://www.esri.com/arcgis-blog/products/arcgis-pro/3d-gis/coordinates-in-revit-for-use-in-arcgis>
- What's new for CAD and BIM in ArcGIS Pro 3.4 (coordinate system detected from Revit): <https://www.esri.com/arcgis-blog/products/arcgis-pro/announcements/whats-new-for-cad-and-bim-in-the-november-2024-release-of-arcgis-pro>
- Use BIM data as ArcGIS Pro layers: <https://pro.arcgis.com/en/pro-app/latest/help/data/revit/adding-revit-data-to-arcgis-pro.htm>
- BIM cloud connections (ACC / BIM 360; download first; RVT, IFC, DWG, WLD3, PRJ): <https://pro.arcgis.com/en/pro-app/latest/help/data/revit/accessing-cad-data-from-cloud-connections.htm>
- Create Building Scene Layer Content tool (`.slpk`, `.i3sREST`, texture optimisation, licence level): <https://doc.esri.com/en/arcgis-pro/latest/tool-reference/data-management/create-building-scene-layer-package.html>
- Maintain and work with a building scene layer: <https://pro.arcgis.com/en/pro-app/latest/help/mapping/layer-properties/maintain-and-work-with-a-building-scene-layer.htm>
- Use web scene layers (`.i3sREST` and `.eslpk` need ArcGIS Enterprise; not supported in ArcGIS Online): <https://pro.arcgis.com/en/pro-app/3.5/help/data/services/use-web-scene-layers.htm>
- Publish hosted 3D layers in ArcGIS Online (500 GB limit): <https://doc.arcgis.com/en/arcgis-online/manage-data/publish-scenes.htm>
- Share a scene layer package (1 GB in the browser): <https://doc.esri.com/en/arcgis-pro/latest/help/sharing/overview/scene-layer-package.html>
- Manage hosted scene layers (Replace layer: same item id and URL, archive, conditions): <https://doc.esri.com/en/arcgis-online/latest/manage-data/manage-hosted-scene-layers.html>
- ArcGIS Online credits (file and data storage: 1.2 credits per GB per month): <https://doc.esri.com/en/arcgis-online/latest/administer/credits.html>
- `BuildingSceneLayer` (sublayers, Overview, Full Model, filters, queries): <https://developers.arcgis.com/javascript/latest/references/core/layers/BuildingSceneLayer/>
- Building Explorer component (level, phase, discipline filter): <https://developers.arcgis.com/javascript/latest/references/map-components/arcgis-building-explorer/>
- Slice component: <https://developers.arcgis.com/javascript/latest/references/map-components/arcgis-slice/>
- 3D object workflows (glTF direct; other formats through a hosted 3D object layer): <https://developers.arcgis.com/javascript/latest/3d-object-workflows/>
- `IntegratedMesh3DTilesLayer`: <https://developers.arcgis.com/javascript/latest/references/core/layers/IntegratedMesh3DTilesLayer/>
- `MediaLayer` (on the ground in 3D, 2048 × 2048 safe size): <https://developers.arcgis.com/javascript/latest/references/core/layers/MediaLayer/>
- System requirements (WebGL2, 4 GB on mobile): <https://developers.arcgis.com/javascript/latest/system-requirements/>
- App authentication and OAuth credentials (item access, 100 items): <https://developers.arcgis.com/documentation/security-and-authentication/app-authentication/>
- Types of authentication (private and sensitive items): <https://developers.arcgis.com/documentation/security-and-authentication/types-of-authentication/>
- ArcGIS GeoBIM introduction: <https://doc.arcgis.com/en/geobim/latest/get-started/an-introduction-to-arcgis-geobim.htm>
- ArcGIS GeoBIM security requirements: <https://doc.arcgis.com/en/geobim/latest/get-started/security-requirements.htm>
- ArcGIS GeoBIM, what's new November 2026 (user types, Autodesk Forma): <https://www.esri.com/arcgis-blog/products/geobim/announcements/whats-new-with-arcgis-geobim-in-arcgis-online-november-2026>

Autodesk:

- Viewer overview ("must be delivered from an Autodesk hosted URL"; SVF or SVF2): <https://aps.autodesk.com/en/docs/viewer/v7/developers_guide/overview/>
- Model Derivative, supported translations (RVT, IFC, NWD, NWC, DWG → SVF2; RVT → IFC): <https://aps.autodesk.com/en/docs/model-derivative/v2/developers_guide/supported-translations>
- Model Derivative, prepare models for viewing (SVF2 cannot be downloaded for offline viewing): <https://aps.autodesk.com/en/docs/model-derivative/v2/developers_guide/basics/preperation>
- APS business model (free and paid tiers, rated APIs, from 8 December 2025): <https://aps.autodesk.com/blog/aps-business-model-evolution>
- APS product details and pricing (could not be opened by our tool; read it by hand before any APS decision): <https://www.autodesk.com/products/autodesk-platform-services/product-details>

Not verified from documents (all in section 8):

- The stable element id field of a published building scene layer (T4).
- Loading a building scene layer from a plain file server (T11).
- Whether rooms from IFC arrive as usable zones (T9).
- Exact APS job prices. The public pages disagree, and the pricing page could not be opened.
- That Ghaf Woods uses Dubai Local TM. Section 4 B asks David and Marwan.

---

## 11. Open questions

| # | Question | For |
|---|---|---|
| 1 | Does Innovo have an **ArcGIS Online organisation** (or ArcGIS Enterprise)? Who is its administrator? This is also the open question of ADR 0002. | Ahmed |
| 2 | Is there an **ArcGIS Pro** seat, and who runs the conversion: David, Marwan or Ahmed? | Ahmed |
| 3 | May model data be stored in **Esri's cloud** (outside Azure UAE North), or must it stay in Innovo's tenant or on-prem? | Ahmed |
| 4 | Are the Ghaf Woods models in **ACC / Forma / BIM 360**? Which Revit version? Who gives access? | Ahmed |
| 5 | Which **coordinate system and vertical datum** does Ghaf Woods use? (Also asked in the checklist.) | Ahmed (through David and Marwan) |
| 6 | Is the **4 January** decision date for the fallback acceptable? | Ahmed |
| 7 | Does management want **Revit sheets and Navisworks models** inside Nexus? Only this would reopen the APS Viewer option. | Ahmed |
| 8 | The Azure **storage account and container** for `bim`, and the Key Vault secret for the ArcGIS OAuth credentials: when does the DevOps stage open for them? | Ahmed |
| 9 | Write the **ADR** for "BIM in phase 2, route A" now, before the build? Suggested: yes. | orchestrator |
| 10 | Table design of section 5.1: accept `bim.model`, `bim.model_version`, `bim.file`, `bim.floor_plan`, `bim.element_link`, and the source system code `bim`? | orchestrator |
| 11 | Permissions: reuse `bim.view` for both roles and add `bim.manage` for admins? | orchestrator |
| 12 | Token design: one app token per credential now (R5), with a proxy or per-group credentials when project scope applies to models? | orchestrator |
| 13 | Floor plans for the demo: the level filter of the model plus vector plans, with PDFs as plain documents. Agreed? | orchestrator |
| 14 | Where does the conversion script live? `docs/05-file-structure.md` has no place for a Windows / ArcGIS Pro tool. Suggested: `scripts/bim/`. | orchestrator |
| 15 | Should a click on a modelled machine open the asset panel in the first version, or only after test T4? Suggested: after T4. | orchestrator |
| 16 | Assets in 3D: draw the pin at the level height when an admin set a level, else on the ground. Agreed? | orchestrator |
