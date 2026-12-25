# 0020 · Daily facts get module tables, and three connector interfaces are added

- **Status:** Proposed. Revised 2026-12-22 after the plan review (orchestrator answers B3, S1, S10, S11, S18, N3, N7).
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** ADR 0009 (`site_metric` stays, for single time series only), ADR 0014 (adds the counting rule), hard rules 1, 2 and 8 in CLAUDE.md (wording in `05` section 16).
- **Details:** `docs/proposals/phase2/03-data-sources-skadai-hikvision-biometric-materials.md`, `05-architecture.md` sections 5.2, 7.1, 7.3, 7.4, 8.8, 9.1, 9.2, 11.1, 11.4.

## Context

- Phase 2 adds trip counts (SkadAI) and manpower counts (a biometric attendance system). Both are **counts per Dubai day with dimensions**: trips by vehicle class, direction and gate; headcount by company and trade.
- ADR 0009 stores non-equipment numbers as `site_metric` assets with parameters. That fits one series per site. It does not fit a count with three dimensions.
- `SourceConnector` (packages/connectors/core) is shaped for assets and packets. It has no notion of a day that is restated, of a camera list, or of a folder of model files.
- Hard rule 1 says never to invent values. Hard rule 8 says never to delete synced rows.
- Orchestrator decisions: counts only, no plates or drivers, no person ids stored, man-hours only from a source report, synthetic fixtures only, **no sample or made-up data anywhere outside tests**.
- Nexus covers every Innovo project. Each source has its own sites, and nothing may be tied to one project.

## Decision

1. **Module tables for daily facts.** `trips.daily_count` and `manpower.daily_count`, one row per project, source, Dubai day and dimension values. They are **plain tables**: about 11 million rows a year at the design target, and nothing is dropped by age. Dimension columns hold the source's own words. A missing dimension is the empty string.
2. **`site_metric` stays** for single time series from a source (ADR 0009). The test: if the number has dimensions or is restated per day, it is a daily fact.
3. **A ledger of days read**, `integration.daily_fact_day`: one row per project, source, module and day, with `state` (`open` or `final`), the time read and the row count. No ledger row means the day was never read: the API answers "no data" and the web shows "—". A ledger row with zero fact rows means the source reported an empty day: the API answers 0.
4. **A day is replaced whole, and only after a complete read.** The worker deletes the day's rows and inserts the new ones in one transaction. A partial read changes nothing. This is not a breach of hard rule 8: these rows are aggregates that the source restates, not business rows with an identity. Nothing links to them.
5. **Three interfaces beside `SourceConnector`**, with the same names here, in `05` section 11.1 and in the code:
   - `DailyFactConnector { sourceSystem, moduleKey, listSites?, readDailyFacts(window), health() }`
   - `CameraConnector { sourceSystem, listCameras(), health(), readEvents?() }`. Each camera carries its `streamRef` as a field.
   - `ModelSourceConnector { sourceSystem, listProjects(), walkFolders(), listVersions(), downloadVersion(), health() }` (ADR 0018). It has no method that writes or starts a conversion.
   - `SourceConnector` is not changed.
6. **Each source's knowledge lives in its own package** under `packages/connectors/<source>`. Only the worker runs connectors.
7. **Source sites map to Nexus projects by data.** Each source's own site id is linked to a project through `core.project_source` (ADR 0012). An unknown site becomes a linking to-do item. No site or project is named in code, configuration or a migration.
8. **Counting rule.** A connector may count rows the source reported, when the source has no daily total. The value then carries `valueOrigin = 'counted'` and the API and the UI say so. Nexus never computes man-hours, ratios, productivity or scores.
9. **Headcount has a grain, and the day's total is its own row.** `manpower.daily_count.grain` is `total`, `company`, `trade` or `company_trade`. The connector returns the day's distinct total as its own row, counted or reported on the source side. **The API never adds groups together**: a person in two trades would be counted twice. When the source gives no total, the day's headcount is null.
10. **No person data leaves the connector.** For manpower, counting happens inside the connector package, in memory. The page type it returns cannot carry a person: no id, name, punch, photo or template. For trips, plates and drivers are dropped before the connector returns. Guard tests check the table columns and the types. A contract test checks that every `dims` key is in the module's allow-list.
11. **Week and month are sums of stored days** for trips and for reported man-hours. **Headcount is never summed** across days.
12. **The blink.** Trips and manpower count toward a project's blink only when the source gives its own update time. A successful read of unchanged counts is not "live data from the site". Without that time, the module is still listed, with the time Nexus last read the source.
13. **Timing is in settings.** Trips: read today every 60 minutes, close yesterday at 00:30 Dubai, read the last 3 days again. Manpower: every 15 minutes, close at 02:00, the last 3 days again.
    - **Amended 2026-12-23 (Q380).** The close time and a settle window work together. At the close time (`trips.close_time_local` = 00:30, `manpower.close_time_local` = 02:00, Dubai) the worker writes yesterday's facts as **provisional**. A day becomes **final** when the source marks it final, or after the settle window: the per-source setting `<module>.settle_days`, default 2. A late change inside the window updates the provisional day. After final, a change is logged as a data issue and is never applied silently. Provisional is `is_final = false` in the fact tables and state `open` in `integration.daily_fact_day`; the API and the screen show a provisional day as provisional, never as a guess. The default of 2 days holds until a vendor's documents say better.
14. **One connector cannot hold up another.** Each job has its own schedule, a no-overlap guard, a timeout per call, a maximum run time and its own `RequestBudget`. The 60-second DATOMS poll never waits for another source.
15. **No sample data.** A module with no real source connected has no tab. Synthetic connectors and fixtures live in a **test-only kit** (`packages/connectors/core/testing`). It is a dev dependency, a lint rule keeps it out of app source, and no setting can load it at run time. **Amended 2026-12-23 (P2-04):** the kit is not a dev dependency but a sub-path export of the core package, `@nexus/connectors-core/testing`, because the worker needs the core package at run time. It is kept out of run time by the lint rule (banned in every file except tests and the kit), by `files: ["dist"]` in the package (the kit is outside `dist`, so the image does not get it) and by `.dockerignore`.

## Options considered

| Option | Why not, or why |
|---|---|
| **Module tables of daily facts plus a day ledger** | **Chosen.** Small, plain SQL, tells an empty day from a gap, fits dimensions. |
| Everything as `site_metric` parameters (ADR 0009) | One parameter per dimension combination. Company names become parameter names. No place for "final" or for a restated day. |
| One generic `fact` table with a JSON dimension column | Every query needs JSON filters and no column guard test can prove that no person field is stored. |
| Store raw punches or trip records and count in SQL | Stores personal data (worker ids, plates). Refused by the counts-only rule. |
| Widen `SourceConnector` with optional methods | Every connector would carry methods it cannot implement. Small interfaces are clearer. |
| Upsert per row and retire missing rows | A restated day leaves retired aggregate rows behind for no reader. Replace is simpler and atomic. |
| Work the day total out by adding companies or trades | Wrong whenever a person appears in two groups. |
| A synthetic connector on the demo laptop, labelled "sample" | Refused by the orchestrator: no made-up data in any running environment. |
| Monthly partitions for the fact tables | Nothing is dropped by age and the tables are small. Partitions would add upkeep for no gain. |

## Consequences

- New schemas `trips` and `manpower`, migration `0031_daily_facts`.
- New worker job `daily-facts-sync`, one instance per connector, under the leader lock.
- New API modules `trips` and `manpower` with summary, series and dimensions endpoints. They read only our database (hard rule 4).
- The real connectors (`skadai`, `biometric-<vendor>`) are small and wait on vendor information. **Until a real connector runs, Trips and Manpower do not appear in any running Nexus, the demo included.**
- A source that reports only per-group headcounts shows the groups and "—" for the day total.
- Hourly trip bars and lists of single trips are not built. They return only if the source reports hourly counts, and never with plates.
- If a source later needs per-record storage for a real reason, that is a new ADR, with a deletion rule.
