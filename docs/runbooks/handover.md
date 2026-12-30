# Nexus handover: your first day

- **For:** a new team member: developer, QA, DevOps, UX or data (backlog S9-01).
- **State:** written 2026-12-04, checked against the code on 2026-12-16; counts and the repo map brought up to date on 2026-12-30 (P2-DOCS). It does not cover phase 2: read the phase 2 path of `docs/00-README.md` ("A new hire's first day") too. Check `git log` for newer work.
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
  adr/                   decision records 0001–0026 (and 0000-template.md)
  open-questions.md      questions and their answers (Q1–Q800, with gaps in the numbers)
  scope/                 what the DATOMS API can supply, per requirement (ADR 0014);
                         gap analysis of the 21 Oct 2026 DATOMS reference
  sprints/               task plans (S0–S2, D21-events, D21-06-sites, Q64-data-issue), an early
                         progress log, and P2.md (the phase 2 build plan)
  source/                client inputs, read-only: brief, structure sheet, DATOMS reference,
                         DATOMS parameter list, backlog.md (copy of the sprint spreadsheet)
  proposals/             proposals with or without a decision (energy parameters, live push,
                         web sign-in for the frontend); phase2/ (the phase 2 research and design)
  runbooks/              runbook.md (operations), handover.md (this file), arcgis-key.md,
                         azure-environment.md, release.md, alerts.md,
                         entra-app-registration.md (sign-in setup for Innovo IT),
                         database-entra-auth.md, activation-when-keys-arrive.md
  guide/                 user-guide.md (for Innovo staff)
apps/
  web/                   React 19 + Vite SPA. features/ per screen, components/map/ wraps ArcGIS
                         (@arcgis/* only in components/map/arcgis/), api/ has the generated client
  api/                   NestJS 11 (Fastify), REST /v1 + OpenAPI. modules/ per area; every route
                         has a permission decorator and project scope
  worker/                NestJS standalone. The only process that calls DATOMS. jobs/, poll/,
                         state/, events/, linking/, catalogue/, rollup/, maintenance/, leader/,
                         scheduler/, budget/, common/, config/, db/, observability/
packages/
  shared/                zod schemas (the types come from them), permission keys, settings
                         classification, location and event redaction rules, secret-safe env
  datoms-client/         ALL DATOMS knowledge: api.ts (budget, retries, page walks), http, config;
                         every field name in src/mapping.ts; fixtures/ (recorded responses);
                         scripts/ (live CLI, fixture recorder and redactor, fleet analysis)
  connectors/core, datoms, autodesk-forma  the source-neutral interfaces and the catalogue sync
                         (core/src/catalogue/), the DATOMS connector, and the Autodesk Forma model
                         source with its shape reader (phase 2, P2-48c)
  testing/               the fake connector only (a scripted SourceConnector for worker tests)
  config/                shared tsconfig, ESLint and Vitest presets; import-boundary rules
db/
  schema.sql             the target schema (kept equal to the migrations by pnpm db:check)
  migrations/            0001_init.sql (frozen) … 0040_building_no_project_point (0026 on: phase 2); one new file per change
  roles.sql              database roles and grants
  seeds/                 dev seeds (local/dev only) and the DATOMS parameter seed (every env)
  src/, scripts/, test/, bench/   the @nexus/db package, its tools, tests and benchmarks
scripts/                 dev-local.mjs (pnpm dev:local), pg-local.ps1 (Windows PostgreSQL),
                         gen-backlog.py, check-api-dist.mjs, check-doc-links.mjs (+ its test and
                         allow file), mock-api/ (the phase 2 mock API, a developer tool), demo/ (the laptop
                         demo, P2-24: `pnpm demo:*`, `runbooks/laptop-demo.md`)
tests/                   load tests (k6)
tools/model-bench/       the model route bake-off bench (P2-60): a project of its own, outside the workspace
infra/                   Bicep for Azure dev and prod (runbooks/azure-environment.md); not deployed yet
.github/workflows/ci.yml lint, format, typecheck, db:check, build, OpenAPI drift; the tests run in
                         five parallel parts (web, db, api, api-perf, rest), with the jobs perf-check,
                         bicep, secrets, audit and workflows; e2e.yml runs the browser tests
.claude/agents/          the agent roles: architect, backend-api, database, datoms-integration,
                         devops, frontend, qa, security-reviewer
```

`docs/05-file-structure.md` says where every new file goes. If something has no place, ask the architect. Do not invent a new top-level folder.

**Written, never run:** the Dockerfiles, the release workflows and the alert rules (S0-03, S0-07, S8-02; `docs/runbooks/release.md`). The first deploy waits for Azure access (Q25).

## 3. How agents and humans work

- **Agents propose and build. Humans review and merge.** Agents run in their own git worktrees (`.claude/worktrees/`), one backlog task per branch. The branch name and the first line of the commit start with the backlog ID, for example `S2-03 portfolio map`.
- **Pushed to GitHub (local git only from 2026-11-18 until the repository got its GitHub home).** Branches are pushed to `origin` and opened as pull requests; `ci.yml` and `e2e.yml` run on each. A branch is merged (`git merge --no-ff`, never a rebase or squash) only when all of these pass:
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
4. **User count never changes DATOMS call volume.** Screens read Nexus's database only (Web PubSub push is deferred, ADR 0017).
5. **Respect the DATOMS limits:** the budget tracker, 422 halving, 429 `Retry-After`, and never `data/latest` outside the CLI. The bulk endpoint is the only telemetry source (ADR 0010).
6. **Every endpoint has `@RequirePermission`** (or `@AnySignedIn` / `@Public` where `docs/10` says), and every project-data query uses `withProjectScope`. Default deny. Out of scope gives 404.
7. **`@arcgis/*` only in `apps/web/src/components/map/arcgis/`.** Pages use `<MapView>`.
8. **Never delete synced rows** (set `retired_at`). Keep `source_system`, `external_id` and the building, level and zone links (BIM-ready). **`0001_init.sql` is frozen:** every schema change is a new migration plus the `db/schema.sql` update, and `pnpm db:check` passes.
9. **Time:** store UTC, show Asia/Dubai. Daily rollups use Dubai days.
10. **Secrets** only from the environment or Key Vault. Never commit or paste them.
11. **Definition of done:** as in section 3.
12. **Small PRs,** one backlog task each, named with the backlog ID.
13. **When unsure, stop and ask.** Put new things where `docs/05` says.

Also: equipment queries filter `kind = 'physical'` (ADR 0009). Only prod polls the full fleet (ADR 0005). Rollups run once per closed bucket (ADR 0007). Phase 1 has no live push; open screens refresh every 60 s (ADR 0017).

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
  | 0016 | "Report a data issue": in-app reports, stored apart from DATOMS events |
  | 0017 | Live updates are a 60 s refresh in phase 1; Web PubSub push is deferred |
  | 0018 to 0023 | Phase 2: BIM from Autodesk Forma, CCTV gateway, daily facts and connector interfaces, materials upload (paused), two roles, model delivery budgets (0023 accepted; the rest proposed) |
  | 0024 | Open visibility: every signed-in user sees every project |
  | 0025 | Models and plans streamed from Autodesk in the Autodesk viewer |
  | 0026 | Automation first: no manual data entry in phase 2; wins over older phase 2 text |

- **Open questions** (`docs/open-questions.md`): the table of questions, who must answer, what each blocks, and the answers with dates. Ahmed's answers are recorded there and in the docs they change.
- **Scope:** `docs/scope/api-availability.md` says, for each requirement and task, whether DATOMS supplies the data (Build, Build partly, Do not build, Ask).
- **Sprint plans:** `docs/sprints/` (S0–S2, D21-events, D21-06-sites, Q64-data-issue, and P2.md for phase 2). **Backlog:** `docs/source/backlog.md`, a copy of the sprint spreadsheet.

## 6. Open questions waiting on others

These are the main ones on 2026-12-16. The full list and details are in `docs/open-questions.md`.

**Waiting on DATOMS**

| Q | Question | Why it matters |
|---|---|---|
| Q77 | A new key (prod, and non-prod if separate) with assets read, `bulk_latest_telemetry_read`, sites read and `events_read`. The provisional key is refused since 10 Nov 2026 | No live data at all until it arrives; events and List Sites need their own permissions |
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
| Q25 | Azure subscription, resource group, rights and policies in UAE North | All of Azure: the first deploy of S0-02, S0-03, S0-07, S7-02, S7-05, S8-02 |
| Q105, Q107, Q108 | Azure names and tags; who gets access; the Static Web Apps region | Q107 before the first deploy of dev; the others have a default |
| Q16, Q24 | Entra P1 licence, app-assigned direct groups; who creates the app registrations and groups; test accounts | Sign-in: S0-04, S0-08; S7-04; the pilot |
| Q20 | Must Nexus be reachable from the internet, or only from the corporate network or VPN? | The network design (S7-02), Front Door |
| Q4, Q23 | ArcGIS organisation or Location Platform keys; who owns the account | The dev and prod map keys |
| Q26, Q28 | Move the GitHub repo to an Innovo organisation; branch protection | CI, OIDC deploys |
| Q38, Q39 | `sid` in tokens; personal data in the audit log | Audit details |

**Waiting on Innovo (business)**

- Q17: the role list.
- Q55: data classification of positions and event text (UAE PDPL).
- Q15: archive raw data before day 90 in prod.
- Q5 and Q14: the monthly credit allowance and the fleet growth policy.
- Q19: blink or pulse on pins.
- Q43 and Q44: the site list, districts and DATOMS site ids for the pilot.
- Q48: create projects from new DATOMS sites automatically?
- Q52: brand colours.
- Q37: the portfolio layout.

**Waiting inside the team:**

- App questions, decided by the orchestrator: Q56.
- Hosting and cost, decided by Ahmed: Q106, Q293 (Q103 is answered).

## 7. What is left in phase 1

**Built:**

- **Web:** the portfolio map with markers, card, list, filters and tiles; the project page with the 2D, satellite and 3D site map, pins, the two boxes, recent events, the asset list, the side panel with the values of every asset and today's timeline (S4-07b), and client, consultant and project manager (Q62); the equipment table; the device card with the status timeline; the energy page with ribbon, table and trends; the data explorer with CSV export, where a date-time (`unix_seconds`) parameter is charted by its last value (Q91); the header search box; Notifications and the bell (D21-04); "Report a data issue", My reports and the recipients' tab (S8-04, DI-05 to DI-07); the 60 s refresh, also on the device card and the equipment table (S4-06, S4-06b, ADR 0017); the `/admin` landing page and the admin screens for users and roles, projects (S3-09), linking with the DATOMS sites tab, and integration health.
- **API:** all of the above, plus the audit log API (no screen) and the pre-deploy hardening. The permission tests for every role (S7-04).
- **Worker:** the catalogue sync with DATOMS List Sites and site linking (D21-06), the status and position reader (every 60 s), the live poll, DATOMS Customer Events (`events-sync`, D21-03), rollups and maintenance. The DATOMS client follows the 21 Oct 2026 limits.
- **Database:** migrations 0001 to 0025, including the location privacy rule ("hide until reviewed"), the status labels, the events, the DATOMS site records, the data issue reports and the admin-wide permission rule.
- **Infrastructure:** the Bicep for dev and prod (S0-02), and the deploy files: the images of the api, the worker and the migrate job (`apps/api/Dockerfile`, `apps/worker/Dockerfile`, `db/Dockerfile`), the release workflows (`.github/workflows/release.yml`, `build-web.yml`, `deploy-dev.yml`, `deploy-prod.yml`) and the alert rules (`infra/modules/alerts.bicep`). None of it has been deployed yet.

**Next, no outside blocker.** Details are in `docs/source/backlog.md`, "Open gaps found on 2026-12-16":

- the k6 script brought in line with the API, before S8-01;
- the MSAL sign-in code with mocks (S0-08).

Also open:

- the settings admin: an API route and a screen for four keys, and a review list for new DATOMS categories (`docs/06` §8);
- D21-06i, the QA of List Sites end to end;
- smaller API gaps: a roles list with names; client, consultant and PM on the project list item; `statusSince` on the energy asset list.

**Deferred:** live push through Web PubSub (S4-02, D21-04f; ADR 0017). Phase 1 uses the 60 s refresh.

**Blocked by Azure, Entra or other people:**

| Work | Blocked by |
|---|---|
| The first deploy of the S0-02 templates; S0-03 deploy, S0-07, S7-05 (dev and prod environments, CI/CD) | Q25, Q107 |
| S0-04 (Entra app registrations), and S0-08 against the real tenant | Q16, Q24 |
| S7-02 (private network checks, web security headers, key rotation) | Azure and Q20 |
| S8-02 (backups, restore test, App Insights alerts) | Azure |
| S8-01 load test at 100+ sites and 1,000 users | A dev environment |
| The live checks of events and List Sites (D21-04g, D21-06i) | A DATOMS key with all four permissions (Q77) |
| S8-05 penetration test | An external slot |
| S9-02 to S9-04 (pilot on GHAFWOODS) | Prod and pilot users |
| S10-01 to S10-05 (rollout, cost review, onboarding, phase 2 grooming) | The pilot |

**On hold:** S3-04 history backfill (no DATOMS history feed; ADR 0010, Q12).

**Not in phase 1** (see `docs/13-roadmap-future.md` and `docs/scope/api-availability.md`):

- manpower and HSE, materials, weather, gallery, CCTV, drone, BIM, AI and the reporting feed;
- anything DATOMS does not supply: totals, ratios, CO2, ownership, idle counts, hoists;
- device control, Nexus-made alerts, reports, Arabic, wall screens and external users.
