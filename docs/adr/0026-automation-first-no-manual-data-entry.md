# 0026 · Automation first: no manual data entry in phase 2, and Nexus records nothing of its own

- **Status:** Accepted (orchestrator, 2026-12-24, from Ahmed)
- **Date:** 2026-12-24
- **Deciders:** Ahmed
- **Depends on:** ADR 0025 (models are streamed from Autodesk), ADR 0024 (open visibility).
- **Amends:**
  - ADR 0018: an admin no longer creates, uploads or publishes a model version. The worker does it.
  - ADR 0021 (materials upload as the first write feature): paused. Materials come from a system.
  - ADR 0023: route B (an uploaded GLB file) and its content route leave the plan.
  - ADR 0025: decision 4 (an admin makes the plan link), decision 10 (route B as the fallback) and decision 11 (the building outline). Decision 2 ("Nexus starts no conversion", and the worker keeps `data:read`) stays, unless Q493 is answered otherwise.
  - `docs/proposals/phase2/05-architecture.md`, `08-autodesk-viewer-drawings-captures.md`, `openapi-phase2.yaml` and `docs/sprints/P2.md`. Where one of them still describes an admin who draws, types, uploads, links or publishes, this ADR wins.

## Context

Ahmed, 2026-12-24:

- "Do not involve admin in anything, because I want everything to be automated."
- "This app is for showing the data and models, not recording it; we take the records ready from wherever they come from."
- His answers to the orchestrator's questions:
  - materials come from a system (an ERP or a store system, not named yet), read automatically like DATOMS. The Excel upload is paused;
  - zones come only from the Autodesk model (rooms and areas);
  - status colours are fixed neutral defaults, with no admin screen;
  - building shapes are filled automatically from the Autodesk model.

The phase 2 plan had grown several places where a person enters data: an admin links a Forma project, tracks a model file, creates and publishes a version, gives a sheet to a level, draws zones, draws a building outline, types heights, uploads a materials sheet, picks a colour for a status word. Each one is work for Innovo's staff, and each one makes Nexus the place where a record is made.

## Decision

1. **Nexus shows; it does not record.** For every kind of data, Nexus keeps only a read copy, synced by the worker from the system that owns it (DATOMS, Autodesk, the materials system), the same way as DATOMS today. Nexus makes no records of its own.
2. **Nobody draws, types or uploads data in phase 2.** There is no admin screen and no admin route that enters or changes project data. Admin stays for what phase 1 has: users and roles, and app settings.
3. **What stays is plain bookkeeping:** sync cursors, sync runs, the request budget, the audit of sign-ins and of settings changes, and the audit of what the worker did. A stored read model that the worker fills from a source (for example `core.project_module`) is a read copy, not a record.
4. **Never a guess to replace a person.** Where an admin used to supply a link or a value, the worker uses a key or a value the source itself gives. If the source gives none, the thing is not shown, and the screen says what is missing. Nexus does not match by a similar name and does not place a model by a project's pin.
5. **Models come only from Autodesk** (route D, ADR 0025).
   - The worker learns of a new file version from an APS webhook, and from a periodic check that also catches a missed webhook. A webhook needs a public HTTPS address, so **on the demo laptop only the periodic check runs**; the webhook comes with the hosting stage.
   - The worker makes the model and its version, checks that Forma's viewable is finished, and makes it the current version by itself. Nobody publishes.
   - The admin upload, the admin publish and the demo CLI leave the plan (P2-07, the admin half of P2-09, P2-33), and so does route B, the uploaded GLB file (P2-08's GLB check, the content route, P2-36b).
   - **If Autodesk cannot be reached,** the fallback is the map's light building shapes, which are our own data, and a clear "Model unavailable" message with "Try again" in the model panel.
6. **Which Forma project feeds which Nexus project, and which files are shown, are decided by keys in the sources, not by an admin.** The proposals are Q490 (a project is linked by an exact match of its code) and Q491 (every model file that the service account can see is shown, so the BIM team decides by where it puts a file). Both need an answer before the model sync can run on real data.
7. **A floor's 2D plan is found by the worker,** not given by an admin: a 2D view of the model is tied to a level only by data the model gives (Q492). A level with no such view shows "No plan for this floor yet".
8. **Building shapes are filled by the worker from the model** (P2-48), once per new model version:
   - the levels and their elevations from the model's level data (`elevation_source = 'model'`);
   - the building's height, as a size: its top less its ground level, or the height of the model's bounding box;
   - the outline (`footprint_source = 'model'`), placed on the map by the model's own georeference.
   - **No georeference means no shape.** `missing[]` says so. An outline whose centre is too far from the project is not shown either (`too_far_from_project`): a model whose default location is far from the project is not put on the map. A project with neither a point nor a boundary shows no outline (`no_project_point`, P2-48c, Q767). Neither rule catches a default location within the limit of the project (a city's own coordinates for a site in that city), so the spike records Revit's default coordinates as "not set" in the reader (Q762).
   - **The method that reads the outline is not proven.** The spike (P2-41a) proves one before P2-48b is built. The candidates and their cost are in `05` section 7.2a.
9. **Zones come from the model's rooms and areas,** read by the worker per new model version (P2-51). The drawing tool is not built. A room or an area whose boundary cannot be read is listed with no outline.
10. **Materials come from a system.**
    - The upload (P2-12) is paused.
    - The tables of P2-10 and the sheet reader of P2-11 are kept for the connector to that system, which may export sheets. They are built after the system is named, not before the demo.
    - P2-49, "materials source connector", is a placeholder that waits for Ahmed to name the system.
    - Until then no project has a Materials tab: a module with no source is not listed.
11. **Status words get fixed neutral defaults.** There is no screen where an admin gives a status word a colour. A materials status, a zone type and a building shape are drawn in neutral tones. (The phase 1 status colours of DATOMS assets are not changed by this ADR.)
12. **Database writes follow the same rule: the worker writes synced data, the API reads it.** See "What the database work must change".

## Every place in phase 2 that recorded or edited data, and its fate

| Task | What it recorded or let a person edit | Fate |
|---|---|---|
| P2-03 | `core.project_module`: freshness times, written by the worker from the sources | **Stays.** A read copy filled by the worker. |
| P2-02 | `core.project_module`: the API could write the `materials` and `site_layout` rows (after an import, after a publish) | **The API write goes** (P2-52). The worker writes every row. |
| P2-05 | `bim.model`, `bim.model_version`: an admin made a model and a version, with a draft, submit and publish life | **Changes.** The worker writes them. A version row says what was synced and when. The states an admin drove (draft, submitted) go. |
| P2-05 | `bim.file`: the files of an uploaded GLB version | **Goes** with route B. |
| P2-05 | `bim.element_link`: links from an asset to a model element, edited by an admin | **Goes as an edited table.** It returns only when a source gives the links (P2-43 waits for that). |
| P2-05, P2-31 | `core.zone` with `created_by` and `updated_by`: zones drawn by an admin | **Changes.** Zones are synced from the model, keyed by `source_system` and `external_id`. The two person columns go. |
| P2-05 | `integration.link_todo` types `camera`, `material_status`, `bim_source_project`: to-do items for an admin to link by hand | **Go.** A thing that cannot be linked by a key is listed on the integration health screen. |
| P2-06 | `BlobStore` and upload tickets for model files and sheets | **The upload use goes.** The ticket helper is kept for CCTV (after the demo). |
| P2-07 | Admin API: models, versions from a manifest, block upload, submit, retire | **Goes.** Replaced by the automatic model sync (P2-50). |
| P2-08 | `bim-check` of uploaded GLB files and scene layers | **The GLB part goes.** The check of an Autodesk viewable is part of P2-50. |
| P2-09 | Admin publish and retire of a version | **Goes.** The worker makes a version current. The viewer read routes stay. |
| P2-30 | An admin links a Forma project, tracks a file, gives a sheet to a level | **Goes.** The worker does all three by keys (decisions 6 and 7). |
| P2-28 | `bim.floor_plan`: a link from a level to a sheet or a view, made by an admin | **Changes.** The worker writes the link. |
| P2-31 | Admin routes to draw, change and retire a zone | **Go.** Replaced by the zone sync (P2-51). The read route stays. |
| P2-48 (first version) | An admin draws a building outline and types a base, a height, a floor height and an elevation | **Goes.** The worker fills the shape from the model. |
| P2-10 | `materials.material_package`: the rows of the long-lead list | **Stays**, as a read copy written by the connector. |
| P2-10 | `materials.package_history`: a change history that Nexus worked out from one import to the next | **Goes,** unless the source system gives a history itself. Nexus does not make its own record of changes. Marked for the follow-up migration. |
| P2-10 | `materials.import`: one row per upload by a person | **Becomes a sync-run log,** like the phase 1 sync runs (`integration.sync_run`): when the connector read, how many rows, the outcome. No person, no file. |
| P2-10 | `materials.status_label`: an admin picks a tone for a status word | **Goes.** Fixed neutral default. |
| P2-11, P2-12 | The column map an admin could edit | **Becomes connector configuration,** set at deployment. Not an admin screen. |
| P2-12 | The upload with dry run, the retire guard, the template download | **Paused.** Not built until, and unless, a person is again the source. |
| P2-12 | The material timeline (`GET …/materials/{materialId}` history) | **Shown only if the source gives a history.** |
| P2-14, P2-15 | `trips.daily_count`, `manpower.daily_count`, `integration.daily_fact_day` | **Stay.** Read copies of what the vendors report, and the bookkeeping of which days were read. |
| P2-14, P2-15 | Manpower "counted by Nexus from source records" (`valueOrigin: counted`, ADR 0020) | **Open (Q494).** A count that Nexus works out is close to a record of its own. Suggested: show only a total the source itself reports. After the demo either way. |
| P2-18, P2-22 | Admin camera set-up: an admin places a camera on the map and sets its level and zone | **The placing goes.** A camera's place comes from the source or is not shown. The per-camera `enabled` switch is an app setting and stays. |
| P2-22, P2-23 | `media.stream_session`: who opened which stream, kept 90 days | **Stays.** It is audit and session bookkeeping, not project data. |
| P2-25 | "An admin draws zones before the rehearsal", "load a model with the CLI", "import the materials list" | **Go.** The demo content arrives by sync, or it is not shown. |
| P2-33 | The demo CLI that creates versions and imports sheets | **Goes.** |
| P2-43 | An asset-to-element list from the BIM team, loaded by hand | **Waits** for a source that gives it. |
| Audit | Actions of admin changes (`bim.version_published`, `spatial.zone_*`, `materials.imported`, `bim.plan_assigned` and the like) | **Go with their routes.** What the worker did is in the sync-run log. The audit of sign-ins and settings stays. |

Phase 1 is not changed by this ADR. It has three places where a person enters data: an admin creates a project and assigns equipment to it (because DATOMS sends no sites), and a user reports a data issue. Whether they stay is Q495.

## What the database work must change

**Recommendation: tighten before P2-05 merges, and write P2-10 the new way from the start.** P2-05 is still on its own branch. A grant that ships and is then taken back costs a second migration and a second review, and until then the API holds write rights that no route uses. P2-10 is not written yet.

| Where | Change |
|---|---|
| `bim.model`, `bim.model_version` (0029) | The **worker** role gets INSERT and UPDATE (today it has no INSERT on `bim.model_version`). The **API** role keeps SELECT only: its publish and admin grants go. The state check keeps only the states the worker uses. `created_by` and `published_by` are not created. |
| `bim.file`, `bim.element_link` (0029) | **Not created.** `bim.element_link` is created by P2-43, if a source gives the links. |
| `core.building` (0028) | The worker gets UPDATE on the shape columns; the API gets none. `shape_updated_by` goes. Add `footprint_missing_reason` (text, null: `no_georeference`, `outline_not_readable`, `geometry_invalid`, `too_far_from_project`) and `shape_source_version_id` (which model version the shape was read from). The CHECK of `footprint_source` allows only `model` (`drawn` is dropped). Add `footprint_kind` (`outline` or `bounding_box`; null exactly when `footprint` is null). `height_m` is the building's physical height, a size (its top less the ground level), not an elevation. |
| `core.level` (0028) | The worker writes `elevation_m`, `elevation_source = 'model'` and `height_m`. The API writes none of them. `elevation_source` is `model` or `legacy` (not `admin`): rows that had an elevation before the migration are backfilled to `legacy`, and the worker replaces them with the model's values. The both-ways null rule stays. |
| `core.project_module` (0026, merged) | The API's INSERT and UPDATE are revoked: it keeps SELECT. They existed so the API could feed `materials` (an applied import) and `site_layout` (a published version), and both are gone. The trigger and function `core.project_module_api_guard()`, the types `ProjectModuleApiInsert` and `ProjectModuleApiUpdate`, and the API case of the mirror test go with them. The worker stays the only writer. Always a follow-up migration (P2-52), because 0026 has merged. This replaces the answer to Q376. |
| `core.zone` (0028) | The worker gets INSERT and UPDATE; the API gets SELECT only. Rows carry `source_system` and `external_id`. `created_by` and `updated_by` are not added. |
| `integration.link_todo` (0028) | The new entity types `camera`, `material_status` and `bim_source_project` are not added. |
| `bim.floor_plan`, the catalogue (0030, P2-28) | The worker writes the plan link. The API reads. |
| `materials` (0029, P2-10, when it is built) | The connector (worker) writes `material_package`. The API has SELECT only: the import grants go. `package_history` and `status_label` are not created. `import` is not created: the connector logs to `integration.sync_run`. |
| Settings | None new in the database. The distance limit of the shape check is worker configuration (`SPATIAL_MAX_SHAPE_DISTANCE_M`, default 5000). **Amended (orchestrator, 2026-12-28): two settings are seeded after all,** by the P2-37 migration `0031_bim_delivery`, both deploy-only: `bim.delivery_allowed` = `["aps_viewable"]` and `bim.autodesk_token_timeout_ms` = 5000 (1,000 to 10,000). No admin can change either, so the rule of this ADR holds: nobody chooses a delivery kind. **Amended (orchestrator, 2026-12-28, Q520): seven more deploy-only settings** are seeded by the P2-28 migration `0032_bim_source`, for the worker job `bim-source-sync`: `bim.source_poll_minutes` (15), `bim.source_walk_hour_local` (3), `bim.source_linked_walk_hours` (2), `bim.source_file_types` (`rvt`, `ifc`, `nwd`, `dwg`, `pdf`), `bim.source_max_depth` (12), `bim.source_budget_share` (0.5) and `job.bim-source-sync.max_run_seconds` (3000). The API role can write none of them and no admin screen shows them: they tune how the worker reads the source, and enter no project data. |

If P2-05 has merged by the time this is read, the same list is one follow-up migration (P2-52 in `docs/sprints/P2.md`), with the next free number.

## Options considered

| Option | For | Against | Result |
|---|---|---|---|
| Keep the admin paths, add automation beside them | Nothing is lost if a sync fails | Two ways to make every record; staff work stays; Nexus stays a place where records are made | Rejected by Ahmed |
| **Automation only; show nothing where a source gives nothing** | No staff work. One source of truth per kind of data. Less to build and to secure: no upload, no write route, no admin screens | A project whose source lacks a key or a value shows less, and the fix is in the source, not in Nexus | **Chosen** |
| Automation, with a hidden manual override for the demo | The demo is safer | It is the admin path again, untested and unreviewed | Rejected: no demo-only code paths |

## Consequences

- **Less to build before the demo.** The upload, publish, CLI, GLB and materials upload tasks leave the lanes. The model sync, the zone sync and the shape fill come in. The lanes end with slack (`docs/sprints/P2.md` section 4).
- **Less to secure.** Phase 2 has no write route for project data, no uploaded file to check and no stored model bytes. The security review of the first write feature (ADR 0021) is not needed now.
- **The demo shows only what the sources give.** There is no hand-made fallback. If Forma access (Q357) or the answers to Q490 and Q491 are late, the demo has no Innovo model, no floor plans, no shapes and no zones. Materials are not in the demo.
- **More rests on unproven reads.** The outline, the georeference, the room boundaries and the tie from a 2D view to a level are not proven. The spike (P2-41a) grows to cover them, and each has a "not shown" outcome that is already in the contract.
- **A wrong value is fixed in the source.** A model with a default location, a room with no boundary or a project with no code in Forma is fixed by the BIM team in Forma, not by an admin in Nexus. The integration health screen says what could not be linked or read.
- **Autodesk cost may rise a little.** If the outline can only be read by a Model Derivative export, that is a job per model version, and it needs a wider scope than `data:read` (Q493). The first method to try starts no job.
- **To reverse:** the tables and the reader for materials are kept, and the registry tables stay. An admin path can be added later as its own decision; nothing here blocks it.
