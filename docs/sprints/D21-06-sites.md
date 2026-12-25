# D21-06 · DATOMS List Sites in the catalogue and linking: build plan

- **Planned by:** architect agent, 2026-12-07.
- **Decision:** Q79, answered by Ahmed on 2026-12-04 ("yes to all three"):
  - read List Sites hourly with the catalogue;
  - sites without assets appear in the linking to-do;
  - a project **created from** a DATOMS site takes its position and type from DATOMS;
  - fields an admin entered are never overwritten;
  - site positions are stored and shown like project positions an admin entered (fixtures keep 3 decimals).
- **Decision record:** an amendment to ADR 0012, written by task D21-06a (text in §8 below). It covers the site record table, who owns each project field, and the site retire walk that ADR 0012 §5 left open ("defined when site fields are mapped"). **Read ADR 0012 first.** This file only splits the work into tasks.
- **Inputs:**
  - Reference and analysis: `docs/source/datoms-api-v4.md` §4 (List Sites), `docs/scope/datoms-api-2026-10-21-gap.md` §7, §13 (P14, P15, P16) and §14 (D21-06 row).
  - Rules and decisions: `CLAUDE.md`, ADRs 0005, 0008, 0009, 0010, 0012, 0014.
  - Docs: `docs/02` (R-10, R-13, R-62, R-63), `05`, `06` (§1, §3, §4, §9), `07` (§2.4 kept free for sites, §4 items 2, 16, 19, 23, §5, §6), `08` §4, `10`, `11`.
  - Schema and backlog: `db/schema.sql` (`core.project`, `core.project_source`, `integration.link_todo`), `db/roles.sql`, `docs/source/backlog.md` (S3-01, S3-02, S3-05, S3-09, S10-01), `docs/open-questions.md` (Q43, Q55, Q62, Q67, Q77, Q79, Q96).
- **Base:** local `main` at `8c58388`. Other work runs on other branches at the same time:
  - D21-03 and D21-04 (events);
  - migrations 0016 to 0019 are taken.

  So this plan uses **migration `0020`**. If a lower number is still unmerged when 0020 is ready, keep 0020 (the runner accepts a gap).
- **Effort scale:** XS under half a day, S about 1 day, M 2 to 3 days, L 4 to 6 days.
- **Rules for every task:**
  - One PR per row. The branch and the PR title start with the task ID (for example `D21-06b sites client`).
  - Definition of done: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.
  - The task's docs, `db/schema.sql` and OpenAPI change in the same PR (CLAUDE.md rule 11).
  - `pnpm db:check` passes whenever a migration is involved.

## 1. Scope

**In (phase 1; data from DATOMS, Entra ID and ArcGIS only):**
- **Client:** `GET /v4/orgs/{orgId}/sites`. Paged walk with `limit=1000`, zod mapping to `SourceSite`, budget group `sites` (already declared), and a 403 that only affects this endpoint. Synthetic fixtures, a separate redaction path for site recordings, and a CLI command.
- **Connector:** `SourceConnector.listSites()` returns a complete-or-not site catalogue. The DATOMS connector and the fake connector implement it.
- **Database (migration 0020):**
  - `core.source_site`: one row per source site, as reported. Never deleted; `retired_at` is set instead.
  - `core.project.location_origin` and `core.project.type_origin`: who owns the position and the type.
  - A trigger enforces those owners for both app roles.
  - Narrow worker grants on `core.project`.
  - Two settings.
- **Worker (catalogue sync, hourly):**
  1. Walk List Sites first.
  2. Store the sites (written on change only).
  3. Hand every site to `SiteLinker`, including sites with no assets yet.
  4. Create projects from sites, with position and type, only when `linking.create_projects_for_new_sites` is on.
  5. Feed position and type to a project only while the source owns them.
  6. Retire sites safely.
  7. Keep today's behaviour when the key lacks the sites permission (`sites_forbidden`).
- **API:**
  - Admin: a DATOMS sites list; site type and position on link-to-do items and on project source links (for comparison); the field owners on admin projects.
  - Users: the DATOMS site name and site type on the project detail, for the project's own active links only.
  - Integration health: sites counts, `siteCalls`, and the `sites_forbidden` message.
- **Web:**
  - Linking screen: site type and position on items, plus a "DATOMS sites" tab.
  - Project page: a "DATOMS site" line.
  - Integration health: sites counts and the message.
  - Admin Projects screen: "from DATOMS" / "set by admin" labels, but only if that screen exists by then (the web side of S3-09 is not built yet).

**Out of scope / later** (pointer: `docs/13-roadmap-future.md`; none of these block or are blocked by this plan):
- **Feeding the project name from DATOMS after creation.** Q79 covers position and type only. A created project keeps the name it was created with, and later DATOMS renames show in the admin source list only. This is **Q96**: a "yes" there is a later task with a `name_origin`.
- Handing a field back to the source after an admin edited it (an admin "reset to DATOMS" action). Later admin task.
- State, district, emirate, address, client, consultant or PM from DATOMS. List Sites has none of them (Q2, Q18, Q44 stay with admins, Q62).
- Site events per site (`GET /sites/{siteId}/events`). It stays CLI only (ADR 0015 §1, P21).
- Site boundaries or polygons. DATOMS has none.
- A map layer of DATOMS sites with no project. Sites appear on the map only as projects.
- BIM links for sites. Sites attach to projects; building, level and zone stay on assets (phase 3).
- A separate non-prod DATOMS key (L10b in the gap analysis).

## 2. Task table

| Backlog ID | Task | Agent | Files / folders touched | Depends on | Acceptance check | Requirement IDs |
|---|---|---|---|---|---|---|
| **D21-06a** | Docs: ADR 0012 amendment (site records, field owners, site retire walk) and the scope edits (no code) | architect | `docs/adr/0012-project-source-identity.md`, `docs/00-README.md` (ADR row text), `docs/scope/api-availability.md`, `docs/source/backlog.md`, `docs/open-questions.md` (Q77 and Q79 cells) | Ahmed accepts this plan | §8 "D21-06a" edits applied word for word; `pnpm lint` (markdown) passes | R-10, R-62, R-63 |
| **D21-06b** | DATOMS client: List Sites path, zod mapping to `SourceSite`, paged walk, `sites` budget group in use, endpoint-scoped 403, product path allow-list, synthetic fixtures, site fixture redaction, CLI `sites` | datoms-integration | `packages/datoms-client/src/{mapping,api,client,http,budget,fixtures,index}.ts`, `packages/datoms-client/fixtures/sites-*.json`, `packages/datoms-client/scripts/{live,record}.ts`, `packages/datoms-client/test/`, `docs/07` §2.4, §4 items 9, 16, 19, 23 | none (D21-01 merged) | Field names only in `mapping.ts` (grep test); every reference field maps; an invalid row is dropped, counted and makes the walk incomplete; a 403 raises `authScope = 'endpoint'`, `endpoint = 'sites.list'`; 55th call in a minute refused at share 1.0, 6th at 0.1; a 429 on `sites` leaves `assets` and `bulk` callable; `GET /sites` passes the product path allow-list and nothing else new does; a recorded site with `category_id` 67 is **not** nulled (separate redaction path); fixtures marked synthetic | R-10, R-62, N-07 |
| **D21-06c** | Connector seam: `SourceSite` (type id and name), `SourceSiteCatalogue`, `listSites(options)`; the DATOMS and fake connectors implement it; fix the `connector.ts` comment | datoms-integration | `packages/connectors/core/src/{connector,types,index}.ts`, `packages/connectors/datoms/src/connector.ts`, `packages/testing/` (fake connector), tests | D21-06b | The worker reads sites through the interface without importing `@nexus/datoms-client`; the fake connector serves scripted walks (complete, incomplete, 403, 429, abort); the signal is honoured between pages | R-62 |
| **D21-06d** | Migration 0020: `core.source_site`, field owners on `core.project`, the owner trigger, worker grants, two settings; shared parsers | database (+ backend-api for `packages/shared`) | `db/migrations/0020_source_sites.sql`, `db/schema.sql`, `db/roles.sql`, `db/src/types.ts` (generated), `db/test/`, `packages/shared/src/{settings,sync-run,index}.ts`, `docs/06` §1, §3, §4, §9 | none (parallel with b and c) | `pnpm db:check` green (0001 to 0020); worker cannot UPDATE position or type of a project whose owner is `admin` (42501); an API update of position or type sets the owner to `admin` (trigger); the worker cannot DELETE `core.source_site` (42501); API role cannot write `core.source_site` (42501); backfill gives `source` only to created-link projects whose field is NULL; settings classification test passes | R-63, N-06 |
| **D21-06e** | Worker: sites walk in the catalogue sync, `core.source_site` written on change only, safe site retire, `sites_forbidden`, non-prod limits, `catalogue_sync` details `sites` | datoms-integration | `packages/connectors/core/src/catalogue/{sync,types,memory-repository}.ts`, `apps/worker/src/catalogue/{kysely-catalogue.repository,catalogue-settings}.ts`, `apps/worker/src/jobs/{catalogue-sync.job,scoped-connector}.ts`, `apps/worker/test/`, `docs/07` §5, §6, `docs/06` §4 | D21-06c, D21-06d | Fixtures run: 1 sites call per catalogue run; re-running writes nothing; a site missing from 2 complete walks gets `retired_at`, never a delete; an incomplete walk or a 403 retires nothing; more than `catalogue.retire_max_sites_per_run` due → none retired plus `site_retire_blocked`; a complete walk that lists 0 sites while active `core.source_site` rows exist retires nothing and records `site_retire_blocked`, and no run ever retires the last active site of a source (security review M1); a 403 does not trip `DatomsAuthGate` (asset walk, poll and asset state go on in the same test); `sites_forbidden` once per run, logged once per state change | R-62, R-61, N-07 |
| **D21-06f** | Worker linking: every site (List Sites ∪ asset-reported) goes to `SiteLinker`; created projects get position and type; source-owned fields fed on change; link and project retirement per ADR 0012 §5 | datoms-integration | `packages/connectors/core/src/catalogue/linking.ts`, `apps/worker/src/linking/site-linker.ts`, `apps/worker/test/site-linker*.test.ts`, `docs/07` §6, `docs/06` §4 | D21-06e | A site with no assets gets a `site` to-do (or a suggestion, or a project with creation on) on its first walk's rules; a created project has the DATOMS position and type and owner `source`; a DATOMS change moves them only while the owner is `source` and the link feeds fields; an admin-edited field is never changed again; a null position never clears one; a retired `created` link retires the project only when no other active link exists; never un-retires | R-10, R-62, R-63 |
| **D21-06g** | API: admin sites list; type and position on link-to-do and source links; owners on admin projects; `sourceSites` on project detail; health `sites` and `siteCalls`; OpenAPI | backend-api | `apps/api/src/modules/admin-link-todos/`, `apps/api/src/modules/admin-projects/`, `apps/api/src/modules/projects/`, `apps/api/src/modules/admin-integrations/`, `packages/shared/src/schemas/{admin-link-todos,admin-projects,projects,admin-integrations}.ts`, `apps/api/openapi.json`, `apps/web/src/api/schema.d.ts`, `apps/api/test/`, `docs/10`, `docs/08` §4 | D21-06d (tests seed rows directly) | `GET /admin/source-sites` all-projects admin only (403 otherwise, as link-todo); `sourceSites` on `GET /projects/{id}` lists only the project's active, non-retired links, never ids or positions; scoped admin sees sources of in-scope projects only; default-deny test; OpenAPI regenerated | R-13, R-20, R-61, R-62, R-63, R-03 |
| **D21-06h** | Web: linking items (type, position), "DATOMS sites" tab, project page "DATOMS site" line, integration health sites counts and message, admin project field owners (if the screen exists) | frontend | `apps/web/src/features/admin/linking/`, `apps/web/src/features/admin/integrations/`, `apps/web/src/features/project/`, `apps/web/src/features/admin/projects/` (only if present), `apps/web/src/api/queries/`, `apps/web/src/test/`, `apps/web/test/`, `docs/11` | D21-06g (contract; MSW until merged) | Every site field as returned, "—" for null; no position drawn on any map from this task; tab and line hidden without data; sites message words as in §3; axe clean; 44 px targets; no sideways scroll at 390 px | R-13, R-61, R-62, R-63 |
| **D21-06i** | QA: end-to-end, rule-4 check, budget check; live contract check once Q77 gives a key with the sites permission | qa | `apps/web/e2e-api/linking.spec.ts` (extended), `tests/contract/` (sites shape), `docs/14` (checklist line) | D21-06b to h | §7 QA plan passes; results pasted in the PR | N-04, N-07, R-62 |
| **D21-06j** | Admin action "retire this site" (Q123): API, migration 0023, then the web action | backend-api, then frontend | `apps/api/src/modules/admin-link-todos/`, `packages/shared/src/schemas/`, `db/migrations/0023_source_site_admin_retire.sql`, `db/src/site-retire.ts`, `apps/web/src/features/admin/linking/` | D21-06f, D21-06g | An all-projects admin retires a missing site, audited; a site that is not missing gives 409; the next complete run is no longer blocked; a site listed again comes back; the project follows the 24-hour rule | R-61, R-62 |

**Estimate:**

| Task | Effort | Days |
|---|---|---|
| D21-06a | XS | 0.5 |
| D21-06b | M | 2 |
| D21-06c | S | 0.5 |
| D21-06d | S | 1.5 |
| D21-06e | M | 2 |
| D21-06f | M | 2.5 |
| D21-06g | S | 1.5 |
| D21-06h | M | 2 |
| D21-06i | S | 1.5 |

- **About 14 days in total.**
  - Backend: about 10 days (Ahmed and the agents).
  - Frontend: about 2 days (the colleague).
  - QA: 1.5 days.
- The critical path is D21-06b → c → e → f.
- D21-06d and D21-06g can run in parallel with the client work, because the API tests seed `core.source_site` rows directly.

## 3. Task details

### D21-06a · Docs: ADR 0012 amendment and scope (architect, XS)
- Apply the §8 "D21-06a" edits exactly.
- Do not touch behaviour docs (`06`, `07`, `10`, `11`). Each changes with the task that changes the behaviour (rule 11).
- **Migration:** none.

### D21-06b · DATOMS client: List Sites (datoms-integration, M)

**Steps**
1. **Path and request (`src/mapping.ts`, `src/api.ts`).**
   - `SITES_LIST_PATH = '/sites'`.
   - `sitesListQuery({ page, limit: 1000 })`. Each parameter is sent once.
   - `ENDPOINT_SITES = 'sites.list'` (already declared).
2. **Response schema (zod in `mapping.ts`).**
   - Envelope: `data[]`, `pagination { total, page, limit, total_pages }`.
   - Row rules:

     | DATOMS field | `SourceSite` | Rule |
     |---|---|---|
     | `id` | `externalId` | Trimmed, `^[A-Za-z0-9_-]{1,128}$` (the asset `site_id` rule of `07` §3.6), or a non-negative integer read as its digits. Otherwise the row is invalid (dropped, counted, walk incomplete) |
     | `name` | `name` | `sanitizeText`, at most 500 characters (the API text limit, like `source_site_name`). Longer, empty or not text = absent, never cut |
     | `category_id` | `siteTypeId` | Integer → its digits, or text `^[A-Za-z0-9_-]{1,64}$`. Otherwise absent. **A site type, not an asset category: never compared with the asset privacy lists** |
     | `category_name` | `siteTypeName` | Text up to 512 after `sanitizeText`; longer = absent |
     | `latitude`, `longitude` | `latitude`, `longitude` | Both finite numbers in range and not both 0, else both absent (the asset position rule, `07` §3.6). One without the other = both absent |

   - Unknown fields are ignored. A row over 16 KB is invalid.
   - Output per page: `{ sites, invalidRows }`.
3. **Walk (`src/api.ts` `listSites`, the paging walker of `07` §4 item 1).**
   - Pages run until `page >= total_pages`.
   - **Complete** only when:
     - the unique ids equal `pagination.total`;
     - no row was invalid;
     - no page came back with a `page` or `limit` other than the one asked for;
     - the total is at most `MAX_CATALOGUE_SITES` (5,000: ten times the 500-site target). Above that the walk is `capped` and incomplete.
   - Each page gets **at most 2 tries** (a 429, 502, 503 or network error is retried once; Retry-After is respected up to 120 s, `07` §4 item 4). One call covers 1,000 sites, so a page is cheap. The cap stops a broken page from spending the minute's quota.
   - Returns `{ sites, total, complete, invalidRows, capped }`.
   - Error handling:
     - A **403** raises `DatomsApiError` with `kind: 'auth'`, `authScope: 'endpoint'`, `endpoint: 'sites.list'` (07 §4 item 23).
     - A **401** stays the global auth error.
     - A **400** is a bug and is never retried.
4. **HTTP allow-list (`src/http.ts`).** Add `GET /sites` to the product path allow-list (exact match on the path after `{baseUrl}/orgs/{orgId}`). `GET /sites/{siteId}/events` stays CLI only; the existing guard and `test/boundaries.test.ts` keep covering it.
5. **Budget (`src/budget.ts`).**
   - Group `sites` with `SITES_REQUESTS_PER_MINUTE = 60` × the effective share (already declared). Remove "not called yet" from the comments.
   - The 90% wait-or-skip rule applies. A 429 pauses only `sites` (D21-01 per-group pause). Restore from `integration.api_call` with `rate_limit.mode = 'sites'`.
6. **Fixtures (`fixtures/`).** All synthetic, built on the reference sample (`docs/source/datoms-api-v4.md` §4). Each file has `meta.synthetic = true` and `meta.source = "docs/source/datoms-api-v4.md §4 sample"`:
   - `sites-list-page1.json` holds:
     - the site **1270** named `GHAFWOODS`, as in the recorded asset list, with `category_id`, `category_name`, `latitude` and `longitude` all **null** (Nexus does not know them; nothing is invented about Innovo's site);
     - the sample's `4127` "Pune WTP" (type 12 "Water Treatment Plant", with its position) as a **site with no assets**;
     - the sample's `4130` "Chakan Plant" (type 7, null position);
     - one site whose `category_id` is `67` (a site type that equals the Car asset category id, for the redaction test).
   - `sites-list-page2.json` (paging; `total_pages: 2`).
   - `sites-list-invalid-row.json`: one valid row and one site with an invalid id (an incomplete walk). The invalid row was first in `sites-list-page1.json`; it moved in the QA of D21-06e so that the default walk is complete and a fixture run is not `partial`.
   - `sites-list-empty.json`.
   - `sites-403.json`.

   `createFixtureFetch` routes `GET /sites` by `page`.
7. **Recording and redaction (`scripts/record.ts`, `mapping.ts`).**
   - New `redactFixtureSites`:
     - rebuild each row from its 6 documented keys only;
     - round positions to 3 decimals (Q79 (3));
     - **no** off-site median rule (sites are spread across the UAE by design);
     - **no** category-based nulling.
   - `fixtureRedactionKind` sends a file whose `meta.endpoint` is `/sites`, or whose name starts with `sites-`, to it. A test proves that `redactFixtureCoordinates` (the asset path) is never applied to a site body: the gap analysis bug, where site type 67 or 98 would be nulled.
   - `pnpm fixtures:redact` covers recorded site files.
8. **CLI (`scripts/live.ts`).**
   - `sites [--record]`: one walk, at most 2 pages, then stop.
   - It prints the shape only: counts, field names, how many have a type and how many have a position, and the rate-limit headers. It never prints names or positions.
9. **Docs:**
   - `docs/07` §2.4 "List Sites": path, fields, limits, the sites read permission, the 403 rule, "deleted sites are never listed", "newest first".
   - `docs/07` §4: item 2 (sites now called), item 16 (`sites.list` endpoint name), item 19 (the separate site redaction), item 23 (List Sites is called, by the catalogue job).

**Tests:**
- `test/sites-mapping.test.ts`: every field; the invalid id; long name; one coordinate only; 0,0; integer and text type ids.
- `test/sites-api.test.ts`: paging, complete and incomplete, 403 scope, 429 group, page cap of 2 tries.
- `test/budget.test.ts`: sites window at share 1.0 and 0.1.
- `test/boundaries.test.ts`: allow-list.
- The fixture redaction test.
- `DATOMS_LIVE=false` opens no socket.

### D21-06c · Connector seam (datoms-integration, S)

**Steps**
1. `packages/connectors/core/src/types.ts`:
   - `SourceSite` becomes `{ externalId, name?, siteTypeId?, siteTypeName?, latitude?, longitude? }`.
   - `state` and `district` are removed if nothing reads them (the task checks). DATOMS supplies neither (Q2, Q62). Keeping them would invite a guess.
   - `SourceSiteCatalogue { sites, total?, complete, invalidRows, capped }`.
2. `SourceConnector.listSites?(options?: { signal? }): Promise<SourceSiteCatalogue>` stays optional, so a source with no site list needs no change.
   - Replace the comment "the DATOMS connector does not read it yet (D21-06)" with the rule: "the site list is the source of site records; an asset's own `site_id` still places the asset".
3. `DatomsConnector` implements it with `listSites`. Errors pass through unchanged and are recognised by `name` (the worker never imports the client).
4. `packages/testing` fake connector:
   - scripted site walks: complete, incomplete, capped, 403 endpoint-scoped, 429, 401;
   - the abort signal checked between pages.

**Migration:** none.

**Tests:** connector unit tests.

### D21-06d · Migration 0020 and shared rules (database + backend-api, S)

**Migration `db/migrations/0020_source_sites.sql`** (up and down; `db/schema.sql` updated to match; Kysely types regenerated; `db:check`).

1. **`core.source_site`.** One row per source site, exactly as last reported. It is the record behind the link table, not a replacement for it (ADR 0012 option C is still rejected for **identity and links**; see the §8 amendment).

   | Column | Type | Rule |
   |---|---|---|
   | `id` | `uuid` PK default `gen_random_uuid()` | Internal |
   | `source_system` | `text NOT NULL` → `core.source_system(code)` | |
   | `external_id` | `text NOT NULL` | CHECK trimmed, 1 to 128 characters. Never updated |
   | `name` | `text` | CHECK 1 to 512 characters; NULL when the source sends none |
   | `site_type_id` | `text` | CHECK 1 to 64 characters |
   | `site_type_name` | `text` | CHECK 1 to 512 characters |
   | `latitude`, `longitude` | `numeric(9,6)` | Range CHECKs; CHECK both or neither |
   | `first_seen_at`, `last_seen_at` | `timestamptz NOT NULL` | `last_seen_at` moves once per catalogue run that lists the site |
   | `retired_at` | `timestamptz` | Set by the safe-retire rule; cleared when the site comes back |
   | `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT now()` | `core.touch_updated_at()` trigger |

   - Constraints: `UNIQUE (source_system, external_id)`; no `ON DELETE`.
   - No index beyond the unique one: the design target is 500 sites (`06` §7).
2. **Field owners on `core.project`** (the last columns):
   - `location_origin text NOT NULL DEFAULT 'admin' CHECK (location_origin IN ('source','admin'))`.
   - `type_origin text NOT NULL DEFAULT 'admin'`, with the same check.
   - Same idea as `state_origin` (R-63).
   - **Backfill:** a project gets `source` for a field only when it has an active `created` link from a source **and** that field is NULL today. Every other project gets `admin`. Today the worker inserts names only, so worker-created projects get `source` for both and are filled by the first sites walk; seeded and admin projects keep what they have.
3. **Owner trigger `core.project_field_owner()`** (BEFORE INSERT OR UPDATE on `core.project`). It checks role **membership** of `current_user` or `session_user`, the 0011 pattern, never a name compare. Members of `nexus_migrator` pass.
   - **API session (member of `nexus_api`):**
     - Changing `latitude` or `longitude` sets `location_origin = 'admin'`. Changing `project_type` sets `type_origin = 'admin'`.
     - An insert always gets `admin` for both.
     - An API session can never set an owner to `source`.
   - **Worker session (member of `nexus_worker`):**
     - On insert, both owners are forced to `source`.
     - On update, a change of `latitude`/`longitude` is refused (42501) unless `OLD.location_origin = 'source'`. A change of `project_type` is refused unless `OLD.type_origin = 'source'`.
     - Any change of an owner column is refused.
     - Setting a field to NULL is refused: a missing value never clears a stored one (ADR 0012 §4.4).
     - Clearing `retired_at` is refused: the worker never un-retires a project (ADR 0012 §4.1.1). It may set `retired_at` (D21-06f step 5).
4. **Grants (`db/roles.sql`, re-applied after migrations):**
   - `nexus_worker`:
     - `INSERT (name, latitude, longitude, project_type)` and `UPDATE (latitude, longitude, project_type, retired_at)` on `core.project` (not `name`, `state`, `name_changed_at` or anything else; `retired_at` only for the ADR 0012 §5 project retirement, and only one way, by the trigger).
     - `SELECT, INSERT` and `UPDATE (name, site_type_id, site_type_name, latitude, longitude, last_seen_at, retired_at)` on `core.source_site`.
     - No DELETE anywhere.
   - `nexus_api`:
     - `SELECT` on `core.source_site`.
     - The existing `UPDATE` column list on `core.project` is unchanged. The owner columns are **not** granted; the trigger sets them.
   - Update the comments: replace "The worker has no UPDATE on core.project at all" with the new rule.
5. **Settings** (in the migration and in the `db/schema.sql` seed block):

   | Key | Value | Description (short) |
   |---|---|---|
   | `catalogue.sites_enabled` | `true` | Read the source's site list (DATOMS List Sites) with each catalogue sync (D21-06). false = sites come only from the asset list, as before. A 403 switches it off for that run by itself (`sites_forbidden`). |
   | `catalogue.retire_max_sites_per_run` | `1` | The most sites one catalogue sync may retire. If more are due, none is retired and the run records `site_retire_blocked`. Deploy-only (prefix `catalogue.retire_`, the 0011 guard). |

   - Why a count, not the asset fraction: with a handful of sites, any single retirement is far above `catalogue.retire_max_fraction` (5%), so a fraction would block every retirement for ever. A count of 1 still stops a mass retirement caused by a bad walk.
6. **Down:**
   - Drop the trigger, function, owner columns, table and settings.
   - Restore the old worker grant comment and grants (`INSERT (name)` only), stated in the down header.
   - The down is lossy for the site records. This is accepted: they are re-read on the next walk.

**Shared (`packages/shared`)**
1. `settings.ts`: `catalogue.sites_enabled` and `catalogue.retire_max_sites_per_run` go into `DEPLOY_ONLY_SETTING_KEYS`. Add `parseSiteCatalogueSettings()`:
   - `retire_max_sites_per_run` must be an integer from 0 to 100;
   - invalid → the default, logging the key name only;
   - an invalid `sites_enabled` → `false` (fail closed: no call, today's behaviour).
2. `sync-run.ts`: `catalogueSyncDetailsSchema` gains an optional `sites { state: 'read' | 'forbidden' | 'disabled' | 'failed', listed, total, complete, inserted, updated, unchanged, reappeared, retired, invalid }`.
   - New warning codes: `sites_forbidden`, `sites_incomplete`, `site_retire_blocked`.
   - Details stay counts and codes only, never names or positions.
   - `details.linking` gains `fieldsFed` (projects whose position or type changed) and `projectsRetired`.

**Tests:**
- `db/test/source-sites.test.ts`:
  - the owner trigger truth table (API update → admin; worker update on source → ok; on admin → 42501; worker sets NULL → 42501; worker changes an owner → 42501; migrator passes);
  - grants: worker DELETE → 42501; API INSERT on `core.source_site` → 42501;
  - the backfill cases;
  - the settings guard for `catalogue.retire_max_sites_per_run`.
- The settings classification test.

**Docs:**
- `docs/06` §1: add `source_site` to `core`.
- `docs/06` §3: a new item "Site records and field owners".
- `docs/06` §9: grants.

### D21-06e · Worker: sites walk, records, retire (datoms-integration, M)

**Steps**
1. **Where.** Inside `runCatalogueSync` (pure, `packages/connectors/core/src/catalogue/sync.ts`), **before** the asset walk. The sites walk is a separate step with its own result, so a failure there never stops the asset walk.
2. **The step:**
   - `catalogue.sites_enabled = false` → `sites.state = 'disabled'`, no call.
   - Otherwise call `connector.listSites({ signal })` once.
     - **403 endpoint-scoped** → `state = 'forbidden'` and the warning `sites_forbidden`. The log `nexus.datoms.sites_forbidden` is written once per state change (the state lives in `integration.cursor` `datoms` / `catalogue_sites`). The run continues with the asset-reported sites only (today's behaviour). Nothing is retired.
     - **401** → the existing shared pause (unchanged).
     - **Any other error, or a budget skip** → `state = 'failed'` with the sanitised code; the run continues as with a 403.
     - The DATOMS auth gate trips only on 401 or a 403 from `assets.list` or `telemetry.bulk` (07 §4 item 23). A test proves a sites 403 leaves the poll, the asset walk and asset state running.
3. **Records (`CatalogueRepository.upsertSites`, Kysely, batches of 1,000):**
   - insert new sites (`first_seen_at = last_seen_at = run time`);
   - update a stored row only when a reported field differs. An absent field never overwrites, **except** for the position pair and the type pair: DATOMS states "null when not recorded", so a null **pair** in a reported row is stored as null on the record (it is the record of what DATOMS says now). The project is never cleared (D21-06f);
   - set `last_seen_at` on every listed site (one batched UPDATE);
   - clear `retired_at` on a listed retired site (counted `reappeared`).
4. **Retire (records and links), following `07` §6 for assets:**
   - Only after a **complete** sites walk.
   - Only for sites absent now whose `last_seen_at` is before the start of the oldest of the last `catalogue.retire_after_misses − 1` earlier runs with `details.sites.complete = true`.
   - If more than `catalogue.retire_max_sites_per_run` are due, retire none and add `site_retire_blocked`.
   - **Never the last site (security review M1, 2026-12-07).** A complete walk may list 0 sites: the client reports an empty list truthfully (`complete = true`). With `catalogue.retire_max_sites_per_run = 1` and a handful of sites, two empty answers in a row would otherwise retire every site one by one, and then their projects (D21-06f). So: a complete walk that lists **0 sites while active `core.source_site` rows of that source exist** retires nothing and records `site_retire_blocked`; and more generally a run never retires the **last active site of a source** (if retiring the due sites would leave none active, retire none and record `site_retire_blocked`).
   - A retired site gets `core.source_site.retired_at` and the `retired_at` of its active `core.project_source` link (worker grant). Project retirement follows in D21-06f.
5. **Non-prod live** (`APP_ENV` not prod and `DATOMS_LIVE=true`, `07` §4 item 23):
   - `scopeConnector` (`apps/worker/src/jobs/scoped-connector.ts`) needs a `listSites` wrapper (security review, 2026-12-07): it filters the walk to the sites of the `poll.subset_external_ids` assets and forces `complete: false`, as it does for the asset walk.
   - The walk may run (one call, no credits).
   - Only sites named by `poll.subset_external_ids` assets are written.
   - `complete` is forced to false, so nothing is retired and nothing is created from a site with no assets.
6. **`sync_run.details.sites`**, counts only.

**Migration:** none (0020 is D21-06d).

**Tests:**
- Fixtures and the fake connector, with `DATOMS_LIVE=false`.
- Idempotency, inserts, updates on change only, reappearance.
- Retire after 2 complete misses; not after incomplete ones; the blocked cap.
- A complete walk with 0 sites while active site records exist retires nothing and records `site_retire_blocked`; the last active site of a source is never retired (security review M1).
- 403 / 401 / 429 isolation; budget skip; the non-prod subset.
- Abort between pages.
- Exactly one `sites.list` row in `integration.api_call` per run.

**Docs:**
- `docs/07` §5: the catalogue row, plus "then listSites first".
- `docs/07` §6: "Retire safely" now covers sites, with the count cap.
- `docs/06` §4: the catalogue write row (`core.source_site`).

**Follow-ups (backlog, found in the D21-06e security re-check, 2026-12-14; not built here):** `AssetStateJob` (`apps/worker/src/jobs/asset-state.job.ts`) still calls `subsetForWrites`, so outside prod a live run with `poll.subset_external_ids = null` is not refused there (the gap D21-06e closed for the catalogue sync with `assertLiveScope`); and in the catalogue sync an invalid, non-null subset value throws from `loadSubset` before any `failed` `integration.sync_run` row is written, so the refusal shows in the log only.

### D21-06f · Worker linking: sites, created projects, field feeding (datoms-integration, M)

**Steps**
1. **Sites handed to `SiteLinker`.** The union of:
   - every listed, non-retired site (sites with no assets included, Q79 (1));
   - every asset-reported site (`sourceSite`).

   When both name a site, the **List Sites name wins** (one name per id). The asset's own `source_site_name` stays as reported for display (Q67).

   `ReportedSite` gains optional `siteTypeId`, `siteTypeName`, `latitude` and `longitude`. `decideSite` is unchanged: identity, then exact name, then create or to-do, with every S3-02 safety condition. So a site seen for the first time still only gets its to-do item first.
2. **Payloads.**
   - `source_payload` of a link and `payload` of a site to-do hold `{ externalId, name, siteTypeId, siteTypeName, latitude, longitude }` as reported (for admin comparison, Q79 (2)). They are written on change only (the existing 30-minute bookkeeping rule).
   - Admin links keep only `{ externalId, name }` in `source_payload` (S3-02 rule L6), unless the source reports the site again. The payload is then refreshed from the record.
3. **Creating a project from a site** (only with `linking.create_projects_for_new_sites = true`, under the shared advisory lock, at most `linking.max_projects_created_per_run`):
   - insert `core.project (name, latitude, longitude, project_type)` from the site;
   - `project_type` = `siteTypeName` as reported (text);
   - position only when both coordinates are present;
   - the trigger sets both owners to `source`;
   - then the `created` link with `feeds_fields = true`, as today.
4. **Feeding source-owned fields** (each run, after identity resolution, batched). For each active link with `feeds_fields = true` whose site record is not retired:
   - set `latitude`/`longitude` when the project's `location_origin = 'source'` and the reported pair differs and is present;
   - set `project_type` when `type_origin = 'source'` and the reported name differs and is present.
   - A null never clears. An admin-owned field is never touched (the trigger refuses it too).
   - Counted `fieldsFed`.
5. **Project retirement** (ADR 0012 §5): after the link retire of D21-06e, a project whose `created` link is now retired **and** that has no other active, non-retired link gets `retired_at`.
   - The worker's `UPDATE (retired_at)` on `core.project` comes from D21-06d. The trigger refuses clearing it.
   - *Added by the D21-06d security review (M1):* the trigger itself enforces this rule. It refuses the retire unless the project's own `created` link (`linked_at` = the project's `created_at`) is retired and not unlinked, and no other link is active and not retired. It stamps `retired_at = now()`. The worker's project retire must run under the same advisory lock as the admin link path (`lockProjectIdentity`, `pg_advisory_xact_lock(hashtextextended('nexus.admin_projects.identity', 0))`). Otherwise an admin link committed between the worker's check and its UPDATE would race it; with the lock the trigger's read sees the committed link and refuses.
   - Never un-retire (ADR 0012 §4.1.1). The site's to-do reopens as `project_retired` when the site comes back.
   - Retiring a project hides it from users' maps and lists. This is the existing ADR 0012 rule, now reachable for the first time. Say so in the PR.
6. **Access signal.** A project the worker retires must close its live `project:{id}` connections like an admin retire does (S4-02). The worker has no `AccessChangedBus`. It writes nothing new for this: the project read endpoints already skip retired projects. Record the follow-up for S4-02 in `docs/08` §4: "the revocation path must also react to worker retirements (for example a `NOTIFY` on `core.project.retired_at`)".

**Tests:**
- A site with no assets: first sighting gives a to-do; `suggest` gives a suggestion; with creation on and no candidate, a project on the second sighting (with position and type).
- Asset-reported only (403 case): today's behaviour unchanged (the S3-02 suite stays green).
- Feeding: source-owned changed; admin-owned untouched; null ignored; unlinked or non-feeding link ignored.
- Created link retired: the project retired only when no other active link exists.
- The trigger refusal is surfaced as a counted warning, never a crash of the run.

**Docs:**
- `docs/07` §6: the site source; the creation fields; the feeding rule; retirement.
- `docs/06` §4: the catalogue row.

### D21-06g · API (backend-api, S)

**Endpoints**
1. **`GET /v1/admin/source-sites`** (`admin.integrations` · **all-projects admin only**, the link-todo rule: 403 "Needs a role with all projects."). Site ids, names and positions of every project are global admin information (08 §4).
   - Query: `status=active|retired|all` (default `active`), `linked=true|false`, `q` (name or id, case-insensitive, `%` and `_` literal), `limit`, `cursor`.
   - Item: `{ id, sourceSystem, externalId, name, siteTypeId, siteTypeName, latitude, longitude, firstSeenAt, lastSeenAt, retiredAt, link: { projectId, projectName, linkMethod, feedsFields } | null, assetCount }`.
   - `assetCount` counts non-retired `kind = 'physical'` assets whose `source_site_id` equals the site (ADR 0009; counting records is allowed, ADR 0014 item 3).
   - Sorted by name, then id. `Cache-Control: no-store`.
2. **`GET /v1/admin/link-todo`**: a `site` item gains `siteTypeName`, `latitude` and `longitude` from its payload (null when absent).
3. **`GET /v1/admin/projects/{projectId}/sources`**: each item gains `sourceSite: { name, siteTypeName, latitude, longitude, retiredAt } | null` from `core.source_site`, for comparison with the project's own fields.
4. **`GET /v1/admin/projects` and `/{projectId}`**: add `locationOrigin` and `typeOrigin`. PATCH is unchanged (the trigger sets the owner). The OpenAPI description says "editing the position or type makes it admin-owned; DATOMS never changes it again".
5. **`GET /v1/projects/{projectId}`** (user-facing, `project.read` · scoped): add `sourceSites: [{ name, siteTypeName }]`. These are the project's active (`unlinked_at IS NULL`), non-retired links of any source, joined to `core.source_site`, sorted by name.
   - Never an id, a position or a link method: ADR 0012 §6 "the user-facing project DTO carries no source ids" still holds.
   - A link to this project is the project's own fact, so the Q67 default-deny condition (an active link to the project) is met by construction.
   - ADR 0014 item 1: the site name and type DATOMS supplies are reachable on a user screen.
6. **`GET /v1/admin/integrations/health`**:
   - `budget.windows[]` gains `siteCalls` (`endpoint = 'sites.list'`);
   - the catalogue job's `details.sites` passes through the typed schema;
   - no cap or percentage is invented.

**Tests:**
- `apps/api/test/admin-source-sites.test.ts`: all-projects only; filters; `assetCount` physical only; retired.
- Admin link-todo and sources fields.
- Project detail `sourceSites`: unlinked, retired and other projects' links never appear; no id or position in the body (a key-list snapshot).
- Admin projects owners; the health fields.
- Default deny; the OpenAPI file is current.
- Boundary test: no DATOMS import in `apps/api`.

**Docs:**
- `docs/10`: the new row; the item fields on the four existing rows; the health row.
- `docs/08` §4: one sentence for `sourceSites` (the Q67 paragraph).

### D21-06h · Web (frontend, M)

**Steps**
1. **Linking screen (`features/admin/linking/`):**
   - A site item shows `siteTypeName` and the position as numbers ("—" when null), as reported. No mini-map: ArcGIS stays behind `MapView`, and none is needed here.
   - A new tab **"DATOMS sites"** (`?tab=sites`) lists `GET /admin/source-sites`:
     - name and id, type, position, first and last seen (Dubai), retired, the linked project (a link) or "Not linked", and "Assets reporting this site: n";
     - filters `status`, `linked`, `q` in the URL; "Load more".
2. **Project page (`features/project/`):** a "DATOMS site: name · type" line under the project title when `sourceSites` is not empty (each "—" when null). Nothing is shown when it is empty (ADR 0014 item 2: no placeholder).
3. **Integration health (`features/admin/integrations/`):**
   - The catalogue card shows the `sites` counts and state.
   - For `sites_forbidden`, the fixed text: "DATOMS sites are not read: the DATOMS key lacks the sites read permission (Q77). Sites still come from the asset list."
   - For `site_retire_blocked`: "More DATOMS sites disappeared than one sync may retire; nothing was retired. Check DATOMS before raising `catalogue.retire_max_sites_per_run`."
   - The budget panel gets a "Sites calls" row.
4. **Admin Projects screen**, **only if it exists** when this task starts (the web side of S3-09 is not built). Next to position and type, a label "from DATOMS" or "set by admin" (from `locationOrigin`, `typeOrigin`), plus the sources' `sourceSite` fields for comparison. Otherwise the step moves to the S3-09 web task: add a line to its backlog row.

**Tests:**
- `test/linking.test.tsx` (items, the sites tab, axe).
- `test/project-page.test.tsx` (the line shown and hidden).
- `test/integration-health.test.tsx` (counts, the two messages).
- 390 px layout.

**Docs:** `docs/11`: the linking screen, project page and integration health sections.

**Built (2026-12-15):**
- Steps 1 to 3 as planned. The sites tab is hidden while Nexus holds no site (`docs/11`).
- Step 1 also has the words for the D21-06f reasons, with "What you can do". `GET /admin/link-todo` returns `recordRetired` (Q170), and the card and the confirm dialog say "DATOMS no longer lists this site."
- Step 3 also has the plain words for `projects_retired`, `project_write_refused`, `project_write_busy` and every `site_retire_blocked` reason, the empty site list included (Q131). The sentence planned above for `site_retire_blocked` is used for `over_cap` only, because the other reasons need other advice.
- Step 4 was not built with this task, because the web app had no admin Projects screen then. The S3-09 web task built it on 2026-12-16 (`docs/11` "Admin projects screen") and replaced the "ask the Nexus team" advice (Q171).
- "Retire this site" (Q123) is D21-06j. Its place in the tab is the `SiteState` block of `SourceSitesTab.tsx`.
- Tests: `test/source-sites.test.tsx`, `test/catalogue-sites-card.test.tsx`, `test/project-source-sites.test.tsx`, the "Sites calls" test in `test/qa-d21-03g-events-card.test.tsx`, `e2e-api/datoms-sites.spec.ts` and the sites step in `e2e-api/integration-health.spec.ts`; QA: `test/qa-d21-06h-*.test.tsx`, `e2e-api/qa-d21-06h.spec.ts`.
- After QA (2026-12-16): B1 to B7 fixed. `sourceSites` has `sourceName`, and the line names the source as Nexus holds it instead of "DATOMS site" (Q180).

### D21-06i · QA (qa, S)
See §7.

### D21-06j · Admin action "retire this site" (Q123; backend-api S, then frontend)
Added 2026-12-16. Rule and effect: `docs/07` §6; endpoint: `docs/10`; grants: `docs/06` §3 item 19.

**Built, server part (2026-12-16):**
- `POST /v1/admin/source-sites/{id}/retire` and `retirable` on the items of `GET /v1/admin/source-sites`.
- Migration `0023_source_site_admin_retire`: `UPDATE (retired_at)` on two tables and the guard trigger.
- The miss rule moved to `db/src/site-retire.ts`, used by the worker and the API.
- Tests: `apps/api/test/admin-source-site-retire-db.test.ts`, `db/test/source-site-admin-retire.test.ts`, the D21-06j block of `apps/worker/test/d21-06f-site-linking-db.test.ts`, and cases in the busy-data, guard, OpenAPI and permission matrix tests.
- Decisions: Q240 to Q242.

**Built, web part (2026-12-17):**
- "Retire this site" in the `SiteState` block of `SourceSitesTab.tsx` (table and card), only where `retirable` is true and only for a person the API would accept (`admin.integrations` and a role with all projects). Such a site is tagged "Missing from the list" instead of "Listed".
- The confirm, its optional reason and the message afterwards: `linking/RetireSite.tsx`. Words for every refusal, 409 `source_site_not_missing` included: `reasons.ts`. The details of a blocked run on integration health point to the action (not for an empty list).
- The confirm says, as corrected by Q260 and with the sentence of Q261:
  - which site (name and id), that DATOMS no longer lists it, and when it last did;
  - that its link retires now; that the project does not change now, and when Nexus retires it (a project created from this site, at least 24 hours later, unless another site or other equipment keeps it) or that it does not because of this site (a link an admin or the name match made);
  - that no history is deleted;
  - if DATOMS lists the site again, the site comes back by itself, and its link too, but only while the project has not retired: for a retired project the way back is to unlink the site, restore the project and link the site again;
  - for a site with a link: "If DATOMS gave this site a new id, link the new id to the project afterwards.";
  - clearing one stuck site can let the next catalogue run retire other missing sites by itself, and their projects can follow at least 24 hours later.
- Finding a missing site (Q300): `status=missing` on `GET /v1/admin/source-sites`, by the same SQL expression as `retirable`; the filter choice "Missing from the list"; a link to it from the `site_retire_blocked` warning.
- After QA (2026-12-17): sentences that were not always true corrected; `expectedProjectId` on the POST and 409 `source_site_project_changed` (Q330); the shared `ConfirmDialog` opens at its top and keeps the focus while it waits (Q331).
- Tests: `apps/web/test/retire-site.test.tsx`, `apps/web/test/confirm-dialog-focus.test.tsx`, `apps/web/e2e-api/retire-site.spec.ts`; QA: `qa-d21-06j-web` (web and e2e-api), `apps/api/test/qa-d21-06j-sentences-db.test.ts`. MSW fake: `apps/web/src/test/sourceSites.ts`.

## 4. Order of work

```
D21-06a (docs, first)
D21-06b ── D21-06c ──┐
D21-06d ─────────────┼── D21-06e ── D21-06f ──┐
D21-06d ── D21-06g ── D21-06h ────────────────┴── D21-06i
D21-06f, D21-06g ── D21-06j (added later, Q123)
```

- **Backend:** D21-06d and D21-06b in parallel. Then c, then e, then f. D21-06g can start as soon as D21-06d is merged.
- **Frontend:** D21-06h starts on MSW once the D21-06g zod schemas are committed.
- **Live checks:** none until Q77 gives a key with the sites read permission. Everything merges on fixtures; ADR 0005 holds.
  - Until then, prod behaves as today: a 403 gives `sites_forbidden`, and sites come from the asset list.
  - The first live run is the contract check in D21-06i. It replaces the synthetic fixtures with a recorded, redacted response (`meta.synthetic` removed).

## 5. Design review against the hard rules and ADRs

| Rule / ADR | How the plan meets it |
|---|---|
| 1 Data as reported | Site name, type and position stored and shown as DATOMS sends them; "—" for null; no derived site state. A null position never clears a project position, and a source never overwrites an admin value. `assetCount` is a count of records (allowed, ADR 0014 item 3). |
| 2 DATOMS only in datoms-client | Path, field names, limits and errors in `packages/datoms-client` (`mapping.ts` for every field). The worker sees `SourceSite` through the connector. The API and web never import the client (boundary tests). |
| 3 Nothing hard-coded | No site list, site type list or name in code. Sites, types and positions come from data. The retire cap and the on/off switch are settings. |
| 4 Users never add DATOMS calls | Only the worker calls List Sites, once per catalogue run (hourly, plus early runs at most every 5 minutes). Every screen reads Nexus's DB. Checked in D21-06i. |
| 5 DATOMS limits | Budget group `sites` (60 a minute × share), at most 2 tries per page, the per-group 429 pause, 403 endpoint-scoped. No credits. Never `data/latest`; `sites/{id}/events` stays CLI only. |
| 6 Permission and scope on every endpoint | `GET /admin/source-sites` is `admin.integrations` plus all-projects admin (global admin information). Admin project fields go through the existing scoped admin routes. `sourceSites` on `GET /projects/{id}` goes through `ProjectScopeGuard` and lists only the project's own active links. 404 for out of scope. No live push change. |
| 7 ArcGIS only behind MapView | No map code changes. Created projects reach the portfolio map through the existing project endpoints. The admin screens show coordinates as text. |
| 8 Never delete; BIM-ready ids | `core.source_site` keeps `source_system` + `external_id`, `retired_at`, no DELETE grant. Links and projects are retired, never deleted. 0001 untouched; new migration 0020 plus `db/schema.sql`; `db:check`. |
| 9 Time | `timestamptz` UTC; first and last seen shown in Asia/Dubai. |
| 10 Secrets | No new secret. Logs and details carry counts and codes, never names or positions. |
| ADR 0005 | One call per run, share and ceiling applied. Non-prod live writes only subset sites and never retires or creates. |
| ADR 0006 | Not affected (telemetry intervals). |
| ADR 0007 | Not affected (no rollups; no partitions: `core.source_site` is small and unpartitioned, like `core.project`). |
| ADR 0008 | No live push change. A worker-retired project must close live groups once S4-02 exists (follow-up recorded in `08` §4). |
| ADR 0009 | Sites are not assets. `assetCount` and any asset join filter `kind = 'physical'`. Equipment views are untouched. |
| ADR 0010 | Telemetry stays bulk only. Sites come from List Sites (already noted by ADR 0015 and the gap analysis). |
| ADR 0012 | Identity and links stay in `core.project_source`; the link table is never used for scope. Amended (D21-06a) for: the record table, per-field owners (closing §4.4 "Watch"), the site walk and its retire cap (closing §5 "defined when site fields are mapped"). |
| ADR 0014 | Every List Sites field is reachable: admin screens show all; users see the name and type of their project's site. Nothing the API lacks is built (no state, district or client from DATOMS). |
| ADR 0015 | Site events keep resolving through active links. No change to the events job. |
| Q55 / Q79 privacy | Site positions are treated like project positions (Q79 (3)). Fixtures are rounded to 3 decimals through their own redaction path; the asset category lists are never applied to site types. |

## 6. Security review points (for the security-reviewer on each PR)

1. **Least privilege (D21-06d).**
   - Worker UPDATE on `core.project` is limited to `latitude`, `longitude`, `project_type` (and `retired_at` for D21-06f). The owner trigger is keyed on role membership (Azure Entra principals), never on a role name.
   - No DELETE on `core.source_site` for anyone. The API is read-only on it.
2. **Admin values never overwritten.**
   - The trigger refuses a worker change of an admin-owned field, even if the worker code is wrong.
   - An API edit always flips the owner to `admin`.
   - Test both through the database, not only through the code.
3. **Scope.**
   - `sourceSites` never shows another project's site, an unlinked or retired link, an id or a position.
   - `GET /admin/source-sites` is all-projects only (it lists every site and its project).
   - The scoped admin sources route is limited to in-scope projects (existing guard).
4. **No mass retirement.**
   - Retire only after complete walks, at most `catalogue.retire_max_sites_per_run`.
   - Never on a complete walk that lists 0 sites while active site records exist, and never the last active site of a source (M1, `site_retire_blocked`).
   - A 403, error, cap or non-prod run never retires.
   - A worker-retired project is never un-retired.
5. **Untrusted vendor text.** Names and type names are cleaned (`sanitizeText`), length-capped (absent, never cut) and rendered as text only. Site names still pass `projectNameSchema` before matching or creating (S3-02 rule).
6. **Availability.**
   - A sites 403 or 429 never pauses the asset walk, the poll or asset state (per-group pause; endpoint-scoped auth).
   - At most 2 tries per page; one log line per state change.
7. **Fixtures.** Positions rounded to 3 decimals. The site redaction path never uses asset category ids. Synthetic data never claims a real Innovo site type or position (GHAFWOODS is all null).
8. **Boundaries.** `GET /sites` is the only new product path in the allow-list. `apps/api` and `apps/web` never import DATOMS code.

## 7. QA plan (D21-06i plus each task's own tests)

1. **Unit:**
   - site mapping (every field, invalid rows, size caps, the type id forms);
   - the walk's completeness rules;
   - budget `sites` at share 1.0 and 0.1;
   - site fixture redaction (type 67 not nulled);
   - `decideSite` with sites that have no assets;
   - the feeding rule (pure).
2. **Database (`db/test/`):**
   - migration 0020 up, down, up;
   - the owner trigger and grant matrix;
   - the backfill cases;
   - the settings guard;
   - `db:check`.
3. **Worker integration** (test database, fixtures, fake connector):
   - first run, re-run, site with no assets, creation on and off;
   - feeding (source-owned, admin-owned, null);
   - retire after 2 complete misses, the cap, reappearance;
   - project retirement only without another link;
   - 401 / 403 / 429 isolation (the asset walk and poll go on);
   - non-prod subset; abort; idempotency.
4. **API integration:**
   - `admin/source-sites` (all-projects only, filters, `assetCount`);
   - link-todo and sources fields; admin project owners;
   - `sourceSites` scope matrix (own active link shown; unlinked, retired and other projects never; no ids or positions);
   - health `siteCalls` and `details.sites`;
   - default deny; the OpenAPI diff.
5. **Web component tests** (MSW): linking items and the sites tab, the project page line, the health messages, axe.
6. **End-to-end, real API** (`e2e-api/linking.spec.ts`, the run's own database):
   - seeded `core.source_site` rows and a site to-do with type and position;
   - the admin opens the sites tab, filters "Not linked", confirms a suggestion, and the project page shows "DATOMS site";
   - a viewer gets not-found on the linking routes;
   - axe, 44 px targets, no sideways scroll at 1440 and 390 px.
7. **Rule 4 (N-07):** during the S5-04 k6 run, `sites.list` rows in `integration.api_call` stay one per catalogue run, whatever the user load.
8. **Live contract** (after Q77; from a developer machine):
   - `pnpm --filter @nexus/datoms-client live -- sites`: the shape matches the zod schema and the rate-limit headers are recorded.
   - `sites --record` replaces the synthetic fixtures (redacted).
   - Add a sites shape check to `tests/contract/` on the nightly schedule.
9. **Regression:** the S3-01 and S3-02 catalogue and linking suites, asset state, poll and events stay green.

## 8. Exact doc edits (applied by the task named in brackets)

**`docs/adr/0012-project-source-identity.md` [D21-06a]**, a new section before "Options considered":

> ## Amendment (D21-06, 2026-12-07; Q79 answered by Ahmed 2026-12-04)
>
> - **Site records.** DATOMS now has List Sites (21 Oct 2026 reference). The worker reads it with every catalogue sync and keeps one row per source site in `core.source_site` (migration 0020): `source_system`, `external_id`, name, site type id and name, position, first and last seen, `retired_at`. Never deleted. This is the **record** of what the source says about a site, including sites with no link and no assets. **Identity and links stay in `core.project_source`**, which is still the only place that ties a site to a project and is never used for scope. Option C's objection (a per-source table for identity and links) does not apply: the record table is source-neutral and holds no project link.
> - **Which sites are linked.** Every listed site, and every site an asset reports, goes through section 4.1, unchanged. A site with no assets appears in the linking to-do (Q79 (1)). The List Sites name wins over an asset-reported name for the same id.
> - **Per-field owners (closes the 4.4 "Watch").** `core.project.location_origin` and `type_origin` (`source` | `admin`), like `state_origin`. A project the worker creates from a site gets the site's position and type with owner `source` (Q79 (2)). The worker updates a field only while its owner is `source` and its link feeds fields, and never to null. Any admin edit sets the owner to `admin` for good (database trigger); admin-made projects are `admin` from the start, so linking DATOMS to them never changes their fields (the site's values sit in `source_payload` and `core.source_site` for comparison). The project name is not fed after creation (Q96).
> - **The site walk (closes section 5 "defined when site fields are mapped").** A site's link (and record) is retired only after a complete List Sites walk, when the site was missing from `catalogue.retire_after_misses` consecutive complete walks, and at most `catalogue.retire_max_sites_per_run` (1) sites per run (a count, because a fraction of a handful of sites blocks every retirement). Project retirement then follows section 5 unchanged.
> - **Without the sites permission (Q77).** A 403 from List Sites affects only the site step: sites come from the asset list as before, nothing is retired, and integration health says `sites_forbidden`.

Also:
- Edit the "Implementation notes (S3-02)" bullet "**Not done.** Retiring links and projects when a site stops being reported…" by appending "*Done by D21-06 (amendment above).*"
- Edit the Status line: append "Amended 2026-12-07 (D21-06: site records, field owners, site walk)."

**`docs/00-README.md` [D21-06a]:** ADR table row 0012: append "; amended by D21-06 (site records, field owners)".

**`docs/open-questions.md` [D21-06a]:**
- Q77, Blocks cell: append "; D21-06: without the sites read permission the catalogue reads sites from the asset list only and health says `sites_forbidden`".
- Q79 (already points at this plan since 2026-12-07): no further edit.

**`docs/scope/api-availability.md` [D21-06a]:**
- §2: add a row "`GET /sites` (List Sites; worker only, D21-06) | `id`, `name`, `category_id`, `category_name`, `latitude`, `longitude`; no state, district, client or PM | `docs/source/datoms-api-v4.md` §4; synthetic fixtures until Q77".
- §3: R-10 and R-62 decision cells append "(sites also from List Sites, D21-06)".

**`docs/source/backlog.md` [D21-06a]** (and the spreadsheet by hand):
- A new section "D21-06 · DATOMS List Sites (ADR 0012 amendment)" with one row per task of §2.
- S3-09 web (admin Projects screen): add "show `locationOrigin` / `typeOrigin` and the sources' `sourceSite` fields (D21-06h step 4)".

**Behaviour docs, with their tasks:**
- `docs/05` [D21-06e: worker tree comment "catalogue: assets and sites"; D21-06g: API tree comment for `admin-link-todos/` "and `/admin/source-sites`"]
- `docs/06` [D21-06d, D21-06e, D21-06f]
- `docs/07` [D21-06b, D21-06e, D21-06f]
- `docs/08` §4 [D21-06f follow-up, D21-06g]
- `docs/10` [D21-06g]
- `docs/11` [D21-06h]
- `docs/14` [D21-06i: checklist line "a source never writes an admin-owned project field; the owner trigger refuses it"]

## 9. New open questions

| # | Question | Blocks |
|---|---|---|
| Q96 | Should a project created from a DATOMS site follow later renames of the site? (Added to `docs/open-questions.md`.) | Nothing in this plan. A "yes" adds a later task. |
