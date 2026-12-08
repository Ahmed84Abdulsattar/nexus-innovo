# 0016 · Report a data issue: Nexus-made in-app reports, kept apart from DATOMS events

- **Status:** accepted when Ahmed merges DI-01 (the decision: Ahmed, Q64, 2026-12-04; the header indicator and who reports and resolves: Ahmed, Q95, 2026-12-07). The details below were proposed by the architect agent in `docs/sprints/Q64-data-issue.md`.
- **Date:** 2026-12-08
- **Deciders:** Ahmed, with the architect agent
- **Build plan:** `docs/sprints/Q64-data-issue.md` (tasks DI-01 to DI-08, migration `0021`).
- **Related:** ADR 0008 (server-side live subscriptions), ADR 0012 (a site event stays with its project), ADR 0014 (API-only scope; item 7, Nexus's own workflow), ADR 0015 (DATOMS events are the source of Notifications), Q88 (the bell count).

## Context
- **The task.** Backlog S8-04 ("Report a data issue link", requirement "Risks: data quality") asked for a link on data boxes that sends a data problem to "the site / technical team contact".
- **DATOMS holds no contacts** (ADR 0014, `docs/scope/api-availability.md` section 2). Per-site routing to a contact cannot be built from DATOMS data.
- **Q64 (Ahmed, 2026-12-04):** a report is an **in-app notification**, not an email. It goes to Admins and Leadership (all projects) and to Project managers (their own projects only), built on the Notifications feature (D21).
- **Q95 (Ahmed, 2026-12-07):**
  - the header bell shows reports as a **second, separately labelled badge**; it never adds to the DATOMS events count;
  - **every role, viewers included, may report**;
  - admins, leadership and project managers (their projects) may **resolve and reopen**.
- **The bell counts DATOMS `fault`, `violation` and `maintenance` events only** (Q88, deploy-only setting `events.bell_categories`). `events.event` holds DATOMS Customer Events exactly as reported, with a fill-once trigger, worker-only writes and redaction rules (ADR 0015).
- **CLAUDE.md** puts Nexus-made thresholds, statuses and alerts out of scope, and hard rule 1 says data is shown as DATOMS reports it.

## Decision
A data issue report is **a note written by a person about data they saw**. Nexus stores it in its own tables and shows it in-app to the people who hold the permission to receive it for that project. It is never a DATOMS event, and it is never a status, threshold, alarm, flag or override on the data.

1. **What it is, and what it is not.**
   - A report is stored in `events.data_issue`, with per-user read state in `events.data_issue_read` (migration `0021`).
   - It is never written to `events.event`, never listed by `GET /v1/events`, and never counted by `GET /v1/events/unread-count`.
   - It changes no data: no DATOMS call is made, and no asset, value, status, colour, count or freshness label changes. Nexus computes nothing from a report: no severity, no category, no threshold. Recipients check the value with DATOMS or on site.
   - This is Nexus's own workflow, like the audit log (ADR 0014 item 7). It is not DATOMS data, so hard rule 1 and ADR 0014 are not affected.
2. **Permissions, not role names.** Three keys:

   | Key | Meaning | Roles in the seed |
   |---|---|---|
   | `data_issue.report` | Report a data issue about a project, asset or value you can see | admin, leadership, project_manager, site_user, viewer (Q95) |
   | `data_issue.read` | Receive data issue reports for your projects | admin, leadership, project_manager |
   | `data_issue.resolve` | Mark data issue reports resolved or open | admin, leadership, project_manager (Q95) |

   **Recipients are the holders of `data_issue.read` whose project scope includes the report's project.** With today's seed that is exactly Q64's list. No role is named in code; a later role change is a migration.
3. **A report belongs to the project it was filed under.** The project is checked in the reporter's scope at creation, and the report stays with that project after the asset moves (the ADR 0012 rule for site events). Every endpoint has `@RequirePermission` and goes through `withProjectScope`; out of scope is 404 (hard rule 6).
4. **Limits are deploy-only settings.** `data_issue.max_per_user_per_hour`, `data_issue.max_per_user_per_day` and `data_issue.unread_window_days` are data, and the settings guard refuses API writes to the `data_issue.` prefix, so no admin request can lift them.
5. **Privacy.**
   - No value and no position is stored; a report names a parameter key only. A position parameter of an asset whose location is hidden cannot be named (Q55, Q71).
   - The description and the resolution note are user free text: cleaned at the API, rendered as text only, and kept out of logs, `audit.log` and URLs.
   - The resolver's identity is not shown to the reporter.
6. **No purge.** Reports and read rows are never deleted (no DELETE grant; the worker has no privilege on either table), as for Q74. A purge or anonymisation rule (for example from Q55) needs a new ADR.
7. **How the header shows reports (Q95 (a)).** A second, separately labelled badge on the bell, fed by its own count (`GET /v1/data-issues/unread-count`). The two numbers are never added, in the API or in the UI, and the DATOMS count stays as Q88 defined it.
8. **Delivery is in-app only.** No email, Teams, SMS or push (Q64). No live push in phase 1: counts are polled every 60 s while the tab is visible. Live push later goes through ADR 0008's server-side subscriptions, as a slim `data_issue.created` message (ids only).

## Options considered
| Option | Pros | Cons |
|---|---|---|
| (a) Rows in `events.event` with `source_system = 'nexus'` | One table and one list for all notifications | Mixes user text with vendor text and its redaction; defeats the fill-once trigger and the worker-only grants; changes what the Q88 count means; breaks "events as reported" (ADR 0015). **Rejected.** |
| (b) Email to an address kept in a setting | Little to build | Q64 chose in-app; one address cannot follow project scope. **Rejected.** |
| (c) Own tables in the notifications area, recipients by permission and scope | Keeps reports and DATOMS events apart while sharing the Notifications page; scope and default deny as everywhere else | Two counts and two tabs to show. **Chosen.** |

## Consequences
- **Easier:** S8-04 is buildable without DATOMS contacts and without any DATOMS call. Recipients follow Entra roles and project scope with no extra configuration.
- **Changes:**
  - The Notifications nav item opens with either `events.read` or `data_issue.read` (DI-06), and the page has two tabs.
  - The role-permission counts change (the nav-by-role test, `docs/08` §3).
  - The bell gets a second badge (DI-07).
- **To watch:**
  - Abuse and noise: the per-user limits and the unread window are settings; change them by deployment, not by code.
  - Free text may hold personal data despite the dialog's hint (Q55). If Innovo's data classification asks for a retention rule, write a new ADR.
  - A recipient may follow an asset link that 404s after the asset moved to a project outside their scope. That is accepted (default deny).
- **How to reverse:** drop the feature with a down migration of `0021` (lossy: the reports are lost) and remove the module. Nothing else in Nexus depends on reports.
