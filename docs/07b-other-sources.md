# 07b · Other data sources: the connector interfaces

**What this is.** Phase 2 reads sources other than DATOMS: trip counts, manpower counts, a camera list, and the BIM team's model files. This document holds what is the same for all of them: the interfaces, the rules that keep one source from holding up another, the request budget, the test-only kit, and how to add a connector. DATOMS itself stays in `07-datoms-integration.md` and is not changed by anything here.

**Decisions behind it:** ADR 0020 (interfaces, counts only, no sample data, job isolation), ADR 0018 (model source, read-only), ADR 0019 (cameras, no video through a connector), ADR 0012 (source sites are linked to projects by data). Design: `proposals/phase2/05-architecture.md` sections 5.2 and 11.1.

**Where the code lives.**

| What                                                        | Where                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| The interfaces and their types                              | `packages/connectors/core/src/` (`daily-fact-connector.ts`, `camera-connector.ts`, `model-source-connector.ts`, `connector-health.ts`) |
| The request budget                                          | `packages/connectors/core/src/request-budget.ts`                                                      |
| The test-only kit                                           | `packages/connectors/core/testing/` (imported as `@nexus/connectors-core/testing`, from tests only)   |
| Job isolation                                               | `apps/worker/src/common/job-runner.ts`                                                                |
| One package per source (built later, each in its own task)  | `packages/connectors/<source>/`                                                                       |
| One section per source (endpoints, limits, access)          | Added to this document by the task that builds the connector                                          |

**Status (P2-28).** The worker job `bim-source-sync` and the source catalogue (migration `0032_bim_source`, `docs/06` §3 item 24) are built against `ModelSourceConnector` and tested on a synthetic Autodesk-shaped tree (`AutodeskShapedTree` in the test kit). A folder walk that the request budget or the run time cuts goes on at the next run from the folders already read, the connector waits up to a minute for budget room, and a project that feeds a Nexus project is walked every `bim.source_linked_walk_hours` (Q524). **Only a project that feeds a Nexus project is walked (P2-INTEG-W, Q701):** the link needs only the project list (the project code, Q490), so the `link` step runs before the walks and a project it links is walked in the same run; the others are listed and never walked. **The walks get half of each run (`WALK_RUN_SHARE`, Q700):** no walk read starts after it; a walk stopped there goes on at the next run, as a cut walk does, and `markTracked`, the version lists and the steps run in the time left. At 500 linked projects the folder budget, not `bim.source_linked_walk_hours`, sets how often a project is walked (Q702). **Wired (Q706):** with the five `AUTODESK_*` variables the worker builds the Autodesk connector and the job runs with the production list of steps (`createBimSourceSyncSteps`, `bim-source-sync-steps.factory.ts`); without them it is not registered, and some but not all refuses the start-up.

**One run, in order (`bim-source-steps.ts`):** the project list (daily) → `link` (`model-link-track`: link by code and mark what is known, before the walks) → the folder walks (linked projects only, within the walks' half of the run) → `markTracked` (`model-track`: the files the walks found) → the version lists (every run) → `afterVersions`: `levels-plans`, `model-sync`, then `shape-fill` (P2-48b) when a shape reader exists (none yet, Q681), and `zones` LAST when a room reader exists (Q506). A step that ends `cut` adds a `step_cut` warning, so the run is `partial` (Q705). A linked project whose last walk finished longer ago than twice `bim.source_linked_walk_hours` (at least 24 hours; P2-50c F1) adds `walks_behind` (the age of the oldest such walk, and how many), so the run is `partial` too (Q702). **Kill switch (Q717):** with `core.source_system.enabled` false for `autodesk_forma` (enabled by migration `0038`), every run is skipped before any call, with one info log line and no `sync_run` row. **Accepted (re-check nit 8):** `link` marks the files known from an EARLIER walk before this run's walk, so a file deleted at the source since then can fail its version list for one run (a `versions_failed` count) until the walk retires it.

**Status (P2-50).** The automatic model sync is built as two more steps of `bim-source-sync` (`apps/worker/src/jobs/bim-model-sync/`: `model-link-track` as the `link` step before the walks and `model-track` as the `markTracked` step after them (Q701), `model-sync` after the levels and plans step; migration `0035_bim_model_sync`, `docs/06` §3 item 27). It reads only the catalogue and makes no request to the source: the viewer reference of a version comes from `ModelViewableRefSource.viewableRef` (core; pure). `SourceModelProject.jobNumber` is the link key (Q490); the Autodesk connector does not fill it yet (Q600). A missing or invalid job number in one project list is unknown, not "none": the stored key and the link stay until `catalogue.retire_after_misses` complete lists in a row say otherwise (Q602). **`notShown[]` (Q703):** the lines of linked projects come first; a source project whose code names two projects is one line each; ALL the source projects whose code matches no Nexus project are ONE counted line (`no_project_code_match` with `count`, no name), last and always kept when the list is cut to 200. Wired with the job (Q706).

**Status (P2-39).** The levels and 2D plans step is built (`levels-plans-step.ts`, an `afterVersions` step of `bim-source-sync`; migration `0033_bim_source_detail`, `docs/06` §3 item 25). It reads through `ModelVersionDetailReader.readVersionDetail` (core; implemented by `autodesk-forma` from the manifest and the level data, and by the synthetic connector): one read per tracked file version that is not done, inside the request budget, with the job's own call timeout and budget wait (`context.callOptions`); a version whose read did not end complete is tried again a day later; a version that is done costs nothing, and no request depends on users. A plan is tied to a level only by a viewport that names the level's guid, never by a name. The Autodesk shapes behind it are unverified (Q595 lists what P2-41a must check). Wired with the job (Q706).

**Status (P2-04, P2-29).** The interfaces, the budget, the kit and the job runner are built and tested. One connector of the new interfaces is built: `autodesk-forma` (P2-29, section 8), against synthetic fixtures; it has not run against real Autodesk yet. One job uses the new interfaces: `bim-source-sync` (P2-28, model source). The jobs of P2-14 (daily facts) and P2-18 (camera list) are not built yet, nor their connectors P2-17, P2-19 and P2-20. Until a real connector runs, a module has no tab (ADR 0020 decision 15).

## 1. The four interfaces

`SourceConnector` (assets and packets, DATOMS) is unchanged. Three interfaces stand beside it. Each is small: a source implements the one that fits it, and nothing else.

| Interface              | For                                                   | Methods                                                                          | Job (task)                 |
| ---------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------- |
| `SourceConnector`      | Assets, latest packets, sites, events (DATOMS)        | `listAssets`, `readLatest`, `listSites?`, `readEvents?`                          | built (phase 1)            |
| `DailyFactConnector`   | Counts per day with dimensions: trips, manpower       | `sourceSystem`, `moduleKey`, `listSites?`, `readDailyFacts(window)`, `health()`  | `daily-facts-sync` (P2-14) |
| `CameraConnector`      | The camera list                                       | `sourceSystem`, `listCameras()`, `health()`, `readEvents?()`                     | `camera-catalogue` (P2-18) |
| `ModelSourceConnector` | Projects, folders, files, versions and file bytes     | `sourceSystem`, `listProjects()`, `walkFolders()`, `listVersions()`, `downloadVersion()`, `health()` | `bim-source-sync` (P2-28) |

Rules for all of them (the same as for `SourceConnector`):

- **Identity** is `sourceSystem` + `externalId`.
- **A field the source does not give is absent.** Never a default, never 0, never a guess.
- **Labels pass through unchanged.** A company, a gate, a camera state: the source's own words.
- **Every call takes a `signal`.** The connector passes it to every request it makes.
- **Errors pass through and are recognised by `name`.** The worker never imports a connector package by name in a job.
- **`health()`** answers `{ ok, checkedAt, code? }`. `code` is a short fixed word owned by the connector (`auth`, `timeout`). It is never a vendor message, a URL or a host name.
- **Read-only.** No interface has a method that writes to a source.

### 1.1 `DailyFactConnector`: counts only

```ts
interface DailyFactConnector {
  readonly sourceSystem: string;
  readonly moduleKey: 'trips' | 'manpower';
  listSites?(options?): Promise<SourceSiteCatalogue>;
  readDailyFacts(window: { fromDay; toDay; siteExternalId? }, options?): AsyncIterable<SourceDailyFactPage>;
  health(options?): Promise<ConnectorHealth>;
}
```

A page:

| Field           | Meaning                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `timeZone`      | The IANA zone the `day` values are in, stated honestly. It must be `Asia/Dubai` (see below).                     |
| `facts`         | The counts (below).                                                                                              |
| `completedDays` | The site and day pairs whose read became complete with this page. May carry the source's own `final` flag and update time. |
| `invalidRows`   | Source rows dropped as unusable (count only).                                                                    |
| `attempts`      | HTTP requests the page took, retries included.                                                                   |

A fact (`SourceDailyFact`):

| Field             | Meaning                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `siteExternalId`  | The source's own site id. Linked to a project through `core.project_source`; an unknown site becomes a linking to-do item.      |
| `day`             | `YYYY-MM-DD` in the page's time zone.                                                                                           |
| `metric`          | The figure as the source names it (`trips`, `headcount`).                                                                       |
| `grain`           | Manpower: `total`, `company`, `trade` or `company_trade`. Trips: `total` when `dims` is empty, otherwise the keys of `dims` as written here (**camelCase**: `vehicleClass`, `direction`, `gate`), in that order, joined with `_`: `vehicleClass_direction_gate`, `direction_gate`, `gate`. The grain always matches `dims`; the contract test checks it. |
| `dims`            | The dimension values. Keys come from the module's allow-list only (below).                                                      |
| `value`           | A whole number, 0 or more.                                                                                                      |
| `manHours`        | Only when the source's own report gives it. Nexus never works it out.                                                           |
| `valueOrigin`     | `source` (the source reported the figure) or `counted` (the connector counted rows the source reported).                        |
| `sourceUpdatedAt` | The source's own update time, when it has one. Only with it does the module count toward a project's blink.                     |

**Complete reads only.** A site and day is complete only when a page lists it in `completedDays`. Then, and only then, the job replaces the stored day. A pair with a marker and no facts is an empty day the source reported (stored as 0). A pair with no marker was not read and changes nothing. An error thrown later does not take back a marker already given.

**Days are Dubai days (Q395, answered 2026-12-23).** `fromDay` and `toDay` of the window are Dubai calendar days (CLAUDE.md hard rule 9), whatever zone the source works in: the connector asks the source for the matching span. A page whose `timeZone` is not `Asia/Dubai` is refused with the code `time_zone_mismatch`: nothing of it is stored, and the run is `partial` with that reason. A day of another zone cannot be re-labelled as a Dubai day, and Nexus does not split or re-add a source's daily count. The contract test fails a connector that returns such a page.

**When a day is final** (Q380, answered by the orchestrator, 2026-12-23; ADR 0020 decision 13 as amended). At the close time (`trips.close_time_local` = 00:30, `manpower.close_time_local` = 02:00, Dubai) the worker writes yesterday's facts as **provisional**. A day becomes **final** when the source marks it final, or after the settle window: the per-source setting `<module>.settle_days`, default 2. A late change inside the window updates the provisional day. After final, a change is logged as a data issue and is never applied silently. Provisional is `is_final = false` and ledger state `open`; it is shown as provisional, never guessed. The job (P2-14) applies this; the connector only passes the source's marker on (`final` on the completion marker). A change the source reports for a day that is already final is written by the worker to the existing phase 1 data-issue table (`events.data_issue`, the one behind `DataIssueApiInsert`) with a new issue kind for "changed after final"; the stored day is not changed. P2-14 adds the kind in its migration (Q380, orchestrator 2026-12-23).

**The day total is its own row.** For manpower the connector returns the day's distinct headcount as a row with grain `total`, counted or reported on the source side. Nobody adds companies or trades together: a person in two trades would be counted twice. When the source gives no total, there is no total row and the day's headcount is unknown.

**No person and no vehicle leaves the connector** (ADR 0020 decision 10). It is enforced in four places:

1. **The types.** `SourceDailyFact`, `SourceDailyFactDay` and `SourceDailyFactPage` have a fixed, short list of fields. None can hold an id, a name, a punch, a photo, a template, a plate or a driver. `dims` is a closed type whose only keys are the allow-lists of `@nexus/shared` (`vehicleClass`, `direction`, `gate`, `company`, `trade`); it has no index signature.
2. **The type-level guard test** `packages/connectors/core/test/daily-fact-page.guard.test.ts`. It pins the exact keys of each type, proves no index signature exists, proves no key is named like a person field, and holds ten lines that must not compile (a fact with `employeeId`, `dims` with `plate`, a page with `punches`). `pnpm typecheck` fails when any of them starts to compile. **To add a field you must change that file**, so the reviewer sees it.
3. **The contract test of the kit** (section 6). A type cannot stop a connector written in a hurry from returning an object with an extra key. The contract test checks every object a connector returns at run time: only the known keys, every `dims` key inside the module's allow-list, no key at any depth named like a person or vehicle field.
4. **The job** (P2-14) drops and counts any `dims` key outside the allow-list before it writes, and a database guard test (P2-13) checks the table columns.

What the types cannot stop: a connector that puts a person's name into a text value, for example into `dims.company`. That is a matter for the review of each connector, which reads its mapping against the vendor's field list.

### 1.2 `CameraConnector`: the list only

`listCameras()` returns one whole walk: `{ cameras, total?, complete, invalidRows, capped, incompleteReason?, attempts }`. `attempts` is the HTTP requests the walk took, retries included, for a per-run call budget. `complete` follows the rule of the site list: the whole list was read, no row was invalid, nothing was capped, and the cameras seen equal the total. A camera is counted as missed, and later retired, only after a complete walk.

A camera carries `externalId`, `name`, `siteExternalId?`, `sourceState?` (as reported), `canPlayback?` and `streamRef?`.

**`streamRef` is `{ recorderRef, channel }` and nothing else.** It names a recorder and a channel. It never holds an address, a user name or a password: the media gateway resolves the reference from its own secrets (ADR 0019). The contract test refuses a value that looks like a URL, an address or a credential.

`readEvents?()` has the contract of `SourceConnector.readEvents` (ADR 0015). No job reads it in phase 2.

### 1.3 `ModelSourceConnector`: read-only

| Method                                     | Returns                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `listProjects()`                           | Pages of projects over all hubs. The last page has `last: true` and says whether the list was `complete`.  |
| `walkFolders(project, from?, options?)`    | Pages of folders and files, a parent always before its children. Without `from`: the whole project, and the top folders are items too (no parent). With `from` (`{ folderExternalId, path }`): what is below that folder; the folder itself is not returned again. `options`: `maxDepth`, `fileTypes`. Every page has `completedFolders`; the last page says whether the walk was `complete`. |
| `listVersions(item)`                       | `{ versions, skippedInvalid }`: the versions of one file, and how many rows of the answer were dropped as unusable. When it is not 0 the list may miss a version, and the job does not move "the newest version" on from it. |
| `downloadVersion(version, { maxBytes })`   | The stored bytes as a stream. `maxBytes` is required; a larger file is refused.                            |
| `health()`                                 | As above.                                                                                                  |

- **It has no method that writes and none that starts a conversion.** The contract test checks the method names of every connector. `hasDerivative` on a version is read from what the source already lists; a converted copy is never ordered.
- **No person is carried.** A version has `externalId`, `versionNo`, `sourceCreatedAt?`, `sizeBytes?`, `authoringVersion?`, `hasDerivative?`. Who saved it is dropped inside the connector. The guard test pins these keys too.
- **Items are retired only after a complete walk.** The job never inserts a model version (ADR 0018).
- `listVersions` and `downloadVersion` take the project with the item (`{ externalId, project }`): the source needs the project id and the hub's region for both calls.
- **`path` is always absolute from the project's root**, the item's own name included, parts joined with `/` (`Project Files/Models/Tower.rvt`). It is the same in a walk of the whole project and in a walk from one folder: that is why `from` carries the start folder's own `path`.
- **`completedFolders` says which folders were read to the end**, page by page, like `completedDays` of a daily fact page. It lists a folder when the items directly in it (not what lies below them) have all been yielded, **among the file types the walk asked for** (`fileTypes`): all its folders and all its files of those types. It says nothing about files of other types. A walk that is cut by `maxDepth`, by the run's time limit or by an error is not `complete`, but the folders it lists are finished: what is missing from one of them may be counted as missed, among those file types only (every file, when the walk named none). A folder that is not listed changes nothing. A walk that ends with an error hands over its held-back page first, so nothing finished is lost.
- **`maxDepth` counts levels below the start.** The items directly below the start are level 1 (in a walk of the whole project: the top folders). A folder on level `maxDepth` is listed and not opened. It is a **whole number, 1 or more**; absent means no limit. Any other value (0, a negative number, a fraction) is refused with a `RangeError` before the source is called, and the contract test checks it.

### 1.4 `ModelZoneReader`: the rooms of one model version (P2-51)

A model source that can list rooms and areas implements `readZones(version)` next to `ModelSourceConnector` (`packages/connectors/core/src/model-zone-reader.ts`). Read-only, and no person is carried.

- **The answer** is `{ found: true, zones, invalidRows }` or `{ found: false, reason }`. A model with no rooms is `found: true` with an empty list. `found: false` means the source has no room list for this version; nothing is changed then.
- **A zone** has `externalId` (the room's own id inside the model, stable over versions and renames), `name`, and when the model gives them `number`, `kind`, `levelGuid` (the level's id inside the model) and `boundary` (GeoJSON in WGS 84). Nothing is worked out.
- **No source implements it today.** The Autodesk connector's `readRooms` makes no request, because the data it may read has no room field (Q506). The spike P2-41a decides whether rooms and their outlines can be read.

**The zone sync (`apps/worker/src/jobs/bim-zone-sync/`)** is a step of `bim-source-sync`: the LAST `afterVersions` step, after P2-39's `levels-plans` and P2-50's `model-sync`, because it reads the models, buildings and levels they write in the same run. `withZoneStep(afterVersions, zones)` builds that list (`ZONE_STEP_RUNS_AFTER` names the two steps; a test holds the order); `createBimSourceSyncSteps(connector, { zoneReader })` adds it only with a reader, and none exists yet (Q506). **What it could not show goes to integration health (Q704):** `notShown[]` lines of kind `zone`, one per Nexus project and reason with a `count` and no name: `unknown_level` (rooms on no level, or a level the building does not have), `geometry_invalid` (an outline the shape check refused), `too_far_from_project`, `no_project_point`. They are the counts of the read that stored each model's current zones (the cursor's `done.n`), so every run gives the whole current list, also when it reads nothing. The other reasons (a failed read, no room list, too many rooms) stay in the log lines. One run:

1. **The retire net (Q538).** It retires every live zone of a model whose level, building, model (`bim.model.retired_at`) or project is retired, in one transaction and with no outside call: for each reason, a probe (EXISTS, by index) for the retired parents that still have a live zone, then, only for those, an update of their zones (`RETIRE_NET`). The model sync retires a model with its building and levels and never touches zones, so this is where their zones are retired.
2. **What to read.** For every live model of the source with a current (`ready`) version and a live building, it works out the inputs of a read besides the version: the live level map of the model's building (`model_level_guid` to `core.level.id`, sorted), the building id, the project's point and the distance limit (`zoneInputHash`). The live levels of all the buildings are read in one statement. A model whose version AND input hash match the cursor's `done` mark is not read. A model with no live building yet is skipped and counted.
3. It reads the rooms once, inside `run.call` with the job's `callOptions`, so the connector's request budget and the run's time apply, and writes that model's zones in one transaction. Then it stores `{ v: version, h: hash }` in `integration.cursor` (job `bim-zone-sync`, member `done`). So a version is read once per set of inputs, whatever the number of users or runs: levels that arrive later, a level retired or revived, or a project point that moves make one more read of the same version, and nothing else does.

The rules of a write:

| Case | What happens |
| --- | --- |
| The key | `source_system = 'bim'`, `external_id = '<file external id>:<room id>'`, like a level of the model. |
| Name, kind | As the model gives them. The room number is kept in `bim_ref.number` (`core.zone` has no number column, Q641). |
| Name, kind, number, level reference | An optional field that is absent, null or `''` is "the model gives none". |
| The level | Found by `core.level.model_level_guid` among the live levels of the model's building. A room on a level Nexus does not know, or with no level reference, makes no zone; one log line counts them. |
| A room that is gone | `retired_at` is set. The row is never deleted. Only after a list that is whole: when the source or the plan dropped a row, nothing is retired. |
| A room that is back | The same row, `retired_at = NULL`. |
| A row that did not change | Not written. |
| The outline | Stored only when `cleanZoneBoundary` (`@nexus/shared`) accepts it: a `Polygon` or `MultiPolygon` with only `type` and `coordinates`, closed rings, the ring direction of RFC 7946, 7 decimals, no ring that crosses itself or has no area, no hole outside its outer ring, no holes that overlap or lie one inside another (`holes_overlap`), no overlapping polygons (any ring of one, hole or outer, against every ring of the other), at most 2,000 points and 64 KB. Four things are put right, because they change nothing of the shape: the ring direction, a height (dropped), the cut to 7 decimals, and a position that repeats the one before it after that cut (dropped). Everything else is refused, never repaired. The database checks the shape and the size again (`zone_boundary_chk`). |
| Too far | An outline with any part (the middle of the corners of each polygon's outer ring) more than 5,000 m from the project's point is not stored at all. One log line a run counts them (`boundary_too_far_from_project`, Q643). |
| No project point | No outline is stored: a model at a default location must never draw rooms elsewhere on the map. The zone is kept with `boundary` null. One log line a run counts them (`boundary_no_project_point`, Q643). |
| No outline | The zone is still made, with `boundary` null, and is listed on its floor. |
| A read that stores nothing | A read that fails (`read_failed`), says there is no room list (`found: false`), has more than 20,000 rooms (`too_many_rooms`) or more than 2,000,000 outline positions in all (`too_many_points`, `ZONE_POINTS_PER_MODEL_MAX`), or whose write fails (`write_failed`, Q644): that model stays as it is, and the version is not read again for 24 hours (`ZONE_RETRY_MS`, the cursor's member `tried`: the version and when, as P2-39's `detail_tried_at`). A new version is read at once. The other models go on. |
| The budget or the time | A budget refusal or the end of the run's time cuts the step, with no back-off: the rest is read at the next run. A cancelled run stops at once and saves nothing. One read may take the reader's own `readTimeoutMs` (60 s when it has none, to review with the first real reader: Q644), plus the wait for the budget. |
| The event loop | The plan gives the event loop a turn every 200 rooms, so a tower does not hold the worker's other jobs. |
| At scale | The read of a model's zones and the retire net's probes go by indexes (`zone_bim_model_idx` of migration 0034, `zone_live_level_idx`, `zone_live_project_level_idx`), never a scan of `core.zone`; a test holds it on 100,000 zones. The keys of a read that are not among the model's own zones (new rooms) are asked 100 at a time (`ZONE_KEY_LOOKUP_CHUNK`), since one list of a thousand makes the planner read the whole table. These reads and the write are not one snapshot (READ COMMITTED, statement by statement); that is safe because only the leader worker writes the zones of the model, one step and one model after another. |

The log lines (`nexus.bim_zone.not_shown`, `nexus.bim_zone.read_failed`, `nexus.bim_zone.write_failed`, `nexus.bim_zone.cursor_save_failed`) carry the model id, a fixed reason or an error's name, and a count. Never a name, and never a message of the source or of the database.

**Retiring a level (Q538).** The zones step retires the zones of retired levels, buildings, models and projects from the state at every run (step 1). A writer that wants them retired in its own transaction may call `retireZonesOfLevels(trx, levelIds, at)`; nothing requires it.

### 1.5 `ModelShapeReader`: the shape of one model version (P2-48b)

A model source that can place a building implements `readShape(version)` next to `ModelSourceConnector` (`packages/connectors/core/src/model-shape-reader.ts`). Read-only.

- **The answer** is `{ found: true, outline, outlineMissing?, box? }` or `{ found: false, reason }`. `outline` is `{ kind: 'outline' | 'bounding_box', geometry }` with the geometry as GeoJSON (Polygon or MultiPolygon) in **WGS 84**; null with `outlineMissing` `no_georeference` (the model has no placement on the earth) or `outline_not_readable`. `box` is the model's bounding box heights in **metres** (`bottomM`, `topM`) and `sharesLevelZero`, true only when it is proven that the box and the level elevations count from one zero. `found: false` means the source cannot answer for this version yet (no manifest, not converted); nothing is changed then.
- **The source's knowledge stays in the reader (Q679):** it turns model coordinates and the georeference into WGS 84 and its unit into metres. The worker never converts and never places a model by the project's pin.
- **The Autodesk reader, built and OFF (P2-48c, Q760 to Q766).** `createAutodeskShapeReader(connector, { readTimeoutMs? })` in `packages/connectors/autodesk-forma/src/shape-reader.ts`. One read per version: `readManifest` (one GET), then `readOutline` with that manifest (for an SVF conversion, the signed address of the `.svf` pack and the pack: two more GETs). It does not read the level data (`readGeoreference` is not called, Q760). Every request goes through the connector's budgeted path, `attempts` counts them all, and a budget refusal or a failed request goes to the caller (the shape fill cuts or backs off). The connector's answers, checked against `AutodeskNothingReason` (`AUTODESK_OUTLINE_ANSWERS`, a compile error if a code is added without a meaning):

  | Connector answer | Reader answer |
  | --- | --- |
  | `no_manifest`, `not_converted` | `found: false` with that reason (asked again after the back-off) |
  | `no_3d_viewable`, `svf2_not_downloadable`, `no_graphics_pack`, `no_bounding_box` (and `no_level_data`, `not_exposed`, which `readOutline` never gives) | `outline_not_readable` |
  | `no_georeference` (never given by `readOutline`: Q681's mapping assumed it was; it comes from the placement below) | `no_georeference` |
  | A box, placed | `bounding_box` outline in WGS 84 and the box heights |
  | A box the placement refuses | `no_georeference` or `outline_not_readable`, with the heights when the unit is known |
  | A read cut by a byte cap (the manifest over `MAX_JSON_BYTES`, 16 MB; the pack over `maxSvfBytes`, 16 MB, through `readCapped`; `metadata.json` over 4 MB is `no_bounding_box`) | `outline_not_readable`, with the requests made (Q763) |

  **The transform** is one pure function, `placeAutodeskBox` in `src/shape-transform.ts`, and that file's header is **the one list of what the spike must confirm** (S1 to S10; Q761). It stands on public documentation only: the public reference of the viewer's `Autodesk.Geolocation` extension (`lmvToLonLat` gives "x: Longitude, y: Latitude" in WGS 84) and Revit's help. How the fields combine is not documented, so S1 to S3 are **assumptions**: `positionLL84` is longitude, latitude; `refPointTransform`, when given, alone places the box (only a turn is used, and one that is there and unreadable places nothing); otherwise `refPointLMV` and `angleToTrueNorth` in degrees, a positive angle turning the model clockwise; the unit from `distance unit`; the corners on a local equirectangular plane at `positionLL84` (about 1 cm off at 500 m, 4 cm at 1 km, 1 m at 5 km). **S10 is how the spike confirms S1 to S3, in two checks:** (a) on a real georeferenced model, pass each box corner less the viewer's global offset to the public `lmvToLonLat` and compare with `placeAutodeskBox` (within a metre); (b) at least one corner of a real Innovo building against an independent truth, the site's surveyed coordinates or the building on the ArcGIS satellite basemap (within a few metres). Otherwise the reader stays off. A model that does not state its place (no `positionLL84`, no reference point or angle, the position 0, 0) gives `no_georeference`, never a place (Q762); a unit not known, or an up axis that is not Z (or is there and unreadable), gives no box. `sharesLevelZero` is always false, so a height from the box less a level stays null. **A default location near the project is not caught yet:** the distance check stops one far from the project, a project with no point or boundary stores no outline (`no_project_point`, Q767), and the spike adds Revit's city-list and `<Default>` coordinates to `UNSET_POSITIONS_LL84` (S6).
  **Wiring:** `jobs.module.ts` (`workerBimSourceSyncSteps`) gives it to `createBimSourceSyncSteps(…, { shapeReader })` only when the Autodesk source is configured AND `AUTODESK_SHAPE_READER_ENABLED=true` (default false, `docs/04-tech-stack.md`; Q764). The setting stays false until the no-point rule is in place (done, Q767) and S1 to S10 are confirmed. The kit has the contract every reader keeps, `describeModelShapeReaderContract` and `shapeReadViolations` (`@nexus/connectors-core/testing`); the synthetic reader and the Autodesk reader both run it.

**The shape fill (`apps/worker/src/jobs/bim-shape-fill/`)** is a step of `bim-source-sync`, right after `model-sync`, beside the zones (`SHAPE_STEP_RUNS_AFTER`; `withShapeStep` places it in a list and a test holds the order). It is self-contained, `createShapeFillStep({ reader, maxDistanceM })`, for the steps' factory of `bim-source-sync`. In the production list only with the Autodesk reader switched on (`AUTODESK_SHAPE_READER_ENABLED=true`, Q764). One run:

1. **What to read.** Every live model of the source with a current (`ready`) version and a live building. A model whose current version is not the newest live source version read to the end waits (P2-50 has not written its levels; Q684; one log line counts them, `levels_pending`). The inputs besides the version are hashed (`shapeInputHash`): the building's live levels, the building, the project's point and boundary, `SPATIAL_MAX_SHAPE_DISTANCE_M`. A model whose version and hash match the cursor's `done` is not read; one whose version failed within 24 hours (`SHAPE_RETRY_MS`, `tried`) neither. So a version is read once per set of inputs, whatever the number of users or runs (hard rule 4).
2. **One read** inside `run.call` with the job's `callOptions` (the request budget and the run's time apply; the reader's `readTimeoutMs`, else 60 s, Q683).
3. **The plan** (`planShape`, pure): the outline through `cleanBuildingFootprint` of `@nexus/shared` (the checks of a zone outline, shared as `cleanPolygonGeometry`, with a longer outline simplified to at most 500 positions in all and 60 KB of text, each ring keeping its direction, never refused for its length; refused only over 2,000 positions as given, over 125 rings or when the simplification fails the checks again (`cannot_simplify`); the checks skip, by bounding boxes, pairs that cannot meet, and the worst input the limits allow takes under a second; Q680), its centroid measured from the project's boundary, else its point, else none: then no outline is stored, `no_project_point` (Q682, Q767), and the height (`buildingHeight`, whole centimetres: the last level's top less the lowest level at or above 0; with no such level, the box's height; the box's top less a level's elevation only when `sharesLevelZero`; a value not above 0 or above 1,000 m is null).
4. **The write**: the unit in one statement (`docs/06` §3 item 28), only while the version is still current and the model is live and linked to the building (a change during the read writes nothing). A read that ends with a reason while an outline of ANOTHER version is stored writes nothing and keeps that outline whole, unless that version is retired: after a rollback (Q612) the version shown again replaces it (Q685). The project's boundary is checked once per project and run.

| Case | What happens |
| --- | --- |
| An outline that passes | Stored with its kind, `footprint_source = 'model'`, the height, the version and the time. |
| No georeference, no outline readable | `footprint` null with the reason; never a pin. |
| An outline refused by a check | `geometry_invalid` (the check's own code in the log, `detail`). |
| Too far | `too_far_from_project` when the centroid is more than the limit from the project. |
| No point and no boundary | `no_project_point`: nothing shows the outline stands at the project, so it is not stored (Q767). |
| A failed read, `found: false` | Nothing written; read again after 24 hours; `notShown` says `outline_not_readable`, never the reason of an earlier version (Q686). |
| A failed write | Logged (`write_failed`) and backed off; no `notShown` line. |
| The budget or the time | Cuts the step, with no back-off. The cursor is saved even then. |

`notShown[]` gets one `building_shape` line per building whose current outline is not on the map (the full list at every run). The log lines (`nexus.bim_shape.not_shown`, `read_failed`, `write_failed`, `simplified`, `height_not_stored`, `cursor_save_failed`) carry the model id, a fixed reason or an error's name, and counts. Never a name and never a message of the source or of the database.

### 1.6 Models uploaded to Forge buckets (P2-OSS, ADR 0027)

A second model source next to Forma: models (Revit and IFC, review L7; which one Innovo keeps follows the P2-60 bake-off) that Innovo uploads to Autodesk Platform Services object storage ("Forge buckets"). Source system `autodesk_oss`, code in `packages/connectors/autodesk-forma/src/oss/` (`AutodeskOssConnector`). It is a `ModelSourceConnector` and the same three readers as Forma (`ModelVersionDetailReader`, `ModelViewableRefSource`, the shape reads), so the worker runs the same steps on it. What differs:

| | Forma (`autodesk_forma`) | Forge buckets (`autodesk_oss`) |
|---|---|---|
| Where the projects come from | the hubs the service account can see | `AUTODESK_OSS_BUCKETS` (bucket keys, names only) |
| Project | a Forma project, linked by its job number (Q600) | one per job number: the first part of the keys (`<bucket>/<job>`) |
| Folders, files | Forma's folders | the key's parts: `<job>/<building>/<file>.rvt` or `<job>/<file>.rvt`, `.ifc` alike (`src/oss/keys.ts`, Q842; `docs/runbooks/how-to-name-uploads.md`) |
| Model files | `.rvt` (`MODEL_FILE_TYPES`, Q491) | `.rvt` and `.ifc` (`OSS_MODEL_FILE_TYPES`), one per building |
| Version | Forma's version | the object's content: `<objectId>#<sha1>`, numbered by its last change (Q844) |
| Building name | the file name | the folder below the job, else the file name without its extension (`ossBuildingNameOf`) |
| Conversion | Forma converts; Nexus orders nothing | Nexus orders it: the `model-translate` step (below) |
| Token of the reads | the service account (`data:read`) | two-legged (`data:read`): the bucket pages are "App only" |
| Request budget | one budget for both sources in the worker (review M2) | the same budget object |
| Listing rhythm | the project list daily, walks every `bim.source_linked_walk_hours` | both at every run (`ModelSource.readEveryRun`, Q843) |

- **Pages read (2026-12-30):** `GET oss/v2/buckets/{bucketKey}/objects` (`limit` 1 to 100, `beginsWith`, `startAt`; only whether `next` exists is read, its address is never followed) and `GET .../objects/{objectKey}/details?with=lastModifiedDate` (sha1, size, last change). No OSS rate limit page could be read: Nexus's own caps, 60 list and 300 detail reads a minute (Q843).
- **What the listing cannot take** is remembered by the connector (`SourceModelListingReport.listingNotShown()`) and becomes `notShown[]` lines of the run: `object_key_no_job_number`, `object_key_not_in_layout`, `object_key_not_scopable` (a character outside `A-Z a-z 0-9 . _ -` and `/`, or more than 300 characters: the one-file viewer token cannot name it, Q847), `several_models_for_building` (kind `model_file`, no project) and `bucket_not_readable` (kind `source_hub`; a bucket that answers 403 or 404, and the list is then not complete, so nothing is retired).
- **THE ONE WRITE-LIKE CALL: the conversion order** (`ModelTranslator`, connectors-core `model-translation.ts`; `AutodeskOssTranslator`, `src/oss/translate-job.ts`). It is NOT a member of `ModelSourceConnector`, which stays read-only: the worker's `model-translate` step holds the translator. `POST modelderivative/v2/designdata/job`, body `{ input: { urn }, output: { formats: [{ type: 'svf2', views: ['2d', '3d'] }] } }`, the `region` header, and `x-ads-force: true` only to replace the copy of a changed or failed file. Scopes `data:read data:write` (the job page; not `data:create`), two-legged only. Sent once: a 5xx, a timeout or a network error is never retried at once. 200 is "accepted", 201 "exists".
- **The `model-translate` step** (`apps/worker/src/jobs/bim-source-sync/model-translate-step.ts`, before `levels-plans`): for the newest live version of each tracked file of a linked project, until it is ready: a new version of a changed object is ordered at once, replacing the old copy, and its manifest is read only after a forced order the source took (review H1); otherwise the manifest is read (`translationState`): none or no ready svf2/svf derivative, ordered; in progress, waits; failed, ordered again when the wait allows (`translation_failed` with `sourceState` until then); ready, marked ready (only from a read in a later run than the order). An order's answer is kept: `ordered` (2xx), `refused` (4xx, `http_<status>`), `unconfirmed` (5xx, timeout, network). At most 4 orders per version, the retries after 1, 2 and 4 days (`translate_tries`, review M1); then a failed, refused or unanswered version keeps its `translation_failed` line until a new upload. At most 25 orders a run; calls counted in the run's `calls`. Its bookkeeping is the five `translate_*` columns of `bim.source_version` (migration 0041), reset when a version is revived or renumbered. `levels-plans` reads a bucket version only when it is ready (`onlyTranslated`), so the stale copy of an object written again is never read for the new content.
- **Viewer:** the viewer's urn of a bucket version is the object's id (base64url). The token route of ADR 0025 decision 7 is reused, the grant chosen per source (review M3, Q847): a bucket version always gets `two_legged_one_file`, scoped to the raw object id; Forma keeps the configured choice.
- **Not verified (no real bucket yet):** the unit of `lastModifiedDate` (milliseconds believed, seconds accepted; Q845), the OSS limits (Q843), that a manifest of a forced job no longer reports the old copy in the next run (Q846), and whether the list's `objectId` holds the key raw or URL-encoded (both read; Q843).

## 2. Where the code differs from the sketch in `05` section 11.1

ADR 0020 names the interfaces and their methods; the code uses exactly those names. `05` section 11.1 had a sketch of the types "to be fixed in task P2-04". The final types differ from the sketch in these points (the sketch in `05` now shows the final form):

| Sketch                                                   | Built                                                              | Why                                                                                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `origin: 'source' \| 'counted'`                          | `valueOrigin`                                                      | ADR 0020 decision 8 and the shared contract (`ValueOrigin`) use this name. The ADR wins.                                   |
| `dims: Record<string, string>`                           | `dims: { vehicleClass?, direction?, gate?, company?, trade? }`     | An open record can hold any key. The closed type makes the type-level guard real. The contract test still checks at run time. |
| `extra?: { manHours?: number }`                          | `manHours?: number`                                                | One level less, and no object field on a fact that could grow.                                                             |
| `final: boolean` on every fact                           | `final?: boolean` on the completion marker of the day              | A day is replaced whole, and an empty day has no fact to carry the flag. Who decides "final": section 1.1 (Q380, answered).        |
| "each page says whether the day's read is complete"      | `completedDays: SourceDailyFactDay[]` on the page                  | A page can hold several sites and days, and an empty day must be reportable.                                               |
| `checkedAt: string`, `sourceUpdatedAt?: string`          | `Date`                                                             | As every other time in `packages/connectors/core` (`SourceReading.ts`, `SourceEvent.occurredAt`).                          |
| `listVersions(item: { externalId })`, same for download  | `{ externalId, project }`                                          | The source's versions and download calls need the project id and the region.                                               |
| `listVersions` returns `SourceModelVersion[]`            | `{ versions, skippedInvalid }`                                     | A dropped row must be visible: a list that silently misses a version would move "newest version" wrongly.                  |
| `walkFolders(…, from?: { folderExternalId })`            | `from?: { folderExternalId, path }`, and `completedFolders` on every page | Paths are absolute from the project's root in every walk, and a cut walk can still say which folders it finished.    |
| "It is a dev dependency" (ADR 0020 decision 15, `05` section 5.2) | A sub-path export of `@nexus/connectors-core`, `./testing`, not a package of its own | P2-04 asks for the kit inside `packages/connectors/core/testing`, and the worker needs the core package at run time, so a dev-only dependency on the whole package is not possible. What the ADR wants still holds, by other means: the entry points at TypeScript source outside `dist`, `files` ships only `dist`, the folder is in `.dockerignore`, it needs `vitest`, and lint bans it outside tests (section 6). |
| No field for the time zone                               | `timeZone` on the page                                             | The sketch says "in the page's time zone"; the page now says which.                                                        |

## 3. Counting rule

A connector may count rows the source reported when the source has no daily total (ADR 0020 decision 8). The value then carries `valueOrigin: 'counted'`, and the API and the screen say so. Counting happens inside the connector's package, in memory; the rows counted (punches, trip records) are dropped before the connector returns. Nexus never computes man-hours, ratios, productivity or scores.

## 4. `RequestBudget`: a budget per endpoint class

Each source has its own `RequestBudget`. A source's quota is for the whole organisation, so Nexus uses only a share of it and never assumes it is the only consumer.

```ts
const budget = new RequestBudget({
  classes: {
    projects: { perMinute: 50 },
    folders: { perMinute: 300 },
    versions: { perMinute: 800, perDay: 100_000 },
  },
  share: 0.5, // for example bim.source_budget_share
});

await budget.acquire('folders', { signal, maxWaitMs: 5_000 }); // before every request
// … on a 429:
budget.noteRateLimited('folders', response.headers.get('retry-after'));
```

| Rule                 | How                                                                                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Classes              | Each endpoint class has its own limits and its own count. A used-up class does not stop another (a 429 does, see below). A source with no classes uses one class. |
| Per-minute rate      | A sliding 60-second window per class.                                                                                                                            |
| Daily limit          | A sliding 24-hour window per class, kept as one counter per minute and counted on the safe side (a request counts for up to one minute longer than exact).       |
| Share                | Every limit is multiplied by `share` (more than 0, at most 1), rounded down, never below 1. `setShare` applies a changed setting to the next request.            |
| 429 with Retry-After | `noteRateLimited(class, header)` pauses **every class of the source** for as long as the header says: seconds or an HTTP date. A 429 may be for the whole key, and that is the safe reading (Q383, answered 2026-12-23). `{ scope: 'class' }` pauses only the class named: an opt-in, for a vendor whose documents say its limits are counted per endpoint. A missing or unusable header pauses for 60 s. The pause is never shorter than 1 s (a header of 0 or a past date still pauses), and a value above 24 hours is cut to 24 hours. A later, smaller value never shortens a running pause. |
| Asking               | `check` (counts nothing), `tryAcquire` (counts when allowed), `acquire` (counts when there is room; otherwise waits only if room appears within `maxWaitMs` of the call, default 0, else throws at once; honours a `signal`). |
| Refusal              | `RequestBudgetExceededError` (recognised by `name`) with the class, the reason (`per_minute`, `per_day`, `retry_after`) and the time room appears. The job skips the step and tries on a later tick. It is not a failure of the source. |
| Restart              | `snapshot()` gives the counts of the last 24 hours and the running pauses as JSON; `restore()` takes back the snapshots of **other budget objects** (the process before the restart) as a **merge that can be repeated**: for every minute the budget keeps the highest count any snapshot gave, so the same snapshot twice counts once, a stale snapshot then a fresher one gives the fresher counts, and the order does not matter. Requests counted live since the restart stay on top. **A budget's own snapshot is skipped**: every budget object has a random id that `snapshot()` writes (`budgetId`), and `restore` returns false for a snapshot with its own id, because that snapshot already holds its live requests and merging it would count them twice. So a job may store and read back in one process as often as it likes. A snapshot with no id (the old format) is merged. A pause takes the latest end that is still in the future. **A full snapshot (every class) may be stored in each class's row**: every row is given to `restore`, and none locks another out. `restore` returns true only when the snapshot held at least one valid minute count or a future pause of a known class: an empty snapshot (`{ classes: {} }`), unknown classes and unusable data return false and change nothing. A minute up to one minute in the future is accepted, for a clock that ran ahead. **The job keeps the snapshot in `integration.cursor`, per source and endpoint class**, after each run, and restores it at start, so a restart does not forget the day (Q381, answered 2026-12-23). |

The budget knows no vendor. The class names and the source's limits are written in the connector's own package. **DATOMS does not use it:** its credit budget stays in `packages/datoms-client` (`07` section 4).

## 5. Job isolation: one source never holds up another

All jobs run in the leader, side by side as async tasks. `apps/worker/src/common/job-runner.ts` gives each phase 2 job these rules (ADR 0020 decision 14):

| Rule             | How                                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Own schedule     | Each job has its own interval on its own scheduler timer. No job waits for another to finish.                                                                                       |
| No overlap       | A job that is still running is not started again. This holds even for a body the runner gave up on: the next ticks are skipped (`skipped_overlap`, with `consecutiveSkips`) until that body really ends. **The job is stuck when both hold: three or more skipped ticks in a row, and at least 5 minutes since the body was abandoned** (`stuckAfterMs`, default `DEFAULT_STUCK_AFTER_MS`), so a job with a short interval is not called stuck for a stop that is only slow. The run then throws `JobStuckError` and the scheduler logs it at error level, **once per stuck body**, not on every tick. The later ticks are still skipped and still reported to `onResult` with their `consecutiveSkips`, so the count goes on with no log flood. When the body ends and a later one is abandoned, that is a new stuck body and is reported again. |
| Per-call timeout | `context.call(fn, { timeoutMs })` gives `fn` an `AbortSignal` and settles at the timeout whatever `fn` does. Default 10 s; pass 60 s (`DOWNLOAD_CALL_TIMEOUT_MS`) for a file download. When the run has less time left than the call's timeout, the run's limit ends the call (`JobRunTimeoutError`), not a call timeout: one clock decides. A timeout that is not a finite number is refused. |
| Maximum run time | Each job has a limit, read at the start of every run: a default in code beside the job, which the setting `job.<name>.max_run_seconds` can override. The task that registers the job adds the setting (Q382, answered 2026-12-23). The run's time starts once the limit has been read; what is left of it, and every duration, is counted on a clock that does not jump (`performance.now`), so a step of the wall clock never shortens or stretches a run. At the limit the run's signal aborts. The job stops, keeps what is complete, and the run is `partial`. A limit that is not a finite number fails the run before any body starts. |
| Never stuck | A body that ignores the abort is abandoned after a grace time (5 s). The scheduler is free again and logs the run as failed. Reading the job's own settings (the interval, the run limit) has the call timeout too. |
| Own budget       | Each source has its own `RequestBudget` (section 4).                                                                                                                                |
| Complete reads   | A day of facts, a camera list or a folder is replaced or retired only after its read was complete (section 1).                                                                      |
| One leader       | The leader check before every run and the heartbeat while it runs are the scheduler's, unchanged. Losing the lock aborts the run at once (`cancelled`). When the lock is lost while the run limit is being read, the tick is `cancelled` and no body is started.                              |

How a job uses it:

```ts
this.scheduler.register(
  isolatedJob({
    name: 'daily-facts-sync:trips',
    intervalMs: () => this.settings.intervalMs(),
    maxRunMs: () => this.settings.maxRunMs(),
    onResult: (result) => this.recordRun(result), // sync_run and a metric; skipped ticks are counted too
    run: async (ctx) => {
      for (const day of days) {
        if (ctx.signal.aborted) break; // keep what is complete
        await budget.acquire('summary', { signal: ctx.signal });
        const pages = await ctx.call((signal) => readDay(connector, day, signal));
        await this.store.replaceCompleteDays(pages);
      }
    },
  }),
);
```

How a tick can end (`JobRunResult.status`): `completed`, `partial` (time limit reached, work kept), `cancelled` (leader lost or shutdown), `failed` (the body threw), `abandoned` (the body ignored the abort), `skipped_overlap`. After three `skipped_overlap` in a row and 5 minutes since the body was abandoned, the run also throws `JobStuckError`, one time per stuck body. `onResult` is called once per tick with the status, the duration and cleaned error text (`sanitizeErrorText`).

**The DATOMS jobs are not changed.** `catalogue-sync`, `live-poll`, `asset-state`, `events-sync`, `rollup` and `maintenance` are registered as before and do not use the runner. A test registers a hanging job beside a 60-second job on the real scheduler and checks that the 60-second job runs on every minute for an hour.

**Database work needs its own timeout.** `context.call` watches what is inside it. A database statement a job runs outside `context.call` is not watched, and the job shares the connection pool with `live-poll`: a statement that hangs holds a connection the 60-second poll may need. Every phase 2 job therefore sets `statement_timeout` (and `lock_timeout`) on its transactions, or runs its database work inside `context.call`. The time limit of the run aborts the signal, but only a statement timeout frees the connection.

**A limit of the design.** Nothing inside one Node process can stop code that blocks the event loop (a long loop with no `await`). Connectors do I/O only, and anything heavy is done page by page. Reading a stream to its end belongs inside `context.call`: a stream handed out of the call is no longer watched by its timeout.

## 6. The test-only kit

`packages/connectors/core/testing/` is a separate entry of the package, `@nexus/connectors-core/testing`. Only tests import it. It holds:

| Part                  | What                                                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contract tests        | `describeDailyFactConnectorContract`, `describeCameraConnectorContract`, `describeModelSourceConnectorContract`. Each runs the same checks against any connector of its interface. The pure checks behind them (`dailyFactViolations`, `cameraCatalogueViolations`, `modelVersionsViolations` …) return the broken rules as text. |
| Synthetic connectors  | `SyntheticDailyFactConnector`, `SyntheticCameraConnector`, `SyntheticModelSourceConnector`: scripted, no network. They can leave a day incomplete, fail part way, cut a walk, or fail one folder, so a job's "complete reads only" rule can be tested. |
| Synthetic fixtures    | Trips (a summary, and single records with a plate and a driver to drop), manpower (a daily report, and punches with employee codes to count and drop), a camera list in pages (with an address and a stream URL to drop), and Autodesk-shaped answers (hubs, projects, folder contents, versions, with the user names the real API sends, to drop). |

**Everything in the kit is made up.** No vendor sent it, and no real site, company, person or vehicle is in it. A real sample from a vendor goes into that connector's own package, with tokens and personal data removed.

**The kit cannot reach run time** (ADR 0020 decision 15: no sample data in any running Nexus):

1. **Lint.** `packages/config/eslint/boundaries.js` bans importing the kit in **every file of the repository** and allows it in three places only: `**/test/**`, `**/*.test.ts` and the kit's own folder. There is no list of folders to keep up to date: a new app, package or script folder is covered the day it is made. The ban covers `import`, `export … from`, `import()`, `require()` and type imports, by package name and by relative path. Tests: `packages/config/test/boundaries.test.ts`.
2. **Not shipped.** The kit is outside `dist`, and the package's `files` list holds only `dist`. `pnpm deploy`, which builds the worker image, copies only `files`. The folder is also in `.dockerignore`, so it is not even in the build context. The image has no kit.
3. **Not loadable.** The kit is TypeScript source that imports `vitest`, a dev dependency no image has.
4. **No switch.** No setting, no environment variable and no feature flag names the kit or a synthetic connector. `packages/config/test/test-kit-isolation.test.ts` reads every code and configuration file of the repository except tests and the kit, and fails if one mentions the kit in any form. Only two files may name it, to keep it out: the lint rule and `.dockerignore`.

A module with no real source connected has no tab. The demo runs real connectors against a throwaway database, or does not show the module.

## 7. How to add a connector

1. **One package per source:** `packages/connectors/<source>/` (workspace name `@nexus/connectors-<source>`). All knowledge of the source lives there: URLs, field names, limits, error codes, the mapping to the `Source*` types. Only `apps/worker` may import it (lint).
2. **Implement one interface** from `@nexus/connectors-core`. Do not widen an interface for one source; if a source needs something new, that is an ADR.
3. **Map in one file** (`src/mapping.ts`), built against the vendor's document or sample. For a daily fact source: drop every field that names a person or a vehicle in that file, count there when the source has no total, and set `valueOrigin`.
4. **Budget:** create one `RequestBudget` with the source's classes and limits, written in the package. Ask before every request; report every 429 with its `Retry-After` (it pauses the whole source unless the vendor's documents say limits are per endpoint, section 4). Retry 5xx with backoff and jitter; never retry 400, 401 or 403.
5. **Timeouts and signals:** every request takes the `signal` it was given. Never start a request after the signal aborted.
6. **Errors carry fixed messages, never the vendor's text.** A connector throws its own error classes with a fixed message and a fixed code (the HTTP status, a short reason). It never copies the body, a header or a message of the vendor's answer into an error: the text of an error is stored (`sync_run.error`) and shown on the admin health screen, and a vendor's error body can hold a person's name, a plate, an address or a token. `sanitizeErrorText` is the second line of defence, not the first.
7. **Health:** one cheap read-only request, a fixed code on failure.
8. **Tests in the package:**
   - run the kit's contract test against the connector with a fake transport: `describeDailyFactConnectorContract('<source>', () => ({ connector, window }))`;
   - unit tests of the mapping against recorded answers in `fixtures/` (tokens, headers and personal data removed);
   - no live call in a test.
9. **Wire it in the worker** through a provider, as `worker-connector.ts` does for DATOMS. The job is written against the interface and registered with `isolatedJob`. The connector is chosen by configuration and by which sources are enabled in `core.source_system`; a job never names a connector package.
10. **Sites are linked by data:** add the source to `core.source_system` in a migration (not enabled), and let admins link its sites through `core.project_source`. No site or project is named in code, configuration or a migration.
11. **Docs:** add a section for the source to this document (endpoints, limits, access model, what is not verified), and its secrets to `.env.example` by name only.

A review fails a connector that: returns a person or a plate in any field, puts a vendor's message into an error, names a project or a site, writes to the source, imports the kit from `src`, or runs outside the job runner.

## 8. Autodesk Forma: `packages/connectors/autodesk-forma` (P2-29)

**What it is.** The BIM team's own storage, Autodesk Forma (and BIM 360), read through Autodesk Platform Services (APS). The package implements `ModelSourceConnector` and adds the reads of ADR 0025 and ADR 0026. **All Autodesk knowledge lives in this package** (hard rule 2): addresses, header names, scopes, limits, the sign-in. Workspace name `@nexus/connectors-autodesk-forma`; source system code `autodesk_forma`.

**Status.** Built and tested against synthetic fixtures shaped like Autodesk's documented answers. **It has never called Autodesk:** no APS application exists yet. The spike (P2-41a) and the first run against Innovo's hub (P2-41b) confirm what is marked "not verified" below. The job that uses it is `bim-source-sync` (P2-28, P2-39). Wired 2026-12-30 (Q706); never run: waits for the APS account and its Key Vault entries (DevOps). Stays open until the first real run, with its call count checked. (Q527)

### 8.1 Read-only, by construction

- **Every request is a GET**, with two exceptions: the token exchange, which is a POST by OAuth's design and changes nothing at Autodesk, and, for the Forge bucket source only, the conversion order of section 1.6 (ADR 0027), in `src/oss/translate-job.ts` and nowhere else. The Forma connector never sends it.
- **No call starts a conversion** (a Model Derivative job), writes a file or changes a project. The connector reads only what Forma has already made. A version that Forma has not converted has no manifest: the connector says so (`exists: false`), nothing is started, and the version waits.
- **Read scopes only.** The sign-in client refuses any scope that is not `data:read`, `data:read:<urn>` or `viewables:read`, before a request is made. The worker's token carries `data:read` alone, except the token of the bucket source's conversion order: the worker's client is built with `jobScopes` (`data:read data:write`, two-legged only) when `AUTODESK_OSS_BUCKETS` is set (ADR 0027). The API's client never allows them.
- `test/no-write.test.ts` guards this three ways: a scan of the source (the only HTTP methods are GET and the one POST; no write or job address, scope or option is named, not even in a comment), a list of the read addresses the package may build, and a run of every method against a fake Autodesk that checks what was sent. The package has no dependency but `@nexus/connectors-core`: no Autodesk SDK that could bring a write call.

### 8.2 The sign-in client (`src/sign-in.ts`)

- **One server-to-server APS application and one Secure Service Account** (ADR 0018 decision 3, Q345). The client signs a short assertion (a JWT, RS256) with the service account's private key and exchanges it for a token. No person signs in.
- **Configuration:** five environment variables, `AUTODESK_CLIENT_ID`, `AUTODESK_CLIENT_SECRET`, `AUTODESK_SERVICE_ACCOUNT_ID`, `AUTODESK_SERVICE_ACCOUNT_KEY_ID` and `AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY` (`04`, `.env.example`). **Start-up fails clearly when one is missing:** `createAutodeskFormaConnector(env)` and `createAutodeskSignInClient(env)` throw `AutodeskConfigError`, which names every missing variable and never a value. No request is made at start-up. **After rotating an Autodesk key or secret, restart the API and the worker** (`docs/runbooks/runbook.md` section 12a): both read the values once at start-up and keep tokens in memory, so the old key stays in use until a restart. The API starts without the values and then answers model access with a 503 (P2-38).
- **Tokens stay in memory**, one per scope set, and are replaced before they expire (5 minutes before, by default). A caller can ask for a minimum life (`minValidMs`); `getViewerToken` asks for 15 minutes by default (ADR 0025 decision 6). If Autodesk's tokens live no longer than the caller needs, the answer is the fixed error `token_too_short`, not a new exchange on every call.
- **Many callers, one exchange.** Callers that need the same token at once share one request. That request has only the client's own timeout (10 s): a caller that gives up ends its own wait and nothing else. After a 401 the caller passes the token Autodesk refused (`rejectedToken`); a new token is asked for only if the one in memory is still that one, so many requests refused at once make one exchange.
- **The exchange limit is shared.** Autodesk allows 10 exchanges a minute for the application. The client has its own budget for it and takes a share (`budgetShare`, default 0.5; the connector factory passes the connector's share), because the worker and the API are two processes with one application. The token answer is read up to 64 KB.
- **The secret and the private key never leave the client.** They are in private fields. They are in no error, no log line and no JSON form of the client. An answer of Autodesk and a network error are never copied into an error (`test/sign-in.test.ts`).
- **Exported for the API** as `@nexus/connectors-autodesk-forma/sign-in`, for `apps/api/src/modules/bim/autodesk/` (P2-38), so the API holds no Autodesk address or scope. The lint rule lets that one folder import only this entry (P2-38); otherwise only `apps/worker` may import the package, and `apps/web` never may (`packages/config/eslint/boundaries.js`).
- **The browser token follows ADR 0025 decision 7, as a setting.** `getViewerToken(choice, versionUrn)` takes one of `VIEWER_TOKEN_CHOICES`:

| Choice (the setting's value) | Grant | Scope asked for |
| --- | --- | --- |
| `service_account_one_file` (first) | The service account's assertion | `data:read:<version urn>` alone |
| `two_legged_one_file` (second) | Two-legged (`client_credentials`), for the browser only | `data:read:<version urn>` alone |
| `service_account_viewables` (third) | The service account's assertion | `viewables:read` alone |

  The version urn is the file version's id as Autodesk lists it, not base64. Choices 4 and 5 of the decision are not token choices of one client and are not built. Which choice is used is fixed after P2-41a and P2-41b (Q430). **The setting (P2-38) is the API's environment variable `AUTODESK_VIEWER_TOKEN_CHOICE`**, not a `core.setting` row (Q570); blank means `service_account_viewables`. The API's sign-in clients take half of the exchange limit together (`API_EXCHANGE_BUDGET_SHARE` 0.5 in `apps/api/src/modules/bim/autodesk/model-host.ts`), each replica that half divided by `API_MAX_REPLICAS` (Q780); the worker has the other half.

### 8.3 The reads, and the pages they come from

All addresses are on `https://developer.api.autodesk.com`. They are in `src/endpoints.ts`, each with its page. Pages read on 2026-12-25.

| Read | Address (GET) | Budget class | Autodesk's page |
| --- | --- | --- | --- |
| Hubs | `project/v1/hubs` | `hubs` | `aps.autodesk.com/en/docs/data/v2/reference/http/hubs-GET/` |
| Projects of a hub | `project/v1/hubs/{hub}/projects` | `projects` | `…/reference/http/hubs-hub_id-projects-GET/` |
| Top folders | `project/v1/hubs/{hub}/projects/{project}/topFolders` | `top_folders` | `…/reference/http/hubs-hub_id-projects-project_id-topFolders-GET/` |
| Folder contents | `data/v1/projects/{project}/folders/{folder}/contents` | `folder_contents` | `…/reference/http/projects-project_id-folders-folder_id-contents-GET/` |
| Versions of a file | `data/v1/projects/{project}/items/{item}/versions` | `item_versions` | `…/reference/http/projects-project_id-items-item_id-versions-GET/` |
| One version (its storage and size) | `data/v1/projects/{project}/versions/{version}` | `version` | `…/reference/http/projects-project_id-versions-version_id-GET/` |
| A short-lived address of the stored file | `oss/v2/buckets/{bucket}/objects/{object}/signeds3download` | `storage` | `…/reference/http/buckets-:bucketKey-objects-:objectKey-signeds3download-GET/`, `…/data/v2/tutorials/download-file/` |
| The objects of one OSS bucket of the application (`autodeskUrls.bucketObjects`): the bucket source (P2-OSS, section 1.6), and `pnpm keys:check autodesk` (one page per bucket, at most 3, counts only; Q815). Two-legged `data:read` token | `oss/v2/buckets/{bucket}/objects?limit=&startAt=&beginsWith=` | `oss_objects` (the source; the key check has its own call cap) | `…/reference/http/buckets-:bucketKey-objects-GET/` |
| One object's sha1, size and last change (P2-OSS) | `oss/v2/buckets/{bucket}/objects/{object}/details?with=lastModifiedDate` | `oss_object` | `…/reference/http/buckets-:bucketKey-objects-:objectKey-details-GET/` |
| The conversion order (POST; the bucket source only, ADR 0027) | `modelderivative/v2/designdata/` + `job` | `translate_job` | `…/model-derivative/v2/reference/http/job-POST/` |
| The existing manifest | `modelderivative/v2/designdata/{urn}/manifest` | `manifest` | `aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/` |
| A short-lived address of one existing derivative file, with its signed cookies | `modelderivative/v2/designdata/{urn}/manifest/{derivativeUrn}/signedcookies` | `derivative` | `…/model-derivative/v2/reference/http/urn-manifest-derivativeUrn-signedcookies-GET/` |
| The token (POST) | `authentication/v2/token` | `token` | `aps.autodesk.com/en/docs/oauth/v2/reference/http/gettoken-POST/`, `aps.autodesk.com/en/docs/ssa/v1/developers_guide/jwt-assertions` |

- **Paging.** Lists are asked page by page with `page[number]` (from 0) and `page[limit]` (200, the most Autodesk allows). **The connector reads only whether a next page exists; it never follows an address from an answer**, so its token cannot be sent to another host. The hub list and the top folders document no paging: if one ever has a next page, the walk is not complete.
- **The region header.** A hub reports its region in the hub list. The connector sends it back with every call about that hub's projects: `x-ads-region` on Data Management and storage calls, `region` on Model Derivative calls. The hub list itself has none (no hub is known yet). A value outside Autodesk's list (US, EMEA, AUS, CAN, DEU, IND, JPN, GBR) is never sent.
- **Signed addresses.** The stored file and a derivative file are read from a short-lived signed address that an answer of Autodesk gave. That request carries no token (a derivative carries the three signed cookies), is `https` only, and follows no redirect. A signed address is treated as a secret: it is in no error.
- **`downloadVersion`** gives the file as stored (the Revit, IFC or PDF file), never a converted copy. It refuses a file the source says is larger than `maxBytes` before asking for its bytes, and ends the stream with an error once more bytes have passed. Nothing uses it today (ADR 0026: no PDF copies); the interface requires it.
- **No person is carried.** Autodesk sends who created and who changed every folder, file and version. The mapping (`src/mapping.ts`) builds new objects from named fields only, so those fields cannot pass.

### 8.4 The reads beyond the interface (ADR 0025, ADR 0026)

They are methods of `AutodeskFormaConnector`, not of `ModelSourceConnector` (an interface is not widened for one source). Each takes a file version and reads what exists.

| Method | What it gives | How |
| --- | --- | --- |
| `readManifest` | Whether a manifest exists, its state as reported (`success`, `inprogress`, …), the output types, and the 2D and 3D viewables with the guid, the name and the role of each, with their named views | One GET of the manifest. A 404 is "no manifest". |
| `readLevelData` | The levels (name, elevation, height, guid, the storey mark), as reported, and the georeference fields | `AECModelData.json`: one GET for its signed address and cookies, one GET of the file |
| `readGeoreference` | `refPointTransformation` (12 numbers) and the plain values of `locationParameters`, as reported | The same file (pass the level data already read) |
| `readOutline` | The model's **bounding box** (two corners in model coordinates), its distance unit, and the placement fields of the same file, all as reported. Only when the manifest lists an **SVF** conversion; otherwise the reason. **Not proven on a real model.** | One GET of the manifest; then, for SVF, one GET for the signed address of the `.svf` pack and one GET of the pack. See below. |
| `readRooms` | **Nothing yet**, with the reason | No request. See below. |

A read that gives nothing answers `{ found: false, reason }` with a fixed code: `no_manifest`, `not_converted`, `no_level_data`, `no_georeference`, `no_3d_viewable`, `svf2_not_downloadable`, `no_graphics_pack`, `no_bounding_box`, `not_exposed`. Nothing is guessed (hard rule 1): a level whose elevation is not a number is listed with no elevation, and `elevationUnit` is absent because no page states the unit.

**The outline is prepared and not proven; the rooms are not delivered.**

- **The outline (Q505, option A).** The plan is the bounding box that the viewable already carries (`05` section 7.2a, candidate 1), read with no job (Q493).
  - **How.** An SVF conversion has, for each 3D viewable, a small `.svf` file: a zip pack with a `metadata.json`. `mapManifest` keeps that file's urn (`graphicsUrn`, with its `mime`). `readOutline` fetches it like the level data (the signed address and its cookies, then the file, capped at 16 MB), takes `metadata.json` out of it with the package's own zip reader (`src/zip.ts`), and passes on: `world bounding box` (`minXYZ`, `maxXYZ`), `distance unit`, `georeference.positionLL84` and `refPointLMV`, and `custom values` `angleToTrueNorth` and `refPointTransform`. Each is as reported; nothing is worked out. An SVF viewable that names no `.svf` graphics file gives `no_graphics_pack`. A pack that is not a zip, has no `metadata.json` or has no usable box gives `no_bounding_box`.
  - **The limit.** The manifest page says **"You cannot download 3D SVF2 derivatives"**, and SVF2 is the format Forma makes. A model whose manifest lists SVF2 only answers `svf2_not_downloadable` after the one manifest read. **Whether a Forma model's manifest ever lists an SVF output is the first thing the spike checks.** If it never does, option A gives nothing and Q505 goes to its other options (Q493).
  - **Not verified.** No Autodesk reference page describes `metadata.json`; the field names are the ones the format is known by, and the fixtures are synthetic. P2-41a confirms the names, the order of `positionLL84`, the unit and whether the box and the levels share one zero. P2-48b turns the box into a shape only after that.
  - **The zip reader** reads bytes from outside, so it is strict: it finds an entry by its exact name and never uses a name as a path, it writes nothing to disk, it caps the number of entries (1,000) and the size taken out (4 MB, enforced by the inflater whatever the archive claims), it checks that the method and the name are the same in both headers, verifies the size and the CRC-32 of the central directory on the bytes that come out, accepts no bytes after the end record, and it refuses encrypted entries, ZIP64 and other methods. No new dependency (`node:zlib`).
- **The rooms and areas.** Neither the manifest nor the level data has a documented room or area field. The reads that list a model's objects and properties are not among the reads allowed before the spike. `readRooms` makes no request and answers `not_exposed` (Q506).

### 8.5 Limits and the budget

One `RequestBudget` with a class per endpoint. Nexus uses a share of every limit (`budgetShare`, from the setting `bim.source_budget_share`, default 0.5). The job keeps `connector.budget.snapshot()` in `integration.cursor` (section 4).

| Class | Autodesk's limit, requests a minute | Source |
| --- | --- | --- |
| `hubs`, `projects` | 50 each | Data Management rate limits (`…/data/v2/developers_guide/rate-limiting/dm-rate-limits/`) |
| `top_folders`, `folder_contents`, `version` | 300 each | The same page |
| `item_versions` | 800 | The same page |
| `token` | 10 | SSA best practices (`aps.autodesk.com/en/docs/ssa/v1/developers_guide/best-practices`) |
| `storage`, `manifest`, `derivative` | 60 each: **Nexus's own cap**, no number was found | Q499 |

- **429.** The budget is told, with `Retry-After` (seconds, as Model Derivative's rate limit page shows). The request is sent again only if the budget may wait that long (`maxBudgetWaitMs`, default 0: never wait); otherwise the caller gets `RequestBudgetExceededError` and tries on a later run. Data Management says its limits are counted per application and per endpoint, so a 429 of a Data Management class pauses that class only. A 429 of any other class pauses the whole source (Q383).
- **The token class** takes the same share. One-file viewer tokens (ADR 0025 decision 7, choices 1 and 2) are one exchange per model version, against 10 a minute for the whole application: see Q430 (the API's share must then be divided by its largest number of replicas).
- **The folder walks at scale (Q702).** `folder_contents` at a share of 0.5 is 150 requests a minute, about one per folder. With the walks' half of a run (`WALK_RUN_SHARE`, 25 of the 50 minutes of `job.bim-source-sync.max_run_seconds`) that is about 3,750 folder reads per run, and a run comes about once an hour when the walks fill their half (the run, then `bim.source_poll_minutes`). 500 linked projects of 300 folders are 150,000 reads, about 30 to 45 hours for one pass; of 1,000 folders, about 4 to 6 days. Below about 7,500 folder reads in all (some 25 projects of 300 folders) every linked project is walked every 2 hours (`bim.source_linked_walk_hours`); above it the budget sets the rhythm, `walks.left` stays above 0, and `walks_behind` shows the lag once a walk is a day old. The version lists (`item_versions`, 400 a minute) and the steps are not held up by it. **The 2 hours are for phase 2 only;** at the target scale the plan is the APS webhooks (P2-47, a public endpoint, the Azure stage) and a folder search per top folder filtered by type and `lastModifiedTime`, which the spike P2-41a checks with the keys.
- **Other failures.** 5xx and network errors: up to 3 tries with backoff and jitter; a 5xx with `Retry-After` is not retried sooner than it says, and is given up for this run if it asks for more than 30 s. 401: the token is asked for again, once. 400, 403 and 404: never retried. Every request has a timeout (30 s; the token 10 s) and takes the caller's signal. For a stored file the timeout covers the wait for the answer; after that the stream is ended with `timeout` if no byte comes for 60 s (`streamIdleTimeoutMs`).
- **No redirect is followed,** on any host (`redirect: 'error'`): a redirect could carry the token or the signed cookies elsewhere.
- **A signed address is read only on Autodesk's storage.** The address of a stored file or a derivative file comes from an answer. It must be `https`, on the default port, with no user part, and on a named host that ends in `.amazonaws.com` or `.autodesk.com` (`SIGNED_HOST_SUFFIXES`); an IP address in any spelling, and any other host, gives `host_not_allowed` and nothing is sent. The exact hosts are narrowed after the first real run (Q517).
- **A stored file is checked** against the SHA-1 Autodesk gives with its address, when it gives one: other bytes end the stream with `checksum_mismatch`.
- **Region.** A hub with no region: no header. A region that is not on Autodesk's list is never sent and never dropped in silence: the read fails with `region_unknown` before any request, `listProjects` leaves that hub out (and is then not complete), names it on its last page (`hubsNotRead: [{ externalId, name?, reason: 'region_unknown' }]`, not an invalid row; P2-50c, Q692), and `health()` answers `region_unknown`. The worker shows each such hub in integration health as a `notShown[]` line (`source_hub`, `hub_region_unknown`): first in the list and always kept when it is cut, at most 20 named lines and then one counted `source_hub` line for the rest (P2-50c review M2).
- **The walk** asks for the Project Files folder only (`projectFilesOnly=true`) and skips folders and files that Autodesk marks `hidden` (Q518).
- **Errors** carry a fixed message and code (`auth`, `forbidden`, `not_found`, `bad_request`, `rate_limited`, `server`, `timeout`, `unreachable`, `invalid_answer`, `not_ready`, `region_unknown`, `host_not_allowed`, `token_too_short`, `checksum_mismatch`, `aborted`), never Autodesk's text. `health()` reads the hub list once and answers with the same codes.

### 8.6 Access model

- The Forma hub admin adds the application's Client ID under Custom Integrations, and the service account is invited to each project with View and Download (Q357). The connector sees only the projects the account is invited to.
- Forma has no region in the UAE. The model data stays where the hub is; Nexus copies none of it (ADR 0025).
- Autodesk advises rotating the service account's key every 30 days, 90 at most. Several keys can be active, so a key is replaced with no downtime. Hosting stage.

### 8.7 Not verified (no real Autodesk yet)

| What | Checked in | Question |
| --- | --- | --- |
| The form of the assertion exchange (`grant_type`, the `scope` field). The reference page of the operation could not be read; the assertion itself is documented. | P2-41a | Q496 |
| `x-ads-region` on Data Management and storage calls: the list pages document no region header | P2-41b | Q497 |
| That the signed address of a stored file is given to a service account token (the reference page says "two-legged") | P2-41b | Q498, V-8 |
| The limits of the manifest, the signed cookies and the storage address | P2-41a | Q499 |
| `extension.data.revitProjectVersion` as the Revit release of a version | P2-41b | Q500 |
| What tells a sheet from a plan view among the 2D viewables | P2-41a | Q501, Q492 |
| The role of the level data node in the manifest (it is also found by its file name) | P2-41a | Q502 |
| The unit of the level elevations | P2-41a | Q503 |
| Whether the georeference fields can place a building | P2-41a | Q504 |
| The shape reader's transform: the order of `positionLL84`, the frame of `refPointLMV`, the sign and unit of the angle, `refPointTransform`, the unit spellings, a default location, the box's zero (the list S1 to S10 in `src/shape-transform.ts`, S10 being the check through the public `lmvToLonLat` and one corner of a real Innovo building against its surveyed coordinates or the satellite basemap); Revit's city-list and default coordinates as unset signatures | P2-41a | Q681, Q761, Q762 |
| The bounding box from the `.svf` pack: that a Forma manifest lists SVF, that the pack is a zip with `metadata.json`, and its field names | P2-41a | Q505, Q493 |
| The exact hosts of signed addresses | P2-41b | Q517 |
| `projectFilesOnly` with the service account, and that no model is marked hidden or lives outside Project Files | P2-41b | Q518 |
| A read of rooms and areas that starts no job | P2-41a | Q506 |
| That the level data downloads for a Forma file with the service account | P2-41b | Q432 |
| The one-file scope on a service account token | P2-41b | Q430 |
| Whether a viewable's guid is the same in the next version | P2-41b | `05` section 8.6a |

**The first run against the real account writes down what it finds** (folder layout, file types, Revit release, the publish set), in this section, so nobody has to ask the BIM team. Recorded real answers, with tokens and people removed, then replace the synthetic fixtures of the package.
