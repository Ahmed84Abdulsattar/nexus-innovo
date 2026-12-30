# Nexus docs: start here

These docs are the single source of truth for people **and** for Claude Code agents. Every agent must read the files listed for its role before writing code.

## Reading order
| # | File | What it answers |
|---|---|---|
| 01 | `01-product-vision.md` | What Nexus is, who uses it, principles, scope |
| 02 | `02-requirements-phase1.md` | Exactly what to build now (R-xx, N-xx), with acceptance checks |
| 03 | `03-architecture.md` | System design, data flows, modules, failure behaviour |
| 04 | `04-tech-stack.md` | Libraries and services to use, and the ones not to use |
| 05 | `05-file-structure.md` | Where every file goes, routes, naming, ownership |
| 06 | `06-database.md` + `../db/schema.sql` | Schema, partitions, rollups, queries, sizing |
| 07 | `07-datoms-integration.md` | DATOMS endpoints, limits, credit math, client behaviour, worker jobs |
| 07b | `07b-other-sources.md` | Phase 2 sources other than DATOMS: the connector interfaces, counts-only rule, request budget, job isolation, the test-only kit, how to add a connector |
| 08 | `08-auth-and-access.md` | Entra ID, roles, permissions, project scope, security |
| 09 | `09-map-arcgis.md` | ArcGIS map: portfolio and project maps, 2D/satellite/3D, wrapper |
| 10 | `10-api-design.md` | REST endpoints, conventions, live push messages |
| 11 | `11-frontend-guide.md` | Data display rules, tokens, responsive layout, states |
| 12 | `12-scalability.md` | Targets, triggers and actions for growth, load tests |
| 13 | `13-roadmap-future.md` | Future phases, and the hooks phase 1 must leave |
| 14 | `14-testing-quality.md` | Definition of done, test pyramid, review checklist |
| — | `scope/api-availability.md` | What the DATOMS API can supply, item by item: which requirements and tasks are built, built in part, not built or waiting on a question (ADR 0014) |
| — | `scope/datoms-api-2026-10-21-gap.md` | Gap analysis of the DATOMS reference of 21 Oct 2026 against Nexus (limits, List Sites, Customer Events, status rules, parameters), with proposed tasks |
| — | `guide/user-guide.md` | Plain-English guide for Innovo staff: roles, pages, labels, FAQ (S8-06) |
| — | `runbooks/runbook.md` | Operations runbook: environments, jobs, DATOMS limits, incidents, deploy, go-live checklist (S9-01) |
| — | `runbooks/azure-environment.md` | Azure dev and prod from the Bicep in `infra/`: what must exist first, deploy commands, Key Vault secrets, checks, cost-relevant SKUs (S0-02, S7-05) |
| — | `runbooks/laptop-demo.md` | The laptop demo (P2-24): prerequisites, first set-up, `pnpm demo:start`, `demo:check`, `demo:stop`, `demo:reset`, what is synthetic and what is real, the pre-demo checklist, troubleshooting |
| — | `runbooks/handover.md` | First day for a new team member: repo map, rules, how work is done, open questions (S9-01). Written before phase 2: read the phase 2 path below as well |
| — | `runbooks/release.md`, `runbooks/alerts.md` | How a release goes and the way back; what each alert means and the restore test |
| — | `runbooks/entra-app-registration.md`, `runbooks/database-entra-auth.md`, `runbooks/arcgis-key.md` | Set-up steps for Innovo IT and the owner: the Entra apps, the database sign-in by managed identity, the ArcGIS key (no secret values) |
| — | `runbooks/activation-when-keys-arrive.md` | The owner's checklist for the day each outside input arrives: the Autodesk keys, the DATOMS production key, the BIM team's answers, the materials system, the rehearsal content, GitHub and the Azure stage (P2-DOCS) |
| — | `runbooks/how-to-name-uploads.md` | One page for whoever uploads Revit models to the Forge buckets: the key layout `<job number>/<building>/<file>.rvt`, the rules, and where to see what was not shown (P2-OSS, ADR 0027) |
| — | `sprints/P2.md` | **Phase 2 build plan** (to the demo of 15 January 2027). Its section 0 (ADR 0026) wins over older text. The phase 1 sprint notes are `sprints/S0.md` to `S2.md`, `D21-*.md` and `Q64-data-issue.md` |
| — | `proposals/phase2/` | Phase 2 research and design: `01` benchmark and brief, `02` 3D / BIM, `03` other sources, `04` security and privacy, `05` architecture, `06` model loading, `08` the Autodesk viewer, `model-route-bakeoff.md`, and `openapi-phase2.yaml` (the API the frontend's mock serves). Where they differ from ADR 0026, the ADR wins |
| — | `adr/` | Decisions and their reasons (list below) |
| — | `source/` | Client brief, structure sheet, DATOMS API reference, DATOMS parameter list, sprint sheet (inputs; read-only; `source/README.md` says which file is current). Agents read the markdown copies: `brief.md`, `structure.md`, `datoms-api-v4.md` (the 21 Oct 2026 reference), `datoms-parameters.md`, `backlog.md`. |
| — | `open-questions.md` | Questions for Innovo, DATOMS, Ahmed or the orchestrator, with their answers (Q1–Q849 on 2026-12-30, with gaps in the numbers; phase 2 questions start at Q342, the plan review, and its build questions at Q496). Never guess these into code. |

## Decision records (`adr/`)
| ADR | Decision |
|---|---|
| 0001 | Modular monolith in a TypeScript monorepo |
| 0002 | Esri ArcGIS as the map provider |
| 0003 | PostgreSQL 16 with native partitioning and Nexus rollups, no TimescaleDB (amended by 0007) |
| 0004 | 60-second bulk polling by one worker; no message queue |
| 0005 | DATOMS credit budget per environment: only prod polls the full fleet |
| 0006 | Poll interval per asset type |
| 0007 | Phase 1 rollups: SQL only, once per closed 5-minute bucket (amends 0003) |
| 0008 | Operations simplification: app-assigned groups claim, dev + prod only, deferrals, simple 3D, slim live push with server-side subscriptions |
| 0009 | `core.asset.kind`: physical equipment vs site-level metrics |
| 0010 | The DATOMS bulk endpoint is the only telemetry source |
| 0011 | Parameter dictionary per source asset type (names and units per source type, not per key) |
| 0012 | Project source identity: a link table (`core.project_source`); amended by D21-06 (site records, field owners) |
| 0013 | Stale and offline: data-freshness display rules (5 min / 24 h settings; labels, never statuses) |
| 0014 | API-only scope: show everything the DATOMS API supplies; build nothing it cannot (no placeholders, no derived values) |
| 0015 | DATOMS Customer Events are the source of Notifications (worker-only, 60 s poll + hourly 24 h sweep, stored as reported, scoped by period; supersedes ADR 0014 for Notifications) |
| 0016 | Report a data issue: in-app reports by users, stored apart from DATOMS events, recipients by permission and scope (Q64) |
| 0017 | Phase 1 live updates: a 60 s refresh from Nexus's database; Web PubSub push deferred (amends ADR 0008 item 5) |
| 0018 | BIM in phase 2: models read from Autodesk Forma, one model registry (proposed; amended by 0023, 0025 and 0026) |
| 0019 | CCTV through a media gateway, a fourth deployable (proposed; after the demo) |
| 0020 | Daily facts get module tables, and three connector interfaces are added (proposed) |
| 0021 | Materials: an admin upload of the store's list (proposed; paused by ADR 0026, the source comes with P2-49) |
| 0022 | Two roles for the phase 2 modules: viewers and admins, no new permission keys (proposed) |
| 0023 | Model and floor plan delivery: budgets, a checked cache, a worker step that scans (accepted) |
| 0024 | Open visibility: every signed-in user sees every project, read-only; done by data (`all_projects` on every role, a default viewer role), the scope code stays (amends R-03) |
| 0025 | Models and floor plans are streamed from Autodesk, in the Autodesk viewer, on the project page (accepted) |
| 0026 | Automation first: no manual data entry in phase 2, and Nexus records nothing of its own (accepted; wins over older phase 2 text) |
| 0027 | Models uploaded to Forge buckets: a second model source (`autodesk_oss`), and the one conversion order of Nexus (accepted; amends 0025 decision 2 for that source only) |

## A new hire's first day, by role

Everyone, first (about two hours): `../CLAUDE.md`, this file, `01`, `runbooks/handover.md` sections 1 to 4 (run Nexus locally and run the checks), then the ADR list above. Then the path of your role. **Phase 2** (everyone, about an hour): `sprints/P2.md` section 0, ADR 0026, ADR 0025, ADR 0027, and `07b` sections 1 and 8. The status of every task is in the task table of `sprints/P2.md`; `git log` is newer than any doc.

| Role | Then read, in this order (the rest of the day) |
|---|---|
| Backend (api) | `03`, `05`, `06` sections 1 to 3, `08`, `10`, `14`; phase 2: `07b` section 8 (Autodesk), ADR 0024 |
| Backend (worker, sources) | `03`, `07`, `07b`, `06` sections 1 to 4, `12`, `14`; `runbooks/runbook.md` sections 4 to 7 |
| Database | `06` and `../db/schema.sql`, `03`, `07` section 5 (worker jobs), `12`, `14`; `../db/README.md` |
| Frontend | `02`, `09`, `10`, `11`, `14`; phase 2: `11` "Phase 2 mock API", "Model panel" and "Building shapes", and `proposals/phase2/openapi-phase2.yaml` |
| QA | `02`, `10`, `14`, `12` section 3, `guide/user-guide.md`; phase 2: the acceptance lines of `sprints/P2.md` |
| DevOps | `03` section 6, `04`, `12`, `runbooks/azure-environment.md`, `runbooks/release.md`, `runbooks/alerts.md`, `runbooks/runbook.md`, `runbooks/activation-when-keys-arrive.md` |
| UX | `01`, `02`, `11`, `09`, `guide/user-guide.md`; phase 2: `proposals/phase2/01-benchmark-and-design-brief.md` and the phase 2 sections of `11` |
| BIM | ADRs 0018, 0023, 0025 and 0026, `proposals/phase2/02-3d-bim-autodesk-arcgis.md`, `08-autodesk-viewer-drawings-captures.md`, `07b` section 8, `06` section 3 (items 20 on: modules, spatial tables, `bim`); the questions Q356 and Q490 to Q492 |
| Data | `06`, `07`, `07b`, `12`, `scope/api-availability.md`, `source/datoms-parameters.md` |

## Which docs each agent must read
| Agent | Must read |
|---|---|
| architect | all |
| datoms-integration | 01, 03, 05, 06, 07, 12, 13, 14 |
| backend-api | 01, 02, 03, 05, 06, 08, 10, 14 |
| database | 01, 03, 05, 06, 07, 12, 13 |
| frontend | 01, 02, 05, 09, 10, 11, 14 |
| devops | 03, 04, 05, 07, 08, 12, 14 |
| qa | 02, 10, 12, 14 |
| security-reviewer | 08, 10, 14 |

## Keeping docs true
- If code changes behaviour, update the doc in the same PR.
- A choice that changes the structure, a library or a limit needs an ADR (`adr/0000-template.md`).
- Open questions for Innovo or DATOMS go in `docs/open-questions.md`. Never guess an answer into the code.
