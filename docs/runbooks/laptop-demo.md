# Runbook: the laptop demo

Who: the person who runs the Nexus demo on the demo laptop. You do not need to know how Nexus is built. You type four commands in a terminal: `pnpm demo:start`, `pnpm demo:check`, `pnpm demo:stop` and, when you want a fresh start, `pnpm demo:reset`.

Task: P2-24 in `docs/sprints/P2.md`. Decisions: Q750 to Q759 in `docs/open-questions.md`. ADR 0026 (automation first: the demo shows data and models as the sources give them; nobody enters data by hand).

> **This is the first cut, with synthetic content.** The models, floors, building shapes and rooms you see are **made up** (section 9). The rehearsal with real Innovo content (P2-25) waits for real Autodesk content and keys (Q357, Q490, Q491) and for Ahmed's go for live DATOMS (Q359). Until then, never present what you see as Innovo's.

## 1. What the demo is

One command starts the whole of Nexus on the laptop, with no Azure and no internet sign-in:

| Part | What it is | Address |
|---|---|---|
| Database | `nexus_demo`, a database of its own in the PostgreSQL 16 that is already on the laptop. It never touches `nexus` (development) or `nexus_preview`. | localhost:5432 |
| API | The Nexus API, with the local "Sign in as ..." picker instead of Microsoft sign-in. | http://localhost:3710 |
| Worker | The background process that reads the sources. In the demo it reads the **recorded DATOMS answers** (fixtures), never live DATOMS, and never Autodesk. | (no address) |
| Web app | The Nexus screens. | http://localhost:5710 |

The ports are chosen so that they never clash with a developer's `pnpm dev:local` (3000, 5173), the phase 2 mock (4010), the QA test servers (5671 to 5673, and 3300 and 5273 for the runs against a real API) or the preview (55439). You can change them (section 3), but those ports are always refused.

The scripts are in `scripts/demo/`. They are Node scripts, so they work the same in PowerShell, Command Prompt and Git Bash. Windows comes first: the demo laptop is a Windows machine.

## 2. Prerequisites: a developer prepares the laptop once

You do not do this part. **A developer prepares the laptop once**, with these steps, in PowerShell:

1. **Node.js 22**, the version in `.nvmrc`, installed the way Innovo installs software on its laptops. Check: `node --version` prints `v22.` and more.
2. **pnpm**, through Node's own corepack: `corepack enable`. pnpm then takes the version in `package.json` (`packageManager`) by itself. Check, in the repository folder: `pnpm --version`.
3. **The repository**: `git clone <the Nexus repository's address> nexus`, then `cd nexus` and `pnpm install` (it installs what the lockfile lists, nothing else).
4. **PostgreSQL 16** on localhost:5432 with the superuser `nexus` and trust sign-in on this machine only. The steps are already written down; follow them, nothing more:
   - Windows without Docker: the one-time setup at the top of `scripts/pg-local.ps1` ("One-time setup on a new machine"), then `powershell -ExecutionPolicy Bypass -File scripts/pg-local.ps1 start`;
   - or Docker Desktop: `docker compose up -d` (`docker-compose.yml`).
5. **Disk encryption is on** (BitLocker on Windows). The laptop holds a copy of the code and, from P2-25, real project data.
6. A first `pnpm demo:start` and `pnpm demo:check` (sections 4 to 6), so the laptop is known to work before it is handed over.

On the day you need **at least 3 GB of free memory** when you start (the API, the worker and the web app together). Close other heavy programs.

You do **not** need a `.env` file, and the laptop should have none: the API and the worker never read one, and the web app reads only its `VITE_` names (section 3).

## 3. Settings (optional)

The demo works with no settings at all. To change one, copy `.env.demo.example` to `.env.demo` (in the repository folder) and fill in the line:

| Name | Default | What |
|---|---|---|
| `DEMO_DB_NAME` | `nexus_demo` | The demo database. Only `nexus_demo` or `nexus_demo_<lower-case letters and digits>`. |
| `DEMO_PG_HOST`, `DEMO_PG_PORT`, `DEMO_PG_ADMIN_USER` | `localhost`, `5432`, `nexus` | The local PostgreSQL. This machine only, no password. |
| `DEMO_API_PORT`, `DEMO_WEB_PORT` | `3710`, `5710` | The demo's ports. |
| `ARCGIS_API_KEY` | none | The ArcGIS browser key, so the maps show a basemap (`docs/runbooks/arcgis-key.md`). Its referrers must allow `http://localhost:5710/*`. Without it the map says "Map key not configured" and everything else works. |

Rules the scripts enforce, so a demo can never call a live service by accident:

- `.env.demo` may hold **only the names above**. Any other name in it stops the scripts and names the line.
- The scripts **refuse to run** when the terminal has any of these set: a DATOMS key (`DATOMS_TOKEN`), `DATOMS_LIVE` other than `false`, any `AUTODESK_*` value, an Entra or Azure secret (`ENTRA_*SECRET`, `AZURE_CLIENT_SECRET`, certificates, token files), an Application Insights or Web PubSub address, `DATABASE_AUTH=entra`, a database address with a password or on another machine, or `APP_ENV` other than `local`. The message names the variable, never its value. Close the terminal, open a new one, and start again.
- The API, the worker and the web app get **only** what the scripts give them: the operating system's own variables (such as `PATH`) and the demo's settings. Nothing else from the terminal reaches them, and the API and the worker read no `.env` file.
- The web app is the one exception to "no `.env`": its dev server (Vite) reads the `VITE_` names of a `.env` file in the repository folder by itself. The scripts set the web app's own names, so a value in that file never replaces them, but the web app refuses any **other** `VITE_` name: one stray `VITE_` line in a `.env` file stops the web app from becoming ready (section 14). The laptop should have no `.env` file at all.

## 4. First-time setup

```powershell
cd <the repository folder>
pnpm install
pnpm demo:start
```

The first start takes a few minutes: it builds the shared packages, creates `nexus_demo`, sets it up and loads the synthetic content (section 9). Later starts are quicker. Then go on with section 6.

## 5. Start

```powershell
pnpm demo:start
```

It:

1. checks the rules of section 3, that no demo is already running and that the two ports are free;
2. builds the shared packages (add `--skip-build` when nothing in the repository changed since the last start);
3. creates `nexus_demo` if it is not there, brings it up to date and loads the synthetic content **once** (a later start keeps what is there);
4. starts the API, the worker and the web app in the background, waits until each one answers, and prints a table: each process, its process id, its address and its log file (`.demo/logs/`).

It writes `.demo/state.json`, so `pnpm demo:stop` stops exactly these processes and nothing else. While it runs it holds `.demo/lock`, so a second start or a reset in another terminal is refused until it ends. The terminal is free again when it ends; closing it does not stop the demo.

Open http://localhost:5710, then the user menu, then **Sign in as ...** and pick a user (Admin sees everything, including integration health).

## 6. Check

```powershell
pnpm demo:check
```

Run it after every start and before the audience comes in. It prints one line per check, `PASS` or `FAIL` with a short reason, and ends with `All 12 checks passed.` (or how many failed):

- the API is up, and reaches its database;
- the worker process runs;
- the web app serves its first page;
- the local sign-in gives a token (the token is never printed);
- the portfolio lists projects;
- a project with a site layout answers, with its buildings and levels, its models and its zones;
- integration health shows the model source's last run as `ok`, and DATOMS's catalogue run (on the recorded answers). Right after a start this one can take up to two minutes; the check waits for it.

It prints no key, no token and no database address.

## 7. Stop

```powershell
pnpm demo:stop
```

It stops the three processes that `pnpm demo:start` started, and nothing else: a process is stopped only while its id still carries the demo's own name. If the laptop cannot say what a process id is now (the question to Windows fails), that process is left alone, `.demo/state.json` is kept and stop says `could not verify pid` and the number (section 14). The database is kept, so the next start shows the same content.

## 8. Reset

```powershell
pnpm demo:reset
```

It deletes **only** the demo database (`nexus_demo`; `nexus` and `nexus_preview` are always refused), makes it again and loads the synthetic content again. It refuses while the demo runs (stop it first) and asks you to type the database name. In a script: `pnpm demo:reset --yes`. Then `pnpm demo:start`.

## 9. What is synthetic and what is real

| What you see | Where it comes from | Synthetic or real |
|---|---|---|
| The ten projects "Sample project 01" to "10" on the portfolio map | The local sample seed (`db/seeds/dev-sample-projects.sql`), the same one every developer machine has | Made up (fictional names and places) |
| Equipment and energy readings | The worker, reading **recorded DATOMS answers** (`packages/datoms-client/fixtures/`): DATOMS's real answer format, recorded once | Recorded test data, not live |
| Models, floors, floor plans, building shapes and rooms of "Sample project 01" and "02" | **One run of the worker's own model sync** (`bim-source-sync`, every step: link by code, levels and plans, models, shapes, rooms) against a **made-up Autodesk project tree** from the test kit (`apps/worker/test/demo/synthetic-demo-content.ts`). Nothing is typed into the database by hand (ADR 0026). | Made up. Every name says "Synthetic". |
| The model viewer | Not available: there is no Autodesk key, so the API answers that the model host is unavailable (`model_host_unavailable`) and the model panel cannot open a model. | — |
| Integration health of the model source | The same run: what it linked, and what it could not show and why (section 10) | Made up |
| Users | The five local sign-in users ("Sign in as ...") | Made up |

What the synthetic content holds, so you know what to point at:

- **Sample project 01**: two buildings. "Synthetic Tower A.rvt" has four levels ("Synthetic B1", "Synthetic Level 00", "Synthetic Level 01", "Synthetic Roof"), the floor plans "Synthetic A-100 Ground floor plan" and "Synthetic A-101 First floor plan" on Level 00 and Level 01, an outline on the map, and rooms with outlines on two floors ("Synthetic Lobby", "Synthetic Office" and so on; one room, "Synthetic Store", has no outline). "Synthetic Podium A.rvt" has two levels and **no shape**, because its model has no location set (`no_georeference`).
- **Sample project 02**: "Synthetic Office B.rvt", three levels ("Synthetic Ground", "Synthetic First", "Synthetic Second"), a bounding box as its shape, and rooms listed **without** outlines.
- Two made-up source projects that the worker could **not** link: one with a job number no Nexus project has, one with no job number.
- Every other project has no site layout tab: a module with no source has no tab.

**Real content (P2-25).** The rehearsal with Innovo's own models needs, first: Forma access for the service account (Q357), the answers on how projects and files are linked (Q490, Q491), the Autodesk keys on the laptop, and Ahmed's go for live DATOMS (Q359). Without `--real` the demo scripts refuse those keys on purpose. The real-content mode is built and waits for them: section 16. It has its own database (`nexus_demo_real`), so no synthetic model is ever shown next to a real one.

## 10. Why a project, a model or a shape is missing

Sign in as Admin and open **Admin, Integration health**, for the model source (the API's `GET /v1/admin/integrations/health?sourceSystem=autodesk_forma`). Its last run lists what it could not show, each with its project and a reason:

| Reason | Meaning | The fix is in the source |
|---|---|---|
| `no_project_code_match` | A source project's job number matches no Nexus project's code (Q490). | The BIM team sets the job number in Forma; the Nexus project needs the same code. |
| `several_project_code_matches` | Two Nexus projects have that code. | Fix the codes. |
| `no_view_for_level` | A floor has no 2D view in the model. The floor says "No plan for this floor yet". | The model ties a view to the level. |
| `no_georeference`, `too_far_from_project` | The model has no location, or a location far from the project. No shape is drawn. | The BIM team sets the model's location in Revit. |
| `no_boundary` | A room has no outline in the model. It is listed with no outline. | The model's room boundary. |

Nothing is fixed in Nexus by hand: a wrong value is fixed in the source and arrives with the next sync (ADR 0026).

## 11. Pre-demo checklist

- [ ] Disk encryption is on.
- [ ] The laptop has at least 3 GB of free memory; nothing else heavy runs.
- [ ] `pnpm demo:start`, then `pnpm demo:check`: every line `PASS`.
- [ ] **Each demo project has its code** (Q490). In the demo: Sample project 01 and 02 (codes SMP-01, SMP-02). For P2-25: every real demo project's code equals its Forma job number; integration health lists none of them under `no_project_code_match`.
- [ ] Open every project you will show, and its site layout, once in the demo browser, so the first view is warm.
- [ ] Run `pnpm perf:full` on the laptop once and keep the report (P2-36a, `docs/14-testing-quality.md` "Loading performance").
- [ ] Test on the demo room's network. The demo needs no internet except for the map's basemap (ArcGIS).
- [ ] Say out loud that the models are synthetic until P2-25.

## 12. When the network drops

The demo runs on the laptop: the API, the worker, the database and the web app keep working with no network. Only the map's basemap needs the internet (ArcGIS); without it the map is empty but the pins, panels, tables and site layout still answer. Do not restart anything: when the network is back, the map loads again.

## 13. After the demo

- `pnpm demo:stop`.
- Remove every secret from `.env.demo`: today that is at most the ArcGIS browser key. Rotate it if the laptop left your hands (`docs/runbooks/arcgis-key.md`). From P2-25 also remove or rotate the Autodesk keys.
- Delete the logs: the folder `.demo/logs` (`Remove-Item -Recurse .demo\logs` in PowerShell). They hold what the processes printed during the demo. The next start makes them again.
- `pnpm demo:reset --yes` if the laptop goes back to other use.

## 14. Troubleshooting

| What you see | What to do |
|---|---|
| `Refused:` and a list of variable names | Each line says what to change. A secret in the terminal: open a new terminal (or `Remove-Item Env:NAME` in PowerShell, `unset NAME` in Git Bash). A name in `.env.demo`: remove that line. |
| `PostgreSQL does not answer` | Start it: `powershell -ExecutionPolicy Bypass -File scripts/pg-local.ps1 start` or `docker compose up -d`. |
| `port 3710 is in use` (or 5710) | Another program, or a demo started from another folder, uses it. Stop it, or set `DEMO_API_PORT` / `DEMO_WEB_PORT` in `.env.demo`. |
| `a demo is already running` | `pnpm demo:stop`, then start again. |
| `--real needs the Autodesk service account in .env.demo` | The keys are not in `.env.demo` yet (section 16.2), or a name is misspelled. Without the keys, start without `--real`. |
| `an Autodesk setting, read only by pnpm demo:start --real` | `.env.demo` holds Autodesk lines and the start was without `--real`. Add `--real`, or comment those lines out. |
| `was made for synthetic content, not real content` (or the other way) | That database belongs to the other mode. `pnpm demo:reset --real --yes` (or without `--real`) makes it new for this one. |
| `--live-datoms needs --real` | Live DATOMS goes into the real-content database only: `pnpm demo:start --real --live-datoms`. |
| `could not be checked (error …)` | The live check could not read that local database within 5 s, or may not read it. Find out what it is, or stop the server's other work, and start again. |
| `is marked nexus-demo:synthetic, not nexus-demo:real; demo:reset --real does not drop it` | That database was made for the synthetic demo. Use another name (`DEMO_DB_NAME=nexus_demo_real_2`) or ask a developer. |
| `polled DATOMS live in the last 15 minutes` | Another worker on this laptop polls DATOMS live with a key. Stop it, wait 15 minutes, and start again (section 16.3). |
| `.demo/lock is in use by another program` | A virus scanner, an indexer or an editor has the lock file open: wait a moment and run the command again. On EACCES or EPERM that stays, check that you own the `.demo` folder and may write in it. |
| `could not verify pid` and a number (from stop, start or reset) | Windows did not answer the question "which program is this process id now". Nothing was stopped and `.demo/state.json` is kept. Run `pnpm demo:stop` again after a minute. If it says the same: Task Manager, Details, add the "Command line" column; if that process id has `nexus-demo-` in its command line, end it; then delete `.demo/state.json`. |
| `stopped (pid N), but its child process ... still runs` | A process the demo started had a helper (Vite's esbuild) that did not end with it. Task Manager, Details: end the process with that number if its name is `node.exe` or `esbuild.exe`. |
| `another demo:start runs` (or `demo:reset`) | Another terminal is starting or resetting the demo. Wait for it to end. If no other terminal runs one, the message names the process id: check it in Task Manager, then delete `.demo/lock`. |
| `.demo/state.json is not a state file demo:start wrote` | The file was changed by hand or damaged. Nothing was stopped. Check in Task Manager, Details, that no `node.exe` has `nexus-demo-` in its command line (end any that has), then delete `.demo/state.json`. |
| `... did not become ready` | Read the log file it names (`.demo/logs/api.log`, `worker.log` or `web.log`). The start has already stopped what it started. |
| `web did not become ready`, and `web.log` says `is not an allowed VITE_ variable` | A `.env` file in the repository folder has a `VITE_` line the web app does not know (section 3). Ask the developer who prepared the laptop to remove that line, or the whole `.env` file: the demo needs none. Then start again. |
| A `FAIL` in `pnpm demo:check` | `integration health: DATOMS fixtures`: wait a minute and run the check again. `no project lists the site_layout module`: the content was not loaded; `pnpm demo:stop`, `pnpm demo:reset`, `pnpm demo:start`. Anything else: the log of that process. |
| `demo:stop` says a pid "now belongs to another program" | The demo process had already ended and Windows gave its number to another program. Nothing was stopped; nothing more to do. |
| A process that will not stop | Task Manager, Details, end the `node.exe` whose command line has `nexus-demo-`. |
| The demo content needs the local sample project SMP-01 | The sample seed did not run: `pnpm demo:reset`. |

## 15. For developers

- The scripts: `scripts/demo/lib.mjs` (every safety rule, tested by `scripts/demo/lib.test.mjs`; the process control on real processes by `scripts/demo/process.test.mjs`; both `pnpm demo:test`), `start.mjs`, `check.mjs`, `stop.mjs`, `reset.mjs`.
- The content: `apps/worker/test/demo/synthetic-demo-content.ts` (the made-up tree and readers, and one run of `runBimSourceSync` with `createBimSourceSyncSteps`) and its entry point `seed-demo.ts`. It lives in a test folder, so the lint rule, the images and the test-kit scan keep it out of every app (ADR 0020 decision 15). No setting or variable of the worker can name a synthetic source.
- Tests: `apps/api/test/p2-24-demo-content-db.test.ts` (the content, then the read routes, on a throwaway database); the CI job `demo` (`.github/workflows/ci.yml`: start, check, a second start refused, stop, nothing left running, then reset, start, check and stop again, and the canaries: a reset naming `nexus` or `nexus_preview` exits 2 and both databases are still there); the real-content refusals in the same job (`--real` without keys, `AUTODESK_*` without `--real`, `--live-datoms` without `--real`), the live-DATOMS scan against fixture and live canaries, and `demo:reset --real` with its mark; `apps/worker/test/p2-25-prep-real-demo-db.test.ts` (the worker's config from the demo's `--real` names, its production steps against the Autodesk test kit's fake HTTP, the call count of section 16.1 and the kill switch); and the CI job `demo-windows` (`pnpm demo:test` on Windows, so the Windows paths of the process control run for real: pnpm through cmd.exe, `Get-CimInstance Win32_Process`, `taskkill`).

## 16. Real content (P2-25)

The real-content mode is ready. It waits for the keys (Q357) and for the answers on linking (Q490, Q491, Q600). Ahmed's go for live DATOMS (Q359) is a separate switch. Decisions: Q830 to Q836.

**The key check comes first (Q836):** `pnpm demo:start --real` begins with `pnpm keys:check autodesk` on the keys in `.env.demo` (read-only, at most 24 calls, names printed and never a value; `docs/runbooks/runbook.md` section 12b). A `FAIL` line stops the start before anything is created or started. `AUTODESK_OSS_BUCKETS` in `.env.demo` adds the bucket line (Q815). It and `AUTODESK_OSS_REGION` (default US) also go to the worker, for the model upload source of P2-OSS. The DATOMS key is not part of it, because its live calls need their own confirmation: run `pnpm keys:check datoms` yourself (with the key in your own `.env`).

### 16.1 What `--real` does

- **Its own database:** `nexus_demo_real` (or `nexus_demo_real_<up to 32 letters and digits>`). The database carries a mark saying which content it was made for. `--real` never opens the synthetic `nexus_demo`, and the default mode never opens `nexus_demo_real`.
  - A crash between creating the database and marking it leaves an unmarked `nexus_demo_real`, which `demo:start --real` refuses ("unknown content"). `pnpm demo:reset --real --yes` fixes it.
  - `demo:reset --real` reads the mark before it drops anything. It drops a database with no mark or the real mark, and refuses one marked synthetic.
- **No made-up content:** no sample projects and no synthetic models. The projects come from the DATOMS catalogue (on the recorded answers, or live with `--live-datoms`). The models come from the worker's own model sync.
- **The Autodesk keys come from `.env.demo` only:** the five `AUTODESK_*` names (`.env.demo.example` lists them). The same names in the terminal are still refused. Without `--real`, they are refused in `.env.demo` too.
- **Two processes get the keys:**
  - the worker, which then runs the production model sync against Forma: link, track, levels and plans, model sync, and the shape fill only with `AUTODESK_SHAPE_READER_ENABLED=true` (keep it `false` until the spike P2-41a, Q764). There are no rooms yet: no room reader exists (Q506);
  - the API, which needs them for the model viewer.
- **The kill switch is honoured:** with `core.source_system.enabled` false for `autodesk_forma` (Q717), the sync makes no call, and the start says so.
- **At the end it reports the first model-source run:** the start waits for that run (up to 600 s, `DEMO_REAL_SYNC_WAIT_SECONDS`) and prints its status and **how many calls it made to Autodesk**. Compare that count once with the Autodesk application's own usage for the same minutes (Q527). First add the key check's own calls: the start prints them before the build ends, as the line `autodesk calls: N of at most 24`.

### 16.2 The day the keys arrive

1. A developer puts the five `AUTODESK_*` lines into `.env.demo` on the demo laptop (never in the terminal, never in a chat or a ticket). The private key goes in double quotes, with its line breaks.
   - While those lines are in `.env.demo`, a plain `pnpm demo:start` (synthetic content) refuses them. To rehearse on the sample data, move the lines out of `.env.demo` (comment them out, or keep them in a file outside the repository), and put them back for `--real`.
2. `pnpm demo:stop` if a demo runs.
3. `pnpm demo:reset --real --yes`, then `pnpm demo:start --real`.
4. `pnpm demo:check --real`. The same 12 checks, on real content:
   - the counts must be above 0;
   - no name may be "Sample project …" or "Synthetic …";
   - the model source's last run must be `ok` (or `partial`, which is still linked).
   A check whose part needs a key that is not there says `SKIP` and why. A `SKIP` is not a failure.
5. Open **Admin, Integration health**, model source. Every demo project must be linked; none may be under `no_project_code_match` (Q490). **Known today:** the Autodesk connector does not read a project's job number yet (Q600). Until the spike settles where it comes from, no real project links and the check "project with a site layout" fails with that reason.

### 16.3 Live DATOMS (`--live-datoms`), only with Ahmed's go (Q359)

- **Only with `--real`:** `pnpm demo:start --real --live-datoms`. `--live-datoms` alone is refused, so live DATOMS never goes into the synthetic database.
- **Before the first live run:** `pnpm demo:reset --real --yes`, so the database holds no data from the recorded answers.
- **What `.env.demo` must hold:**
  - `DATOMS_LIVE=true` (it is never read from the terminal);
  - `DATOMS_TOKEN`;
  - `DATOMS_ORG_ID`;
  - `DEMO_DATOMS_KEY_KIND`, `test` or `contract`, which says which key it is (docs/04). The start prints the kind, never the key.
  - `pnpm demo:check --real` and `pnpm demo:reset --real` accept these lines in `.env.demo` and never read them. `pnpm demo:start --real` without `--live-datoms`, and every command without `--real`, still refuses them.
  - To rehearse `--real` without live DATOMS while these lines are in `.env.demo`, comment them out (`#`): `pnpm demo:start --real` refuses them without `--live-datoms`. This is the same advice as for the `AUTODESK_*` lines in section 16.2.
- **One polling environment per key:** the start refuses while another database on the laptop's PostgreSQL polled DATOMS live in the last 15 minutes. That means a DATOMS run (`live_poll`, `catalogue_sync`, `asset_state` or `events_sync`) whose details say mode `live`; a worker on the recorded answers does not count. This includes a developer's `nexus`.
  - Each database is only read, in a read-only session of at most 5 s.
  - A database that cannot be read also refuses, as "could not be checked (error CODE)".
  - Stop that worker first.
- **Typed confirmation every time:** the start asks you to type `live <database>`, for example `live nexus_demo_real`. With no terminal it refuses.
- **The quota:** the worker still uses at most a tenth of the shared DATOMS quota (ADR 0005).
- **The test key:** docs/04 says it was valid until 10 November 2026, so expect the contract key.

### 16.4 After a real-content demo

As section 13, and also:
- remove the `AUTODESK_*` and `DATOMS_*` lines from `.env.demo`;
- `pnpm demo:reset --real --yes` if the laptop leaves your hands.
