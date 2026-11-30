# 11 · Frontend guide

## Data display rules (most important)
1. **Show exactly what the API returns.** Never calculate a status, threshold, alarm or colour from values. Colours come only from `status.display` (asset) or `state` (project).
2. **Render parameters generically.** Loop over `latestValues` (from `GET /assets/{id}`; lists and live messages don't carry values) using the display name and unit that come with each value. They are per source type (ADR 0011): the same key can have a different name on a DG and on a solar inverter, so never look a name up by key alone or reuse one asset type's name for another. If there is no entry, show the raw key and no unit. In the explorer, label each series with its own asset's name for the key. Never write a hard-coded list of parameters, except as an optional "pinned first" order from config.
3. **Always show freshness.** Every live value or box shows "updated hh:mm" (Asia/Dubai). Values with `stale: true` from the API show as stale (greyed, with a clock icon). The frontend never works out staleness itself. An asset the API flags as offline (no packet for 24 h, ADR 0013) shows the text "Offline" with its last packet time, next to its DATOMS status, never instead of it: it is a data-freshness label, not a status, and never changes a colour or a count. "No data" is shown as "—", never as 0. A field the DATOMS bulk response doesn't carry yet (`null` from the API) shows "no data yet" (ADR 0010).
4. **Never colour alone.** Status always shows text or an icon next to the colour (accessibility).
5. **Units and numbers.** Format with `Intl.NumberFormat('en-AE')`. Keep the source precision up to 2 decimals for display. Use the unit from the API exactly as given.
6. **Label what Nexus observed.** The status timeline is labelled **"observed by Nexus"** (status changes seen in polls, accurate to about one poll interval; ADR 0007). The DATOMS status is read from the Asset List every `poll.asset_list_interval_seconds` (300 s by default, `07` §3.6, Q54), so the timeline is accurate to about that interval.
7. **Equipment only.** Equipment tables, counts and map markers show only what the API returns (`kind = 'physical'`). Site-level records appear only in the energy box and ribbon (ADR 0009).
8. **Only what the DATOMS API supplies (ADR 0014).** Build no placeholder, "coming later" slot, empty column, filter chip, legend entry or nav item for data the DATOMS API does not send (`docs/scope/api-availability.md`): no alerts or bell, no ownership column, no totals, ratios, shares or CO2, no idle column, no hoist row. Rows, columns, filter options and legend entries come from the data (the asset types, status labels and parameters present). A value missing inside a feature that exists still shows "—" with its time (rule 3).

## Status and state tokens (`styles/tokens.css`)
| Token | Use | Colour |
|---|---|---|
| `--state-active` | Project active | green |
| `--state-central-store` | Central store | blue |
| `--state-finished` | Finished | grey |
| `--state-in-bid` | In bid | yellow / light green |
| `--status-running` | Running | green |
| `--status-idle` | Idle | amber |
| `--status-maintenance` | Maintenance | red |
| `--status-off` | Off | grey |
| `--status-unknown` | Unknown or unmapped | neutral outline |
Check contrast in both light and dark themes (WCAG AA).

**Project states are a fixed Nexus list (decided by Ahmed, 2026-10-22).** `active`, `central_store`, `finished` and `in_bid` (plus `unknown`) are Innovo's own project states from the structure sheet, not DATOMS data. They live in one place on each side: the `CHECK` list on `core.project.state` (`db/schema.sql`) and `PROJECT_STATE_KEYS` in `apps/api/src/modules/config/client-config.ts`, which a test compares with the database. The web reads the keys and labels from `GET /v1/config` (`enums.projectStates`) and never types them itself. Adding a state is a migration plus that constant. Asset statuses are different: they come from DATOMS through `telemetry.status_map` and are never a constant (hard rule 3). Whether admin-held project fields such as the state stay on screen under ADR 0014 is Q62.

## Innovo brand (S0-06, Brand Guidelines 1.9)
- **Palette** (all in `tokens.css` as `--brand-*`; the components page shows names and hex): primary Slate `#122023`, Aqua `#9EF3EE`, White `#FFFFFF`; secondary grey `#A2ACAB`, steel `#6F8695`, sky `#8BA8C8`; support (data only, never backgrounds or large text) `#FF6666`, `#157A6E`, `#91A6FF`, `#208AAE`, `#BAB1A0`, `#F5F2B8`.
- **Themes.** Light: near-white surfaces, Slate text, primary action and focus ring Slate. Dark: Slate surfaces, Aqua primary action and focus ring. `.surface-slate` re-scopes the tokens for a Slate panel in either theme (header, branded empty states).
- **Type:** Poppins 300/400/500/600, self-hosted by `@fontsource/poppins` (no CDN; CSP stays `'self'`), Calibri as fallback.
- **Logo:** `components/brand/InnovoLogo` (uses `currentColor`; white on Slate, Slate on white), files in `assets/brand/`. At least 80 px wide; clear space of one "i" height. Graphic device: `BrandRings` (Aqua rings and dot on Slate).
- **Header (decided by Ahmed, 2026-10-22):** the product name stays a **text wordmark** ("Nexus" set in text beside the Innovo logo; there is no separate Nexus logo artwork). The **"UAE" label is static text**, not a region switch or a data value.
- **State and status mapping** (names unchanged; the text label is always shown):

| Token | Light | Dark |
|---|---|---|
| active, running | teal `#157A6E` | aqua `#9EF3EE` |
| state-central-store | blue `#208AAE` | periwinkle `#91A6FF` |
| state-finished | steel `#6F8695` | sky `#8BA8C8` |
| state-in-bid | sand darkened `#857A5E` | sand `#BAB1A0` |
| status-idle | amber `#A15C00` (not in the palette; needed for AA) | yellow `#F5F2B8` |
| status-maintenance | red darkened `#D03E3E` | red `#FF6666` |
| status-off | grey `#75807F` | `#8497A3` |
| status-unknown | `#44585C` (hollow dot) | grey `#A2ACAB` |

Support colours are darkened in light where the original fails 3:1 on white. `--error` is a UI colour for errors, not a status.

**These colours are provisional (accepted by Ahmed, 2026-10-22).** Use them as they are. The darkened light-theme values above (added in PR #39 to pass WCAG AA) wait for confirmation by Innovo's brand owner (Q52). A change is a `tokens.css` edit only.

## Layout and responsiveness
- Breakpoints: `sm` 640 (phone), `md` 768 (tablet portrait), `lg` 1024 (tablet landscape / small laptop), `xl` 1280+.
- **Layout modes** (`app/layout/PageLayout`, S1-06): desktop from `xl` (1280), tablet from `md` to below `xl` (768–1279, so 1024 is tablet), phone below `md` (768).
- **Portfolio** (decided by Ahmed, 2026-10-14, following backlog S1-06 and PR #15; Q37 if the mockup shows otherwise):
  - Desktop: project list on the left, map in the centre, a details panel for the selected project on the right.
  - Tablet: the list collapses to a button that opens a drawer; the details panel stays on the right.
  - Phone: map and list are tabs, with a bottom sheet for the selected project.
  - **List, tiles, search and filters (S2-04, S2-05).** The side panel lists `GET /v1/projects` (keyset paging, 100 per request; the page keeps loading pages until `nextCursor` is null, so the pins are the whole filtered list, and a failed page shows "Load more projects"). A row shows name, state text with its `state-*` token, code, district and emirate, type, equipment count and "Not on map" when there are no coordinates; every missing value is "—". Client, consultant and PM are not on the list item (only on `/projects/{id}`), so they are not shown. The tiles come from `/projects/summary` (projects, districts, types, count by state, "without district" and "without type") and do not change with the filters. Search `q` (debounced 300 ms, at most 100 characters), the state chips, the type and district selects (district by id) and the sort are kept in the URL query string (`?q=&state=&type=&district=&sort=`), so a link reproduces the view; a malformed value is ignored. The options come from the summary and `/v1/config`, never from a list in the code. Empty states: "No projects assigned to you" (none at all) and "No projects match" with "Clear filters" (not an error).
  - **Phone summary (S3-07 follow-up).** Below `md` the four tiles collapse into one compact row ("10 projects · 9 districts · 4 types", a 44 px button with `aria-expanded`) that expands the tiles on tap, so the Map/List tabs and the map stay near the top of the first screen. From `md` up nothing changes.
- **Project page** (`/projects/:projectId`; this section wins over the generic S1-06 shell; built in S4-04, S4-05, S4-07):
  - Desktop (`lg`, 1024 and up): the site map on the left (about 65%, sticky while the right column scrolls), and a right column with, from the top, the selected-asset panel (only while an asset is selected), Box 2 Equipment, Box 3 Energy and the asset list.
  - Tablet (768 to 1023): the map on top, then the panel, the two boxes in a 2-column grid, and the asset list.
  - Phone (under 768): **Map / List / Boxes tabs** (the same pattern as the portfolio: all three panels stay in the page, so the map view is never destroyed), the boxes fold behind a 44 px "Details" button (title and headline count stay visible), and the selected asset opens as a bottom sheet.
  - Data: the page reads `GET /v1/projects/{id}` (404 for an out-of-scope project shows the not-found page), `.../equipment/summary` and `.../energy/summary` (`project.read`) and `.../assets` (`asset.read`, every page is loaded so the pins are the whole project). A signed-in user without `asset.read` makes no assets call and sees "The asset list is not available to your role."; the boxes still show.
  - **Box 2 Equipment**: the count per asset type present in the data and per DATOMS status (label as DATOMS reported it, colour from the `status_map` display bucket, "No status yet" for none), and the freshness counts (stale, offline, no data yet; only those above zero). No idle count, no hoist row.
  - **Box 3 Energy**: the energy-asset counts the same way, then per asset the approved energy values exactly as reported (display name and unit from the API, nothing summed), its DATOMS status and freshness. When `assetsTruncated` is true a link goes to the paged energy page. Site-level records (`siteMetrics`) appear here only, and only when DATOMS sent some.
  - **Asset list**: name, type, DATOMS status, freshness, and "No position" for an asset with no stored position (it has no pin). Search by name and a status filter work on the loaded list; the status options are the labels present in the data. Rows show 100 at a time ("Show more").
  - **Asset side panel (S4-07)**: type, make and model, DATOMS status, "Status since" (labelled "observed by Nexus"), last packet with the Stale or Offline label (ADR 0013), position with its location time, and the latest values. The selection is in the URL (`?asset=<id>`), so a link reproduces the open panel. Latest values come only from the energy summary today (the approved energy values of the project's energy assets); for any other asset the panel says they are not available here yet, because `GET /v1/assets/{id}` (the device card API, S6-02) does not exist. Nothing is invented and no other call is made.
  - Only the boxes with DATOMS data are shown (Box 2 equipment, Box 3 energy). No weather, manpower, materials or gallery slot (R-26 not built, ADR 0014); the right column is a plain stack, so a box added later does not reshuffle the others.
- **Tables:** on a phone they become card lists with the key columns. Full tables appear from `md` up.
- Touch targets are at least 44 px. There is no hover-only information.

## States every screen must handle
`loading` (skeletons), `empty` ("No projects assigned to you"), `error` (retry, with the correlation id shown), `stale` (data delayed banner from `sync.status`), `forbidden` (should not happen; route guard), `coming later` (feature-flag slots; used only for a screen whose data DATOMS supplies but whose task has not shipped yet, never for a feature the DATOMS API cannot supply, ADR 0014).

## Live updates
- `LiveProvider` connects to Web PubSub after sign-in, then calls `POST /v1/live/subscriptions` with its `connectionId` to join `portfolio` and, while a project page is open, `project:{id}`. It calls `DELETE` when the user leaves. The client never joins groups itself (ADR 0008).
- Messages are slim (`10-api-design.md`). `asset.updated` (status and location only) patches the TanStack Query cache (`setQueryData`) and updates the map layer through `applyEdits`. `summary.updated` replaces the info box data. `values.updated` invalidates only the query of an open asset panel or device card, which then refetches `GET /assets/{id}`.
- If the server closes the connection (for example after an access change), the client reconnects and subscribes again. Projects no longer in scope are simply not joined.
- On disconnect it reconnects with backoff. While it is disconnected for more than 60 s, it falls back to `refetchInterval: 60_000`. `LIVE_MODE=poll` uses the same fallback all the time.

## Charts (ECharts)
- Time on the x-axis in Asia/Dubai. Show a band for min/max and a line for avg, which the rollups provide.
- Gaps stay gaps (`connectNulls: false`).
- **Data coverage:** show the coverage per bucket from `packets` / `expectedPackets` (for example a thin strip under the x-axis, with a tooltip of "n of m samples"). Buckets with low coverage are visibly marked, never hidden or filled (ADR 0007).
- Range picker: Day / Week / Month / Year / Custom. The server chooses the resolution and returns it. Show it, because a week older than 60 days comes back at 1 h, not 5 min.

## Code rules
- Data fetching only in `api/queries/*` hooks. Components never call `fetch` directly.
- The API types come only from the generated `api/schema.d.ts`.
- Permissions: `const { can } = usePermissions(); can('explorer.use')`, or `<Can permission="…">`.
- No `@arcgis/*` import outside `components/map/arcgis/`.
- Every feature folder has an `index.ts` that exports its routes. Features never import each other's internals.
- Tests: component tests for each info box and table, MSW for API responses, and Playwright for the main flows on desktop (1440×900) and phone (390×844).

## Navigation and route guards (S1-08)
- **One table, two readers.** `app/navigation.ts` lists every destination with the one permission key that opens it. The nav (`app/layout/MainNav.tsx`) and the route guards (`app/RequirePermission.tsx`, wired in `app/router.tsx`) both read it, so a link is shown exactly when its page opens. Keys come from `GET /v1/me` `permissions` (`useCurrentUser`), never from a role name.
- **Destinations:** Portfolio (`portfolio.read`), Data explorer (`explorer.use`), the open project's Project / Equipment / Energy (`project.read`, `asset.read`; shown only while a project is open, because a project id comes from the portfolio), and an Admin menu with Users (`admin.users.manage`), Projects (`admin.projects.manage`), Linking and Integration health (`admin.integrations`). The Admin menu shows only the items the user holds. Screens a later task builds are "coming later" placeholders behind the same guards.
- **Removed (ADR 0014, S6-08 step 3):** the Notifications destination, its route and the header bell are removed, because the DATOMS API supplies no alert data (`docs/scope/api-availability.md` section 8). The `events.read` key stays in `@nexus/shared` and the role seed. Portfolio, Data explorer, Project, Equipment, Energy and the Admin menu stay.
- **Guard:** without the permission a deep link renders the not-found page (the API's "out of scope gives 404"). While `/v1/me` loads, the page shows the loading state, so nothing flashes and no gated link is shown (this includes a reload that is restoring the remembered dev user).
- **Signed out** (no session, or `/v1/me` failed): the nav is Portfolio only; Portfolio and project pages still render (their API calls answer 401), every other gated page is not-found.
- **Layout:** one row under the header on every size; at 390 px all four items fit, and narrower phones scroll it sideways with a soft edge shadow (`scroll-fade-x`) on the side that has more. Every target is 44 px high, the Admin menu is a keyboard-operable menu, and the current page is marked with `aria-current` plus an underline, not by colour alone.
- **Tests:** `test/nav-by-role.test.tsx` (permission sets read from the `role_permission` seed in `db/schema.sql`: admin 15, leadership 7, project_manager 7, site_user 5, viewer 3); `e2e-nav/` (`pnpm --filter @nexus/web test:e2e:nav`, dev sign-in picker with page.route mocks, needs no API); `e2e-api/` signs in against the real API.

## Users and roles screen (S3-07)
- **Route:** `/admin/users` (`features/admin/users/`), behind `admin.users.manage` like the nav item; Projects stays a placeholder. The tab is in the URL (`?tab=groups|projects`; Users is the default).
- **Data:** only `GET/PATCH/POST/DELETE /v1/admin/users`, `/v1/admin/group-roles` and `/v1/admin/project-access` through the typed client (`api/queries/useAdminAccess.ts`), plus `GET /v1/projects` for the project picker. Every write refetches the admin lists and the open user instead of patching the cache, because one change can alter `roles` on many users and only the API knows the result.
- **Users tab:** search (`q`, debounced) and an active filter; rows show name, email, the effective roles, status and last seen (Dubai time, "—" if never); "Load more users" follows `nextCursor`. A row opens the drawer (a right panel from `md`, a bottom sheet on phones) with direct roles (revoke), roles through groups (read only, "via group"), groups of the last token, last seen, direct project grants (revoke, grant with the project picker) and activate/deactivate.
- **Group mappings tab:** each mapping shows the group name and id, the role, "Seen in N users" or "Not seen in any token" (with the hint to check the Entra application assignment) and who added it. The add form validates the group id as a GUID in the browser before it calls the API; the group name is a label only.
- **Project access tab:** grants to users and groups; the grant form picks a project from `/v1/projects`, and a user (search) or a group id (a GUID, with the groups that already have a mapping as suggestions).
- **Role labels:** role codes come from the API contract (`ROLE_CODES` in `@nexus/shared`, the `roles` enum of `/v1/me`) and are shown as the code in readable form (`project_manager` as "Project manager"). No role is special-cased in the screen. There is no API endpoint that lists roles with names yet.
- **Confirm and errors:** every revoke, removal and deactivation asks first (`components/ui/ConfirmDialog`, focus starts on Cancel). A refused change stays in the dialog. 409 on a removal, a revoke or a deactivation reads "Nexus must keep an administrator ... Add the new admin group first, then remove the old one."; 409 on an add is "Already exists"; 404 is "No longer there" (the lists were refreshed); 422 lists the field errors. The API's own `detail` is shown under ours as text.
- **Tests:** `test/admin-users.test.tsx` (MSW fake of the admin API in `src/test/adminHandlers.ts`), `e2e-api/users-roles.spec.ts` (real API: grant the viewer group a project, the viewer sees 1, revoke, the viewer sees 0; the last admin mapping returns the 409 explanation).

## Integration health screen (S3-06)
- **Route:** `/admin/integrations` (`features/admin/integrations/`), behind `admin.integrations` like the nav item.
- **Data:** only `GET /v1/admin/integrations/health` and `/runs` through the typed client (`api/queries/useIntegrationHealth.ts`). The API reads Nexus's database; the page never reaches the source, so opening it (or any number of admins) never changes the source's call volume. Health refetches every 60 s (`INTEGRATION_REFRESH_MS`); "Refresh now" refetches health and any open history.
- **Cards:** one per job (`catalogue_sync`, `asset_state`, `live_poll`, `rollup`, `maintenance`, from `SYNC_RUN_JOBS` in `@nexus/shared`). Each shows the stored status of the last run as a tag (`ok`, `partial`, `failed`, `skipped`, `running`; the existing status colours, with the text always present; no derived health state), when it started and how long it took, "last success ... ago" with the Dubai time, the 24 h counts, the live poll's lag and oldest packet (as stored by the run), the rollup's "done through" watermarks and waiting counts, the last error as the worker stored it, and the warning codes of the last 24 h. "ago" is measured against the database time that stamped the response (`generatedAt`), not the browser clock.
- **Missing data:** "—" with a short note ("no run recorded", "no lag stored yet"), never 0 and never a guess. A count of rows (failed runs, open to-dos) is a real number, so 0 is shown as 0.
- **Stopped poll:** a red alert (`role="alert"`) appears when the live poll has no `ok` or `partial` run in the last 5 minutes (R-61; `POLL_STALE_SECONDS`, same number as the requirement) or has never completed. It is the only derived state on the page and it is stated in words.
- **Budget panel:** calls, bulk reads, asset-list calls, credits, errors and 429s for 1 h, 24 h and 30 d as recorded in `integration.api_call`, the configured share (`budget.max_share`), the last call time and the newest rate-limit headers. No percentage or cap is worked out; the worker's ceiling is not visible to the API (Q61).
- **To-dos:** open `link_todo` counts by kind, each a link to `/admin/linking?kind=...` (the linking screen, S3-05).
- **History:** a "Run history" disclosure per card, fetched only when opened: filters for status and time range (24 h to 90 d), a table from `md` up and cards on phones, "Load more", and a drawer (`SidePanel`, bottom sheet on phones) with the stored columns, the sanitised error and the typed details as a generic key and value list (times in Dubai, values as stored).
- **Tests:** `test/integration-health.test.tsx` (MSW fake, axe), `e2e-api/integration-health.spec.ts` (real API with seeded `sync_run`, `api_call` and `link_todo` rows that it removes again; axe, 44 px targets, no sideways scroll, viewer gets not-found, at 1440 and 390 px).

## Device linking screen (S3-05)
- **Route:** `/admin/linking` (`features/admin/linking/`), behind `admin.integrations` (the Linking nav item uses the same key; the API also needs a role with all projects). If the API answers 403 or 404 the page is the not-found page. Filters live in the URL: `status` (default `open`), `kind` (the link from integration health), `source`, `suggestion=true|false`, `q`.
- **Data:** `GET /v1/admin/link-todo` (oldest first, "Load more" by cursor), `POST .../{id}/confirm` and `POST .../{id}/dismiss` through the typed client (`api/queries/useLinkTodos.ts`). Candidate project names for `ambiguous_name` come from `GET /v1/projects` (the API gives ids only). Every write refetches the list and the integration health counts.
- **Item card:** the name and source id exactly as reported ("—" when the source gave no name), the source system, the reason as plain words plus the code, the Dubai creation time, the suggested project (a link to the project), or the candidate projects. Reason text is our explanation of the worker's codes; an unknown code is shown as received with a note that it is not explained.
- **Actions (open items only):** Confirm (a site item with a suggestion that is not `name_match_blocked`) and Dismiss. Both ask first. The dismiss dialog says that dismissing blocks automatic linking and takes an optional reason. A refused confirm stays in the dialog: 409 retired project, 409 suggestion out of date (renamed or another project has the name now), 409 already linked, 409 item not open. The API's `detail` is shown under ours.
- **Tests:** `test/linking.test.tsx` (MSW fake, axe), `e2e-api/linking.spec.ts` (real API on `nexus_e2e_api`: two seeded site to-dos, one confirmed and checked in `core.project_source`, one dismissed; axe, 44 px targets, no sideways scroll, viewer gets not-found, at 1440 and 390 px).

## Equipment table (S6-06)
- **Route:** `/projects/:projectId/equipment` (`features/equipment/`), behind `asset.read` like the nav item. A project that is unknown or out of scope (404 from `GET /v1/projects/{id}` or from the list) shows "Project not found".
- **Data:** `GET /v1/projects/{id}/equipment` through `api/queries/useEquipment.ts`, 50 rows per request, "Load more" follows `nextCursor` (keyset; the page asks for the next page only on the button). The filter options come from the two project summaries the project page already reads (`equipment/summary` and `energy/summary` `equipment`): the asset types, type categories and DATOMS status labels present in the data, never a list in the code. An asset with no type or no status adds no option.
- **Columns:** name (a link to the device card, with the DATOMS id under it), type, DATOMS category (`categoryName` as reported), make and model, serial, kVA, DATOMS status (the label as reported with the `status_map` colour), status since (observed by Nexus), last data (Updated, Stale or Offline with the time, ADR 0013), and DATOMS site only when a row has a `siteName` (always `null` until Q67, so the column is not shown). A "Nameplate" button expands a row to the DATOMS id, lifecycle status, "In DATOMS since", capacity, the Nexus category and every `nameplate.info` key exactly as DATOMS sent it (`infoTruncated` says it was too large). Every null is "—". There is no owned/hired column, no idle count and no alert (ADR 0014).
- **Filters and sort:** search (`q`, debounced 300 ms, at most 100 characters), type, category, DATOMS status and sort live in the URL (`?q=&type=&category=&status=&sort=`); a malformed value is ignored. Name, type, DATOMS status, status since and last data sort by their header (`aria-sort`; time columns start newest first) or by the Sort select. "Clear filters" resets the filters, not the sort.
- **States:** loading skeleton; "No equipment yet" (none at all); "No equipment matches" with "Clear filters"; the error with retry and the reference; a failed "Load more" shows the error under the rows with a retry.
- **Phone (under 768):** cards with the key fields and a "Nameplate" disclosure instead of the table. From `md` up the table scrolls sideways inside its region.
- **Tests:** `test/equipment-table.test.tsx` (MSW fake in `src/test/equipment.ts`: columns, "—", filters, sort, paging, URL, states, phone, axe); the real-API flow comes with the device card (S6-07).
