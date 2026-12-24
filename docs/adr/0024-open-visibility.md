# 0024 · Open visibility: every signed-in user sees every project

- **Status:** accepted
- **Date:** 2026-12-23
- **Deciders:** Ahmed
- **Amends:** requirement R-03 and `docs/08` §3 (project scope per role) for now. Keeps ADR 0012 and the Q115 rule of migration 0022.

## Context
- Phase 1 was built with per-project access: a role either sees all projects (`access.role.all_projects`: admin, leadership) or only the projects granted in `access.project_access` (project_manager, site_user, viewer). A project outside the scope is a 404.
- A signed-in user with **no role** (an account assigned to the Nexus enterprise app, but in no group that an admin has mapped in `access.group_role`, and with no direct role in `access.user_role`) had no permission at all: `GET /v1/me` worked and every data route answered 403.
- Ahmed, 2026-12-23: "Anyone signed in can see the models and all projects and everything. Anyone who has access can view everything; the app has nothing sensitive." Who the users will be is not settled, so no new roles and no new permission design.
- How a user gets a role today: only in Nexus's database. The Entra token carries `oid` and the `groups` claim (ADR 0008), never an app role. Roles come from `access.user_roles(user, groups)`: direct rows in `access.user_role` plus the roles mapped to the token's groups in `access.group_role`. Entra decides only who can sign in ("assignment required" on the enterprise app).

## Decision
**Every signed-in, active user sees every project and all project data, read-only. It is done with data, not by removing code.**

1. **Every role has `all_projects = true`** (migration `0033_open_visibility`; the number is provisional and is set when the branch merges, because `db:migrate` checks the order. Wherever the docs say "migration 0033" they mean this file. It depends only on migrations 0001 to 0025). `withProjectScope`, `ProjectScopeGuard`, `AccessContext.allProjects`, `access.project_access` and the route decorators are unchanged; with all projects they do not filter by project.
2. **A user without a role gets the default role.** New column `access.role.is_default` (at most one role, unique index), set on `viewer`. `access.user_roles()` returns the default role only when the user has no other role. That function is the one place roles are read (the API's access context, `GET /v1/me`, the admin users list), so they all agree. `InMemoryAccessDirectory` (tests) does the same.
3. **Permissions are not changed.** What a user may open still follows the role's permission keys (`docs/08` §3): a viewer has the map, the project pages, the equipment and the device cards; history, events and the explorer still need a role that holds those keys. Every admin screen and every change (settings, links, users, projects, sync, retire) still needs its admin key, which only `admin` holds.
4. **Sign-in is still required everywhere,** and a deactivated user (`is_active = false`) is still refused with 403.
5. **Rows without a project stay admin-only.** An unlinked asset needs `admin.projects.manage` as well as all projects (`isAllProjectsAdmin`, `includeUnlinked`), so nothing changes there. The same holds for retired projects.
6. **The database refuses an admin-wide key, and any other `admin.*` key (`admin.projects.manage`, and admin keys added later), on the default role** (`access.assert_admin_wide_roles()`, SQLSTATE 23514, message starting `Q115:`): it would give every account that admin right. The migration also changes the descriptions of `project_manager`, `site_user` and `viewer` in `access.role` from "Assigned projects" to "All projects".

## Options considered
| Option | Pros | Cons |
|---|---|---|
| **Data: `all_projects` on every role, plus a default role in `access.user_roles()`** (chosen) | No API code changes. Reversible by an `UPDATE`. One place decides roles, for every reader. The Q115 rule keeps holding. | One new column and a changed SQL function. The 0022 rule binds nothing while every role has all projects. |
| Default viewer in API code (`loadAccess`: no role means viewer) | No schema change. | A role code hard-coded in the API (rule 3). The admin users list would not show it. Needs a code change to undo. |
| Remove `withProjectScope` and the scope guard | Less code. | Per-project access could not come back without a rewrite. Loses the unlinked and retired rules that live in the same code. |
| Map one Entra "everyone" group to viewer | No change at all in Nexus. | Depends on Innovo IT adding every user to a group and assigning it to the app; a user outside it still gets 403. |

## Consequences
- **Scope 404s are gone for projects.** A request for a project that exists answers for every signed-in user with the route's permission. 404 remains for unknown ids, retired projects (non-admins), unassigned assets (non-admins) and malformed ids.
- **What `allProjects` alone already opened is now open to every role,** as it was for leadership: the DATOMS site name of a moved asset (`siteName`, `docs/08` §4, Q67), all time periods of an asset's history for holders of `telemetry.history` ("history stays with its project" no longer hides anything, because every project is in scope), and data issue reports of every project for holders of `data_issue.read` (project managers now receive all projects' reports).
- **Admin routes that check all projects in the handler** (`POST /admin/projects`, source links, link to-do) still need their admin key first, so they stay admin-only.
- **The Q115 rule (migration 0022) is still enforced but binds nothing today,** because no role is limited. The guard against it is now human review of `access.role_permission` migrations, the runtime backstop in the API, and the new default-role check. `admin.projects.manage` is not an admin-wide key, so the database does not refuse it on the default role: never grant it there.
- **`access.project_access` rows and the admin "project access" screen stay** but have no effect while every role has all projects.
- **Tests:** the endpoint tests that asserted a 404 for another project's data now assert that a non-admin sees it. The tests of the scope mechanism itself (`withProjectScope`, the guard, the Q115 triggers) put the test database back to limited roles first, so the way back stays proven.
- **Role descriptions** in `access.role` still say "assigned projects": they describe the role's design, and no screen shows them.

## How to reverse (data only)
1. `UPDATE access.role SET all_projects = false WHERE code IN (...)` for the roles to limit (revoke any admin-wide key from them first, or the 0022 trigger refuses).
2. `UPDATE access.role SET is_default = false` if a user without a role must see nothing again.
3. Grant projects in `access.project_access` (the admin screen).
4. Put "Assigned projects" back in `access.role.description` of the limited roles.

Do it in a migration (the API role cannot write `access.role`). The database announces the change (`NOTIFY nexus_access`), so every API instance drops its access cache at once.
