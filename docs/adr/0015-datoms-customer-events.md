# 0015 · DATOMS Customer Events are the source of Notifications

- **Status:** accepted (the decision: Ahmed, Q76, 2026-12-04, option (a): bring Notifications back from DATOMS Customer Events, shown exactly as DATOMS reports them). The details below were proposed by the architect agent and take effect when Ahmed merges this file.
- **Date:** 2026-12-04
- **Deciders:** Ahmed, with the architect agent
- **Supersedes:** the Notifications part of ADR 0014. These items move from "do not build" back to "build": R-40, R-41, S6-04, S6-08, the alert parts of R-23, R-33, S4-07 and S6-07, and `event.created` (S4-02, `docs/10`). The rest of ADR 0014 stands.
- **Amends:** ADR 0010 (its lines "alerts arrive in the same bulk response, so there is no separate events-sync job" and "alerts are as present in the bulk response at poll time"); ADR 0012 §6, "Events" bullet, for **asset** events (section 5 below); `docs/08` §4, "Asset moves and events".
- **Build plan:** `docs/sprints/D21-events.md`.

## Context
- **What changed.** DATOMS sent the v4 reference of 21 Oct 2026 (`docs/source/datoms-api-v4.md`; gap analysis `docs/scope/datoms-api-2026-10-21-gap.md` §8). Its section 5, **Customer Events**, has four paths: `GET /v4/orgs/{orgId}/events`, `GET .../assets/{assetId}/events`, `GET .../sites/{siteId}/events` and `GET .../events/{eventId}`. The reference calls them "the events behind the notifications on the Datoms platform". They cover faults, threshold violations, maintenance and activities, such as a DG turning on or off, or an asset going offline and coming back online.
- **The event object.** Every key is always present. Times are ISO 8601 UTC with milliseconds.

  | Field | Meaning |
  |---|---|
  | `id` | Text, 1 to 64 characters |
  | `category` | `activity`, `fault`, `maintenance` or `violation`. "More values may be added." |
  | `trigger_type` | `violation` when the condition started, `revocation` when it cleared. "More values may be added." |
  | `entity_type`, `entity_id` | `asset` or `site`, and its id |
  | `generated_at` | When it happened. The lists filter and sort on it. |
  | `recorded_at` | When DATOMS recorded it. It can be later than `generated_at`. |
  | `rule_template_name` | Text, or null |
  | `message` | Text; `""` if DATOMS recorded none |
  | `rule_params[]` | `{ param, value, operator, threshold, unit }`. It is `[]` for faults, DG on/off and offline/online today. |

  - An event "never changes after it is recorded".
  - A condition that starts and later clears gives **two** events.
  - There is **no severity** and no acknowledged or cleared state.
- **Limits.**
  - One quota per API key and organisation, shared by all four paths: **30 calls per 5 min, 300 per hour, 4,000 per 24 h**.
  - **At most 2 requests at once** per key.
  - One call covers at most **31 days**, within the last **365 days**. The reference advises windows of 7 days or less.
  - `limit` goes up to 1,000. `pagination.total` is capped at 100,000.
  - The key needs the **`events_read`** permission. Without it the call gets 403.
- **Retention at DATOMS:** 365 days.
- **"The list endpoints are for browsing and reports. They are not designed for keeping a complete copy of every event; a feed for that purpose is coming."**
- **ADR 0014 removed Notifications** only because "no alert, event or severity field" existed in the bulk rows or the Asset List. ADR 0014 item 8 says a feature that needs new mapping "is a new backlog task once the data exists". The data now exists. Ahmed answered Q76 on 2026-12-04: bring Notifications back, as reported.
- **ADR 0010 assumed that alerts would arrive in the bulk rows**, so it decided "no separate events-sync job". The bulk rows carry no alert field, and the reference says bulk "doesn't return events produced between polls". ADR 0010 also says that a dedicated events feed "would need a new ADR". This is that ADR.
- **The schema is ready.**
  - `events.event` exists, partitioned monthly by `occurred_at`, unique on `(source_system, external_id, occurred_at)`.
  - The read-state tables `events.event_read` and `events.read_marker` exist.
  - The permission `events.read` exists, held by admin, leadership, project_manager and site_user (`08` §3).
  - `nexus_worker` already has INSERT and a column-limited UPDATE on `events.event` (`db/roles.sql`).
  - `retention.event_days` is 730, which is also the database floor (`06` §3 item 14a).
- **The key.** The provisional key is refused (401 `INVALID_TOKEN`, 2026-12-04). Ahmed is asking DATOMS for a new key with `events_read` and the sites read permission (Q77). Until it exists, everything is built and tested on synthetic fixtures made from the reference sample (CLAUDE.md, ADR 0005).

## Decision
**The worker reads DATOMS Customer Events from `GET /events` on a fixed schedule and stores each event once, unchanged, in `events.event`. Users read them from Nexus only, scoped to their projects by the same period rule as history. Nexus adds no severity, threshold, state or pairing.**

### 1. Who calls DATOMS, and which path
1. **Only the worker** calls the events endpoint, through a leader-only job `events-sync` (`apps/worker/src/jobs/events-sync.job.ts`). The API and the browser read Nexus's database only (hard rules 2 and 4). The number of users, open bells or open notification pages never changes the number of DATOMS calls.
2. **The product uses only `GET /v4/orgs/{orgId}/events`**, the organisation-wide list.
   - `GET .../assets/{assetId}/events`, `GET .../sites/{siteId}/events` and `GET .../events/{eventId}` are **CLI only**. They are guarded like `data/latest` (gap analysis P21; `test/boundaries.test.ts`). Per-asset or per-site calls would grow with the fleet, and the shared quota of 300 calls per hour cannot afford them.
3. **All DATOMS knowledge stays in `packages/datoms-client`** (hard rule 2): the path, the query names (`from`, `to`, `category`, `page`, `limit`), the field names, the limits, the error codes and the zod schemas.
   - `src/mapping.ts` turns an event into a Nexus `SourceEvent` (`packages/connectors/core`): `externalId`, `category`, `triggerType`, `entityType`, `entityExternalId`, `occurredAt`, `recordedAt`, `ruleName`, `message`, `ruleParams[{ param, value, operator, threshold, unit }]`.
   - The worker, the database and the API see only these Nexus names.
   - `SourceConnector.readEvents?(window, options)` is the seam. When DATOMS ships its feed, the connector changes and nothing else does (see "Consequences").
4. **Telemetry stays bulk-only.** ADR 0010's rule for readings is unchanged. This ADR only replaces its assumption about alerts.

### 2. Cadence: a 60 s poll of the recent window, an hourly 24 h sweep
1. **Poll.**
   - Every `events.poll_interval_seconds` (60 s), times the budget slow-down, never overlapping, the job reads one window: `from = readThrough − events.lookback_minutes` (15 min), `to = now`.
   - It reads every page with `limit = 1000`.
   - `readThrough` is the end of the last window read completely. It is kept in `integration.cursor` (`datoms` / `events_sync`).
   - **This is "today's window" made explicit.** Nexus never relies on the DATOMS default window ("start of today in your organization's timezone, India time if none is set"). That default does not match Dubai days, and it grows all day, so the page count would grow with it.
   - `from` and `to` are always sent in UTC with `Z`.
   - `to` is fixed when the window starts, so pages do not shift as new events arrive.
   - The 15-minute lookback catches events that DATOMS records a little later than they happened (`recorded_at` > `generated_at`).
2. **Sweep.** Every `events.sweep_interval_minutes` (60), once the poll has caught up, the job reads `[now − events.sweep_hours (24 h), now]`. This catches events that DATOMS records up to about a day late: the real limit is about `events.sweep_hours − events.sweep_interval_minutes −` the sweep's own run time (by default a little under 23 h; less when the sweep is paced over many ticks), not the full `sweep_hours`: the last sweep that covers an event's time starts up to one interval before the event is `sweep_hours` old, and it reaches that time only after reading everything newer (D21-03f QA, re-check 4). This is the gap analysis proposal (§8.4).
3. **Catch-up.**
   - After an outage, or on the very first run, the job starts from `max(readThrough − lookback, now − events.backfill_days (7))`.
   - It reads in windows of at most 24 h, oldest first, and moves `readThrough` after each complete window.
   - Anything older than the backfill limit is not read; the run records a `backfill_limited` warning.
4. **Pace.**
   - At most `events.max_calls_per_tick` (3) DATOMS calls per tick. As built (D21-03f security re-checks N2 and 3): a window being read page by page first, then the catch-up windows oldest first, then the poll, then the sweep. A due sweep keeps one call (with 1 call a tick it takes turns with the poll, but only once the forward part has caught up), does not wait for the catch-up, and starts no later than the last sweep's end. A window at the shortest span that does not fit a tick is read on page by page over ticks (`startPage`), never failed. See docs/07 §5. (The setting's stored description in migration 0015, "poll pages first, then catch-up, then sweep pages", is out of date; a later settings migration corrects it.)
   - A sweep that needs more pages goes on in the next tick with the same fixed `to`.
   - **One events request at a time** (DATOMS allows two at once; the second is left for a CLI check with the same key).
5. **Large or slow windows.**
   - If `total_capped` is true, the window is split in half and read again.
   - A 504 halves the window, down to 1 h, then fails the run. The schedule goes on.
6. **Budget group `events`.**
   - `BudgetTracker` (`packages/datoms-client/src/budget.ts`) gets a group `events` with three request windows: 30 per 5 min, 300 per 1 h and 4,000 per 24 h, each times the effective share `min(budget.max_share, DATOMS_MAX_SHARE_CEILING)` (ADR 0005).
   - The `07` §4 rules apply to the group: wait or skip above 90% of a cap, slow down ×2 then ×5 above 80%, and a per-group pause on 429 `Retry-After`. The per-group pause comes from D21-01, gap analysis P3; an events 429 must never pause the bulk poll.
   - Events calls spend no bulk credits.
   - Every call is written to `integration.api_call` (`endpoint = 'events.list'`, `credits = 0`), so a restart restores the windows.

**It stays within the limits (prod, share 1.0):**

| Load | Calls / 5 min (cap 30) | Calls / 1 h (cap 300) | Calls / 24 h (cap 4,000) |
|---|---|---|---|
| Poll, 1 page a minute | 5 | 60 | 1,440 |
| + hourly 24 h sweep, 1 to 3 pages (typical) | worst 5 min: 5 + 3 = **8 (27%)** | **63 (21%)** | 1,440 + 72 = **1,512 (38%)** |
| Busy day, 20,000 events / 24 h: poll still 1 page (about 220 events per 16-minute window); sweep 20 pages, paced 2 per tick | 15 (50%) during the sweep | 80 (27%) | 1,440 + 480 = **1,920 (48%)** |
| Catch-up at the tick cap (3 calls a minute, short-lived) | 15 (50%) | 180 (60%) while it lasts | bounded: 7 days of events at 1,000 per page |
| A 30 s poll (rejected) | 10 | 120 | 2,880 (72%), too close to the 80% slow-down once paging and retries are added |

- **The 80% slow-down of every window stays out of reach in normal running.** Even the worst case, a sustained catch-up, ends long before the 24 h window fills.
- **Dev and other non-prod environments.** At share 0.1 the caps are 3 / 30 / 400, so a 60 s poll (1,440 calls a day) does not fit.
  - The dev seed sets `events.enabled = false`.
  - When a developer turns it on for a live check: `events.poll_interval_seconds = 600`, `events.sweep_interval_minutes = 360` and `events.max_calls_per_tick = 1`. That is about 150 calls a day (38% of 400).
  - Whether dev and prod keys share one events quota is Q81 (b).
  - **Explicit opt-in outside prod (D21-03d security review L4).** When `APP_ENV` is not `prod` and `DATOMS_LIVE=true`, the events job calls DATOMS only when the worker's environment also has `DATOMS_EVENTS_NONPROD=true` **and** `events.enabled = true`. Otherwise it reads nothing and records `events_disabled`. Chosen over a seed rule because it does not depend on database values: a prod dump restored into dev keeps `events.enabled = true`, and a database whose dev seed never ran has the production value. Fixture mode (`DATOMS_LIVE=false`) makes no DATOMS call and is not affected.
- **The settings are deploy-only** (`DEPLOY_ONLY_SETTING_KEYS`, `packages/shared/src/settings.ts`; the 0011 trigger refuses them to the API role). An admin cannot raise the call rate from a screen, just as with `budget.*` (Q53).

### 3. Storage: upsert by event id; events never change
1. **One row per DATOMS event in `events.event`.**

   | Column | Value |
   |---|---|
   | `source_system` | `datoms` |
   | `external_id` | the event `id` |
   | `occurred_at` | `generated_at` |
   | `category` | as reported |
   | `source_state` | `trigger_type`, as reported |
   | `message` | as reported (`""` stays `""`) |
   | `title` | an internal search column: the rule name (after section 7), else `""`. **Never the message** (D21-03d security review L5), so a future text search cannot reach a message whose location is not shown. The API returns the rule name and the message separately, never `title`. |
   | `severity` | always **NULL** |
   | `cleared_at` | always **NULL** |
   | `payload` | `{ entityType, entityExternalId, recordedAt, ruleName, ruleParams, redaction? }`, in Nexus names |
   | `received_at` | when Nexus stored the row |
   | `asset_id`, `project_id` | section 4 |
   | `building_id`, `level_id`, `zone_id` | stay NULL in phase 1. The columns remain for BIM. |

2. **Upsert by event id.**
   - The statement is `INSERT … ON CONFLICT (source_system, external_id, occurred_at) DO UPDATE` of the **link columns only** (`asset_id`, `project_id`), and only from NULL to a value (section 4).
   - The event id is the identity. `occurred_at` is in the key only because the table is partitioned by it, and DATOMS never changes an event, so the pair is stable.
   - A sweep that reads an event again writes nothing.
   - If DATOMS ever returns a known id with a different `generated_at`, the new row is stored, and the run records an `event_time_changed` warning. It is checked against the last two monthly partitions. Nothing is merged or deleted.
3. **Immutability is enforced by the database.**
   - Migration 0015 narrows `nexus_worker`'s UPDATE grant on `events.event` to `(asset_id, project_id)`.
   - A trigger refuses any worker change of a link column that is already set.
   - `nexus_api` keeps SELECT only on `events.event` (and its read-state writes).
4. **Text and size.** The mapping cleans `message`, `rule_template_name`, `category`, `trigger_type`, `entity_type` and every text in `rule_params` with the existing sanitiser (`07` §4 item 13).
   - Too-long text is absent, never cut.
   - At most 100 `rule_params` elements and 16 KB per event.
   - An invalid element is dropped and counted.
   - An event with no usable `id` or `generated_at` is rejected whole and counted (`invalid`).
5. **Unknown values are kept.** A new `category`, `trigger_type` or `entity_type` is stored and shown exactly as received. No code lists the four documented categories (hard rule 3).
6. **Retention: Nexus's own policy, not DATOMS's 365 days.**
   - Nexus keeps its copy for `retention.event_days` (730 days, also the database floor).
   - `events.event_read` is dropped with it.
   - This is Nexus's own storage of reported data over time, like packet history (ADR 0014 item 6). After 365 days the Nexus row is the only copy. That changes nothing on screen.
7. **Partitions.** The maintenance job also creates the monthly `events.event` and `events.event_read` partitions back to the month of `now − events.backfill_days`, so a catch-up early in a month has somewhere to go. Rows older than the oldest partition are skipped and counted (`history_skipped`), as in the live poll.

### 4. Mapping events to assets, sites and projects
- **Asset events** (`entityType = 'asset'`): `asset_id` comes from `core.asset` by `(source_system, external_id)`, retired assets included. `project_id` stays **NULL**: an asset event's project is decided when it is read, by the period rule (section 5), so no second copy can drift.
- **Site events** (`entityType = 'site'`): `project_id` comes from the **active** `core.project_source` link of the site (ADR 0012 §4.1.1, identity only, never a name match). `asset_id` stays NULL. A site event keeps that project, as ADR 0012 §6 says for events.
- **Unknown entity** (an asset or site Nexus does not know yet, or an `entityType` that is neither `asset` nor `site`):
  - The event is **stored unresolved** (both link columns NULL), so no DATOMS event is lost.
  - It is counted (`unresolved`), and the job asks for an early catalogue sync (at most once per 5 min, as the poll does).
  - The link is filled later in two ways: by the upsert when the 24 h sweep reads the event again, and by an hourly resolve pass over the last `events.backfill_days` (one bounded UPDATE).
  - **An unresolved event is visible to nobody**. The integration health page shows its count.
- Deactivated assets keep their events once D21-07 (Q80) keeps them in the catalogue.
- **Equipment rule (ADR 0009).** The notifications list is not an equipment list, so it does not filter `kind = 'physical'`. The device card's events follow the device card's own rules (physical assets only).

### 5. Scope: the same rule as history
- **Every events endpoint** has `@RequirePermission('events.read')`, and every query goes through `withProjectScope` (hard rule 6). Out of scope gives 404.
- **An asset event is visible when its `occurred_at` lies in a `core.asset_project_period` of a project in the caller's scope.** The period is half-open: `occurred_at >= valid_from AND (valid_to IS NULL OR occurred_at < valid_to)`. The join is made on the time range, never on `core.asset.project_id`.
  - This is the history rule of `08` §4 ("history stays with its project", Ahmed 2026-11-27).
  - It replaces the "scope on `e.project_id`" sentence of `08` §4 "Asset moves and events" for asset events.
  - After a move, the old project's users keep the events from their time. The new project's users see only events from after the move.
  - The first project of an asset also sees events from before its first assignment, because the first period starts at `least(created_at, first_seen_at)`.
- **Retired projects** follow `/assets/{id}/trend`: a period of a retired project counts only for an all-projects admin.
- **Assets with no project** follow `08` §4 and Q66: an asset event that falls outside every period is visible only to an all-projects admin (`admin.projects.manage` with all projects). Leadership sees every assigned period, but not unassigned time.
- **Site events** are visible when `project_id` is in the caller's scope.
- **The project returned with an event** is the in-scope project that made it visible (the period's project, or the site link's). It is never any other project.
  - This is a deliberate, reviewed difference from the history endpoints, which return no period project: a notifications list across projects must say which project an event belongs to.
  - Because the project is filtered to the caller's scope before it is returned, it reveals nothing new.
- **Read state** is per user (R-41, `06` §3 item 11). "Mark all read" moves one `read_marker` row, global or for one in-scope project. `event_read` holds events read one by one after the marker. A write names only events the caller can see.
  - A marker is compared with `received_at` (when Nexus stored the event), never `occurred_at` (Q89, Ahmed 2026-12-07). DATOMS can record an event late (the poll's lookback and sweep, section 2, catch it minutes or hours after it happened); such an event still reaches the bell, even when the user marked all read after it happened. "Mark all read" sends the list's `asOf` as `before`, so it covers only events committed before `asOf` minus a margin. `asOf` is the start of the API's read transaction minus `EVENTS_AS_OF_MARGIN_SECONDS` (120 s; D21-04h security review L1): `received_at` is the start of the worker transaction that stored the event, and a transaction that started before the list was read can commit after it, so the margin must be at least the longest worker events transaction (the events writer, D21-03e, must keep its transactions shorter than 120 s). Events stored inside the margin stay unread, which is the safe side; the web marks the ones it showed one by one.
  - A list filtered by asset or category never moves a marker: "Mark these read" marks the loaded events one by one (security review L3). Neither does a list whose period is narrower than the unread window (the default 7 days, 24 hours, or custom dates that do not reach back the whole window up to today; Q100, Ahmed 2026-12-08), so unseen events outside the period stay unread. Only an unfiltered list (global marker) or a project-only list (that project's marker) whose period covers the whole unread window does.

### 6. Display: as reported, nothing made by Nexus (hard rule 1)
- Every event shows the following exactly as stored, with "—" for a missing value:
  - `category` and `trigger_type`, as text
  - `generated_at` in Asia/Dubai, and `recorded_at`
  - the asset or site and the project
  - the rule name and the message
  - every `rule_params` element: the parameter, value, operator, threshold and unit
- A parameter's name comes from `telemetry.parameter` for the asset's own source type (ADR 0011), else the raw key. The unit is the one in the event.
- The thresholds shown are **DATOMS rule thresholds**. Nexus sets none.
- **No Nexus severity, colour or state.**
  - Categories and trigger types are neutral text tags. The status colours mean asset status and are never reused for events.
  - A `violation` and its later `revocation` are two rows, as DATOMS reports them. There is no pairing, no "active alarm", no duration and no "cleared" mark. Q76 option (c) was not chosen.
  - Filter options are the categories present in the data, never a list in code.
  - If Innovo later wants a grouping or colour per category, it is a data table like `telemetry.status_map` (for example `events.category_map (source_system, source_value, display_group)`), added by a new migration and an admin screen. It is never code. It is not built now.
- **Nexus raises no event of its own.**
  - Sync warnings, the stale and offline freshness labels (ADR 0013) and budget states are never written to `events.event`.
  - The notifications page says where the events come from and when they were read: "Events as DATOMS records them, read every minute. An event DATOMS records about a day late or later may be missing." It never claims a complete history (the exact limit is in item 2 above: a little under `events.sweep_hours`).

### 7. Location privacy (Q55, Q71)
- A rule can watch a position key, so `rule_params[].param` may be `lat`, `long` or similar, and its `value` and `threshold` are then positions. One shared function in `@nexus/shared`, `redactEventPositions(event, locationShown)`, applies `isLocationKey` and `isLocationShown`. It is used in two places:
  1. **The worker, before storing.** For an asset event whose category may not show a position (`isLocationShown` is false: withheld, unreviewed or unknown category), and for every site event and unresolved event (no category, so fail closed):
     - Every `rule_params` element whose `param` is a position key is removed. The position words include `geofence`, `fence`, `address` and `altitude` (D21-03d security review M1).
     - Free text is checked too (`containsCoordinates`, security review M1 and re-check M-a; Ahmed's Q71 rule "hide until reviewed"): the `message`, the rule name and every text `value` or `threshold` is removed (null) when it holds a coordinate pair of any precision whose first number is a latitude (`25.2, 55.3`, `25 55`, `25,2048 55,2708`, `%2C`, `|`, `-` and line-break separators), a degree, DMS or hemisphere form (`25°`, `25 12 17N`, `25d12m`, `N25.2 E55.3`, `25.2N 55.3E`, `251217N0551615E`), a position word followed by a number (also in camelCase or with a short suffix: `vehicleLat: 25.2`, `lat_deg 25`), a plus code, a what3words address, or an MGRS or UTM reference.
     - If any element was removed, the `message` and the rule name are not stored either, because a position rule's text is likely to contain the position (Q87; re-check M-b).
     - For an asset of a **withheld** category (Car, Bus, Truck today), for an asset whose category is unknown (re-check L-a), and for **every unresolved event** (an asset or site Nexus does not know, or another entity type; D21-03e/03f security review M2: it may later be linked to an asset of any category and is kept for years), all free text is withheld while the location is not shown: the `message`, the rule name (so the stored `title` is `""`), every text `value` or `threshold`, and the `operator` and `unit`; numbers and booleans are kept. A row linked later by the resolve pass stays as stored. This holds until Q87 is answered (security review M1, re-check M-b). It also applies if a caller passes `locationShown = true` for such an asset (re-check L-c).
     - **Accepted limits of the detector (re-check M-a).** It is precision-agnostic on purpose, so it also hides text that is not a position: two small numbers side by side (`DG 1, 2 running`, `Load 10-20 %`, `Temp 45 50`), an MGRS-like `12V AC 230`, a duration `2d12m`, labels like `S1 E2`. It does not hide dates (`2026-12-04`, `12/04/2026`) or a pair whose first number is above 90 (`Voltage 230.45, 231.20`). This only affects events whose location may not be shown; events of reviewed categories are untouched.
     - The `operator` and `unit` of every kept element are free text too and follow the same rule as a text `value` or `threshold` (D21-04 security review M1).
     - The vendor labels `category`, `trigger_type` (stored as `source_state`) and the entity type are free text too: while the location is not shown they are stored as null when they look like a position (security review L7).
     - `payload.redaction` records only the counts.
  2. **The API, when reading.** The API applies the same function again with the asset's current category and the current settings, so an event stored while a category was shown is hidden once it becomes withheld (stored rows are never deleted, rule 8).
- The UI shows "Position details withheld" where the API says so, and "Hidden for privacy" for the message or rule name only where the API sets `messageWithheld` / `ruleNameWithheld`; a value DATOMS did not send is shown as "—" (D21-04 security review L3). For a withheld or unknown category both flags are always true, so they do not reveal whether DATOMS sent any text. A truth-table test covers the worker and the API, like `location-rule-db.test.ts`.
- Other free-text messages are shown as reported: those of reviewed categories, and those of unreviewed (but known) categories and of linked site events when no position was found in them. Unresolved events never keep free text (above). Whether withheld categories (vehicles) may show their messages again, and whether the detector is enough for the others, is asked in Q87.

### 8. A key without `events_read`: events switched off quietly
- A **403 from the events endpoint** switches off **only** the events job:
  - The run is recorded as `skipped` with the warning `events_forbidden`.
  - The job tries one call again every `events.forbidden_retry_minutes` (60).
  - It logs once per change, not on every tick.
  - It does **not** trip the shared `DatomsAuthGate`, so the bulk poll, the asset-state job and the catalogue keep running.
- The integration health page shows: "DATOMS events are switched off: the DATOMS key lacks the events permission (`events_read`, Q77)." Users see the Notifications screen with the data stored so far, and nothing invented.
- **`DatomsAuthGate` is narrowed** (gap analysis P14). It pauses every DATOMS job only on a 401, or on a 403 from the Asset List or the bulk endpoint. A 403 from a permission-scoped endpoint (events now, sites later) disables only that job.
- `events.enabled = false` stops the job, which records one `skipped` run with `events_disabled` so the health page can say so.

### 9. Live push
- **Later, through Web PubSub (ADR 0008),** once S4-02 exists. After each run the worker publishes a slim `event.created` to a **separate group `project-events:{id}`**, never to `project:{id}` (D21-03d security review M2):
  - The viewer role has `project.read` but not `events.read`, so it joins `project:{id}`. Event data must never reach it.
  - `POST /v1/live/subscriptions` joins a connection to `project-events:{id}` only after checking **`events.read` and the project scope** on the server. A client can never join a group itself (ADR 0008).
  - Any access change that removes `events.read` or the project (a role, a role permission, project access) closes the connection, as for project groups today, so it subscribes again through the check.
  - The message is `{ projectId, at, events: [{ id, occurredAt, category }] }`, with at most 200 events per message.
  - It carries no message text, no rule name and no rule values.
  - It is never sent to `portfolio`.
  - The project of an asset event is found by the period rule at `occurred_at`.
  - **Why a group and not a payload-free `events.changed` ping on `project:{id}`:** a ping still tells every viewer of the project that, and when, events happen. A separate group sends nothing at all to a connection without `events.read`. It is the safer choice.
  - **Test (D21-04f):** a viewer connection subscribed to the project never receives `event.created` or any other event data, and its request to join `project-events:{id}` is refused.
- **Until then**, and for the bell in any case, the browser asks Nexus's API: the unread count every 60 s while the tab is visible, and open lists when they are opened or every 60 s. These are database reads only, so rule 4 holds. Push only lowers the number of API reads.

## Options considered
| Option | Pros | Cons |
|---|---|---|
| **Worker polls `GET /events` every 60 s with a 15-minute lookback and an hourly 24 h sweep; store each event once; scope by period (chosen)** | Uses DATOMS's own notification events, as reported. The call volume is fixed by the schedule, about 38% of the daily quota. Late events are caught up to 24 h. It needs no schema change for the data: the tables, permission and read state already exist. The connector seam lets the coming feed replace the list later. | The reference says the lists are "not designed for keeping a complete copy". An event recorded more than 24 h late is missed (until the feed comes). It uses the shared per-key quota (Q81). |
| Poll the DATOMS default window ("today", no `from`/`to`) every 60 s | Simplest request | "Today" uses the org timezone, India time if none is set, not Dubai. The page count grows all day (3,000 events by evening means 3 pages a minute, which breaks the 24 h cap). It misses late events from yesterday. |
| Poll per asset or per site (`/assets/{id}/events`, `/sites/{id}/events`) | Natural for the device card | One call per asset grows with the fleet; 20,000 assets cannot fit in 300 calls an hour. It breaks rule 4's spirit (volume tied to fleet screens). |
| Call DATOMS from the API when a user opens Notifications | Always fresh | Breaks hard rules 2 and 4: user count would drive DATOMS calls, and 2 concurrent requests per key would fail under load. |
| Store an asset event's project at write time (ADR 0012 §6 as written) | One indexed column for every filter | An event read before an asset's first assignment would never reach the first project, unlike all other history. A second copy of the project can drift from the period table. History and events would follow different rules. |
| Pair `violation` with `revocation` into an alarm with a duration (Q76 c) | Looks like an alarm panel | A derived state (hard rule 1). DATOMS gives no link between the two events. Not chosen by Ahmed. |
| Wait for the DATOMS feed (Q76 d) | A complete copy | No date (Q81 c). Users get no notifications meanwhile, although the data exists (ADR 0014's own rule). |

## Consequences
**Easier**
- Notifications, the bell and recent events on the device card and side panel come back with DATOMS's own data and wording.
- Nothing in the data model has to change for the data itself. Migration 0015 adds settings, narrows one grant and adds one guard trigger.
- New categories, trigger types and rule parameters appear without a code change.
- When the DATOMS feed arrives, only `packages/datoms-client` and the connector change. That change is an **amendment of this ADR**, because it names a new endpoint and its limits (ADR 0010's rule).

**Harder, or to watch**
- **Completeness.** Events recorded more than about `events.sweep_hours − events.sweep_interval_minutes −` the sweep's run time (a little under 23 h by default; §2 item 2) after they happened, or older than `events.backfill_days` after an outage, are missed. The health page shows `backfill_limited` and the run windows. A one-off backfill beyond 7 days, within DATOMS's 365 days, would be a CLI task (later).
- **Quota sharing (Q81).** The events quota is per key and organisation. A CLI check with the same key shares it, and other Innovo integrations do too if they use the key. The tracker uses the server's `X-RateLimit-*` headers as the truth (ADR 0005).
- **Noise.** `activity` events (DG on/off, online/offline) may be frequent. Whether the bell counts every category is Q88; until then it counts all, as reported.
- **API load at scale.** The bell polls the unread count. At 5,000 users that is up to about 80 reads a second. The count is capped at 100 and limited to `events.unread_window_days` (30), and QA measures it with the S5-04 harness. If p95 passes 300 ms (N-04), add a short per-user cache or move the bell to push (a decision, not a silent change).
- **The reviewer checklist** (`14`) gains a line: "event endpoints scope asset events by `asset_project_period` at `occurred_at`, site events by `e.asset_id IS NULL AND e.project_id` in scope; unresolved events are never returned".

**Docs changed with this ADR** (made by the D21 tasks; list in `docs/sprints/D21-events.md` §8)
- `00-README.md` (ADR list), `02` (R-23, R-33, R-40, R-41), `05` (routes and folders), `06` (§3, §4 write paths, §9 grants, settings), `07` (§2.5 Customer Events, §4 budget group and auth gate, §5 job)
- `08` (§3 note, §4 asset moves and events), `10` (event endpoints, `event.created`, health), `11` (rule 8, Notifications, navigation, device card, side panel), `14` (checklist)
- `docs/scope/api-availability.md`, `docs/source/backlog.md` (the spreadsheet needs the same edits by hand), `open-questions.md` (Q76, Q77, Q81, and new Q87, Q88)
- ADR 0014 status line, an ADR 0010 consequence note, and an ADR 0012 §6 note

**To reverse:** set `events.enabled = false` (the job stops; stored events stay readable), and remove the nav item and bell through a new task. Removing the feature entirely needs an ADR that supersedes this one. Stored rows are never deleted (rule 8).

## Open items
- **Q77 (Ahmed to DATOMS):** a new key with `events_read` (and the sites read permission) for prod, and for dev if separate. Until then the job runs on synthetic fixtures, and in prod it switches itself off quietly (section 8).
- **Q81 (DATOMS):**
  - (a) Is a 60 s poll of `/events` plus an hourly 24 h sweep acceptable use?
  - (b) Is the quota per key? Do other Innovo integrations share Nexus's key?
  - (c) When will the feed arrive, and in what form?
  - (d) How late can `recorded_at` be? The answer sizes `events.lookback_minutes` and `events.sweep_hours`, which are settings, so it needs no code change.
- **Q87 (Innovo, new; extends Q55; interim rule tightened by the D21-03d security review, M1):** may event messages and rule parameters of withheld or unreviewed categories, mainly vehicles, be shown when they might name a place? Section 7 is the interim rule (fail closed when a position parameter is present).
- **Q88 (Ahmed, new):** should the bell's unread count include every category, `activity` included, or only some? If only some, it becomes a deploy-only setting `events.bell_categories`, never code. Until then: all categories, as reported.
