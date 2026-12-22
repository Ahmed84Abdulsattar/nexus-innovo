# 0020 · Daily facts get module tables, and two connector interfaces are added

- **Status:** Proposed
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** ADR 0009 (`site_metric` stays, for single time series only), ADR 0014 (adds the counting rule), hard rules 1, 2 and 8 in CLAUDE.md (wording in `05` section 16).
- **Details:** `docs/proposals/phase2/03-data-sources-skadai-hikvision-biometric-materials.md`, `05-architecture.md` sections 5.2, 7.3, 7.4, 8.8, 9.1, 9.2, 11.1, 11.4.

## Context
- Phase 2 adds trip counts (SkadAI) and manpower counts (a biometric attendance system). Both are **counts per Dubai day with dimensions**: trips by vehicle class, direction and gate; headcount by company and trade.
- ADR 0009 stores non-equipment numbers as `site_metric` assets with parameters. That fits one series per site. It does not fit a count with three dimensions: every combination would become its own parameter, and a new subcontractor would create a new parameter.
- `SourceConnector` (packages/connectors/core) is shaped for assets and packets. It has no notion of a day that is restated, or of a camera list.
- Hard rule 1 says never to invent values. Hard rule 8 says never to delete synced rows.
- Orchestrator decisions: counts only, no plates or drivers, no person ids stored, man-hours only from a source report, synthetic fixtures only.

## Decision
1. **Module tables for daily facts.** `trips.daily_count` and `manpower.daily_count`, one row per project, source, Dubai day and dimension values, partitioned by month on `day`. Dimension columns hold the source's own words. A missing dimension is the empty string.
2. **`site_metric` stays** for single time series from a source (ADR 0009). The test: if the number has dimensions or is restated per day, it is a daily fact.
3. **A ledger of days read**, `integration.daily_fact_day`: one row per project, source, module and day, with `state` (`open` or `final`), the time read and the row count. No ledger row means the day was never read: the API answers "no data" and the web shows "—". A ledger row with zero fact rows means the source reported an empty day: the API answers 0.
4. **A day is replaced whole.** The worker deletes the day's rows and inserts the new ones in one transaction. This is not a breach of hard rule 8: these rows are aggregates that the source restates, not business rows with an identity. Nothing links to them.
5. **`DailyFactConnector`** is a new interface beside `SourceConnector`: `listSites`, `readDay(site, day)` returning counts with dimensions and a `valueOrigin`, and `health`. **`CameraConnector`** is the third: `listCameras`, `streamRef`, `health`, and an optional `readEvents` for later. `SourceConnector` is not changed.
6. **Each source's knowledge lives in its own package** under `packages/connectors/<source>`. Only the worker runs connectors.
7. **Counting rule.** A connector may count rows the source reported, when the source has no daily total. The value then carries `valueOrigin = 'counted'` and the API and the UI say so. Nexus never computes man-hours, ratios, productivity or scores.
8. **No person data leaves the connector.** For manpower, counting happens inside the connector package, in memory. The page type it returns cannot carry a person: no id, name, punch, photo or template. For trips, plates and drivers are dropped before the connector returns. Guard tests check the table columns and the types.
9. **Week and month are sums of stored days** for trips and for reported man-hours. **Headcount is never summed** across days.
10. **Timing is in settings.** Trips: read today every 60 minutes, close yesterday at 00:30 Dubai, read the last 3 days again. Manpower: every 15 minutes, close at 02:00, the last 3 days again. A shared `RequestBudget` keeps each source inside its limits.
11. **Fixtures for these sources are synthetic.** No real export is ever committed.

## Options considered

| Option | Why not, or why |
|---|---|
| **Module tables of daily facts plus a day ledger** | **Chosen.** Small, plain SQL, tells an empty day from a gap, fits dimensions. |
| Everything as `site_metric` parameters (ADR 0009) | One parameter per dimension combination. Company names become parameter names. No place for "final" or for a restated day. |
| One generic `fact` table with a JSON dimension column | Looks flexible, but every query needs JSON filters and no column guard test can prove that no person field is stored. |
| Store raw punches or trip records and count in SQL | Stores personal data (worker ids, plates). Refused by the counts-only rule. |
| Widen `SourceConnector` with optional methods | Every connector would carry methods it cannot implement. Three small interfaces are clearer. |
| Upsert per row and retire missing rows | A restated day leaves retired aggregate rows behind for no reader. Replace is simpler and atomic. |

## Consequences
- New schemas `trips` and `manpower`, migration `0030_daily_facts`. Partitions are made by the existing maintenance job.
- New worker job `daily-facts-sync`, one instance per connector, under the leader lock.
- New API modules `trips` and `manpower` with summary, series and dimensions endpoints. They read only our database (hard rule 4).
- The real connectors (`skadai`, `biometric-<vendor>`) are small and wait on vendor information. Until then a synthetic connector feeds the same tables in tests and on the demo laptop, if Ahmed allows labelled sample data.
- Hourly trip bars and lists of single trips are not built. They return only if the source reports hourly counts, and never with plates.
- If a source later needs per-record storage for a real reason, that is a new ADR, with a deletion rule.
