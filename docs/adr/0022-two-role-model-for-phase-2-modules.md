# 0022 · Two roles for the phase 2 modules: viewers and admins, with no new permission keys

- **Status:** Proposed
- **Date:** 2026-12-22
- **Deciders:** Ahmed
- **Amends:** `docs/08-auth-and-access.md` section 3 (`cctv.view` leaves "Reserved").
- **Details:** `docs/proposals/phase2/04-security-and-privacy.md`, `05-architecture.md` sections 2, 7.6, 8.3, 8.11, 13.

## Context

- Ahmed, 2026-12-22: "forget about roles and permissions right now, just make admins and viewers only."
- Phase 1 has five roles (`admin`, `leadership`, `project_manager`, `site_user`, `viewer`), permission keys, and project scope. All of it is built and tested. Hard rule 6 needs a permission on every endpoint and a scope on every project query.
- The research files proposed new keys (`bim.manage`, `manpower.read`, `trips.read`, `materials.read`, `materials.manage`). Three keys are reserved and held by admin only: `cctv.view`, `media.read`, `bim.view`.
- Ahmed, 2026-12-22 (later): legal is fine, so viewers inside their project scope may watch CCTV.

## Decision

1. **Two roles in meaning, the existing roles in code.**
   - A **viewer** is any signed-in user with `project.read`. All five roles have it.
   - An **admin** is the existing `admin` role.
2. **No new permission keys.**
   - Reading models, plans, zones, trips, manpower and materials needs `project.read`.
   - Linking and tracking Forma files, creating and publishing model versions, giving drawings to levels, drawing zones, importing materials, setting the column map and status tones, and setting up cameras need `admin.projects.manage`.
   - Watching CCTV needs `cctv.view`.
3. **`cctv.view` is granted to the viewer roles.** Migration `0032_media` grants it to `leadership`, `project_manager`, `site_user` and `viewer`. Admin has it already. So every user may watch the cameras of the projects in their scope, and no others.
4. **CCTV keeps its own key** although every role holds it. Video is the most sensitive data in Nexus, and one key lets it be taken from a role by one row, with no code change.
5. **Every stream ticket is audited.** The audit row `cctv.stream_started` (who, which camera, which project, when, live or playback) is written in the same transaction as the session, before the ticket is returned. This holds for viewers and admins alike.
6. **Project scope is unchanged.** Every new project query uses `withProjectScope`. Out of scope is 404. A module whose flag is off is 404.
7. **`bim.view` and `media.read` stay reserved and unused.** They are not removed (permission keys are append-only).
8. **Finer rights come later by rows, not by code**, where a key exists. Where finer rights would need a new key (for example "may import materials but is not an admin"), that is a new ADR.

## Options considered

| Option | Why not, or why |
|---|---|
| **Existing keys: `project.read`, `admin.projects.manage`, `cctv.view`** | **Chosen.** It is what Ahmed asked for, with nothing new to test in the access layer. |
| One new read key and one new manage key per module | Ten keys nobody asked for, each needing matrix tests, seed rows and admin screens. It can be added later without breaking callers. |
| Drop project scope for the new modules ("just viewers") | A site user would see other projects' cameras and manpower. The scope exists and costs nothing to keep. |
| Put CCTV under `project.read` too | No way to take video from a role without a code change. |
| CCTV for admins only | Was the first plan while legal sign-off was open. Replaced by Ahmed's decision of 2026-12-22. |

## Consequences

- `docs/08` section 3: the permission table ticks `cctv.view` for all five roles. The permission matrix test gains a row per new route.
- The modules list (`GET /v1/projects/{projectId}/modules`) leaves out `cctv` for a caller without `cctv.view`, so the web shows no tab.
- A person who should not watch cameras must lose `cctv.view` through a role change. Today that means a role without it would have to be made, which is a row in a migration.
- Materials import and model set-up are admin work for now. If the site store should upload its own sheet, a new key and an ADR are needed.
- The audit log grows by one row per stream ticket. At the caps (section 8.12 of `05`) that is small.
