# Q64 · "Report a data issue" as an in-app notification: build plan

- **Planned by:** architect agent, 2026-12-07.
- **Decision:** Q64, answered by Ahmed on 2026-12-04.
  - It is an in-app notification, not an email.
  - It goes to Admins and Leadership (all projects) and to Project managers (their own projects only).
  - It is built on the Notifications feature (D21).
- **Decision record:** a new ADR, written by task DI-01 (text in §8). It takes the next free ADR number when written. Read §8 first; this file splits the work into tasks.
- **Backlog task:** S8-04 "Report a data issue link" (requirement "Risks: data quality"). The plan replaces its step 2 ("sends … to the site/technical team contact"): DATOMS holds no contacts, and Q64 chose in-app recipients chosen by permission instead.
- **Inputs:**
  - Rules: `CLAUDE.md`; ADRs 0008, 0009, 0011, 0012, 0014, 0015.
  - Docs: `docs/02` (R-03, R-04, R-05), `05`, `06` (§1, §3, §8, §9), `08` (§2, §3, §4), `10`, `11` (navigation, device card, equipment, explorer), `14`.
  - Notifications build plan: `docs/sprints/D21-events.md` (D21-04b to D21-04d).
  - Schema and seeds: `db/schema.sql` (`access.permission`, `access.role_permission`, `audit.log`, `core.setting`); `db/roles.sql`.
  - Questions: `docs/open-questions.md` Q55, Q64, Q66, Q71, Q74, Q87, Q88, Q95.
- **Base:** local `main` at `8c58388`. Migrations 0016 to 0019 are taken, and D21-06 uses 0020, so this plan uses **migration `0021`**. If a lower number is still unmerged when 0021 is ready, keep 0021: the runner accepts a gap.
- **Effort scale:** XS under half a day, S about 1 day, M 2 to 3 days, L 4 to 6 days.
- **Rules for every task:**
  - One PR per row. The branch and the PR title start with the task ID (for example `DI-03 report API`).
  - Definition of done: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.
  - The task's docs, `db/schema.sql` and OpenAPI change in the same PR.
  - `pnpm db:check` passes when a migration is involved.

## 1. Scope

**What it is.** A signed-in user who sees a value that looks wrong presses "Report a data issue" where the value is shown. They describe the problem in a short text. Nexus stores the report and shows it as an in-app notification to everyone who holds `data_issue.read` and can see that project. With today's role seed that is:
- admins and leadership, for every project;
- project managers, for their own projects.

Recipients mark reports read and mark them resolved or open again. The reporter can see the status of their own reports.

**Read-only towards DATOMS.** A report changes nothing:
- No DATOMS call is made.
- No asset, value, status, colour, count or freshness label changes.
- No Nexus status, severity or threshold is made.

A report is a message between people about the data, not a property of the data (hard rule 1). Recipients check the value with DATOMS or on site.

**Kept apart from DATOMS events.**
- Reports never go into `events.event`.
- Reports never appear in `GET /v1/events` lists.
- Reports are never counted by `GET /v1/events/unread-count`. That count stays as Q88 decided: DATOMS `fault`, `violation` and `maintenance`.
- Reports have their own tables, endpoints, count and tab.

**Where a report can start (entry points).** Each one passes what the screen already shows:

| Entry point | Passes | Task |
|---|---|---|
| Device card (header button, and a per-value row action in "Latest values") | project, asset, parameter key (row action), the time of the values shown (Q151; a row action: the value's own time) | DI-05 |
| Project page asset side panel | project, asset, the packet time | DI-05 |
| Equipment table row menu | project, asset | DI-05 |
| Energy table row menu, and a value in Box 3 | project, asset, parameter key (Box 3 value), the time of the values shown (Q142) | DI-05 |
| Project page Box 2 and Box 3 headers | project only, with the context `equipment_box` or `energy_box` (Q152) | DI-05 |
| Data explorer, per series | project (the one the asset was picked from), asset, parameter key, the chart's `from` and `to` | DI-05 |

Not offered:
- **Portfolio map and project list:** no single asset or value; project fields are admin-held.
- **Notifications list:** a DATOMS event is shown as reported. A wrong event is a DATOMS question, but the rows link to the device card, where reporting is available.
- **Admin screens.**

**In:**
- **Migration 0021:**
  - `events.data_issue` and `events.data_issue_read`;
  - three permissions and their role grants;
  - three deploy-only settings;
  - the settings guard extended to `data_issue.*`;
  - grants.
- **Shared:** permission keys, zod schemas, the settings parser, two audit actions.
- **API module `data-issues`:**
  - create a report, and list the caller's own reports;
  - list for recipients, with an unread count and read state;
  - resolve and reopen;
  - OpenAPI.
- **Web:**
  - the report dialog and the entry points;
  - the "Data issue reports" tab on the Notifications page;
  - the "My reports" page;
  - how the bell shows reports, which **waits for Q95**.

**Out of scope / later** (pointer: `docs/13-roadmap-future.md`; none of these block or are blocked by this plan):
- Email, Teams, SMS or push delivery (Q64: in-app only).
- Live push of new reports. When S4-02 exists, a slim `data_issue.created` (ids only) can join a server-side group (ADR 0008). Until then the counts are polled every 60 s while the tab is visible.
- Attachments, screenshots, comment threads, assignment to a person, due dates, priorities or categories of issue.
- Forwarding a report to DATOMS. There is no DATOMS write path, and none may be added (read-only, `07` §1).
- Any change to the data because of a report, such as hiding a value, flagging it as wrong or overriding it.
- Reports about projects' admin-held fields (state, district, client). Admins edit those directly (R-63).
- Exports or printed reports of data issues (reports are out of scope, CLAUDE.md).
- Purging or anonymising old reports (none, as for Q74). If Innovo's data classification (Q55) later says otherwise, that needs an ADR.
- BIM zone, level or building on a report (phase 3; the asset link is enough).

## 2. Task table

| Backlog ID | Task | Agent | Files / folders touched | Depends on | Acceptance check | Requirement IDs |
|---|---|---|---|---|---|---|
| **DI-01** | Docs: the ADR (data issue reports: Nexus-made, in-app, apart from DATOMS events), S8-04 rewrite, scope notes (no code) | architect | `docs/adr/NNNN-data-issue-reports.md` (new), `docs/00-README.md`, `docs/source/backlog.md` (S8-04), `docs/scope/api-availability.md` (S8-04 row), `docs/runbooks/handover.md`, `docs/guide/user-guide.md` §11 | Ahmed accepts this plan | §8 "DI-01" edits applied; the ADR is in the README table; S8-04 has no "build nothing" blocker left; `pnpm lint` passes | S8-04, R-05 |
| **DI-02** | Migration 0021 and shared rules: tables, permissions, role grants, settings, settings guard, DB grants; shared keys, schemas, parser, audit actions | database (+ backend-api for `packages/shared`) | `db/migrations/0021_data_issue_reports.sql`, `db/schema.sql`, `db/roles.sql`, `db/src/types.ts` (generated), `db/test/`, `packages/shared/src/{permissions,settings,audit-actions,index}.ts`, `packages/shared/src/schemas/data-issues.ts` (new), `docs/06` §1, §3, §9, `docs/08` §3 | none | `pnpm db:check` green (0001 to 0021); the worker has no privilege on either table (42501); the API cannot DELETE or UPDATE `description`, `reported_by`, `reported_at`, `project_id`, `asset_id` (42501); the API cannot write `data_issue.*` settings (0011 guard, 42501); role-permission seed matches §3 DI-02; settings classification test passes | R-03, R-05, N-06 |
| **DI-03** | API: `POST /v1/data-issues` and `GET /v1/data-issues/mine`, with scope, asset and parameter checks, limits, sanitising and audit | backend-api | `apps/api/src/modules/data-issues/` (module, controller, service, repository, `data-issue-scope.ts`), `apps/api/src/app.module.ts`, `apps/api/openapi.json`, `apps/web/src/api/schema.d.ts`, `apps/api/test/data-issues-create.test.ts`, `docs/10`, `docs/08` §4, `docs/05` (API tree) | DI-02 | Out-of-scope or unknown project, invisible asset → 404 with one body; parameter not reported by the asset, hidden, or a position key of a hidden-location asset → 422 with one body; over the per-user limits → 429 with `Retry-After` and code `data_issue_rate_limited`; the audit row in the same transaction (no description in it); `mine` lists only in-scope projects; default-deny test; OpenAPI regenerated | S8-04, R-03, R-05, N-06 |
| **DI-04** | API for recipients: `GET /v1/data-issues`, `GET /v1/data-issues/unread-count`, `POST /v1/data-issues/read`, `PATCH /v1/data-issues/{id}` | backend-api | `apps/api/src/modules/data-issues/`, `packages/shared/src/schemas/data-issues.ts`, OpenAPI files, `apps/api/test/data-issues-{read,scope,resolve}.test.ts`, `db/bench/screens.ts`, `docs/10` | DI-03 | Scope matrix (§3 DI-04) passes; an invisible id is 404 for PATCH and silently ignored for read; count capped at 100 (`capped`), open and unread only, within `data_issue.unread_window_days`, own reports never counted; the DATOMS events count is unchanged by any report (test); resolve or reopen audited in one transaction; bench p95 < 300 ms on 100,000 reports | S8-04, R-03, R-05, N-04 |
| **DI-05** | Web: the report dialog and the entry points (device card, side panel, equipment, energy, Box 2 and 3, explorer), and the "My reports" page | frontend | `apps/web/src/features/data-issues/` (new: `ReportDataIssueDialog.tsx`, `MyReportsPage.tsx`, `index.ts`), `apps/web/src/features/{equipment,project,energy,explorer}/` (entry points), `apps/web/src/app/router.tsx`, `apps/web/src/api/queries/useDataIssues.ts`, `apps/web/src/test/dataIssues.ts` (MSW), `apps/web/test/report-data-issue.test.tsx`, `docs/11`, `docs/05` (routes, web tree) | DI-03 (contract; MSW until merged) | The button shows only with `data_issue.report`; the dialog shows what will be sent (project, asset, parameter display name, time in Dubai) as read-only text; description 1 to 1,000 characters with a live count; the privacy hint; send once (double-submit safe); 429 and 404 messages; "My reports" lists status and note; axe clean; 44 px; 390 px | S8-04, R-04, N-09 |
| **DI-06** | Web: the "Data issue reports" tab on the Notifications page (list, filters, mark read, resolve or reopen) and the nav rule (any of `events.read`, `data_issue.read`) | frontend | `apps/web/src/features/data-issues/` (`DataIssuesTab.tsx`, `components/`), `apps/web/src/features/events/NotificationsPage.tsx` (tabs), `apps/web/src/app/{navigation,router}.tsx`, `apps/web/src/api/queries/useDataIssues.ts`, `apps/web/test/{data-issues-tab,nav-by-role}.test.tsx`, `apps/web/e2e-nav/`, `docs/11` | DI-04, D21-04c and D21-04d (the Notifications route and page) | Tab shown only with `data_issue.read`; events tab only with `events.read`; the nav item shows with either key; rows as stored, "—" for missing; user text rendered literally; resolve asks for an optional note and confirms; filters in the URL; nav-by-role counts updated; axe; 390 px | S8-04, R-04, R-41 |
| **DI-07** | Web: how the header shows unread reports (Q95 answer) | frontend | `apps/web/src/app/layout/{Header,NotificationBell}.tsx`, `apps/web/test/notification-bell.test.tsx`, `docs/11` | **Q95**, DI-04, D21-04c | As the answer to Q95 states; in every option the DATOMS events count and the reports count are never added together in the API, and the bell's DATOMS count stays Q88's | S8-04, R-41 |
| **DI-08** | QA: end-to-end, scope, abuse limits, performance | qa | `apps/web/e2e-api/data-issues.spec.ts`, `db/bench/screens.ts` (if not done), `tests/load/` (count polling), `docs/14` (checklist line) | DI-03 to DI-06 (DI-07 when built) | §7 QA plan passes; results pasted in the PR | N-04, R-03 |

**Estimate:**

| Task | Effort | Days |
|---|---|---|
| DI-01 | XS | 0.5 |
| DI-02 | S | 1.5 |
| DI-03 | M | 2 |
| DI-04 | M | 2.5 |
| DI-05 | M | 2.5 |
| DI-06 | M | 2 |
| DI-07 | XS | 0.5 (after Q95) |
| DI-08 | S | 1.5 |

- **About 13 days in total.**
  - Backend: about 6.5 days.
  - Frontend: about 5 days.
  - QA: 1.5 days.
- The critical path is DI-02 → DI-03 → DI-04 → DI-06.
- DI-05 can start on MSW once the DI-03 schemas are committed.

## 3. Task details

### DI-01 · Docs and ADR (architect, XS)
- Write the ADR from §8, using `docs/adr/0000-template.md`. Take the next free number when you write it, and add it to the `docs/00-README.md` table.
- Apply the other §8 "DI-01" edits.
- Behaviour docs (`06`, `08`, `10`, `11`) change with their tasks.

### DI-02 · Migration 0021 and shared rules (database + backend-api, S)

**Migration `db/migrations/0021_data_issue_reports.sql`** (up and down; `db/schema.sql` and the Kysely types updated; `db:check`).

1. **`events.data_issue`.** One row per report, never deleted. Not partitioned: a few rows a day.

   | Column | Type | Rule |
   |---|---|---|
   | `id` | `uuid` PK default `gen_random_uuid()` | |
   | `project_id` | `uuid NOT NULL` → `core.project(id)` | The project the report is about, checked in scope at creation. Never updated |
   | `asset_id` | `uuid` → `core.asset(id)` | Optional. Never updated |
   | `parameter_key` | `text` | Optional; CHECK 1 to 128 characters; CHECK `parameter_key IS NULL OR asset_id IS NOT NULL` |
   | `data_from`, `data_to` | `timestamptz` | Optional. The reading time (`data_from` only) or the chart range the reporter looked at. CHECK `data_to IS NULL OR (data_from IS NOT NULL AND data_to > data_from)` |
   | `context` | `text NOT NULL` | Where it was sent from; CHECK `^[a-z_]{1,32}$`. Values come from the shared zod enum (`device_card`, `asset_panel`, `equipment`, `energy`, `project`, `explorer`, and since Q152 `equipment_box`, `energy_box`); a new place needs no migration |
   | `description` | `text NOT NULL` | CHECK 1 to 1,000 characters. Cleaned before insert |
   | `reported_by` | `uuid NOT NULL` → `access.app_user(id)` | From the token, never the body |
   | `reported_at` | `timestamptz NOT NULL DEFAULT now()` | |
   | `status` | `text NOT NULL DEFAULT 'open'` | CHECK `IN ('open','resolved')` |
   | `resolved_at`, `resolved_by` (→ `access.app_user`), `resolution_note` | | CHECK `(status = 'resolved') = (resolved_at IS NOT NULL AND resolved_by IS NOT NULL)`; note 1 to 1,000 characters or NULL, and NULL while open |
   | `updated_at` | `timestamptz NOT NULL DEFAULT now()` | Touch trigger |

   - Indexes:
     - `(project_id, reported_at DESC)`;
     - `(reported_by, reported_at DESC)` (for "mine" and the per-user limits);
     - a partial `(project_id, reported_at DESC) WHERE status = 'open'` (the count).
   - No `ON DELETE CASCADE`.
2. **`events.data_issue_read`:** `(user_id → access.app_user, data_issue_id → events.data_issue, read_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, data_issue_id))`. Per-user read state; rows are never deleted.
3. **Why the `events` schema and not `events.event`.**
   - The `events` schema is the notifications area.
   - `events.event` stays "DATOMS events exactly as reported". Its fill-once trigger and its worker grants must not cover Nexus-made rows, and a user text must never be mixed with vendor text, its redaction or its partitions.
   - The new tables are owned by the API module `data-issues` (`06` §1 gets the row).
4. **Permissions** (`access.permission`, with descriptions) and role grants (`access.role_permission`). The keys are data; the API and web never name a role.

   | Key | Description | Roles |
   |---|---|---|
   | `data_issue.report` | Report a data issue about a project, asset or value you can see | admin, leadership, project_manager, site_user, viewer |
   | `data_issue.read` | Receive data issue reports for your projects | admin, leadership, project_manager |
   | `data_issue.resolve` | Mark data issue reports resolved or open | admin, leadership, project_manager |

   - **Recipients are "holders of `data_issue.read` whose scope includes the project".** With this seed that is exactly Q64's list: admin and leadership have all projects; a project manager has their assigned projects. A later role change is a migration, not code.
   - The schema seed (`SELECT 'admin', key FROM access.permission`) already gives admin every key. The migration inserts admin's three rows explicitly, because the seed block runs only on a fresh schema.
   - The `access` triggers send `NOTIFY nexus_access` (scope `all`) when the migration commits, so every access cache is refreshed.
5. **Settings** (migration and `db/schema.sql` seed block):

   | Key | Value | Description (short) |
   |---|---|---|
   | `data_issue.max_per_user_per_hour` | `10` | The most data issue reports one user may send in a rolling hour (429 above). 1 to 100. |
   | `data_issue.max_per_user_per_day` | `30` | The same per rolling 24 h. 1 to 1,000, and at least the hourly value. |
   | `data_issue.unread_window_days` | `30` | Unread counts include only open reports this recent. 1 to 365. |

6. **Settings guard.** Replace `core.guard_setting_write()` so that members of `nexus_api` are also refused the prefix `data_issue.` (abuse limits are deploy-only, like `events.*`). Keep the function body otherwise unchanged; diff it in the PR.
7. **Grants (`db/roles.sql`):**
   - `nexus_api`:
     - `SELECT` on both tables;
     - `INSERT (project_id, asset_id, parameter_key, data_from, data_to, context, description, reported_by)` on `events.data_issue`;
     - `UPDATE (status, resolved_by, resolution_note)` on `events.data_issue`: `resolved_at` is stamped (and cleared on reopen) by the trigger `data_issue_resolution_guard`, and `updated_at` by the touch trigger, so the API is not granted either column (migration 0021 narrows this on purpose; DI-02 review L1, I3);
     - `INSERT (user_id, data_issue_id)` on `events.data_issue_read`: `read_at` is always the database's `now()` (migration 0021 narrows this on purpose);
     - no DELETE, no TRUNCATE.
   - `nexus_worker`: **nothing** on either table (state it in a comment, and add a test).
8. **Down:**
   - Drop the tables.
   - Delete the role-permission rows and the three permissions.
   - Delete the settings.
   - Restore the old guard function.
   - The down is lossy (reports are lost). State this in the header.

**Shared (`packages/shared`)**
1. `permissions.ts`: the three keys.
2. `settings.ts`:
   - The three keys go into `DEPLOY_ONLY_SETTING_KEYS`.
   - `parseDataIssueSettings()` checks the ranges above, plus the cross-field rule (the daily limit is at least the hourly one).
   - An invalid value falls back to its default, logging the key name only.
3. `audit-actions.ts` (`AUDIT_ACTIONS`):
   - `data_issue.reported`: target `data_issue` id; details `projectId`, `assetId`, `parameterKey`, `context`.
   - `data_issue.status_changed`: details `projectId`, `before`, `after`, `noteLength`.
   - **The description and the note are never in `audit.log`.** They are user free text and may hold personal data; the report row is their only home.
4. `schemas/data-issues.ts`:
   - DTOs for every endpoint of DI-03 and DI-04;
   - `dataIssueContextSchema` (the enum);
   - `dataIssueTextSchema(1000)`: NFC; C0, C1, bidi, invisible and tag characters removed as in `07` §4 item 13; **newlines kept**, at most 20 lines; trimmed; empty after cleaning → 422.

**Tests:**
- `db/test/data-issues.test.ts`: the CHECKs; grants (worker any → 42501; API DELETE → 42501; API UPDATE of `description` → 42501); the guard (API writes `data_issue.max_per_user_per_hour` → 42501); permission seed per role.
- Shared unit tests: text cleaning (hostile text table), settings parser.
- The settings classification test.

**Docs:**
- `docs/06` §1 (the two tables, owner `data-issues`), §3 (a new item "Data issue reports"), §9 (grants).
- `docs/08` §3 (the permission table: three rows).

### DI-03 · Create and "mine" (backend-api, M)

**1. `POST /v1/data-issues` (`data_issue.report` · scoped)**

Body:
- `projectId` (UUID, required);
- `assetId?` (UUID);
- `parameterKey?` (1 to 128, the bulk key rule of `07` §4 item 14);
- `dataFrom?` and `dataTo?` (ISO; 2000-01-01 to now + 10 minutes; at most 400 days apart);
- `context` (enum);
- `description` (cleaned, 1 to 1,000).

Checks, in one transaction, in this order. Every 404 is the same "Not found." body:
1. **Project:** in the caller's scope (`withProjectScope`) and not retired. Otherwise 404. An all-projects admin may report on a retired project, following the `/trend` rule.
2. **Asset** (when given): `kind` either (ADR 0009: this is not an equipment list; a `site_metric` value in Box 3 may be reported). A retired asset and an asset with no project now are always 404, under every rule (Q110 (2), (3), Ahmed 2026-12-14). Otherwise it must be visible **for that project**:
   - (a) **no time sent:** its current `project_id` equals `projectId` (the device-card rule, `08` §4);
   - (b) **a time sent** (`dataFrom`, with or without `dataTo`): the time lies inside **one** non-empty `core.asset_project_period` of `projectId` for this asset (`valid_from <= dataFrom`, and `dataFrom < valid_to` for a reading or `dataTo <= valid_to` for a range; an open period has no end). So a moved asset is reportable by the new project's users only from the move on, and by the old project's users only for the old period (Q110 (1), Ahmed 2026-12-14). A time before the asset's first period is accepted too while the asset is still in its first project (Q143, `docs/08` §4).
   - A past period (the asset is in another project now, or the period is closed) counts only for callers who hold `telemetry.history` (QA O1). Without it, only the current project and its open period count.

   Otherwise 404. `reportableAsset` returns which rule matched (`current` or `period`, with the period's start).
   Accepted residual (Q110): with a time in an old period, a `telemetry.history` holder can tell "now unassigned or retired" (404) from "now active in another project" (passes); a caller without history can learn when an asset joined their own project, by varying `dataFrom` with a bad parameter key (nothing stored, no limit used).
3. **Parameter** (when given): a row of `telemetry.asset_parameter` for the asset, not hidden (`telemetry.parameter.is_hidden`). When the asset matched only through a past period, the key must also have been seen since that period began (`last_seen_at >= valid_from`, the explorer `parameters()` rule; security review L2). If `isLocationKey(key)`, the asset's location must be shown (`locationShownSql`, Q55/Q71); the settings are read for every request with a key, so all answers take the same work (security review I3). Any failure → 422 with one fixed body ("parameter not available for this asset"), so hidden, position and unknown keys look the same.
4. **Per-user lock:** `SET LOCAL lock_timeout = '1s'`, then `pg_advisory_xact_lock(hashtextextended('nexus.data_issue.user:' || user_id, 0))`. A burst from one user waits at most 1 s, then 55P03 → 409 `data_busy` through `adminWrite()` (security review L3).
5. **Duplicate guard** (before the limits, Q111, Ahmed 2026-12-14): the same user, project, asset, parameter, `dataFrom`, `dataTo`, `context` and cleaned description within 60 s (`IS NOT DISTINCT FROM`; only reports the caller can still see, `visibleDataIssues`) returns **200** with the existing report instead of a new row (a double click or a retry, also at the limit), and writes no second audit row. A report about another time is a new report (security review I4, QA O2).
6. **Limits:**
   - Count the caller's reports in the last hour and the last 24 h (`parseDataIssueSettings`).
   - Over a limit → 429 problem+json with `Retry-After` (seconds until the oldest counted report leaves the window, at least 1) and `code: "data_issue_rate_limited"` (a new `PROBLEM_CODES` entry, `10` Conventions).
   - Nothing is stored.
7. **Insert and audit:** insert the row (typed `DataIssueApiInsert` from `@nexus/db`), parse the details with `dataIssueReportedAuditDetailsSchema` (strict, `@nexus/shared`; DI-02 review L4), then `audit.record('data_issue.reported', ctx, trx)`. A failed audit write rolls the report back (`08` §2 step 6).

Response: **201** `{ id, reportedAt, status }`. `Cache-Control: no-store`.

**2. `GET /v1/data-issues/mine` (`data_issue.report`)**
- The caller's own reports, newest first. Paged (`limit` ≤ 100, keyset cursor `(reportedAt, id)`). Window `from`/`to`, default the last 90 days, at most 400. The default `to` is the **database** clock (`reportedAt` is too), so a report sent a moment ago is listed whatever the API clock says (QA D1); a cursor pins the window. The cursor is not a security boundary: scope and reporter are checked again on every request (security review I1).
- Item: `{ id, reportedAt, project { id, name }, asset { id, name } | null, parameter { key, displayName } | null, dataFrom, dataTo, context, description, status, resolvedAt, resolutionNote }`.
- `displayName` comes from the asset's own source type (ADR 0011), else null (the UI shows the raw key).
- **Scope:** only reports whose project is still in the caller's scope and not retired (all-projects admin: retired too). A user who lost access to a project no longer sees its reports, not even their own (default deny, R-03). The rows stay stored.
- The resolver's identity is **not** returned to the reporter; only the status, the time and the note are.

**Tests (`apps/api/test/data-issues-create.test.ts`):**
- Every 404 and 422 case, with byte-equal bodies.
- The period case (asset moved from A to B; reporting on A's range works for an A user, and for a B user only from the move on). A past period only with `telemetry.history`; a parameter through a past period only if seen since it began.
- Unassigned asset; retired project and asset; `site_metric` asset accepted.
- Position key on a withheld category → 422; on a reviewed category → ok.
- Hidden parameter.
- Limits: the 11th in an hour → 429 with `Retry-After`; two concurrent requests at the limit → exactly one stored.
- The duplicate guard.
- Hostile text stored cleaned; 1,001 characters → 422.
- Audit row present, with no description in `details`; a failed audit means nothing stored.
- `mine` scope.
- Default deny; OpenAPI current; no DATOMS import (boundary test).

**Docs:**
- `docs/10`: two rows, plus the new problem code in Conventions.
- `docs/08` §4: a short paragraph "Data issue reports".
- `docs/05`: API tree `modules/data-issues/`.

### DI-04 · Recipients (backend-api, M)

**Scope rule (`data-issue-scope.ts`, one place for all four endpoints):**
- A report is visible to a caller with `data_issue.read` when its `project_id` is in the caller's scope (`withProjectScope`) and the project is not retired. An all-projects admin (`isAllProjectsAdmin`) also sees retired projects; leadership does not (the `/trend` and events rule, Q66).
- The project is the one stored with the report, **never the asset's current project**. A report filed for A stays with A's recipients after the asset moves to B (the ADR 0012 rule for site events).
- The asset part of an item (`{ id, name, externalId }`) is returned as stored by id. Its name is DATOMS's current name. A link may 404 for a recipient who cannot see the asset's new project; that is accepted and documented.

**Endpoints**
1. **`GET /v1/data-issues` (`data_issue.read` · scoped).**
   - Filters: `projectId` (out of scope → 404, same body as `ProjectScopeGuard`), `assetId`, `status=open|resolved|all` (default `open`), `unread=true`, `from`/`to` on `reported_at` (default 30 days, at most 400; with `unread=true` and no `from` the default is `data_issue.unread_window_days`, Q121), `limit` (≤ 100), keyset cursor bound to the filters.
   - Item: the `mine` item plus `reporter { id, displayName }`, `resolvedBy { id, displayName } | null` and `read` (boolean). Newest first.
2. **`GET /v1/data-issues/unread-count?projectId=` (`data_issue.read` · scoped)** → `{ count, capped, windowDays }` (`windowDays`: the unread window counted, Q121).
   - Counts visible reports that are `open`, reported within `data_issue.unread_window_days`, **not reported by the caller**, and with no `data_issue_read` row for the caller.
   - Capped at 100 (`SELECT count(*) FROM (… LIMIT 100)`).
   - It never touches `events.event`, and the events count never touches these tables.
3. **`POST /v1/data-issues/read` (`data_issue.read` · scoped).** Body `{ ids: [uuid] }` (1 to 200) or `{ all: true, projectId? }`.
   - Ids not visible to the caller are ignored silently (same response shape).
   - `all` inserts read rows for the visible, open, unread reports in the unread window, at most 1,000 per call (`ON CONFLICT DO NOTHING`). The response has `{ marked, more }`, so the UI can call again.
   - Not audited: it is user read state.
4. **`PATCH /v1/data-issues/{id}` (`data_issue.read` and `data_issue.resolve` · scoped; both keys since Q118, Ahmed 2026-12-14).** Body `{ status: 'resolved', note? }` or `{ status: 'open' }`.
   - Not visible → 404.
   - Same status → 200 no-op, no audit.
   - `resolved` sets `resolved_at = now()`, `resolved_by` from the token, and the cleaned note.
   - `open` clears all three.
   - Audited `data_issue.status_changed` in the same transaction, details parsed with `dataIssueStatusChangedAuditDetailsSchema` (strict; DI-02 review L4).
   - The update sets `status`, `resolved_by` and `resolution_note` only (`DataIssueApiUpdate`): the trigger `data_issue_resolution_guard` stamps `resolved_at` on resolve and clears all three on reopen (DI-02 review L1), so a reopen is `SET status = 'open'`.
   - Runs in `adminWrite()`-style busy handling (409 `data_busy`).
   - Resolving changes nothing else in Nexus or DATOMS.

**Tests (`data-issues-scope.test.ts`, `data-issues-read.test.ts`, `data-issues-resolve.test.ts`):**
- **Scope matrix.**
  - Users: admin (all), a scoped admin, leadership, PM of A, PM of B, site_user of A (403: no `data_issue.read`), viewer (403), no token (401).
  - Data: reports on A, B, a retired project, an asset moved from A to B.
  - Each user sees exactly the expected set; `project` is always in the caller's scope.
- Out-of-scope `projectId` and invisible `id` → identical 404 bodies.
- Count: own report not counted; read and resolved not counted; window; cap and `capped`.
- **The DATOMS events unread count is the same before and after creating 50 reports** (cross-module test, once D21-04b is on main; until then, a test that no data-issue query reads `events.event` and the reverse).
- Mark read (ids, all with `more`); invisible ids ignored.
- Resolve and reopen with audit; a no-op writes no audit; a note over 1,000 → 422.
- Default deny; OpenAPI.
- Bench (`db/bench/screens.ts`): "data issues: open for a PM with 20 projects" and "unread count for leadership" on 100,000 reports, p95 < 300 ms, with `EXPLAIN ANALYZE` in the PR.

**Docs:** `docs/10` (four rows).

**Notes from DI-02 QA (build them in DI-04):**
- `PATCH` uses compare-and-set (`UPDATE … WHERE id = $1 AND status <> $new`), so a racing second resolver gets the same-status 200 no-op, not a 42501 from the resolution guard turned into a 500.
- Mark-read inserts go in a fixed order (`ORDER BY data_issue_id`), for `ids` and for `all`, so two overlapping calls cannot deadlock (40P01).
- Keep the `PATCH` transaction short: `data_issue_resolved_after_report_chk` compares with `now()`, the transaction start, so nothing slow may run before the update.

**Built (DI-04, 2026-12-14; branch `DI-04-data-issue-recipients` on DI-03):**
- Files: `data-issue-recipients.{service,repository}.ts`, `data-issue-paging.ts` (the cursor and window shared with `mine`) in `apps/api/src/modules/data-issues/`; tests `apps/api/test/data-issues-{scope,read,resolve,perf}.test.ts` with `test/helpers/data-issues-fixture.ts` (the app as the `nexus_api` role); bench cases in `db/bench/screens.ts` and a `--data-issues` load in `db/seeds/scale-100-sites.ts`.
- All four endpoints start from `visibleDataIssues` (`data-issue-scope.ts`). Every 404 of the module is the one `"Not found."` body (Q117), including a PATCH path that is not a UUID. `assetId` is a filter on the stored asset only: never 404 (an invisible asset lists nothing).
- `read` is true for the caller's own reports; `unread=true` keeps to the unread window, like the events list (Q116).
- `PATCH` body: one strict object (`status`, `note?`; a note only with `resolved`) instead of a union, so the DTO class can extend it. The 23514 of `data_issue_resolved_after_report_chk` (a report newer than the PATCH's transaction) is 409 `data_busy`, not 500. `SET LOCAL lock_timeout = '1s'` before the update. A same-status PATCH ignores a new note (no-op).
- Mark read: `ids` are sorted and inserted `ORDER BY` id; `all` takes 1,001 candidates in id order and inserts 1,000. Both run through `adminWrite()`. The deadlock test fails (409 from 40P01) when the order is removed; the racing-resolver test fails (500 from 42501) when the compare-and-set is removed.
- Reads run with parallel query off (`serialRead`): on the bench machine a parallel worker's start cost about 300 ms on a 3 ms query. `read` is a scalar subquery (one primary-key probe per returned row), not `EXISTS` (which the planner hashed over all the caller's read rows).
- Performance on 100,000 reports (`data-issues-perf.test.ts`, p95 over 30 requests through the API): PM open list (24 projects) about 15 to 30 ms; leadership unread count about 6 to 12 ms; PM count about 8 ms; leadership open list about 40 to 60 ms; PM unread only about 30 ms; leadership `status=all` over 399 days about 250 to 290 ms (held to 1 s; Q119). The test prints `EXPLAIN (ANALYZE, BUFFERS)` of the compiled statements.
- Security review (2026-12-14), fixed: L1 a cursor position must lie inside the cursor's own window (a year-0000 position was a PostgreSQL 22008, a 500; now 422, for the list and `mine`); L2 tests pin the exact response keys and that no email or Entra oid is returned, and the 404 matrix compares body, `content-type` and `cache-control`; I1 the query schemas of the list, the count and `mine` are strict (`?projectid=` is 422, not an unfiltered list); I3 mark read and the PATCH run in short transactions with `lock_timeout` 1 s and parallel query off. Accepted as is: I2, I5, I6.
- Questions raised and answered 2026-12-14: Q116 (own reports count as read: kept), Q117 (one "Not found." body: kept, orchestrator), Q118 (PATCH needs `data_issue.read` and `data_issue.resolve`: `@RequirePermission('data_issue.read', 'data_issue.resolve')`, tested with a test-only grant of `resolve` alone to the site user: 403, nothing changed), Q119 (no index now; revisit with real data).

### DI-05 · Web: report dialog, entry points, "My reports" (frontend, M)

**Steps**
1. **`features/data-issues/ReportDataIssueDialog.tsx`** (Radix Dialog), opened with a context `{ projectId, assetId?, parameterKey?, dataFrom?, dataTo?, context }`.
   - **"What will be sent"** shows the project name, the asset name, the parameter display name (or raw key) and the time or range in Asia/Dubai, as read-only text taken from data the screen already has. No value is sent or stored.
   - **Description**: a textarea, 1 to 1,000 characters, with a live count.
   - Hint (fixed text): "Describe what looks wrong. Do not include personal information. Nexus does not change DATOMS data; this goes to the admins, leadership and the project's managers."
   - **Send** is disabled while sending (no double submit).
   - **Success:** "Sent. You can follow it in My reports." with a link.
   - **Errors:**
     - 429: "You have sent many reports recently. Try again in n minutes." (from `Retry-After`).
     - 404: "This project or asset is no longer available to you."
     - 422: the field errors.
     - Other errors: retry, plus the reference.
   - All user text is rendered as text.
   - **Rendering of the description and the note** (DI-02 security review L3; applies to DI-05 "My reports" and DI-06 the reports tab): inside `<bdi>` (or `dir="auto"` with `unicode-bidi: isolate`), with `overflow-wrap: anywhere`, `white-space: pre-line` and the row clipped, so user text can never reorder or overflow what is around it. The API cleans the text (`cleanDataIssueText`: control, bidi, invisible, tag and other format characters removed, runs of combining marks cut to 3) and the database refuses the dangerous ones (0021 CHECKs).
2. **Entry points.** Each is shown only with `data_issue.report` (`<Can>`); a 44 px target with the label "Report a data issue" (icon plus text, or an accessible name):
   - device card: a header button, plus a row action in "Latest values";
   - asset side panel;
   - equipment table row menu (and the phone cards);
   - energy table row menu, and Box 3 value rows;
   - Box 2 and Box 3 headers (project only);
   - explorer series menu (with the series' project and the chart range).

   No entry point is added where no project is known.
3. **`MyReportsPage.tsx`**, route `/data-issues/mine` behind `data_issue.report`. It is reached from the dialog's success link and a "My reports" link inside the dialog. There is **no** new top-level nav item, so the nav does not change for viewers and site users.
   - Rows show the report time (Dubai), project, asset, parameter, description, status, "resolved hh:mm" and the note.
   - "Load more" follows the cursor.
   - Empty state: "You have not reported any data issues."
4. **Tests:** `test/report-data-issue.test.tsx` (MSW):
   - each entry point by permission (no button and no request without it);
   - the sent body per context;
   - length limit; double submit; the 429, 404 and 422 messages;
   - hostile text; axe; 390 px.

   `test/my-reports.test.tsx`.

**Docs:**
- `docs/11`: a new section "Report a data issue (S8-04)", plus the entry points in the device card, equipment, energy, project and explorer sections.
- `docs/05`: the route row and the web tree `features/data-issues/`.

**Notes from DI-02 QA (build them in DI-05):**
- The dialog's live count must count the text as the API stores it: `cleanDataIssueText` (NFC included), then code points (`dataIssueTextLength`). NFC can lengthen a text: 400 × U+FB2C becomes 1,200 code points, so a raw count would show 400 for a description the API refuses with 422.

**Built (DI-05, 2026-12-15; branch `DI-05-report-dialog` on DI-04):**
- Files: `apps/web/src/features/data-issues/`, `api/queries/useDataIssues.ts`, `api/queries/useAccessCacheGuard.ts` (taken out of the bell and shared). The details are in `docs/11`, "Report a data issue".
- The dialog lives in the app shell, not in the page that opens it, so a refresh that removes the row cannot lose the text.
- **Differences from the steps:** the table rows have a direct icon button, not a menu with one entry. "Sent from" is listed under "What will be sent", because `context` is in the body. A value on the page is repeated for reference with the words "the value is not sent". No answer and 5xx are told apart from a refusal: the report may have been stored. The 404 text also names the time when one was sent (Q110 (1)).
- The explorer keeps the project of each charted device in the URL (`&p=<assetId>:<projectId>`), because a series names only the asset.
- No API change. Tests: `test/report-data-issue.test.tsx`, `test/report-data-issue-entry-points.test.tsx`, `test/my-reports.test.tsx`, `e2e-api/data-issues-report.spec.ts`.
- Questions raised and answered 2026-12-15 (Ahmed): Q140 (a chart range the API refuses: sent without it, said first; kept as built), Q141 (a 404 to a report with a time offers "Send without the time": the same report, once, with no `dataFrom` or `dataTo`), Q142 (energy rows and Box 3 values send the time of the values shown, `valuesTs`; no value, no time).
- QA DI-05 (2026-12-15), fixed: B1 a stored report clears only the text that was sent; B2 see Q150; B3 an asset sent without a known name reads "Name not known"; B4 whether the time is sent is decided once, on opening; B5 "Load more" keeps the keyboard focus, also on the Notifications page. Each line of a person's text has its own direction.
- Answered 2026-12-15: Q150 (Ahmed: drafts outlive a session that ended, for the same `/v1/me` id only; `drafts.ts`), Q151 (orchestrator: the device card header sends the time of the values shown), Q152 (Ahmed: `equipment_box` and `energy_box` in `DATA_ISSUE_CONTEXTS`, no migration).
- Open: Q143 (the API refuses the time of values read before the asset's first project period, although the screens show them).

### DI-06 · Web: the reports tab and the nav rule (frontend, M)

**Steps**
1. **Navigation (`app/navigation.ts`).**
   - A destination may name **any of** several keys (`permissionAnyOf`). The Notifications item opens with `events.read` **or** `data_issue.read`, and its target is the first tab the user holds.
   - The guard and the nav still read the same table (`11` "One table, two readers").
2. **Routes:**
   - `/notifications` (DATOMS events, `events.read`, D21-04c);
   - `/notifications/data-issues` (`data_issue.read`).
   - Without the key, a deep link is not-found.
3. **Tabs** on the Notifications page: "DATOMS events" and "Data issue reports", each shown only with its own key. The reports tab shows its own unread count in the tab label, never added to the events count.
4. **`DataIssuesTab.tsx`:**
   - **Filters:** project (from `GET /v1/projects`), status (open, resolved, all), unread only, time window. All in the URL; a malformed value is ignored.
   - **Rows:** report time (Dubai), project, asset (a link to the device card with `asset.read`; a 404 there shows the card's "Asset not found"), parameter display name or raw key, the data time or range, the context in words, the reporter, the description (text only, line breaks kept), and the status with resolver, time and note.
   - **Unread rows** are marked with text and a dot, never colour alone.
   - **Actions:**
     - "Mark read" (and opening a row marks it read).
     - "Mark all read" (confirm; loops while `more`).
     - With `data_issue.resolve`: "Mark resolved" (optional note, confirm) and "Reopen".
     - Every write refetches the list and the counts.
   - **Copy (fixed):** "Reports sent by Nexus users about data they saw. They are not DATOMS events and do not change any data."
   - **States:** "No open data issue reports" with "Show all"; error with retry; not-found for a URL project the API answers 404 for.
5. **Tests:**
   - `test/data-issues-tab.test.tsx` (MSW: rows, "—", filters and URL, paging, read, resolve with note, reopen, hostile text, axe, phone cards).
   - `test/nav-by-role.test.tsx`: counts from the seed become admin 18, leadership 10, project_manager 10, site_user 6, viewer 4. The Notifications item shows for admin, leadership, PM and site_user (`events.read`); the reports tab shows for admin, leadership and PM.
   - `e2e-nav/` at 1440 and 390 px.

**Docs:**
- `docs/11` "Navigation and route guards": the any-of rule and the tab.
- `docs/11`: a new section "Data issue reports tab".
- `docs/05`: the routes table.

**Built (DI-06, 2026-12-16; branch `DI-06-reports-tab` on `orch-1215-combo`):**
- Files: `features/data-issues/{DataIssuesTab,ResolveReportDialog}.tsx`, `filters.ts` and `components/`; `features/notifications/components/NotificationsHeader.tsx` (the tabs); `app/navigation.ts` (`NOTIFICATIONS`); `api/queries/useDataIssues.ts`. The details are in `docs/11`, "Data issue reports tab".
- **Differences from the steps:** the any-of rule is a screen with tabs (`NavTabs`), each tab with its one key, instead of a `permissionAnyOf` on a destination, so the nav, the tabs and the guards read one list. Reports are cards at every size, not a table on wide screens, because the free text needs the width. "Mark these read" is added for views that do not hold every unread report (the Q100 rule).
- Shared with the events page instead of copied: `components/ui/FilterFields.tsx`, `components/data/{ReadMark.tsx,unreadCount.ts}`, `lib/{dubai-days,useUrlFilters,return-focus}.ts`.
- No API change. Tests: `test/data-issues-tab.test.tsx`, `test/nav-by-role.test.tsx`, `e2e-nav/data-issues.spec.ts`, `e2e-api/data-issues-received.spec.ts`.

### DI-07 · Header indicator (frontend, XS; waits for Q95)
Build exactly the answer to Q95. The rules that hold in every option:
- Two separate API counts (`/events/unread-count`, `/data-issues/unread-count`).
- Each count is polled every 60 s only while the tab is visible, and only with its key.
- Accessible names say both numbers in words.
- The DATOMS count is never changed by reports (Q88).

**Built (DI-07, 2026-12-16; branch `DI-06-reports-tab`):**
- `app/layout/NotificationBell.tsx`: one link with two badges and one name that says both numbers in words (Q95 (a)). The details are in `docs/11`, "Navigation and route guards".
- With the DATOMS events only, the bell is as it was before. A count that failed or has not loaded has no badge, and with the reports the name says so.
- Only the bell repeats the two counts every 60 s; before this the Notifications page had a second timer for the events count.
- No API change. Tests: `test/notification-bell.test.tsx`, `e2e-nav/{nav,data-issues}.spec.ts`, `e2e-api/data-issues-received.spec.ts`.

### DI-08 · QA (qa, S)
See §7.

**QA (DI-06, DI-07, DI-08, 2026-12-16; branch `DI-06-qa`):** tests in `apps/web/test/qa-di-06-*.test.tsx` and `apps/web/e2e-api/qa-di-06.spec.ts`. Five bugs, each held by a test named `BUG B<n>`; all fixed on `DI-06-reports-tab` (2026-12-16; how the rows now behave: `docs/11`, "Data issue reports tab"):
- **B1**, **B2** (`DataIssuesTab.tsx`): a report resolved here without being read keeps "Unread" after "Mark these read", and keeps "Mark all read" offered although it can never mark it (see Q210).
- **B3** (`DataIssuesTab.tsx`): when the list is read again while a change is on its way and the next read fails, the row shows the old status next to "The report is resolved.".
- **B4** (`ConfirmDialog.tsx`, `lib/return-focus.ts`): after a role or project access is revoked in the user drawer, the focus goes to the page behind the open drawer. In the browser this came with this branch.
- **B5** (`DataIssuesTab.tsx`): when a project is taken away, reports marked read or resolved here stay on the screen after the list refresh.

Not done: the load test of §7 item 6 (it needs a deployed environment, `docs/14`). Questions raised: Q210 to Q212, all answered 2026-12-16. Q210 changed the API: the PATCH also writes the read row of whoever changed the status.

## 4. Order of work

```
DI-01 (docs, first)
DI-02 ── DI-03 ── DI-04 ──────────── DI-06 ── DI-08
            └── DI-05 (MSW from the DI-03 schemas)
D21-04c, D21-04d ───────────────────┘ (route and page for DI-06)
Q95 ── DI-07 (after DI-04 and D21-04c)
```

- **Backend:** DI-02, then DI-03, then DI-04, about 6 days. Nothing waits on DATOMS or on Q77.
- **Frontend:** DI-05 can start once the DI-03 schemas are committed. DI-06 needs the D21-04c and D21-04d Notifications route and page. If they are late, DI-06 may land the reports tab at `/notifications/data-issues` with the nav any-of rule alone, and the events tab joins when D21-04c/d merge.
- **Q95** blocks DI-07 only. Without an answer, reports are reachable from the nav item and the tab count, and the bell shows DATOMS events only, as Q88 decided.

## 5. Design review against the hard rules and ADRs

| Rule / ADR | How the plan meets it |
|---|---|
| 1 Data as reported | A report never changes, hides, flags or recolours data, and makes no status, threshold or severity. The dialog shows what the screen shows; no value is copied into the report (the stored DATOMS value stays the truth). "—" for missing parts. |
| 2 DATOMS only in datoms-client | The feature never touches DATOMS. No new client code; the API boundary test still holds. |
| 3 Nothing hard-coded | Recipients come from a permission plus scope, never a role name. Limits and the unread window are settings. Parameter names come from the dictionary (ADR 0011). The context list is UI vocabulary in a shared enum (not DATOMS data). |
| 4 Users never add DATOMS calls | No DATOMS call anywhere. Reports and counts read and write Nexus's DB only. |
| 5 DATOMS limits | Not affected. |
| 6 Permission and scope on every endpoint | Three new keys, one per action. Every endpoint has `@RequirePermission`. Every read and write goes through `withProjectScope` (one scope module). Out of scope → 404 with one body. No live push in this plan (later via server-side subscriptions, ADR 0008). |
| 7 ArcGIS only behind MapView | Not touched. |
| 8 Never delete | Reports and read rows are never deleted (no DELETE grant). Not synced rows, so no `source_system`; asset and project links kept for BIM-era joins. 0001 untouched; new migration 0021 plus `db/schema.sql`; `db:check`. |
| 9 Time | `timestamptz` UTC; shown in Asia/Dubai. |
| 10 Secrets | None. Logs carry ids and counts, never the description or the note. Audit details carry no free text. |
| Out-of-scope list (CLAUDE.md) | Not a Nexus-made alert: a person writes it, and Nexus computes nothing. Not a "report" in the reporting sense: no export or document. Not email. |
| ADR 0008 | No live push now; a slim, server-side-subscribed message later. |
| ADR 0009 | Not an equipment list. A report may point at a `site_metric` asset. Entry points follow each screen's own `kind` rule. |
| ADR 0011 | Parameter names come from the asset's own source type. |
| ADR 0012 | A report keeps the project it was filed under, like site events. |
| ADR 0014 | No DATOMS data is invented. The feature is Nexus's own workflow, like the audit log (ADR 0014 item 7). |
| ADR 0015 / Q88 | Separate tables, endpoints, count and tab. `events.event` and its count are untouched (tested). |
| Q55 / Q71 privacy | A position parameter of a hidden-location asset cannot be named. No value is stored. The dialog warns against personal data. Free text is kept out of audit and logs. |
| Q74 retention | No purge; rows kept (Q74's "no purge" stance; any change needs an ADR, §1). |

## 6. Security review points (for the security-reviewer on each PR)

1. **Scope and oracles.**
   - One body for every 404 (unknown or out-of-scope project, invisible asset, unknown report id).
   - One body for every parameter 422.
   - Read-state writes ignore invisible ids silently.
   - The count never includes invisible reports.
   - `mine` hides reports of projects the reporter lost.
2. **Identity from the token.** `reported_by`, `resolved_by` and read rows always come from the token, never the body. The API cannot rewrite who reported, what, or when (column grants).
3. **Abuse.**
   - Per-user hourly and daily limits under an advisory lock (no race past the limit).
   - The duplicate guard.
   - The global per-user and per-IP limits still apply.
   - Body limit; description and note at most 1,000 characters and 20 lines.
   - The limits are deploy-only (guard trigger), so no admin request can lift them.
4. **Untrusted user text.**
   - Cleaned at the API (control, bidi, invisible and tag characters).
   - Rendered as text only (no `dangerouslySetInnerHTML`), with line breaks via CSS `white-space: pre-line`.
   - Never logged, never in audit, never in a URL.
5. **Privacy.**
   - The reporter's name is shown only to recipients of that project.
   - The resolver is not shown to the reporter.
   - No value or position is stored.
   - Position keys are refused for hidden-location assets.
6. **Least privilege.** The worker has no privilege on either table. The API has no DELETE and no UPDATE of report content.
7. **Separation from DATOMS events.** No query of the `data-issues` module reads or writes `events.event`, `event_read` or `read_marker`, and the reverse (a grep test in `apps/api/test/`).
8. **Audit.** Create, resolve and reopen are each audited in the same transaction. A failed audit write rolls the change back.

## 7. QA plan (DI-08 plus each task's own tests)

1. **Unit:** text cleaning (hostile table: bidi, zero-width, tags, CRLF, 21 lines); the settings parser; DTOs.
2. **Database:** migration 0021 up, down, up; the grant matrix (worker none, API column limits); the guard; the permission seed; `db:check`.
3. **API integration:** the DI-03 and DI-04 matrices; limits under concurrency; duplicate guard; audit; events-count isolation; default deny; the OpenAPI diff.
4. **Web component tests** (MSW): the dialog per entry point and permission, "My reports", the reports tab, nav by role, axe.
5. **End-to-end, real API** (`apps/web/e2e-api/data-issues.spec.ts`, on the run's own `nexus_e2e_api_<suffix>` database):
   - A site_user of project A reports a value from the device card and sees it in "My reports".
   - The PM of A sees it in the reports tab (unread), marks it read and resolves it with a note.
   - The site_user sees "resolved" and the note.
   - The PM of B and the site_user of B see nothing; a direct `GET /v1/data-issues?projectId=A` is 404 for the PM of B.
   - A viewer has the button but no reports tab.
   - Leadership sees it.
   - Axe, 44 px targets, no sideways scroll at 1440 and 390 px.
6. **Performance:**
   - Bench cases on 100,000 reports, p95 < 300 ms (N-04).
   - The S5-04 k6 harness with 1,000 virtual users polling `/data-issues/unread-count` every 60 s (holders of `data_issue.read` only), p95 < 300 ms.
7. **Abuse:** a scripted burst of 50 reports from one user stores exactly the hourly limit; each refused call is 429 with `Retry-After`.
8. **Regression:** the Notifications (D21-04) suites, device card, equipment, energy and explorer stay green; `nav-by-role` counts updated.

## 8. Exact doc edits (applied by the task named in brackets)

**New ADR `docs/adr/NNNN-data-issue-reports.md` [DI-01]** (next free number; template `0000`):
- **Title:** "Report a data issue: Nexus-made in-app reports, kept apart from DATOMS events".
- **Status:** accepted when Ahmed merges DI-01 (decision Q64, Ahmed 2026-12-04).
- **Context:**
  - S8-04 asked for a link that sends data problems to "the site / technical team contact".
  - DATOMS holds no contacts (ADR 0014).
  - Q64 chose an in-app notification to Admins, Leadership and Project managers (their projects).
  - The bell counts DATOMS `fault`, `violation` and `maintenance` events only (Q88).
  - CLAUDE.md puts Nexus-made alerts out of scope.
- **Decision:**
  1. A data issue report is a message written by a person, stored by Nexus in `events.data_issue` (with per-user read state in `events.data_issue_read`). It is never a DATOMS event, never written to `events.event`, never counted by the events unread count, and never changes any data, status or colour.
  2. Three permissions: `data_issue.report` (all roles), `data_issue.read` and `data_issue.resolve` (admin, leadership, project_manager). Recipients are the holders of `data_issue.read` whose scope includes the report's project. No role is named in code.
  3. A report belongs to the project it was filed under, checked in scope at creation, and stays there after an asset moves.
  4. Per-user limits and the unread window are deploy-only settings (`data_issue.*`).
  5. No value or position is stored; free text is cleaned and kept out of logs and audit.
  6. No purge.
  7. How the header shows reports is Q95.
- **Options considered:**

  | Option | Verdict | Why |
  |---|---|---|
  | (a) Rows in `events.event` with `source_system = 'nexus'` | Rejected | Mixes user text with vendor text, defeats the events fill-once trigger and the Q88 count, and breaks "events as reported" |
  | (b) Email to an address in a setting | Rejected | Q64 said in-app |
  | (c) Own tables in the notifications area (chosen) | Chosen | Keeps the two apart while sharing the Notifications page |

- **Consequences:**
  - The nav item opens with either of two keys.
  - The role-permission counts change.
  - Live push later through ADR 0008's server-side subscriptions.

**`docs/00-README.md` [DI-01]:** add the ADR row: "| NNNN | Report a data issue: in-app reports by users, stored apart from DATOMS events, recipients by permission and scope (Q64) |".

**`docs/source/backlog.md` [DI-01]** (and the spreadsheet by hand):
- S8-04:
  - Replace step 2 with "2. Sends an in-app report (project, optional asset, parameter and time, description) to the holders of `data_issue.read` for that project: admins, leadership, project managers (Q64, Ahmed 2026-12-04). No email. Read-only towards DATOMS."
  - Replace step 3 with "3. Build plan: `docs/sprints/Q64-data-issue.md` (DI-01 to DI-08; migration 0021)."
  - External blocker: "none (Q95 decides the header indicator only)".
  - Acceptance: "A report reaches every recipient of the project in-app and no one else; it changes no data".
  - Estimate: "about 13 days (plan)".
- Add a section "Q64 · Report a data issue" with one row per DI task.

**`docs/scope/api-availability.md` [DI-01]:** S8-04 row: Available "n/a (Nexus's own workflow, ADR 0014 item 7)"; Decision "**Build** in-app (Q64; `docs/sprints/Q64-data-issue.md`)".

**`docs/guide/user-guide.md` [DI-05]:** §11: drop "(coming soon)" and describe the button places, "My reports", and who receives a report.

**`docs/runbooks/handover.md`:** done on 2026-12-07 with this plan (the migration number and the plan pointer).

**Behaviour docs, with their tasks:**
- `docs/05` [DI-03, DI-05, DI-06]
- `docs/06` [DI-02]
- `docs/08` §3, §4 [DI-02, DI-03]
- `docs/10` [DI-03, DI-04]
- `docs/11` [DI-05, DI-06, DI-07]
- `docs/14` [DI-08: checklist line "data issue reports never touch `events.event` or its count; recipients are by `data_issue.read` and scope"]

## 9. New open questions

| # | Question | Blocks |
|---|---|---|
| Q95 | How does a recipient notice a new data issue report, given that the bell counts DATOMS events only (Q88)? (Added to `docs/open-questions.md`.) | DI-07 only |
