# D21 · Notifications from DATOMS Customer Events: build plan

- **Planned by:** architect agent, 2026-12-04.
- **Decision record:** ADR 0015 (`docs/adr/0015-datoms-customer-events.md`), from Ahmed's answer to Q76 (2026-12-04, option (a)). **Read ADR 0015 first.** This file only splits it into tasks.
- **Inputs:**
  - Reference and analysis: `docs/source/datoms-api-v4.md` §5 (Customer Events), `docs/scope/datoms-api-2026-10-21-gap.md` §5, §8, §13 (P3, P12, P13, P14, P21) and §14 (D21-03, D21-04).
  - Rules and decisions: `CLAUDE.md`, ADRs 0005, 0008, 0009, 0010, 0012, 0013, 0014.
  - Docs: `docs/02` (R-23, R-33, R-40, R-41), `05`, `06` (§3 item 11, §4, §9), `07` (§4, §5), `08` (§3, §4), `10`, `11`, `14`.
  - Schema and backlog: `db/schema.sql` (`events.*`, settings, grants in `db/roles.sql`), `docs/source/backlog.md` (S4-02, S4-07, S6-04, S6-07, S6-08), `docs/open-questions.md` (Q55, Q66, Q71, Q76, Q77, Q81).
- **Base:** local `main` at `09e41ec` (DATOMS 21 Oct docs merged). Running in parallel on other branches:
  - D21-01: limits and client robustness, including the per-group 429 pause (P3) and the CLI-only guard for the extra events paths (P21).
  - D21-02: status every 60 s and the status labels; **migration 0014**.
  - D21-07: keep deactivated assets.
  
  So the events migration is **`0015`**. If 0014 has not merged when 0015 is ready, keep the number. The runner accepts a gap, as with 0007/0008.
- **Effort scale** (same as the gap analysis): XS under half a day, S about 1 day, M 2 to 3 days, L 4 to 6 days.
- **Rules for every task:**
  - One PR per row; the branch and the PR title start with the task ID (for example `D21-03b events client`).
  - Definition of done: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.
  - The docs listed for the task, `db/schema.sql` and OpenAPI change in the same PR (CLAUDE.md rule 11).
  - `pnpm db:check` passes when a migration is involved.

## 1. Scope

**In (phase 1, data from DATOMS, Entra ID and ArcGIS only):**
- **Worker:** a leader-only `events-sync` job reads DATOMS Customer Events (`GET /events` only). It runs a 60 s poll of the recent window, an hourly 24 h sweep and a bounded catch-up. It stores each event once in `events.event`, maps it to an asset or a site and so to a project, keeps every DATOMS field as reported, and redacts positions.
- **API:** `GET /v1/events`, `GET /v1/assets/{assetId}/events`, `GET /v1/events/unread-count` and `POST /v1/events/read`. All need `events.read` and are scoped by project (asset events by `asset_project_period` at `occurred_at`). Each has OpenAPI.
- **Web:**
  - The Notifications nav item, the `/notifications` route and the header bell come back, for roles with `events.read` (admin, leadership, project_manager, site_user; not viewer).
  - The notifications list page.
  - Recent events on the device card, the project page's asset side panel and the project page.
- **Integration health:** the events job card, events calls in the budget panel, and the "events switched off" message.

**Out of scope / later** (pointer: `docs/13-roadmap-future.md`; none of these block or are blocked by this plan):
- The per-asset, per-site and single-event DATOMS paths in the product. They stay CLI only (ADR 0015 §1).
- The DATOMS events **feed** (Q81 c). When it comes, it is an amendment of ADR 0015 and a connector change.
- Pairing a `violation` with its `revocation`, durations, "active alarms", acknowledgement and Nexus severities. These are derived values (hard rule 1; Q76 (c) was not chosen).
- Nexus-made alerts or thresholds of any kind. Out of scope (CLAUDE.md).
- Category colours or groupings. If wanted later, a `status_map`-style data table, not code (ADR 0015 §6).
- Email, Teams or phone push notifications. Reports or exports of events (reports are out of scope).
- Full-text search over event messages.
- A one-off backfill beyond `events.backfill_days` (a later CLI task).
- Live push `event.created` before S4-02 exists (task D21-04f waits for it).
- BIM zone, level and building links on events (phase 3; the columns stay NULL).

## 2. Task table

| Backlog ID | Task | Agent | Files / folders touched | Depends on | Acceptance check | Requirement IDs |
|---|---|---|---|---|---|---|
| **D21-03a** | Docs: put the ADR 0015 scope decision into the docs (no code) | architect | `docs/00-README.md`, `docs/02-requirements-phase1.md`, `docs/scope/api-availability.md`, `docs/source/backlog.md`, `docs/open-questions.md`, `docs/adr/0010-…`, `docs/adr/0012-…`, `docs/adr/0014-…` | Ahmed merges ADR 0015 | §8 edits "D21-03a" applied word for word; no "Not built (ADR 0014)" text remains for R-40, R-41, S6-04, S6-08 or the alert parts of R-23, R-33, S4-07, S6-07; `pnpm lint` (markdown format) passes | R-23, R-33, R-40, R-41 |
| **D21-03b** | DATOMS client: Customer Events list endpoint, zod mapping to `SourceEvent`, `events` budget group, synthetic fixtures, CLI command | datoms-integration | `packages/datoms-client/src/{mapping,api,client,budget,fixtures,index}.ts`, `packages/datoms-client/fixtures/events-*.json`, `packages/datoms-client/scripts/` (`live.ts`, `guards.ts`, `record.ts`), `packages/datoms-client/test/`, `docs/07-datoms-integration.md` §2.5, §4 | D21-01 (per-group pause P3; CLI-only guard P21) | Field names only in `mapping.ts` (grep test); every reference field maps; unknown category / trigger / entity type pass through; invalid events and elements counted; budget refuses the 31st call in 5 min at share 1.0 and the 4th at 0.1; a 429 on `events` leaves `bulk` callable; fixtures marked synthetic | R-40, N-07, N-11 |
| **D21-03c** | Connector seam: `SourceEvent` type and `SourceConnector.readEvents?()`; DATOMS connector and fake connector implement it | datoms-integration | `packages/connectors/core/src/{connector,types,index}.ts`, `packages/connectors/datoms/src/connector.ts`, `packages/testing/` (fake connector), tests | D21-03b | The worker can read events through the interface without importing `@nexus/datoms-client`; the fake connector serves scripted windows and errors; abort signal honoured between pages | R-40 |
| **D21-03d** | Migration 0015 and shared rules: `events.*` settings, worker grant narrowed to the link columns, fill-once trigger, settings classified deploy-only, `events_sync` run details schema, `redactEventPositions` | database (+ backend-api for `packages/shared`) | `db/migrations/0015_customer_events.sql`, `db/schema.sql`, `db/roles.sql`, `db/seeds/dev-datoms-scope.sql` (or `dev-settings.sql`), `db/test/`, `packages/shared/src/{settings,sync-run,event-redaction,index}.ts`, `packages/shared/src/schemas/admin-integrations.ts` (`SYNC_RUN_JOBS`), `docs/06-database.md` §3, §9 | none (parallel with D21-03b) | `pnpm db:check` green (0001 to 0015); worker cannot UPDATE any DATOMS column (42501) and cannot change a set link column (trigger, 42501); API role cannot write `events.*` settings (0011 trigger); settings classification test passes; redaction truth table passes | R-40, N-06, N-07, N-10 |
| **D21-03e** | Worker events store: resolve asset / site / project, upsert by event id (fill-once links), redaction before write, hourly resolve pass, integrity check | datoms-integration (+ database review) | `apps/worker/src/events/` (`events-store.ts`, `event-resolver.ts`, `events-rules.ts`), `apps/worker/test/`, `docs/06-database.md` §4 | D21-03c, D21-03d | Reading the same window twice writes nothing new; an unknown asset's event is stored unresolved, then linked by the next sweep or the resolve pass; site event takes the active link's project; position elements of withheld / unreviewed / unknown categories never reach the database; `event_time_changed` warning on a changed time | R-40, R-03, N-06 |
| **D21-03f** | Worker `events-sync` job: schedule, windows, cursor, sweep, catch-up, pacing, 403 switch-off, narrowed auth gate, early catalogue request, back-month partitions, `sync_run` | datoms-integration | `apps/worker/src/jobs/events-sync.job.ts`, `apps/worker/src/events/` (`events-runner.ts`, `events-windows.ts`, `events-settings.ts`, `events-state.ts`), `apps/worker/src/jobs/{datoms-auth-gate,jobs.module}.ts`, `apps/worker/src/maintenance/run-maintenance.ts`, `apps/worker/src/budget/api-call-store.ts` (mode to group, if D21-01 has not done it), `apps/worker/test/`, `docs/07` §4, §5, `docs/06` §4, `docs/05` (worker tree) | D21-03e, D21-01 | Fixtures run: one call per tick at steady state, sweep hourly, budget table of ADR 0015 §2 reproduced by a simulated 24 h clock (≤ 1,600 calls, ≤ 8 per 5 min, ≤ 70 per hour); 403 from events switches off only this job (the live poll keeps running) and the health warning appears; 401 still pauses all; leader loss aborts between pages | R-40, R-61, N-03, N-07, N-11 |
| **D21-03g** | Integration health: events job card, events calls in the budget panel, "events switched off" message | backend-api + frontend | `apps/api/src/modules/integrations/` (health repository and DTO), `packages/shared/src/schemas/admin-integrations.ts` (`eventCalls`), `apps/web/src/features/admin/integrations/`, `apps/api/openapi.json`, `apps/web/src/api/schema.d.ts`, tests, `docs/10` (health row), `docs/11` (integration health screen) | D21-03d (job name and details), D21-03f (for real rows; seeded rows suffice for tests) | Card `events_sync` shows last run, windows, inserted / unresolved counts and warnings; `events_forbidden` and `events_disabled` show the plain-words message; budget panel shows events calls per window; no cap or percentage invented | R-61 |
| **D21-04a** | Events API, read side: `GET /v1/events` (filters project, asset, category, window, cursor) and `GET /v1/assets/{assetId}/events`; scope by period; redaction at read; DTOs and OpenAPI | backend-api | `apps/api/src/modules/events/` (module, controller, service, repository, `event-scope.ts`), `apps/api/src/app.module.ts`, `packages/shared/src/schemas/events.ts`, `apps/api/openapi.json`, `apps/web/src/api/schema.d.ts`, `apps/api/test/events-*.test.ts`, `db/bench/screens.ts`, `docs/10`, `docs/08` §3, §4, `docs/05` (API tree) | D21-03d (grants, redaction helper). Tests insert events directly, so the worker tasks are not needed. | Scope matrix (§3, D21-04a tests) passes; out-of-scope `projectId` and invisible `assetId` give 404 with one body; unresolved events never returned; window > 92 days or bad cursor → 422; default-deny test passes; OpenAPI regenerated; bench p95 < 300 ms on 1 M events | R-40, R-41, R-23, R-33, R-03, N-04, N-06 |
| **D21-04b** | Events API, read state: `GET /v1/events/unread-count`, `POST /v1/events/read`, `unread=true` filter | backend-api | `apps/api/src/modules/events/` (`read-state.repository.ts`, controller), `packages/shared/src/schemas/events.ts`, OpenAPI files, `apps/api/test/events-read-state.test.ts`, `db/bench/screens.ts`, `docs/10` | D21-04a | Mark one, mark all (global and per project), idempotent; invisible or mismatched items ignored; marker never moves back or into the future; count capped at 100 (`capped: true`) and limited to `events.unread_window_days`; bench p95 < 300 ms for 20 projects / 30 days on 1 M events | R-41, R-03, N-04 |
| **D21-04c** | Web: restore the Notifications nav item, the `/notifications` route and the header bell (unread count) | frontend | `apps/web/src/app/navigation.ts`, `apps/web/src/app/router.tsx`, `apps/web/src/app/layout/{Header,NotificationBell}.tsx`, `apps/web/src/features/events/index.ts` (route export), `apps/web/src/api/queries/useEvents.ts` (count), `apps/web/test/{nav-by-role,notification-bell}.test.tsx`, `apps/web/e2e-nav/`, `docs/11` (navigation), `docs/05` (routes, web tree) | D21-04b (contract; MSW until merged) | The item and the bell show exactly for roles with `events.read` (viewer: neither, and `/notifications` is not-found); badge hidden at 0, "99+" when capped; accessible name "Notifications, n unread"; count polled every 60 s only while visible; 44 px targets; nav fits or scrolls at 390 px | R-41, R-04, N-09 |
| **D21-04d** | Web: Notifications list page (filters in the URL, paging, mark read / mark all read, rows as reported) | frontend | `apps/web/src/features/events/` (`NotificationsPage.tsx`, `components/`, `hooks/`), `apps/web/src/components/data/{EventItem,RuleParamsTable}.tsx`, `apps/web/src/api/queries/useEvents.ts`, `apps/web/src/test/events.ts` (MSW), `apps/web/test/notifications.test.tsx`, `docs/11` (new "Notifications" section) | D21-04b, D21-04c | Every field shown as returned with "—" for missing; unknown category shown raw; both violation and revocation rows shown, never paired; filter options from the data; URL reproduces the view; completeness note shown; position-withheld notice; axe clean; phone cards at 390 px | R-40, R-41, N-08, N-09 |
| **D21-04e** | Web: recent events on the device card, the asset side panel and the project page | frontend | `apps/web/src/features/equipment/DeviceCardPage.tsx`, `apps/web/src/features/project/` (side panel, right column), `apps/web/src/components/data/EventItem.tsx` (shared), `apps/web/src/api/queries/useEvents.ts`, `apps/web/test/{device-card,project-page}.test.tsx`, `docs/11` (device card, project page) | D21-04a, D21-04d (shared `EventItem`) | Without `events.read`: no section and no request; with it: the newest 10 (card) / 5 (panel, project) events as reported, a link to `/notifications` with the filter; "No events recorded" when empty; refreshed every 60 s while open | R-23, R-33, R-40 |
| **D21-04f** | Live push `event.created` to `project-events:{id}` (joined only with `events.read`) after each events run (later) | backend-api / datoms-integration | `apps/worker/src/publish/`, `apps/worker/src/events/events-runner.ts`, `apps/web/src/live/`, `docs/10` (live push), `docs/11` (live updates) | **S4-02** (Web PubSub), S4-06, D21-03f | Message carries ids, times and category only, ≤ 200 per message, never to `portfolio` (test); an open project page refetches its recent events on the message; access revocation closes it like other project messages | R-22, R-40 |
| **D21-04g** | QA: end-to-end, performance and rule-4 checks; live contract check once Q77 gives a key | qa | `apps/web/e2e-api/notifications.spec.ts`, `db/bench/screens.ts` (if not done), `tests/load/` (bell scenario), `tests/contract/` (events shape), `docs/14` (checklist line), `docs/06` §6c (bench rows) | D21-04a to D21-04e, D21-03f | §7 QA plan passes; results pasted in the PR | N-04, N-07, R-40, R-41 |

**Estimate:**

| Task | Effort | Days |
|---|---|---|
| D21-03a | XS | 0.5 |
| D21-03b | M | 2 |
| D21-03c | S | 1 |
| D21-03d | S | 1.5 |
| D21-03e | M | 2 |
| D21-03f | M | 3 |
| D21-03g | S | 1 |
| D21-04a | M | 3 |
| D21-04b | M | 2 |
| D21-04c | S | 1 |
| D21-04d | M | 3 |
| D21-04e | S | 1.5 |
| D21-04f | S | 1 (later) |
| D21-04g | M | 2 |

- **About 24.5 days in total.**
- **Backend:** about 15.5 days (Ahmed and the agents).
- **Frontend:** about 6.5 days (the colleague).
- **QA:** 2 days.
- The critical path to a usable screen is D21-03d → D21-04a → D21-04b → D21-04c/d. The API can be built and tested on seeded rows **before** the worker tasks finish.

## 3. Task details

### D21-03a · Docs: the scope decision (architect, XS)
- **Steps:**
  1. Apply the "D21-03a" edits of §8 exactly.
  2. Do not touch behaviour docs (`06`, `07`, `10`, `11`). They change with the task that changes the behaviour (rule 11).
- **Migration:** none.
- **Tests:** markdown format (`pnpm lint`).
- **Acceptance:** as in the table. Q76's status cell points at ADR 0015 and this plan. The new questions (§9) are added with the next free numbers.

### D21-03b · DATOMS client: Customer Events (datoms-integration, M)

**Steps**
1. **Path and request (`src/mapping.ts`, `src/api.ts`).**
   - `EVENTS_LIST_PATH = '/events'`.
   - `eventsListQuery({ from, to, page, limit })` always sends `from` and `to` as UTC ISO with `Z`, `page`, and `limit = 1000`. It never sends `category`: the worker reads every category.
   - A known parameter is never repeated (a repeat is a 400 at DATOMS).
   - The window is checked before sending: `from <= to`, at most 31 days, not older than 365 days. A bad window throws a client error before any network call.
2. **Response schema (zod in `mapping.ts`).**
   - Envelope: `data[]`, `pagination { page, limit, total, total_pages, total_capped }`, `window { from, to }`.
   - Event:

     | Field | Rule |
     |---|---|
     | `id` | 1 to 64 of `[A-Za-z0-9_-]`; else the event is invalid |
     | `generated_at` | a real date, year ≥ 2000, not more than 10 minutes in the future; else invalid |
     | `recorded_at` | as for `generated_at`, or absent |
     | `category`, `trigger_type` | text ≤ 64 after `sanitizeText`; absent when too long, never cut; any value accepted |
     | `entity_type` | text ≤ 32 |
     | `entity_id` | the asset-id rule of `07` §4 item 14 |
     | `rule_template_name` | text ≤ 512 or null |
     | `message` | text ≤ 4,096 or `""` |
     | `rule_params` | array of at most 100 elements (see below) |

   - Each `rule_params` element:
     - `param`: a parameter key, using the key rule of `07` §4 item 14.
     - `value` and `threshold`: number, text ≤ 256, boolean or null.
     - `operator`: text ≤ 16 or null. Any value is accepted ("gt", "lt", "eq" or a new one).
     - `unit`: text ≤ 32 or null.
     - An invalid element is dropped and counted (`paramsDropped`).
   - An event over 16 KB is invalid.
   - Output: `SourceEvent` (Nexus names, see D21-03c) plus `{ invalid, paramsDropped }` per page.
3. **Client (`src/client.ts`, `src/api.ts`).**
   - `listEvents(window, { signal })` yields one page at a time (the paging walker of `07` §4 item 1). It reports `totalCapped` so the caller can split.
   - Endpoint name `ENDPOINT_EVENTS = 'events.list'`.
   - On 504 it raises a typed `DatomsWindowTooSlowError` (the job halves the window).
   - On 403 it raises a typed error that carries the endpoint, so the worker can tell an events 403 from an assets or bulk 403 (P14).
4. **Budget (`src/budget.ts`).**
   - Add the group `events` to `CallGroup`, with `EVENT_WINDOWS = [{ '5m', 30 }, { '1h', 300 }, { '24h', 4_000 }]` (request counts, × the effective share) and `EVENTS_MAX_CONCURRENT = 1` (DATOMS allows 2; Nexus uses 1).
   - Read `X-RateLimit-*` as the truth ("seconds until the tightest window admits another call").
   - A 429 pauses **only** `events` until `Retry-After` (needs D21-01 P3).
   - Restore from `integration.api_call` per group.
5. **Fixtures (`fixtures/`).** Synthetic, made from the reference sample (§5 "Sample response"), each with `meta.synthetic = true` and `meta.source = "docs/source/datoms-api-v4.md §5 sample"`:
   - `events-list-page1.json` and `events-list-page2.json` (paging).
   - `events-list-empty.json`.
   - `events-list-capped.json` (`total_capped: true`).
   - `events-403.json`.

   The files use the asset ids of the existing fixtures, so entities resolve, plus one unknown id. Together they contain:
   - a `violation` / `violation` event with a `rule_params` element (the sample's `temp`, 4.8 > 4 °C);
   - an `activity` / `revocation` event with `[]`;
   - a `fault` event;
   - a `maintenance` event;
   - an unknown category `inspection` and an unknown trigger type `escalation`;
   - a site event (`entity_type: "site"`, the GHAFWOODS site id already in the fixtures);
   - an unknown `entity_type`;
   - `rule_template_name: null` with `message: ""`;
   - a message with control and bidi characters;
   - a `lat` element on a Car (withheld) asset and on a DG (reviewed) asset;
   - an over-long message;
   - a malformed element;
   - two events with the same id and time (a duplicate across pages).

   `createFixtureFetch` routes `GET /events` by its `page` query parameter (file names still match `^[A-Za-z0-9._-]+\.json$`).
6. **CLI (`scripts/live.ts`, `scripts/guards.ts`).**
   - `events --hours N` (N ≤ 24): one window, at most 2 pages, then stop.
   - `record events` stores a response through the fixture redaction: positions in `rule_params` rounded or removed by category, as for assets (`07` §4 item 19). It also **removes `message` and `rule_template_name` for withheld categories**, because free text may name a place (Q87).
   - The per-asset, per-site and single-event paths stay CLI only, behind the guard added by D21-01 (P21). `test/boundaries.test.ts` fails if `apps/` mentions them.
7. **Docs:** `docs/07`:
   - a new §2.5 "Customer Events" (path, query, fields, limits, `events_read`, the 365 and 31 days, the "not a complete copy" sentence);
   - §4: item 2 gets the `events` group, plus a new item "events calls" (one at a time, never `category`, explicit window);
   - §1: the auth row (`events_read`).

**Tests:** `test/events-mapping.test.ts`, `test/events-api.test.ts`, `test/budget.test.ts` (events windows, the share, the per-group 429), `test/boundaries.test.ts`, and the fixture redaction test.

**Acceptance:** as in the table, plus `DATOMS_LIVE=false` never opens a socket (existing test extended).

### D21-03c · Connector seam (datoms-integration, S)

**Steps**
1. `packages/connectors/core/src/types.ts` gets:
   - `SourceEvent { externalId, occurredAt, recordedAt?, category?, triggerType?, entityType?, entityExternalId?, ruleName: string | null, message: string | null, ruleParams: SourceEventParam[] }`
   - `SourceEventParam { param, value, operator, threshold, unit }`
   - `SourceEventWindow { from, to }`
   - `SourceEventPage { events, totalCapped, invalid, paramsDropped }`
   
   The old unused `SourceAlert` is kept for compatibility and marked deprecated, or removed if nothing imports it; the task checks.
2. `SourceConnector.readEvents?(window, { signal }): AsyncIterable<SourceEventPage>` is optional, so a source without events needs no change.
3. `packages/connectors/datoms/src/connector.ts` implements it with `listEvents`.
4. `packages/testing`: the fake connector serves scripted pages and errors (403, 429, 504, `totalCapped`) per window.
5. Fix the `listSites?()` comment in `connector.ts` ("DATOMS has none…" is wrong since the 21 Oct reference).

**Migration:** none.

**Tests:** connector unit tests (abort between pages, error types pass through).

### D21-03d · Migration 0015 and shared rules (database + backend-api, S)

**Migration `db/migrations/0015_customer_events.sql`** (up and down; `db/schema.sql` updated to match; Kysely types unchanged, check with `db:check`).

1. **Settings** (insert in the migration and in the `db/schema.sql` seed block):

   | Key | Value | Description (short) |
   |---|---|---|
   | `events.enabled` | `true` | Read DATOMS Customer Events (ADR 0015). The dev seed sets false. |
   | `events.poll_interval_seconds` | `60` | Poll interval of the recent window. Minimum 60. |
   | `events.lookback_minutes` | `15` | Re-read this much before the last window (late `recorded_at`). 1 to 1,440. Q81 (d). |
   | `events.sweep_interval_minutes` | `60` | How often the last `events.sweep_hours` are read again. 0 = off; else 15 to 1,440. |
   | `events.sweep_hours` | `24` | Length of the sweep window. 1 to 168. |
   | `events.backfill_days` | `7` | Furthest catch-up after an outage or on the first run. 1 to 31. |
   | `events.max_calls_per_tick` | `3` | DATOMS events calls per tick. 1 to 5 (security review L3). Order as built: a window being read page by page, catch-up oldest first, the poll, then the sweep, which keeps one call when due (docs/07 §5). |
   | `events.forbidden_retry_minutes` | `60` | After a 403 (no `events_read`), try again this often. 15 to 1,440. |
   | `events.unread_window_days` | `30` | The bell and `unread=true` count only events this recent. 1 to 365 (read by the API). |

   - Also update the description of `retention.event_days`: "Nexus keeps its copy of source events this many days (ADR 0015; DATOMS keeps 365). Floor 730 in the database."
   - Update the `events.event` comments in `schema.sql`: `category` and `source_state` (`trigger_type`) are "as reported"; `severity` and `cleared_at` are "never set for DATOMS (ADR 0015)".
2. **Grant narrowing** (`db/roles.sql`, re-applied after migrations):
   - `REVOKE UPDATE ON events.event FROM nexus_worker;`
   - `GRANT UPDATE (asset_id, project_id) ON events.event TO nexus_worker;`
   - Replace the comment: events never change; the worker fills only the links.
3. **Fill-once trigger:**
   - `events.guard_event_worker_update()`, a BEFORE UPDATE FOR EACH ROW trigger on `events.event` (allowed on a partitioned table in PostgreSQL 16).
   - When the session is a member of `nexus_worker` (role **membership** of `current_user` and `session_user`, the 0011 pattern, never a name compare), it refuses with 42501 any change of `asset_id` or `project_id` whose old value is not NULL.
   - Members of `nexus_migrator` pass.
4. **Down:** delete the nine settings, restore the old `retention.event_days` description, drop the trigger and the function. The grants follow `db/roles.sql` (state the manual restore of the old column list in the down header).

**Dev seed:**
- In `db/seeds/dev-datoms-scope.sql` (or `dev-settings.sql`, whichever holds the dev budget share), set `events.enabled = false`, `events.poll_interval_seconds = 600`, `events.sweep_interval_minutes = 360` and `events.max_calls_per_tick = 1`.
- Apply them only while the values still hold their production defaults (the existing pattern).

**Shared (`packages/shared`)**
1. `settings.ts`: the nine keys are added to `DEPLOY_ONLY_SETTING_KEYS`, and a typed `parseEventsSettings()` validates them with the ranges above. An invalid value falls back to the default and logs the key name only.
2. `sync-run.ts`:
   - `eventsSyncDetailsSchema`:
     - `job: 'events_sync'` and `mode` (`live` or `fixtures`)
     - `windows[{ kind: poll | sweep | catchup, from, to, pages, complete }]` (at most 20)
     - `calls`, `received`, `inserted`, `alreadyStored`, `linked`, `unresolved`, `invalid`, `paramsDropped`, `positionRedacted`, `historySkipped`, `timeChanged`, `readThrough`, `state` (`on`, `forbidden`, `disabled`)
     - `warnings[]` with the codes `events_forbidden`, `events_disabled`, `unresolved_entities`, `history_skipped`, `window_shrunk`, `total_capped`, `invalid_events`, `event_time_changed`, `backfill_limited`
   - Add it to `syncRunDetailsSchema`.
3. `schemas/admin-integrations.ts`: `events_sync` is added to `SYNC_RUN_JOBS`.
4. `event-redaction.ts`: `redactEventPositions(event, locationShown: boolean, { categoryWithheld })` applies ADR 0015 §7. It returns the event without position-key elements (`isLocationKey`) when `locationShown` is false, and with `message` set to null when at least one element was removed (the rule name is kept). It also returns `{ positionParamsRemoved, messageWithheld }`.
   - **Security review M1 (as built):** when `locationShown` is not `true`, `containsCoordinates` also checks the message, the rule name and every text `value` / `threshold` (decimal pairs, degree and DMS forms, a position word followed by a number) and nulls a match (`positionValuesRemoved`, `ruleNameWithheld`); and `categoryWithheld` (from `eventLocationDecision`, true for a withheld category or an unreadable withheld list) withholds the whole message until Q87 is answered. `geofence`, `fence`, `address` and `altitude` are position words (`LOCATION_KEY_TOKENS`, also bound by `locationKeySql`).
   - **Re-check (as built):** M-a: `containsCoordinates` also finds pairs of any precision (first number a latitude, bounded separators), hemisphere forms, camelCase and suffixed position words, plus codes, what3words, MGRS, UTM and DMS without a degree sign; the accepted over-matches are listed in ADR 0015 §7. M-b: for a withheld category all free text (message, rule name, text values) is withheld, and the rule name goes with the message when a position element was removed. L-a: an asset of unknown category counts as withheld. L-c: `categoryWithheld` wins over `locationShown = true`. L-d: `parseEventsSettings` also falls back to both poll defaults when `lookback_minutes * 60 / poll_interval_seconds > 48`.
   - **Backlog (re-check):** if DATOMS sends keys such as `modbus_address` or `slave_address`, add an exact-key exception list next to `LOCATION_KEY_TOKENS` (shared with `locationKeySql`) rather than removing the `address` or `fence` tokens.
   - **Backlog (re-check):** the `events.event_read` partition loop in `db/roles.sql` still walks `pg_inherits`; switch it to `pg_partition_tree`, like the `events.event` and `asset_location_history` loops.
   - **Settings (security review L3, as built):** `events.max_calls_per_tick` is 1 to 5, and `parseEventsSettings` falls back to both sweep defaults when `sweep_hours * 60 / sweep_interval_minutes > 48`.
   - **One link (security review L1, as built):** CHECK `event_one_link_check (asset_id IS NULL OR project_id IS NULL)`, and the worker branch of the trigger refuses setting both links (42501). **Partitions (L2):** `db/roles.sql` revokes INSERT, UPDATE, DELETE and TRUNCATE on every `events.event` partition from both app roles.
   - It is pure and has a truth table: reviewed, withheld, unreviewed, unknown and null category; site; unresolved; zero, one and several position elements; non-position elements kept; nested values never inspected (rule_params values are scalars).

**Tests:**
- `db/test/` (grant and trigger: the worker updates `category` → 42501; sets a NULL `asset_id` → ok; changes a set one → 42501; the migrator passes; the API role writes an `events.*` setting → 42501).
- The settings classification test, and `packages/shared` unit tests.

**Docs:** `docs/06` §3 (a new item: events immutable, fill-once links), §9 (worker grant), the settings list in §4 (maintenance row).

### D21-03e · Worker events store (datoms-integration, M)

**Steps (`apps/worker/src/events/`)**
1. **`event-resolver.ts`:**
   - Per page, one query for the asset entities: `core.asset` by `(source_system, external_id = ANY($ids))`, retired included, returning `id` and `source_type_id`.
   - One query for the site entities: the active `core.project_source` (`unlinked_at IS NULL`, same `source_system`) returning `project_id`. Identity only; never a name match.
   - Read the two privacy lists once per run (`privacy.location_reviewed_category_ids`, `privacy.location_withheld_category_ids`) and compute `isLocationShown` per asset (the worker's existing helper). An unreadable list means not shown (fail closed).
2. **`events-rules.ts` (pure):**
   - Builds the row from `SourceEvent`: the columns of ADR 0015 §3.1. `title` = `ruleName ?? ''` **after** redaction, **never the message** (D21-03d security review L5: a future text search must not reach a message whose location is not shown).
   - `payload` = `{ entityType, entityExternalId, recordedAt, ruleName, ruleParams, redaction? }`.
   - It applies `redactEventPositions` with `eventLocationDecision` (`locationShown` and `categoryWithheld`).
   - It decides the links: asset → `asset_id`; site → `project_id`; otherwise both NULL (unresolved).
3. **`events-store.ts`:** one transaction per page (at most 1,000 events). It checks the term signal first (`07` §4 item 22).
   - **Time limit (D21-04h security re-check Low-1):** no DATOMS call or other network await inside the transaction; `SET LOCAL idle_in_transaction_session_timeout = '10s'`; before COMMIT, a transaction with `clock_timestamp() - now() > 90 s` is rolled back (`EVENTS_STORE_MAX_TRANSACTION_MS`, `EventsStoreError` reason `too_slow`), the run warns `store_too_slow` (count, error log once per change) and the tick stops there: no new forward window and no sweep in that tick, and the page is read again next tick (a resumed `forwardWalk` goes on from that page; QA G2, re-check 4). 90 s stays under the API's 120 s "as of" margin (`EVENTS_AS_OF_MARGIN_SECONDS`, D21-04h): a later commit could add rows that "Mark all read" already covers.
   - Partition guard: drop rows older than the oldest `events.event` partition (read once per run from the catalog, as the live poll does) and count them `historySkipped`.
   - `INSERT INTO events.event (...) SELECT … FROM unnest(...)`, then `ON CONFLICT (source_system, external_id, occurred_at) DO UPDATE SET asset_id = COALESCE(events.event.asset_id, EXCLUDED.asset_id), project_id = COALESCE(events.event.project_id, EXCLUDED.project_id) WHERE (events.event.asset_id IS NULL AND EXCLUDED.asset_id IS NOT NULL) OR (events.event.project_id IS NULL AND EXCLUDED.project_id IS NOT NULL)`.
   - Use `RETURNING (xmax = 0)` to count `inserted` against `linked`.
   - `lock_timeout` 5 s and `statement_timeout` 30 s.
4. **Integrity check:** before inserting, look up the page's ids in the last two monthly partitions with a different `occurred_at`. Count `timeChanged` and add the warning `event_time_changed`. The row is still inserted (both are DATOMS facts).
5. **Resolve pass (`resolveUnlinked`, hourly with the sweep):**
   - One `UPDATE events.event e SET asset_id = a.id FROM core.asset a WHERE e.asset_id IS NULL AND e.project_id IS NULL AND e.occurred_at >= now() - backfill_days AND e.payload->>'entityType' = 'asset' AND a.source_system = e.source_system AND a.external_id = e.payload->>'entityExternalId'`.
   - The same for site events through the active `core.project_source` link.
   - At most 10,000 rows per run (`LIMIT` via a CTE).
   - Redaction **cannot** be relaxed by this pass. A row stored redacted stays redacted.
6. **Events are never deleted or rewritten.** There is no UPDATE of any DATOMS column (the grant enforces it).

**Migration:** none (0015 is D21-03d).

**Tests (worker, test database as `nexus_worker`):**
- insert; re-insert (no change); fill-once; unresolved, then linked by a re-read; unresolved, then linked by the resolve pass;
- a site event, linked and unlinked; a retired asset; the partition guard; the time-changed warning;
- the redaction truth table through the store, so position elements are never in `payload`;
- hostile text stored cleaned; a 1,000-event page in one transaction under 1 s.

**Docs:** `docs/06` §4: a new "Events sync" row; remove the "Alerts (in the live poll)" row and the words "`events.event` (alerts from the bulk rows…)" from the live-poll row.

**Carried forward from the D21-03b security review (2026-12-07):**
- Redact **before** any write or log: no event text, rule parameter or position reaches a log line, a metric, `sync_run.details` or a table before `redactEventPositions` has run.
- `operator` and `unit` of every rule parameter are null for a withheld category (and for an unknown asset or category), as in `redactFixtureEvents`.
- `title` comes from the **redacted** rule name only (never the message, never the raw rule name).
- Never log Postgres error details for an events page (`detail`, `where`, parameters): they can carry the row values. Log the SQLSTATE code and the page counts only.
- Test: the synthetic Car `46493` and DG `43512` events carry a `lat` element; the stored rows must show it as redacted (no `lat` element in `payload`, the `redaction` marker present).
- Every events write transaction (a page, the resolve pass) stays under 90 s, or is rolled back before COMMIT (D21-04h security re-check Low-1, step 3 above): the API reads events as of its read transaction's start minus 120 s.

### D21-03f · Worker `events-sync` job (datoms-integration, M)

**Steps**
1. **`events-settings.ts`:** read `events.*` at every tick (`parseEventsSettings`). `events.enabled = false` writes one `skipped` run with `events_disabled` when the state changes, then nothing.
2. **`events-state.ts`:** `integration.cursor` (`datoms` / `events_sync`) holds `{ readThrough, sweep: { lastFinishedAt, to?, nextPage? }, forbiddenSince?, lastForbiddenTryAt? }`.
   - Validated with zod. A damaged value is replaced and warned (`cursor_invalid`), as the rollup job does.
   - Saved after every complete window and every sweep page.
3. **`events-windows.ts` (pure, injectable clock):**
   - Builds the tick plan: catch-up windows of ≤ 24 h from `max(readThrough − lookback, now − backfill_days)` (warning `backfill_limited` when `readThrough` is older), then the poll window, then the sweep (when due; as built after the security re-check N2 it keeps one call and does not wait for the catch-up, docs/07 §5).
   - Budget of `max_calls_per_tick` calls.
   - `now` is the database clock (`clock_timestamp()`).
   - First run (no cursor): catch-up from `now − backfill_days`.
4. **`events-runner.ts`:**
   - Executes the plan through `connector.readEvents`, writes each page with the store, and moves `readThrough` after each complete window.
   - `total_capped`: split the window in two and re-plan.
   - `DatomsWindowTooSlowError` (504): halve, down to 1 h, warning `window_shrunk`; below that, fail the run.
   - Budget refusal: stop the tick (`skipped` if nothing was read, `partial` otherwise).
   - Unknown entities: call `CatalogueSyncJob.requestEarlyRun()` (the existing at-most-every-5-minutes rule).
   - After the sweep: `resolveUnlinked`.
   - Write the `sync_run` row (`job = 'events_sync'`, typed details, `lag_seconds = now − readThrough`, `api_calls`).
5. **`events-sync.job.ts`:** registered in `jobs.module.ts`.
   - The same scheduler rules: leader only, no overlap, the next run one interval after the previous one finished, the interval times the events budget slow-down (×2, ×5 above 80%).
   - `refreshBudgetShare('events')` first (`07` §4 item 18).
   - `DATOMS_LIVE=false` uses the fixtures.
   - Outside prod with `DATOMS_LIVE=true`: the job calls DATOMS only when the worker's environment has **`DATOMS_EVENTS_NONPROD=true`** and `events.enabled = true` (D21-03d security review L4, ADR 0015 §2: an explicit opt-in that does not depend on database values). Otherwise it records `events_disabled` and reads nothing. The events list has no id mode, so the poll subset cannot limit it: say so in `07` and keep dev off by default. Test: `APP_ENV=dev`, `DATOMS_LIVE=true`, `events.enabled = true` and no `DATOMS_EVENTS_NONPROD` makes no events call.
   - `DATOMS_EVENTS_NONPROD` is parsed in the worker env schema as a strict `'true' | 'false'` enum (default `'false'`; any other value fails the boot), and the worker logs once at boot whether it is on. It is never set in the default dev pipeline, the GitHub Actions workflows or the Bicep app settings: a developer sets it by hand for a live check (D21-03d security re-check).
6. **403 switch-off (`datoms-auth-gate.ts`, P14):**
   - The gate trips only on 401, or on a 403 whose endpoint is `assets.list` or `telemetry.bulk`.
   - An events 403 sets `forbiddenSince`, writes a `skipped` run with `events_forbidden` and logs `nexus.datoms.events_forbidden` once per state change.
   - The job then tries one call every `events.forbidden_retry_minutes`. The first success clears the state and logs once.
   - The live poll, asset-state and catalogue jobs are untouched.
7. **Maintenance (`run-maintenance.ts`):** for `events.event` and `events.event_read`, create monthly partitions from the month of `now − events.backfill_days` (in addition to "this and the next 2 months"). Same functions, same clamps.
8. **`api-call-store.ts`:** the mode `events` maps to group `events` on restore and in health sums (skip if D21-01 already did it).

**Migration:** none.

**Tests (worker, fake connector and fixtures, fixed clock):**
- steady state: one call a minute and one window;
- the sweep runs hourly and is paced over ticks;
- catch-up after 3 days: windows ≤ 24 h, oldest first, `readThrough` moves;
- `backfill_limited` after 10 days down;
- total_capped split; 504 shrink;
- 403: the events job is off, the live poll still polls in the same test, health details show `events_forbidden`, and it retries after 60 min;
- 401: the shared pause; 429 on events: the bulk poll is not paused;
- budget skip; leader loss mid-window (pages written stay, `readThrough` does not move past an incomplete window);
- restart restores the cursor and the budget;
- **a simulated 24 h run reproduces ADR 0015 §2** (≤ 1,600 calls, never more than 8 in 5 min, ≤ 70 in an hour at 1 to 3 sweep pages; the busy-day script stays ≤ 15 in 5 min);
- **the same simulation at the most aggressive in-range settings** (D21-03d security review L3: `poll_interval_seconds` 60 with `lookback_minutes` 48 (48 re-reads, the poll cross-field limit of L-d), `sweep_interval_minutes` 15 with `sweep_hours` 12 (48 re-reads, the cross-field limit), `max_calls_per_tick` 5, `backfill_days` 31), at share **1.0 and 0.1**, asserts at most **90%** of each events cap (5 min, 1 h, 24 h) in every window;
- **rule 4:** API traffic does not change the number of `events.list` rows in `integration.api_call` (the API has no DATOMS dependency; the existing boundary test is extended to the events module).

**Docs:**
- `docs/07` §5: a new `events-sync` row, and remove "There is no separate `events-sync` job" and "alerts (no alert field is mapped yet…)".
- `docs/07` §4: item 23, the auth gate wording.
- `docs/06` §4: maintenance row (back-month event partitions).
- `docs/05`: the worker tree (`events/`, `jobs/events-sync.job.ts`).
- `docs/03` §4.2 if it says alerts come from the bulk rows.

**Carried forward from the D21-03b security review (2026-12-07):**
- Use **one** connector handle (one `DatomsApi`, one budget tracker and one events queue) for every events call of the worker, so the one-at-a-time rule and the events budget hold across jobs.
- Count real calls: `api_calls` and any per-tick limit add up `SourceEventPage.attempts` and the `attempts` of each thrown error (0 for the page cap or a budget refusal before any request; 1–2 when a long Retry-After ended the page), never "one per page".
- **Move `readThrough` to the smallest `SourceEventPage.readTo` of a complete walk, never to the requested `to`** (security re-check N1): DATOMS clamps a `to` later than its now, so a poll window may have been read only up to then.
- **Never advance `readThrough` after an incomplete walk.** `DatomsEventsWalkIncompleteError` (any `reason`), an abort, or any other error leaves the window unread; pages already written stay (inserts are idempotent) and the window is read again. A capped page (`totalCapped`) ends the walk: split the window and re-plan. `DatomsWindowTooSlowError` with `timedOut = true` (Nexus's own 30 s timeout) halves the window like a 504.
- The live poll's slow-down reads `slowdownFactor('bulk')` only; the events job uses `slowdownFactor('events')`.

### D21-03g · Integration health (backend-api + frontend, S)

**Steps**
1. **API.** The health endpoint already lists one card per `SYNC_RUN_JOBS` entry, so `events_sync` appears once D21-03d adds it.
   - `budget.windows[]` gets `eventCalls` (calls with `endpoint = 'events.list'`). Calls are still summed, no cap is invented, and `listCalls` and `bulkCalls` are unchanged.
   - `details` is validated by the new schema.
2. **Web (`features/admin/integrations/`):**
   - The card shows the windows of the last run, inserted / linked / unresolved counts, `readThrough` as "events read through hh:mm (Dubai)", and the warnings.
   - For the warning codes `events_forbidden` and `events_disabled`, a fixed explanation (UI wording, not data): "DATOMS events are switched off: the DATOMS key lacks the events permission (`events_read`). Ask DATOMS to add it (Q77)." and "DATOMS events are turned off by the setting `events.enabled`."
   - The budget panel gets an "Events calls" row.

**Tests:** `apps/api/test/integrations-health.test.ts` (seeded `events_sync` runs and `api_call` rows); `apps/web/test/integration-health.test.tsx` (the card, the messages, axe).

**Docs:** `docs/10` (the health row: jobs include `events_sync`; `eventCalls`); `docs/11` (the integration health screen).

### D21-04a · Events API, read side (backend-api, M)

**Endpoints** (module `apps/api/src/modules/events/`; DTOs in `packages/shared/src/schemas/events.ts`; `Cache-Control: no-store`)

**1. `GET /v1/events` (`events.read`, scoped)**
- **Query:**

  | Parameter | Rule |
  |---|---|
  | `projectId` | UUID. Not in scope or unknown → **404**, the same body as `ProjectScopeGuard` |
  | `assetId` | UUID. Not visible under the period rule → **404** |
  | `category` | comma list, at most 10 values, each 1 to 64 characters, exact match against the stored value |
  | `from`, `to` | ISO. Default: the last 7 days. `from < to`, at most 92 days, between 2000-01-01 and 2100-12-31 |
  | `unread=true` | D21-04b |
  | `limit` | default 50, maximum 200 |
  | `cursor` | opaque keyset `(occurredAt, id)`, bound to the filters; another filter set → 422 |

- Newest first by `occurred_at`, then `id`.
- **Item:**
  - `id` (Nexus), `externalId` (source event id), `sourceSystem`
  - `occurredAt`, `recordedAt` (null if absent), `receivedAt`
  - `category`, `triggerType`, `entityType`, each as stored or null
  - `asset { id, name, externalId } | null`
  - `project { id, name } | null` (only the in-scope project that made it visible, ADR 0015 §5)
  - `ruleTemplateName`, `message` (`""` is returned as `""`; null when absent or withheld)
  - `ruleParams[{ param, displayName, value, operator, threshold, unit }]`. `displayName` comes from `telemetry.parameter` of the asset's own `source_type_name` (ADR 0011), else null. `unit` is the event's own.
  - `positionWithheld` (boolean: elements or the message were removed at ingest or at read)
  - `read` (boolean, D21-04b; `false` until then)
- **Response:** `{ items, nextCursor, window { from, to } }`.

**2. `GET /v1/assets/{assetId}/events` (`events.read`, scoped by period)**
- The same item shape and query, without `projectId` and `assetId`.
- **Visibility:** the `/assets/{id}/trend` rule. The asset is visible when one of its periods names an in-scope, non-retired project; an all-projects admin also sees retired and unassigned time. Otherwise 404 with one body.
- Events are filtered to the caller's in-scope periods (the history rule). This is what the device card and the side panel read.

**Scope SQL** (`event-scope.ts`, one place, used by both endpoints and by D21-04b). The caller's visible pairs `(event, projectId)` are a `UNION ALL` of:
- **(a) asset events:**
  - `events.event e JOIN core.asset_project_period p ON p.asset_id = e.asset_id AND e.occurred_at >= p.valid_from AND (p.valid_to IS NULL OR e.occurred_at < p.valid_to) JOIN core.project pr ON pr.id = p.project_id`
  - filtered by `withProjectScope` on `p.project_id`, and `pr.retired_at IS NULL` unless the caller is an all-projects admin (`isAllProjectsAdmin`).
- **(b) site events:** `e.asset_id IS NULL AND e.project_id` in scope (same retired rule).
- **(c) all-projects admin only:** asset events with no period at `occurred_at` (`NOT EXISTS` on the period), with `project: null`.

Further rules:
- Unresolved events (both links NULL) are in none of the three.
- Always `e.occurred_at` within `[from, to)` first (partition pruning), then the scope join.
- `statement_timeout` 5 s.
- Leadership (all projects, no `admin.projects.manage`) gets (a) and (b) without the project filter but **not** (c) (Q66).

**Location redaction at read:**
- For each asset event, compute `locationShown` with `locationShownSql` (`project-summary.repository.ts`) on the asset's **current** `source_type_id`, then apply `redactEventPositions` (shared) with `categoryWithheld` from the current withheld list (`eventLocationDecision`; an unreadable list counts as withheld). `positionWithheld` is true when any of the counts or flags it returns is set (D21-03d security review M1).
- Site events have no category, so `locationShown` is false for them: position elements are removed and the message is withheld when one was removed (fail closed, matching the worker). Unresolved events are never returned.

**Steps:**
1. Write the module, `event-scope.ts`, the repository and the DTOs.
2. Add a `db/bench/screens.ts` case: "Notifications: latest 50 for a project (period join)" and "Notifications: latest 50 for a leadership user", on the scale seed (1 M events; extend the seed so its events have periods and a few site events).

**Tests (`apps/api/test/events-scope.test.ts`, `events-api.test.ts`)**

*Scope matrix.* Users:
- U_A (project A), U_B (B), U_AB;
- leadership; an all-projects admin; a scoped admin;
- a viewer (403, no `events.read`); no token (401).

Data:
- asset X in A until T, then in B;
- events before and after T, and exactly at T (half-open);
- an asset with no period; a first assignment after events (the first period covers them);
- a retired project's events;
- a site linked to A, and a site whose link was unlinked after its events;
- unresolved events.

Each user sees exactly the expected set, and `project` is always one of the caller's projects.

*Filters and contract:*
- `projectId` out of scope → 404 with the same body as unknown; `assetId` invisible → 404;
- `category` exact match, unknown category returned raw, injection-looking values are plain text;
- window and limit 422; cursor tampering 422;
- `ruleParams.displayName` from the asset's own source type (a key shared by two types gets each type's name);
- redaction truth table at read, including a category withheld **after** ingest.

*Other:*
- the default-deny decorator test;
- the OpenAPI file is current;
- no import of `@nexus/datoms-client` or `@nexus/connectors-*` in `apps/api` (boundary test).

**Docs:**
- `docs/10`: replace the three "Not built" rows; add `GET /assets/{assetId}/events`; remove `/v1/events*` from "Future (reserved)".
- `docs/08` §3: an `events.read` note. `docs/08` §4: replace "Asset moves and events" with the ADR 0015 §5 rule.
- `docs/05`: the API tree comment for `modules/events/`.

### D21-04b · Events API, read state (backend-api, M)

**Endpoints**
1. **`GET /v1/events/unread-count?projectId=` (`events.read`, scoped)** → `{ count, capped }`.
   - `count` is at most 100 (`capped: true` when 100 or more).
   - Counts the visible events with `occurred_at >= now − events.unread_window_days` that are unread.
   - **Unread** means `received_at` (when Nexus stored the event) later than the newer of the user's global marker and the marker of the event's in-scope project, and no `event_read` row (Q89, D21-04h: an event DATOMS records late stays unread after "Mark all read"). The window above stays on `occurred_at`.
   - Implemented as `SELECT count(*) FROM (… LIMIT 100)`, so many unread events stop early.
   - The `event_read` check repeats the window (`r.occurred_at >= from`, P1-FLAKE-FIX). It changes no result (`r.occurred_at = e.occurred_at` implies it), and only the `event_read` partitions of the window are read, not all 730 days of them. Worst case (leadership, 100 projects, all 125,000 bell events of the 30 days read one by one, no marker: the count cannot stop early): about 130 ms alone on the CI machine, median 170 ms before the bound and 134 ms with it (`apps/api/test/events-perf.test.ts` prints the plan). The cost stays linear in the bell events of the window plus the user's read rows; "Mark all read" (one marker row) is what keeps it small.
2. **`POST /v1/events/read` (`events.read`, scoped).** Body:
   - `{ items: [{ eventId, occurredAt }] }` (1 to 200), **or**
   - `{ all: true, projectId?, before? }`.

   Rules:
   - **items:** each pair is checked against the caller's visible events, and `occurredAt` must equal the event's own value. Invisible or mismatched pairs are ignored silently; nothing reveals that they exist. Inserts use `ON CONFLICT DO NOTHING`.
   - **all:** moves the global marker, or the marker of `projectId` (not in scope → 404), to `min(before ?? now, now)`, never backwards (`GREATEST`).
   - Response: `{ marked: number }` or `{ readBefore }`.
   - No audit row (user read state, not an admin change).
3. The **`unread=true`** filter and the `read` field on `GET /v1/events` and `GET /v1/assets/{id}/events` use the same rule.

**Tests:**
- mark one, then the count drops by one; mark all globally; mark all for A only (B unchanged);
- the marker never moves back; a future `before` is clamped;
- an invisible event id is ignored (and the count of another user's event is unchanged);
- a wrong `occurredAt` is ignored; an event older than the partition range is ignored (no 500);
- two users are independent; idempotency;
- the cap and `capped`; the window setting is respected;
- a bench case "unread count, 20 projects, 30 days" on 1 M events at p95 < 300 ms.

**Docs:** `docs/10` (the two rows); `docs/06` §3 item 11 (unchanged rule; add the window setting).

### D21-04c · Web: nav item, route and bell (frontend, S)

**Steps**
1. **`app/navigation.ts`:** a `NOTIFICATIONS` destination (`/notifications`, permission `events.read`). The nav and the guards read the same table.
2. **`app/router.tsx`:** the route block lazy-loads `features/events` (`index.ts` exports its routes). Without `events.read` a deep link shows not-found.
3. **`app/layout/NotificationBell.tsx` in `Header.tsx`:**
   - Shown only with `events.read`.
   - A 44 px button. The badge shows the count, "99+" when `capped`, and no badge at 0.
   - Accessible name: "Notifications, n unread" (or "Notifications" at 0).
   - Click → `/notifications`.
   - `useUnreadEventCount()` (`api/queries/useEvents.ts`) uses `refetchInterval: 60_000`, `refetchIntervalInBackground: false` and refetches on focus. It calls Nexus's API only.
4. **Tests:**
   - `test/nav-by-role.test.tsx`: the item and the bell per role, from the seed (admin, leadership, project_manager, site_user yes; viewer no).
   - `test/notification-bell.test.tsx`: 0, 3, capped, error (the bell stays and shows no badge), no request without the permission, axe.
   - `e2e-nav/`: the item at 1440 and 390 px; it fits or scrolls with the soft edge.

**Docs:**
- `docs/11` "Navigation and route guards": replace the "Removed (ADR 0014…)" bullet with the restored item; update the destinations and the 390 px note.
- `docs/05`: the routes table row `/notifications` (R-40, R-41) and the layout comment ("notification bell").

### D21-04d · Web: Notifications list page (frontend, M)

**Steps (`features/events/`)**
1. **`NotificationsPage.tsx`:**
   - **Filters:** project (from `GET /v1/projects`, all pages); asset (from the chosen project's `GET /v1/projects/{id}/assets`, only with `asset.read`); category (the options are the categories present in the loaded results plus any in the URL, never a list in code); time window (24 h, 7 days, 30 days, custom up to 92 days, in Dubai time); unread only.
   - All filters live in the URL (`?project=&asset=&category=&range=&from=&to=&unread=1`); a malformed value is ignored.
   - "Load more" follows `nextCursor`.
2. **`components/data/EventItem.tsx`** (shared with D21-04e), one row:
   - `occurredAt` in Asia/Dubai, with "recorded hh:mm" when `recordedAt` differs by a minute or more;
   - the category and trigger type as neutral text tags (a raw value shown as received; a help popover explains the two **documented** trigger values, "violation: the rule's condition started; revocation: it cleared", and says other values are shown as DATOMS sends them);
   - the asset (a link to the device card with `asset.read`) or "Site" for a site event; the project name;
   - the rule name and the message (each "—" when null; an empty message shows "No message");
   - the `RuleParamsTable` (`param` display name or raw key, value, operator as text, threshold, unit; every missing value "—"; a reported 0 stays 0, through `lib/format-reported`);
   - "Position details withheld" when `positionWithheld`;
   - unread rows marked with text and a dot (never colour alone).
3. **Read state:**
   - Opening a row's details or pressing "Mark read" posts `items`.
   - The header bell with a count opens `/notifications?range=30d&unread=1` (the unread events of the whole unread window), with no count the default view (Q101, Ahmed 2026-12-08).
   - "Mark all read" posts `{ all: true, projectId?, before }` with the project filter and `before` = the list's `asOf` (Q89), after a confirm. Only when no asset or category filter is set and the period covers the bell's whole unread window (30 days up to now). Otherwise the button is "Mark these read" and posts only the loaded unread events as `items`, 200 per request, never a marker (D21-04h security review L3; Q100, Ahmed 2026-12-08: the default 7-day view must not mark unseen events of 8 to 30 days ago).
   - The list and the bell count are invalidated afterwards.
4. **Copy (fixed):** "Events as DATOMS records them, read every minute. An event DATOMS records more than a day late may be missing." (ADR 0015 §6).
5. **States:**
   - "No events in this period", with a "Clear filters" link when filters are set;
   - error with retry and the reference;
   - not-found for a `project` in the URL that the API answers 404 for.
6. **Layout:** a table from `md` up; cards on phones; 44 px targets; no sideways scroll at 390 px. All text from the API is rendered as text (no HTML).

**Tests:**
- `test/notifications.test.tsx`, with the MSW fake `src/test/events.ts`;
- coverage: every field, "—", unknown category raw, a violation and a revocation as two rows, filters and URL, paging, mark read, mark all with confirm, the withheld notice, hostile text rendered literally, the completeness copy, axe.

**Docs:** `docs/11`, a new section "Notifications (D21-04)" (data, rows, filters, read state, polling, the copy, tests); rule 8 no longer lists "no alerts or bell".

### D21-04e · Web: recent events on the device card and the project page (frontend, S)

**Steps**
1. **Device card (`DeviceCardPage.tsx`):** a "Recent DATOMS events" panel with `GET /v1/assets/{id}/events?limit=10`, shown only with `events.read` (no request otherwise).
   - Each row uses `EventItem` (compact).
   - "See all" → `/notifications?asset=<id>` (the asset only; changed in D21-04h by Q90, Ahmed 2026-12-07: it first also had `&project=<projectId>`, which hid a moved asset's events from its other projects).
   - "No events recorded for this asset in the last 7 days" when empty.
   - Refetch every 60 s while open (there is no `LiveProvider` yet).
   - Replace the "No recent alerts: DATOMS sends none (ADR 0014)" text.
2. **Asset side panel (project page, `?asset=`):** the same list with `limit=5`.
3. **Project page right column:**
   - A "Recent events" box below Box 3, with `GET /v1/events?projectId=&limit=5`, shown only with `events.read`, and "See all" → `/notifications?project=<id>`.
   - The right column is a plain stack, so nothing is reshuffled (`11`).
   - The box is shown because DATOMS supplies the data (ADR 0014 item 1).
4. **Tests:**
   - `test/device-card.test.tsx` and `test/project-page.test.tsx`: the section shows with the permission; no request without it; empty, error, hostile text, axe.

**Docs:** `docs/11`: the device card "Panels" (replace the ADR 0014 sentence), the project page side panel and the right-column order.

### D21-04f · Live push `event.created` (later; blocked by S4-02)

**Steps**
1. After each events run, for each new event with a visible project, publish `event.created` `{ projectId, at, events: [{ id, occurredAt, category }] }` to the separate group **`project-events:{id}`**, never to `project:{id}` (ADR 0015 §9, D21-03d security review M2).
   - `POST /v1/live/subscriptions` joins `project-events:{id}` only after a server-side check of `events.read` and the project scope; a viewer (no `events.read`) is joined to `project:{id}` only.
   - An access change that removes `events.read` or the project closes the connection (the existing revocation path).
   - The project is the period's project at `occurred_at`, or the site link's.
   - **Retired projects (security re-check):** the `project-events:{id}` subscription check and the choice of the project to publish to follow the same retired-project rule as the read endpoints (D21-04a, `/assets/{id}/trend`): a retired project's group is joinable only by an all-projects admin, and an event whose period project is retired is published only to that group.
   - At most 200 events per message, chunked under 1 MB.
   - Never to `portfolio` or `project:{id}`, never with message text, rule names or rule values.
2. Web: in `live/`, an open project page and device card invalidate their recent-events queries on the message. The bell stays on its 60 s poll (ADR 0015 §9).

**Tests:** publisher unit tests (chunking; never `portfolio` or `project:{id}`, the existing test extended); the subscription endpoint joins `project-events:{id}` only with `events.read` and scope; **a viewer connection never receives event data** (subscribed to the project, it gets no `event.created` and its join to `project-events:{id}` is refused); removing `events.read` from a role closes the connection; a retired project's group is joined only by an all-projects admin and a scoped user subscribed to it gets no `event.created` (the retired-project rule of the read endpoints); web query invalidation.

**Docs:** `docs/10` "Live push" (restore `event.created` in the slim form); `docs/11` "Live updates".

### D21-04g · QA (qa, M)
See §7.

## 4. Order of work

```
D21-01 (running) ─┐
                  ├─ D21-03b ── D21-03c ──┐
D21-03d ──────────┼───────────────────────┴─ D21-03e ── D21-03f ── D21-03g
                  └─ D21-04a ── D21-04b ── D21-04c ── D21-04d ── D21-04e ── D21-04g
                                                     S4-02 ── D21-04f (later)
D21-03a: as soon as Ahmed merges ADR 0015 (docs only, first)
```

- **Backend:** D21-03d first (small, unblocks both lines). Then D21-04a/b in parallel with D21-03b/c (the API tests seed events directly). Then D21-03e/f.
- **Frontend:** D21-04c can start on MSW once the D21-04b contract (shared zod schemas) is committed.
- **Live checks:** none until Q77 gives a key with `events_read`. Everything merges on fixtures. The first live run is the contract check in D21-04g. It replaces the synthetic fixtures with a recorded, redacted response (`meta.synthetic` removed).

## 5. Design review against the hard rules and ADRs

| Rule / ADR | How the plan meets it |
|---|---|
| 1 Data as reported | Every DATOMS field stored and shown unchanged. `severity` and `cleared_at` are never set. No pairing, durations or "active" state. Unknown categories and trigger types are shown raw. "—" for missing. Thresholds are DATOMS's own. The completeness note says what may be missing. |
| 2 DATOMS only in datoms-client | Path, query, field names, limits and errors are in `packages/datoms-client` (`mapping.ts` for field names). The worker sees `SourceEvent` through the connector. The API and web never import the client (boundary tests). |
| 3 Nothing hard-coded | Categories, trigger types and entity types come from data. Filter options come from results. The cadence, lookback, sweep, backfill, tick cap, retry and unread window are settings. Category grouping, if ever wanted, is a data table. |
| 4 Users never add DATOMS calls | Only the worker calls DATOMS, on a fixed schedule. The bell, lists and device cards read Nexus's API. Tested in D21-03f and D21-04g. |
| 5 DATOMS limits | A new `events` budget group (30/5 min, 300/h, 4,000/24 h × share). One request at a time. A per-group 429 pause. Explicit windows ≤ 24 h (DATOMS ≤ 31 d). 504 shrink. `total_capped` split. Never `data/latest`; per-asset and per-site events paths are CLI only. |
| 6 Permission and scope on every endpoint | `@RequirePermission('events.read')` on all four. `withProjectScope` through one scope module. 404 for out of scope. Read-state writes checked against visibility. Live push (later) through server-side subscriptions (ADR 0008). |
| 7 ArcGIS only behind MapView | Not touched. Events have no map layer in this plan. |
| 8 Never delete; BIM-ready ids | Events are never deleted or rewritten (grant and trigger). `source_system` + `external_id` kept. Building, level and zone columns stay. Retention by partition drop at 730 days (the existing floor). |
| 9 Time | `timestamptz` UTC everywhere. Shown in Asia/Dubai. Windows sent to DATOMS in UTC (never the org-timezone default). |
| 10 Secrets | No new secret. The key stays in Key Vault or local `.env`. Logs carry counts and ids, never message text or the token. |
| ADR 0005 | Settings deploy-only. Dev off by default and slowed when on. Share and ceiling applied. Server headers are the truth. |
| ADR 0006 | Not affected (telemetry intervals). Events have their own interval setting. |
| ADR 0007 | Not affected (no rollups of events). |
| ADR 0008 | Slim `event.created` later, server-side subscriptions, never `portfolio`. Polling REST until S4-02. |
| ADR 0009 | The notifications list is not an equipment list (no `kind` filter). The device card's events follow the device card's rules. |
| ADR 0010 | Telemetry stays bulk-only. Its alert assumption is amended by ADR 0015. |
| ADR 0012 | Site events through active `core.project_source` links (identity only). Asset events use periods (ADR 0015 amends §6 for asset events). |
| ADR 0013 | Freshness labels are never events. The DATOMS `offline` activity events are shown as reported, separate from Nexus's label. |
| ADR 0014 | Superseded only for Notifications. Everything else (no derived values, no placeholders) applies to the new screens. |
| Q55 / Q71 location | One shared redaction (`redactEventPositions`) at ingest and at read, with a coordinate detector for free text and the whole message withheld for withheld categories (security review M1). Fail closed for withheld, unreviewed, unknown, site and unresolved. Fixtures redacted. Q87 asks about message text. |

## 6. Security review points (for the security-reviewer on each PR)

1. **Scope correctness (D21-04a/b).**
   - The period join is half-open (`>= valid_from`, `< valid_to`), with a test at the exact move instant.
   - An asset moved from A to B never shows B's users A's events, and the reverse.
   - Leadership never sees unassigned-time events. Only an all-projects admin does (Q66).
   - Retired projects follow `/trend`.
   - Site events follow the link's project as written. Unlink-and-relink keeps old events with the old project (documented).
   - Unresolved events are never returned.
   - The `project` returned is always in the caller's scope (assert in tests).
2. **No oracle.**
   - An out-of-scope or unknown `projectId` and an invisible or unknown `assetId` give the same 404 body.
   - Read-state writes for invisible events are ignored silently, with the same response shape.
   - The unread count never includes invisible events.
3. **Read-state integrity.**
   - `occurredAt` must match the stored event (no inserts into arbitrary partitions).
   - Batch ≤ 200 and body limit.
   - The marker is clamped to now and never moves back.
   - Per-user rows only (`user_id` from the token, never from the body).
4. **Least privilege (D21-03d).**
   - The worker's UPDATE is limited to `asset_id` and `project_id`.
   - The fill-once trigger uses role membership (not the role name, Azure Entra principals).
   - The worker still has no access to `events.event_read` or `read_marker` or their partitions, including the new back-month partitions.
   - The API cannot write events or `events.*` settings.
5. **Untrusted vendor text.**
   - Cleaned at ingest (control, bidi and invisible characters; length caps; absent when too long).
   - Rendered as text only (no `dangerouslySetInnerHTML`). Tooltips and popovers escape it.
   - Never logged (counts and ids only).
   - `category` filter values are bound parameters.
6. **Location privacy.**
   - The truth table at both ends; a category withheld after ingest is hidden at read.
   - Messages withheld when a position element was removed, when free text looks like a position (`containsCoordinates`), and always for withheld categories (Q87 interim, security review M1).
   - Recorded fixtures redact positions, and withheld categories' free text.
7. **Availability.**
   - An events 403 does not pause the bulk poll (P14).
   - An events 429 does not pause other groups (P3).
   - Retries are bounded. Log volume is one line per state change.
   - Window ≤ 92 days, `limit` ≤ 200, `statement_timeout` 5 s, the count capped at 100.
   - The existing per-user and per-IP rate limits apply.
8. **Budget abuse.** `events.*` settings are deploy-only (the 0011 trigger), so no admin request can raise DATOMS call volume. The share ceiling applies to the events group.
9. **Boundaries.** The per-asset, per-site and single-event DATOMS paths are reachable only from `scripts/`. `apps/api` and `apps/web` never import DATOMS code.
10. **Live push (D21-04f).** Ids, times and category only, to the separate group `project-events:{id}`, which the subscription endpoint joins only after checking `events.read` plus scope (security review M2; a payload-free ping on `project:{id}` was rejected because it still tells viewers when events happen). Never `portfolio` or `project:{id}`. A viewer connection never receives event data (test). Revocation, including losing `events.read`, closes the connection as today.

## 7. QA plan (D21-04g plus each task's own tests)

**1. Unit**
- The datoms-client mapping (every field, unknown values, invalid events and elements, sanitising, size caps).
- The budget events windows at share 1.0 and 0.1.
- The window planner (pure, fixed clock).
- `redactEventPositions` truth table. Event row building.
- Web `EventItem` and `RuleParamsTable`.

**2. Database** (`db/test/`): migration 0015 up, down, up; the grant and the trigger matrix; the settings guard; `db:check`.

**3. Worker integration** (test database, fixtures, fake connector)
- Steady state, sweep, catch-up, `backfill_limited`, `total_capped`, 504.
- 401 / 403 / 429 isolation.
- Leader loss, restart, idempotency.
- Unresolved then resolved. The partition guard. The time-changed warning.
- The simulated 24 h budget run.

**4. API integration**
- The scope matrix (D21-04a), filters, paging, 404s and 422s.
- The read-state matrix (D21-04b).
- Redaction at read. `displayName` per source type.
- Default deny. The OpenAPI diff.

**5. Web component tests** (MSW): the bell, the page, the device card, the project page, nav by role, axe.

**6. End-to-end, real API** (`apps/web/e2e-api/notifications.spec.ts`, on the run's own `nexus_e2e_api_<suffix>` database, `docs/14`). Seeded events across two projects, including a moved asset, a site event and an unresolved event.
- The admin opens Notifications, filters by project and category, opens the second page, marks one read (the bell count drops) and marks all read for one project.
- A site_user granted one project sees only that project's events and none from before the asset joined it.
- A viewer has no bell and no nav item, and `/notifications` is not-found.
- The device card shows recent events.
- Axe, 44 px targets and no sideways scroll at 1440 and 390 px.

**7. Performance**
- `db/bench/screens.ts` on the scale seed with 1 M events (periods and site events included): "latest 50 for a project", "latest 50 for leadership", "unread count, 20 projects, 30 days" and "asset events for the device card". Each p95 < 300 ms (N-04), with `EXPLAIN ANALYZE` in the PR.
- Add an index only with that evidence (`06` §7). A candidate, not to be added blindly: a partial index for unresolved rows if the resolve pass is slow.
- The S5-04 k6 harness: 1,000 virtual users polling the unread count every 60 s plus opening the list. p95 < 300 ms. Paste the results.

**8. Rule 4 (N-07):** during the k6 run, the number of `events.list` rows in `integration.api_call` per hour equals the schedule (about 60 plus the sweep pages), independent of the user load.

**9. Live contract** (after Q77; DATOMS_LIVE from a developer machine, one call)
- `pnpm --filter @nexus/datoms-client live -- events --hours 1`: the shape matches the zod schema and the rate-limit headers are recorded.
- `record events` replaces the synthetic fixtures (redacted). Update `tests/contract/` with an events shape check on the nightly schedule.

**10. Regression:** the live poll, asset-state, catalogue, rollup and maintenance suites stay green. `nav-by-role` counts are updated.

## 8. Exact doc edits (applied by the task named in brackets)

**`docs/open-questions.md` [D21-03a]**
- **Q76, first cell sentence:** replace "(ADR 0015 to follow)" with "(decision record: ADR 0015, `docs/adr/0015-datoms-customer-events.md`; build plan `docs/sprints/D21-events.md`)".
- **Q76, Status cell:** replace "Open (raised 2026-12-04, DATOMS reference of 21 Oct 2026)" with "**Answered 2026-12-04 (Ahmed): option (a).** ADR 0015 records it; tasks D21-03a to D21-04g (`docs/sprints/D21-events.md`). Option (c), pairing, was not chosen."
- **Q77, Blocks cell:** append "; ADR 0015 §8: without `events_read` the events job switches itself off quietly and the health page says so".
- **Q81, Blocks cell:** replace "Q76 design (ADR 0015); events budget windows" with "ADR 0015 §2 settings (`events.poll_interval_seconds`, `events.lookback_minutes`, `events.sweep_hours`); events budget windows. A different answer is a settings change, not code."
- **New questions:** add the two questions of §9 below with the next free numbers (Q87 and Q88 at the time of writing; if other branches took them, renumber here, in ADR 0015 and in this file).

**`docs/00-README.md` [D21-03a]**
- ADR table: add `| 0015 | DATOMS Customer Events are the source of Notifications (worker-only, 60 s poll + hourly 24 h sweep, stored as reported, scoped by period; supersedes ADR 0014 for Notifications) |`.
- Update the question range in the `open-questions.md` row.

**`docs/adr/0014-api-only-scope.md` [D21-03a]**
- Status line: append "**The Notifications part (R-40, R-41, S6-04, S6-08, the alert parts of R-23, R-33, S4-07, S6-07, `event.created`) is superseded by ADR 0015 (2026-12-04).**"
- In "To build", step "Frontend (S6-08, step 3)": append "(reversed by D21-04c, ADR 0015)".

**`docs/adr/0010-bulk-endpoint-only-telemetry-source.md` [D21-03a]**
- Under Consequences, add: "*Update 2026-12-04 (ADR 0015):* alerts do not arrive in the bulk response. They come from DATOMS Customer Events (`GET /events`), read by a separate `events-sync` job. The decision line 'no separate events-sync job' is replaced by ADR 0015. Telemetry stays bulk-only."

**`docs/adr/0012-project-source-identity.md` [D21-03a]**
- §6 "Events" bullet: append "*Update 2026-12-04 (ADR 0015 §4, §5):* this still holds for **site** events. **Asset** events no longer store a project. They are scoped by `core.asset_project_period` at `occurred_at`, the history rule."

**`docs/02-requirements-phase1.md` [D21-03a]**
- **R-23:**
  - Requirement: replace "faults ~~and alerts~~ from DATOMS" with "faults and recent events from DATOMS".
  - Replace "**Alerts: Not available from DATOMS API (Ahmed 2026-11-27): not built in phase 1.**" with "**Events (ADR 0015, Q76, Ahmed 2026-12-04):** the asset's recent DATOMS Customer Events, shown as reported (category, trigger type, times, rule name, message, rule parameters); no Nexus severity, state or pairing."
  - Source: "DATOMS bulk; DATOMS Customer Events (ADR 0015)". Sprint: add "D21-04e".
- **R-33:**
  - Requirement: replace "~~recent DATOMS alerts~~" with "recent DATOMS events".
  - Replace "**Recent alerts: Not available from DATOMS API (Ahmed 2026-11-27): not built in phase 1.**" with "**Recent events: DATOMS Customer Events, as reported (ADR 0015).**"
  - Sprint: add "D21-04e".
  - Acceptance: append "Recent events equal the DATOMS events of the asset for the caller's projects, newest first, as reported."
- **R-40, whole row:**
  - Requirement: "Alerts and notifications are DATOMS Customer Events (`GET /events`), read by the worker every 60 s with an hourly sweep of the last 24 h (ADR 0015), and shown exactly as DATOMS reports them. Nexus raises none of its own, adds no severity, and does not pair a start with its clear."
  - Source: "DATOMS Customer Events (ADR 0015)".
  - Sprint: "D21-03b to D21-03f, D21-04a".
  - Acceptance: "Every DATOMS event of an allowed project appears exactly once, with DATOMS's category, trigger type, times, rule name, message and rule parameters. An event DATOMS records more than about `events.sweep_hours − events.sweep_interval_minutes −` the sweep's run time late (a little under 23 h by default, not the full 24 h; ADR 0015 §2), or older than `events.backfill_days` after an outage, may be missing (ADR 0015)."
- **R-41, whole row:**
  - Requirement: "A bell in the header with the unread count, and a list filtered by site (project), asset, category and time, with an unread-only option."
  - Source: "Nexus DB".
  - Sprint: "D21-04b, D21-04c, D21-04d".
  - Acceptance: "Read / unread state is per user. 'Mark all read' moves one marker (only on a view covering the whole unread window with no asset or category filter; otherwise 'Mark these read' marks the loaded events, Q100). The count covers `events.unread_window_days` (30) and shows '99+' above 99."

**`docs/08-auth-and-access.md` [D21-04a]**
- §3, after the `admin.projects.manage` paragraph, add: "**`events.read` (ADR 0015, D21-04)** covers `GET /v1/events`, `GET /v1/events/unread-count`, `POST /v1/events/read` and `GET /v1/assets/{assetId}/events`. The viewer role has none, so the Notifications nav item, the bell and the recent-events sections are hidden and never requested."
- §4 "Asset moves and events (S3-09)": replace the sentences from "Events and history written earlier keep the project they were written with." to "…a project they cannot see." with: "**Events (ADR 0015 §5).** An asset event is visible when its `occurred_at` lies in a `core.asset_project_period` of a project in the caller's scope (half-open, joined on the time range), the same rule as history; `events.event.project_id` is NULL for asset events and is never used for them. A site event is visible when its `project_id` (the site's active `core.project_source` link when it was stored) is in scope. Events with neither link are visible to nobody. Retired projects and unassigned time follow `/assets/{id}/trend` and Q66. The project returned with an event is always the in-scope project that made it visible. Event endpoints never join live asset state unscoped."
- §4: add a sentence to the location-privacy paragraph: "DATOMS event rule parameters and messages follow the same rule through `redactEventPositions` (`@nexus/shared`), at ingest and at read (ADR 0015 §7)."

**`docs/10-api-design.md` [D21-04a, D21-04b, D21-03g, D21-04f]**
- Replace the rows `GET /events`, `POST /events/read` and `GET /events/unread-count` with the specifications of D21-04a and D21-04b (permission `events.read · scoped`; Req R-40, R-41).
- Add the row `GET /assets/{assetId}/events` (`events.read · scoped by period`; R-23, R-33).
- "Live push": replace the struck `event.created` line with the D21-04f slim form, marked "sent once S4-02 exists (D21-04f)".
- "Future (reserved)": delete the `/v1/events*` line.
- Integration health row: jobs include `events_sync`; `budget.windows[].eventCalls`.

**`docs/11-frontend-guide.md` [D21-04c, D21-04d, D21-04e, D21-03g]**
- Rule 8: remove "no alerts or bell," and add "Notifications come from DATOMS Customer Events and are shown as reported (ADR 0015)."
- "Navigation and route guards": replace the "Removed (ADR 0014, S6-08 step 3)" bullet with "**Notifications** (`/notifications`, `events.read`) and the header bell are restored by D21-04c (ADR 0015)."; add Notifications to the destinations; update the 390 px note.
- A new section "Notifications (D21-04)": the content of D21-04c and D21-04d (bell, polling, page, rows, copy, read state, tests).
- "Device card" panels: replace "No recent alerts: DATOMS sends none (ADR 0014)." with the D21-04e panel.
- "Project page": the side panel and the right-column "Recent events" box.
- "Integration health screen": the events card and messages.

**`docs/scope/api-availability.md` [D21-03a]**
- Header: add "**Re-run 2026-12-04 for ADR 0015:** Customer Events supply alerts; the rows below for R-23, R-33, R-40, R-41, S4-02, S4-07, S6-04, S6-07, S6-08, S7-04 and C5 are updated."
- §2: add a row: "`GET /events` (Customer Events; worker only, ADR 0015) | `id`, `category`, `trigger_type`, `entity_type`, `entity_id`, `generated_at`, `recorded_at`, `rule_template_name`, `message`, `rule_params[]`; no severity, no cleared state; 365-day retention at DATOMS | `docs/source/datoms-api-v4.md` §5; synthetic fixtures until Q77".
- §3:
  - R-23: Available "Yes"; Decision "**Build.** … plus recent DATOMS events (ADR 0015)".
  - R-33: Available "Yes"; Decision "**Build** (recent events back, ADR 0015)".
  - R-40: Available "Yes (Customer Events, not the bulk rows)"; Decision "**Build** (ADR 0015; D21-03, D21-04)".
  - R-41: Available "n/a (Nexus DB over R-40 data)"; Decision "**Build** (D21-04b to D21-04d)".
- §4:
  - S4-02: "`event.created` comes back with D21-04f after S4-02".
  - S4-07: Decision "**Build**: readings, flags, last run and recent DATOMS events (D21-04e)".
  - S6-04: "**Replaced** by D21-03b to D21-03f and D21-04a (Customer Events, not the bulk rows)".
  - S6-07: "**Build**: also recent events (D21-04e)".
  - S6-08: "**Replaced** by D21-04b to D21-04d: bell, nav item and route restored".
  - S7-04: "Build. Includes `/events` endpoint tests".
- §5 C5: Item "Notifications and alarms"; Available "Yes, from Customer Events (not the bulk rows)"; Decision "**Build** (ADR 0015)".
- §6: recount the four tables after the changes.
- §8: Notifications "**Keep** (restored by D21-04c, ADR 0015)"; Header bell "**Keep** (restored)". Add a note under the step list: "Steps 1 to 4 were done by S6-08 and are reversed by D21-04c."

**`docs/source/backlog.md` [D21-03a]** (the spreadsheet `Nexus_Phase1_Sprint_Plan.xlsx` needs the same edits by hand)
- S6-04: add step "5. Scope (ADR 0015, Ahmed 2026-12-04, Q76): rebuilt from DATOMS Customer Events (`GET /events`), not the bulk response: tasks D21-03b to D21-03g and D21-04a (`docs/sprints/D21-events.md`)." Status "Replaced by D21-03 / D21-04a". External blocker: "Q77 (key permission `events_read`) for live checks only".
- S6-08: add step "4. Scope (ADR 0015): the bell, the Notifications nav item and the route come back (D21-04b to D21-04d); step 3 is reversed." Status "Replaced by D21-04b to D21-04d". Remove the "NOT BUILT" blocker.
- S4-02: append to step 4: "`event.created` comes back with D21-04f (ADR 0015) once this task exists."
- S4-07 and S6-07: append to the scope step: "Recent DATOMS events come back (D21-04e, ADR 0015)."
- New section "D21 · Notifications from DATOMS Customer Events (ADR 0015)" with one row per task of §2 (ID, title, work package "Notifications", owner, steps "see `docs/sprints/D21-events.md`", depends on, estimate, acceptance check, requirement).

**Behaviour docs, with their tasks:** `docs/05` [D21-03f, D21-04a, D21-04c], `docs/06` [D21-03d, D21-03e, D21-03f, D21-04g], `docs/07` [D21-03b, D21-03f], `docs/14` [D21-04g: the checklist line "event endpoints scope asset events by `asset_project_period` at `occurred_at` and site events by `e.asset_id IS NULL AND e.project_id` in scope; unresolved events are never returned (ADR 0015)"], `docs/03` §4.2 [D21-03f, only if it still says alerts come from the bulk rows].

## 9. New open questions (to add with D21-03a)

| # | Question | For | Blocks | Status |
|---|---|---|---|---|
| Q87 | **Event text and positions for withheld or unreviewed categories.** A DATOMS event can carry a rule parameter that is a position (`lat`, `long`, …), and its `message` may then name the position or a place (for example a geofence rule on a vehicle). ADR 0015 §7 drops position parameters for withheld, unreviewed or unknown categories (and site and unresolved events), and withholds the message of such an event. Interim rule since the D21-03d security review (M1, re-check M-a, M-b, L-a): free text that looks like a position (a coordinate pair of any precision, a degree, DMS or hemisphere form, a position word with a number, a plus code, what3words, MGRS or UTM) is removed for those events too; the rule name goes with the message when a position element was removed; and all free text (message, rule name, text values) of a **withheld** category (Car, Bus, Truck) or of an asset of unknown category is withheld. The detector over-matches on purpose (for example `DG 1, 2 running`, `Load 10-20 %`, `12V AC 230`, `2d12m`), which hides such text for those events only. Messages of unreviewed but known categories (for example the pickups in Construction Equipment once unreviewed), site events and unresolved events with no detected position are shown as reported. Is that acceptable under Innovo's data classification and the UAE PDPL (Q55)? May withheld categories show their messages again, or should unreviewed categories lose theirs too? | Innovo (with Q55) | D21-03e, D21-04a (redaction rule; a change is one shared function) | Open (raised 2026-12-04, ADR 0015) |
| Q88 | **Which events count on the bell?** DATOMS `activity` events (a DG turning on or off, an asset going offline or coming back) may be frequent, so the unread count could be dominated by them. Should the bell count every category (as built: all, as reported), or only some (for example `fault`, `violation`, `maintenance`)? If only some, it becomes a deploy-only setting `events.bell_categories` (data, never code); the list always shows every category. | Ahmed | D21-04b, D21-04c | Open (raised 2026-12-04, ADR 0015) |
