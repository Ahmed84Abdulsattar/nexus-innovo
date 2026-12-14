# Nexus handover: your first day

- **For:** a new team member: developer, QA, DevOps, UX or data (backlog S9-01).
- **State:** written 2026-12-04 against local `main` at `aa8878b`. Check `git log` for newer work.
- **Goal:** by the end of the day you can run Nexus, find any file, follow the rules, and know what is decided, what is open and what is left.

## 1. Your first day

1. Read `CLAUDE.md` (the short rules), then `docs/00-README.md`, then the docs it lists for your role.
2. Read `docs/01-product-vision.md` and `docs/02-requirements-phase1.md`. Every task traces back to an R-xx or N-xx there.
3. Run Nexus locally: `README.md`, "Run locally", and `docs/runbooks/runbook.md` §3. Sign in as each demo role (Admin, Leadership, Project manager, Site user, Viewer) and compare what you see with `docs/guide/user-guide.md`.
4. Run the checks once: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`. Run them with `TEST_DATABASE_ADMIN_URL` set, so the database tests run too.
5. Skim the ADR list (section 5) and the open questions (section 6). Many "why is it like this?" answers are there.
6. **Never** open or paste `.env`, a DATOMS key, the ArcGIS key or a database URL, in a chat, a prompt, a log or a commit.

## 2. Repo map

```
CLAUDE.md                rules for every person and agent (short version of docs/)
README.md                how to run locally, checks, commits
docs/                    the source of truth
  00-README.md … 14-…    product, requirements, architecture, stack, files, database,
                         DATOMS, auth, map, API, frontend, scale, roadmap, testing
  adr/                   decision records 0001–0015 (and 0000-template.md)
  open-questions.md      questions for Innovo, DATOMS or Ahmed (Q1–Q88)
  scope/                 what the DATOMS API can supply, per requirement (ADR 0014);
                         gap analysis of the 21 Oct 2026 DATOMS reference
  sprints/               task plans per sprint (S0–S2, D21-events) and the progress log
  source/                client inputs, read-only: brief, structure sheet, DATOMS reference,
                         DATOMS parameter list, backlog.md (copy of the sprint spreadsheet)
  proposals/             proposals waiting for or carrying a decision (energy parameters)
  runbooks/              setup and on-call runbooks (arcgis-key.md)
  runbooks/              runbook.md (operations), handover.md (this file), arcgis-key.md
  guide/                 user-guide.md (for Innovo staff)
apps/
  web/                   React 19 + Vite SPA. features/ per screen, components/map/ wraps ArcGIS
                         (@arcgis/* only in components/map/arcgis/), api/ has the generated client
  api/                   NestJS 11 (Fastify), REST /v1 + OpenAPI. modules/ per area; every route
                         has a permission decorator and project scope
  worker/                NestJS standalone. The only process that calls DATOMS. jobs/, poll/,
                         state/, rollup/, maintenance/, leader/, scheduler/, budget/
packages/
  shared/                types, zod schemas, permission keys, settings classification,
                         location and event redaction rules
  datoms-client/         ALL DATOMS knowledge: URLs, limits, budget, errors; every field name in
                         src/mapping.ts; fixtures/ (recorded responses); scripts/ (the CLI)
  connectors/core, datoms  the source-neutral SourceConnector interface and the DATOMS connector
  testing/               fake connector and fixture generators
  config/                shared tsconfig, ESLint and Vitest presets; import-boundary rules
db/
  schema.sql             the target schema (kept equal to the migrations by pnpm db:check)
  migrations/            0001_init.sql (frozen) … 0022_admin_wide_roles (Q115); one new file per change
  roles.sql              database roles and grants
  seeds/                 dev seeds (local/dev only) and the DATOMS parameter seed (every env)
  src/, scripts/, test/, bench/   the @nexus/db package, its tools, tests and benchmarks
scripts/                 dev-local.mjs (pnpm dev:local), pg-local.ps1 (Windows PostgreSQL),
                         gen-backlog.py, check-api-dist.mjs
tests/                   load (k6) and contract tests
.github/workflows/ci.yml lint, format, typecheck, test, db:check, build, OpenAPI drift
.claude/agents/          the agent roles: architect, backend-api, database, datoms-integration,
                         devops, frontend, qa, security-reviewer
```

`docs/05-file-structure.md` says where every new file goes. If something has no place, ask the architect. Do not invent a new top-level folder.

**Not there yet:** `infra/` (Bicep), the deploy workflows and the Dockerfiles. They wait for Azure access (Q25).

## 3. How agents and humans work

- **Agents propose and build. Humans review and merge.** Agents run in their own git worktrees (`.claude/worktrees/`), one backlog task per branch. The branch name and the first line of the commit start with the backlog ID, for example `S2-03 portfolio map`.
- **Local git only (since 2026-11-18).** Work is merged into the local `main` and is **not pushed**, and no pull requests are opened. A branch is merged (`git merge --no-ff`, never a rebase or squash) only when all of these pass:
  - lint and `format:check`;
  - the full forced suite (`turbo run typecheck test build --force`, with the database tests);
  - the browser tests when `apps/web` changed;
  - a **QA review**;
  - a **security review** when the change touches auth, access, secrets, infrastructure, database grants or DATOMS or ArcGIS credentials.

  Fixes go on the same branch. Ahmed sets these rules and can change them.
- **Small changes.** One task per branch. Two parallel tasks never edit the same files; one stacks on the other instead. Migrations merge in number order (node-pg-migrate refuses a lower number after a higher one).
- **Definition of done** (`docs/14`):
  - the acceptance check is met and shown;
  - `pnpm lint && pnpm typecheck && pnpm test && pnpm build` pass;
  - the docs, `db/schema.sql` and OpenAPI are updated in the same change.
- **Commits:** Conventional Commits, checked by commitlint, for example `feat: S6-06 equipment table`.
- **The team:**
  - Ahmed: backend (API, worker, DATOMS client, database, infra), and the decisions.
  - A colleague: frontend (`apps/web`).
  - More roles are being hired.
- **When unsure, stop and ask.** Write the question in `docs/open-questions.md` with the next free number. Never guess an answer into code.

## 4. The hard rules (from `CLAUDE.md`)

1. **Show data as DATOMS reports it.** No Nexus statuses, thresholds, alarms or calculated values. Missing is "—" plus a time, never a guess or a zero.
2. **DATOMS details live only in `packages/datoms-client`** (field names only in `src/mapping.ts`). The API and the browser never call DATOMS.
3. **Nothing hard-coded:** no site lists, asset types, parameter names or status labels. They come from data (`asset_type`, `parameter`, `status_map`).
4. **User count never changes DATOMS call volume.** Screens read Nexus's database and Web PubSub only.
5. **Respect the DATOMS limits:** the budget tracker, 422 halving, 429 `Retry-After`, and never `data/latest` outside the CLI. The bulk endpoint is the only telemetry source (ADR 0010).
6. **Every endpoint has `@RequirePermission`** (or `@AnySignedIn` / `@Public` where `docs/10` says), and every project-data query uses `withProjectScope`. Default deny. Out of scope gives 404.
7. **`@arcgis/*` only in `apps/web/src/components/map/arcgis/`.** Pages use `<MapView>`.
8. **Never delete synced rows** (set `retired_at`). Keep `source_system`, `external_id` and the building, level and zone links (BIM-ready). **`0001_init.sql` is frozen:** every schema change is a new migration plus the `db/schema.sql` update, and `pnpm db:check` passes.
9. **Time:** store UTC, show Asia/Dubai. Daily rollups use Dubai days.
10. **Secrets** only from the environment or Key Vault. Never commit or paste them.
11. **Definition of done:** as in section 3.
12. **Small PRs,** one backlog task each, named with the backlog ID.
13. **When unsure, stop and ask.** Put new things where `docs/05` says.

Also: equipment queries filter `kind = 'physical'` (ADR 0009). Only prod polls the full fleet (ADR 0005). Rollups run once per closed bucket (ADR 0007). Live push joins groups on the server after a scope check (ADR 0008).

## 5. Where decisions live

- **ADRs** (`docs/adr/`) record every structural, library or limit decision. The list with one line each is in `docs/00-README.md`. Changing the architecture without an ADR is not allowed.

  | ADR | In one line |
  |---|---|
  | 0001 | Modular monolith in a TypeScript monorepo |
  | 0002 | Esri ArcGIS for maps |
  | 0003, 0007 | PostgreSQL 16 partitions and SQL rollups once per closed bucket; no TimescaleDB |
  | 0004, 0006 | One worker, 60 s polling, no queue; poll interval per asset type |
  | 0005 | Only prod polls the full fleet; a budget share per environment |
  | 0008 | Simpler operations: app-assigned groups claim, dev and prod only, simple 3D, server-side live subscriptions |
  | 0009 | `asset.kind`: physical equipment vs site-level records |
  | 0010 | The bulk endpoint is the only telemetry source |
  | 0011 | Parameter names and units per source asset type |
  | 0012 | Project source identity through a link table |
  | 0013 | Stale and "No data for 24 h" are freshness labels, never statuses |
  | 0014 | API-only scope: build only what the DATOMS API supplies |
  | 0015 | Notifications from DATOMS Customer Events, as reported |

- **Open questions** (`docs/open-questions.md`): the table of questions, who must answer, what each blocks, and the answers with dates. Ahmed's answers are recorded there and in the docs they change.
- **Scope:** `docs/scope/api-availability.md` says, for each requirement and task, whether DATOMS supplies the data (Build, Build partly, Do not build, Ask).
- **Sprint plans:** `docs/sprints/` (S0–S2 and D21-events). **Backlog:** `docs/source/backlog.md`, a copy of the sprint spreadsheet.

## 6. Open questions waiting on others

These are the main ones on 2026-12-04. The full list and details are in `docs/open-questions.md`.

**Waiting on DATOMS**

| Q | Question | Why it matters |
|---|---|---|
| Q77 | A new key (prod, and non-prod if separate) with assets read, `bulk_latest_telemetry_read`, sites read and `events_read`. The provisional key is refused since 10 Nov 2026 | No live data at all until it arrives; notifications and List Sites need their permissions |
| Q7, Q10 | A dev credential or test org, and whether non-prod can have its own quota | Dev stays on fixtures |
| Q81 | Is polling Customer Events every 60 s acceptable? Per-key quota? When does the events feed come? How late can events be recorded? | Notifications cadence (settings only) |
| Q82, Q63, Q51, Q33 | Status, site, position and parameter lists for Tower Crane, Construction Equipment, Car, Bus, Truck; per-asset offline timeouts | 52 of 74 assets show "No status yet" and raw keys |
| Q83 | The error body and the full list of codes (`INVALID_TOKEN` vs `UNAUTHORIZED`) | Error handling and logs |
| Q11, Q41 | Will asset ids or category names change? | Retiring and history; parameter names |
| Q12, Q13 | History feed; the bulk 422 size bound and latency | Gaps after outages; worker scale at 20,000 assets |
| Q40, Q42, Q45, Q49, Q65 | Lifecycle values, what `null` means, the "Channel n" generators, frozen assets, DG fault flags | Display and counts |
| Q6 | Streaming or webhooks under 60 s | Faster updates (a new ADR) |

**Waiting on Innovo IT**

| Q | Question | Blocks |
|---|---|---|
| Q25 | Azure subscription, resource group, rights and policies in UAE North | All of Azure: S0-02, S0-03, S0-07, S7-02, S7-05, S8-02 |
| Q16, Q24 | Entra P1 licence, app-assigned direct groups; who creates the app registrations and groups; test accounts | Sign-in: S0-04, S0-08; S7-04; the pilot |
| Q20 | Must Nexus be reachable from the internet, or only from the corporate network or VPN? | The network design (S7-02), Front Door |
| Q4, Q23 | ArcGIS organisation or Location Platform keys; who owns the account | The dev and prod map keys |
| Q26, Q28 | Move the GitHub repo to an Innovo organisation; branch protection | CI, OIDC deploys |
| Q38, Q39 | `sid` in tokens; personal data in the audit log | Audit details |

**Waiting on Innovo (business)**

- Q17: the role list.
- Q55 and Q87: data classification of positions and event text (UAE PDPL).
- Q15: archive raw data before day 90 in prod.
- Q5 and Q14: the monthly credit allowance and the fleet growth policy.
- Q19: blink or pulse on pins.
- Q43 and Q44: the site list, districts and DATOMS site ids for the pilot.
- Q48: create projects from new DATOMS sites automatically?
- Q52: brand colours.
- Q18 and Q37: project metadata and the portfolio layout.

**Waiting on Ahmed (internal):** Q56, Q57, Q58, Q59, Q61, Q69, Q70, Q73.

## 7. What is left in phase 1

**Built and on `main`:**

- **Web:** the portfolio map with markers, card, list, filters and tiles; the project page with the 2D, satellite and 3D site map, pins, the two boxes, the asset list and the side panel; the equipment table; the device card with the status timeline; the energy page with ribbon, table and trends; the data explorer with CSV export; the admin screens for users and roles, linking and integration health.
- **API:** all of the above, plus the admin projects API, the audit log API and the pre-deploy hardening.
- **Worker:** the catalogue sync, the status and position reader (every 60 s), the live poll, rollups and maintenance. The DATOMS client follows the 21 Oct 2026 limits.
- **Database:** migrations 0001–0015, including the location privacy rule ("hide until reviewed"), the seeded status labels and the events schema.

**In progress on 2026-12-04:**

| Work | Tasks |
|---|---|
| Notifications, DATOMS client side | D21-03b |
| Notifications, events API | D21-04a, D21-04b |
| Notifications, web: bell, list, recent events | D21-04c to D21-04e |
| Web polish: rename "Offline" to "No data for 24 h" (Q78 b), stale states, mobile, accessibility | S7-06, S7-07, S8-03 |
| Data decisions | Q72 energy roles, Q75 position words, Q84 readable times, Q85 nameplate units, Q86 empty readings |
| These handover documents | S8-06, S9-01 |

**Next, no outside blocker:**

- The rest of Notifications:
  - D21-03c (connector seam);
  - D21-03e (store);
  - D21-03f (the events-sync job);
  - D21-03g (health card);
  - D21-04g (QA);
  - D21-04f (event push, after S4-02).
- "Report a data issue" as an in-app message (S8-04, Q64 answered; plan `docs/sprints/Q64-data-issue.md`, ADR 0016, migration 0021 is reserved).
- DATOMS List Sites in the catalogue and linking (D21-06, Q79 answered; plan `docs/sprints/D21-06-sites.md`, migration 0020 is reserved; live checks need the sites permission, Q77).
- The D21-05 docs refresh against the 21 Oct reference.
- Web follow-ups for Q72, Q84 and Q85.
- **Live push:** S4-02 (Web PubSub publish, server-side subscriptions, closing connections on revocation) and S4-06 (live pins and boxes). Until then, the project page needs a reload.
- **The admin Projects screen** (the web side of S3-09; the API exists).
- The settings admin (four editable keys; a review list for new DATOMS categories, `docs/06` §8).
- Smaller API gaps:
  - a roles list with names;
  - client, consultant and PM on the project list item;
  - `statusSince` on the energy asset list;
  - machine-readable 409 reasons.

**Blocked by Azure, Entra or other people:**

| Work | Blocked by |
|---|---|
| S0-02, S0-03 deploy, S0-07, S7-05 (dev and prod environments, CI/CD) | Q25 |
| S0-04, S0-08 (Entra and MSAL sign-in) | Q16, Q24 |
| S7-02 (private endpoints, CSP, key rotation) | Azure and Q20 |
| S8-02 (backups, restore test, App Insights alerts) | Azure |
| S8-01 load test at 100+ sites and 1,000 users (the harness exists from S5-04) | A dev environment |
| S8-05 penetration test | An external slot |
| S9-02 to S9-04 (pilot on GHAFWOODS) | Prod and pilot users |
| S10-01 to S10-05 (rollout, cost review, onboarding, phase 2 grooming) | The pilot |

**On hold:** S3-04 history backfill (no DATOMS history feed; ADR 0010, Q12).

**Not in phase 1** (see `docs/13-roadmap-future.md` and `docs/scope/api-availability.md`):

- manpower and HSE, materials, weather, gallery, CCTV, drone, BIM, AI and the reporting feed;
- anything DATOMS does not supply: totals, ratios, CO2, ownership, idle counts, hoists;
- device control, Nexus-made alerts, reports, Arabic, wall screens and external users.
