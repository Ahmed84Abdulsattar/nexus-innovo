# 0014 · API-only scope: show what the DATOMS API supplies, build nothing it cannot

- **Status:** accepted (the rule: Ahmed, 2026-11-27). The item-by-item application in `docs/scope/api-availability.md` was proposed by the architect agent (task S3-10) and takes effect when Ahmed merges it. **The Notifications part (R-40, R-41, S6-04, S6-08, the alert parts of R-23, R-33, S4-07, S6-07, `event.created`) is superseded by ADR 0015 (2026-12-04).**
- **Date:** 2026-11-27
- **Deciders:** Ahmed, with the architect agent

## Context
- **Ahmed's rule (2026-11-27):** "If anything we can extract from the API, make it appear. If we cannot, do not make it, even if it is mentioned to appear." The API is the DATOMS Public API v4, the only data source in phase 1.
- The requirements (`02`), the structure sheet and the backlog were written before the API was known. Several items need data that DATOMS does not send: alerts and notifications (R-40, R-41), site energy totals, the mains-to-solar ratio and CO2 (R-25, S5-01), DG ownership (R-31), idle counts and hoists (R-24), and the "coming later" slots for future sources (R-26).
- **What the API sends today** (recorded fixtures; `docs/scope/api-availability.md` section 2): the Asset List carries names, categories, nameplate (`asset_info`), the site link (`site_id`, `site_name`; one site), positions and a `status` label (`connected`, `running`, `offline`, `stopped`; only on the 22 energy assets). Bulk rows carry only `asset_id`, `success`, `data.time` and `parameters`. No alert, event, severity, ownership, CO2, site-total or area field exists anywhere.
- **Hard rule 1** (`CLAUDE.md`) already says: show data as DATOMS reports it, never invent statuses, thresholds, alarms or calculated values, and show missing data as "—" plus a timestamp. It governs values. It did not say whether a feature with no data at all should be built as a screen of "—" or "coming later" boxes. Until now the docs chose placeholders (R-26) and "no data yet" rows (R-24 crane and hoist rows), and R-25 even allowed a ratio computed "from both inputs".

## Decision
Nexus phase 1 shows **every** field and value the DATOMS API returns, and builds **no** feature, column, box, chip, nav item or placeholder for data the API does not return.

How it is applied:
1. **Show everything available.** Every Asset List field and every bulk parameter is reachable on a user screen, through generic, data-driven places: the device card and side panel (all parameters, nameplate, Asset List fields), the equipment and energy tables (optional columns), the explorer (every key, also raw keys with no name yet), and the integration health page. `docs/scope/api-availability.md` section 7 lists what no screen shows yet.
2. **Build nothing the API cannot supply.** No placeholder, "coming later" slot or text, empty column, filter chip or nav item for missing data. This replaces R-26's slots and R-24's "no data yet" rows for types DATOMS does not have (hoists).
3. **No derived values.** Sums, ratios, shares, percentages, utilisation rates and anything else computed from DATOMS values are not built, even when the inputs exist (this tightens R-25's "or provides both inputs"). Counting DATOMS records (assets per type, assets per reported status label) is allowed.
4. **Partial items:** build the part the API supplies and drop the rest. The availability file states exactly which part.
5. **Unknown items:** ask (an open question naming who answers) and build nothing until the answer arrives.
6. **What counts as "from the API":** the values, labels, timestamps, names, categories, nameplate keys, site links and positions DATOMS returns, and Nexus's own storage of them over time: packet history, rollups and trends (ADR 0007), the status timeline "observed by Nexus", the freshness labels from `data.time` (ADR 0013). Guessing meaning from an asset's name (an "area", a "crane", a "site total") is not.
7. **Not DATOMS data, not changed by this ADR:** Entra ID users, groups and roles, project scope, the audit log, integration health from Nexus's own logs, and ArcGIS. Whether the **admin-held project fields** (state, district, type, client, consultant, PM, and the project position) stay on screen is Q62. Until Q62 is answered, what is built stays and nothing new is added.
8. **Things appear by themselves where the design is generic.** A new parameter key, asset type, status label, nameplate key or (once Q22 shows how they are marked) a site-level record appears without a code change. A feature that needs new mapping or a new screen (alerts, crane utilisation) is a new backlog task once the data exists. The audit is re-run when DATOMS sends new fields (Q21, Q22, Q51, Q63, Q65).

### Relation to hard rule 1
Hard rule 1 decides **how a value is shown** inside a feature that exists: as reported, or "—" with its time when it is missing. This ADR decides **whether a feature exists at all**: only if the API supplies its data. The two work together:
- A whole feature without data (alerts, ownership, site totals, hoist counts): not built (this ADR).
- One value missing inside a feature that exists (a DG whose `fuel` is `null`, an asset with no position): "—" with the time, or "Not on map" (hard rule 1, `11` rule 3). That is unchanged.
- A value Nexus would have to compute (a ratio, a total): never built (hard rule 1, made explicit by item 3).

`CLAUDE.md` needs no change for this ADR to hold. Ahmed may want to add one line to its "Out of scope" list ("anything the DATOMS API does not supply, ADR 0014"); agents do not edit `CLAUDE.md`.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| Keep every requirement and show "no data yet" or "coming later" where DATOMS has nothing (the earlier docs) | Matches the structure sheet; the layout is fixed early | Screens full of empty boxes and columns; users read a placeholder as a broken feature; work spent on features with no data |
| **Build only what the API supplies; show all of it (chosen)** | Every screen shows real DATOMS data; nothing invented or empty; less work; generic places make new data appear by itself | Some structure-sheet items disappear for now; they come back only through new tasks when the data exists |
| Compute missing figures from what exists (totals, ratios, shares, idle from values) | Fills the boxes | Breaks hard rule 1; numbers that do not match the DATOMS portal |

## Consequences
**Docs changed with this ADR:** `docs/scope/api-availability.md` (new); `02` (R-26, R-40, R-41 marked not built; dropped parts of R-21, R-23, R-24, R-25, R-31, R-33 struck; R-11 and R-13 under review; timing notes on R-22, R-33); `docs/source/backlog.md` (a "Scope (ADR 0014)" step on the affected tasks; S6-04, S6-08, S8-04 blockers; the spreadsheet needs the same edits by hand); `open-questions.md` (Q62 to Q66; updates to Q3, Q22, Q33, Q47, Q51); `10` (events endpoints and `event.created` not built); `11` (display rule 8, timeline precision, states, navigation); `13` (no visible slots in phase 1); `05` (`docs/scope/`, notifications route and folders); `00-README.md`.

**To build (later tasks, no code in this change):**
- Frontend (S6-08, step 3): remove the Notifications nav item and route and the header bell; keep the `events.read` key (no migration). (reversed by D21-04c, ADR 0015)
- Project page (S4-04): no "coming later" slots.
- Box 2 (S6-03, S6-05): rows from the asset types present and counts per DATOMS label; no idle column, no hoist row.
- Energy (S5-01 to S5-08): per-asset values only; no ownership column, totals, ratio, CO2 or computed shares.
- Device card, tables and explorer (S6-01, S6-07, S7-01): also show the fields in the availability file's section 7.
- Schema: none. The `events.*` tables and the `ownership` column stay unused (never drop, hard rule 8).

**To watch:** the rule removes items the client sheet asked for. When DATOMS answers Q21, Q22, Q51, Q63 or Q65, re-run the audit and raise new tasks for what becomes available. S10-04 (phase 2 grooming) takes the dropped list as input.

**To reverse:** supersede this ADR. The data model keeps every hook (`events.*`, `site_metric`, `ownership`, the future-feature hooks in `13`), so a dropped feature can be built later without a schema change.
