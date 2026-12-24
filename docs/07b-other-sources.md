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

**Status (P2-04).** The interfaces, the budget, the kit and the job runner are built and tested. No real connector exists yet and no job uses them yet: the jobs are P2-14 (daily facts), P2-18 (camera list) and P2-28 (model source), the connectors P2-17, P2-19, P2-20 and P2-29. Until a real connector runs, a module has no tab (ADR 0020 decision 15).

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
