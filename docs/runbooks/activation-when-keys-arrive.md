# Runbook: the day an outside input arrives

- **For:** Ahmed (DevOps, Azure, keys, costs). Some steps are for the BIM team, the Forma hub admin, Innovo IT or the agents. Each step says who does it.
- **Written:** 2026-12-30 (P2-DOCS), checked against `p2-main` at b226005. Before you start, check `git log` and `docs/open-questions.md` for newer work.
- **What it is:** one section for each outside input that Nexus is waiting for. Each section says what arrives, who does what, the exact config names, the commands, how to check that it worked and how to go back. It links to the runbooks that hold the details and does not repeat them.

**Rules for every step**

- **Never** paste a key, a secret, a token or a database URL into a chat, a prompt, a PR, an issue, a log, a URL or a commit, and never into this file. Write config **names** only. Edit your git-ignored `.env` yourself, never through an agent.
- In Azure, Key Vault and PostgreSQL have no public endpoint. A person writes a secret only from the ops container (`azure-environment.md` section 4.1 steps 3 to 6), and deletes the container in the same Cloud Shell session.
- Never delete synced rows to "start clean" (hard rule 8). When a source drops something, it is retired (`retired_at`).
- If something here is unclear, it is an open question in `docs/open-questions.md` (Q770 to Q779, Q786 and Q787 came from this runbook). Do not guess it into code or config.

| Section | Input | Blocks |
|---|---|---|
| [1](#1-the-aps--autodesk-forma-account-and-keys) | The APS application, its service account, and access to Forma | Models, levels, plans and building shapes from Autodesk (P2-41a, P2-41b, the first real run of P2-28 / P2-39 / P2-50, Q527) |
| [1.9](#19-models-uploaded-to-forge-buckets-p2-oss-adr-0027-ahmed-then-whoever-uploads) | Forge buckets of the same APS application, and uploads named by job number | Models from the buckets (P2-OSS, ADR 0027) |
| [2](#2-the-datoms-production-key) | The DATOMS production (contract) key | Live data in prod (ADR 0005, Q77) |
| [3](#3-the-bim-teams-answers-q356-p2-35) | The BIM team's answers | P2-35, then the rules of Q490, Q491 and Q492 |
| [4](#4-the-name-of-the-materials-system-p2-49) | The name of the materials system | P2-49, then P2-10, P2-11 and P2-12 |
| [5](#5-real-content-for-the-rehearsal-p2-25) | Real content for the rehearsal | P2-25 |
| [6](#6-github-secret-scanning-branch-protection-private-again) | GitHub settings | Required checks, making the repository private again |
| [7](#7-the-azure-stage-items-already-recorded) | The Azure stage | Q580, Q718, P2-47, managed identity, the Entra gate |
| [8](#8-open-questions-from-this-runbook) | — | Open questions Q770 to Q779, Q786 and Q787 |

## 1. The APS / Autodesk Forma account and keys

**Run `pnpm keys:check autodesk` first** (`runbook.md` section 12b), the minute the values are in your `.env` and before 1.1 step 3: the start-up rules, the two-legged and service-account tokens and their scopes, the hubs and projects (counts only), one manifest and, with `AUTODESK_OSS_BUCKETS` set, the objects of those buckets (counts only). At most 24 requests, nothing written.

**What arrives.**

- A Server-to-Server APS application on the free tier, with its Client ID and Client Secret.
- One Secure Service Account of that application: its id, the id of its key, and the private key in PEM form.
- Then, from the Forma hub admin, access to Forma for that service account (Q357).

The owner's input table is in `docs/sprints/P2.md` section 9 (columns Who / What / By / For). Sign-in and limits are in `docs/07b-other-sources.md` section 8.

**Config names (no values).** The worker and the API read the same five variables, under the connector's own names (`AUTODESK_ENV` in `packages/connectors/autodesk-forma`):

| Name | Secret | Read by | Notes |
|---|---|---|---|
| `AUTODESK_CLIENT_ID` | treat as one (Q773) | worker, api | The APS application |
| `AUTODESK_CLIENT_SECRET` | yes | worker, api | |
| `AUTODESK_SERVICE_ACCOUNT_ID` | treat as one (Q773) | worker, api | |
| `AUTODESK_SERVICE_ACCOUNT_KEY_ID` | treat as one (Q773) | worker, api | |
| `AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY` | yes | worker, api | PEM. One line with literal `\n` is accepted |
| `AUTODESK_VIEWER_TOKEN_CHOICE` | no | api | `service_account_one_file`, `two_legged_one_file` or `service_account_viewables`. Blank means `service_account_viewables` (Q570). A value not on this list stops the API at start (Q711) |

How the code behaves (`docs/04-tech-stack.md`, the rows for these names; Q706, Q711):

- **Worker** (`apps/worker/src/config/env.ts`, `readAutodeskEnv`):
  - None of the five set (blank counts as unset): there is no model source, and the job `bim-source-sync` is not registered. The log says `bim-source-sync is not registered: no model source connector is configured`.
  - Some but not all set: the worker refuses to start, and the error names the missing variables.
  - All five set: the connector is built. A key that is not an RSA key in PEM form also stops the start.
- **API:** all five are optional. Without them:
  - model access (`POST /v1/projects/{projectId}/models/{modelId}/access`) answers 503 `model_host_unavailable`;
  - the API logs `Autodesk is not configured`, at error level outside `APP_ENV=local`.
- **Kill switch** (Q717, migration `0038_autodesk_source_enabled`): `core.source_system.enabled` of `autodesk_forma`.
  - False: `bim-source-sync` skips every run before it calls Autodesk. It writes one info line and no `sync_run` row.
  - True again: the next run continues where the last one stopped.
- **The building shapes switch, `AUTODESK_SHAPE_READER_ENABLED` (worker, not a secret; P2-48c, Q764)**, on `p2-main` at b226005 (`apps/worker/src/config/env.ts`, `.env.example`, `docs/04`).
  - The worker passes the Autodesk shape reader to the steps in `apps/worker/src/jobs/jobs.module.ts` only when the five `AUTODESK_*` are set **and** this is `true`.
  - Strict `true` or `false`; blank means false; any other value stops the start. With no Autodesk source it changes nothing.
  - It is set to true only after the spike has confirmed Q681 (as narrowed by Q761 and Q762 of P2-48c). See 1.6.
- **Azure: nothing is wired yet** (Q711, P2-47).
  - No Key Vault item, Container App secret reference or Bicep parameter names an Autodesk value.
  - `infra/scripts/release.mjs` (`KNOWN_SETTINGS`, `FROM_VAULT`) stops any release that carries a setting not on its list.
  - So the keys go to the laptop first (1.1), and to Azure only after P2-47 (1.8).

### 1.1 Day one: the APS application and the service account (Ahmed)

1. Create the Server-to-Server application on the free tier and one Secure Service Account (`docs/07b-other-sources.md` section 8, the sign-in client in 8.2 and the access model in 8.6).
   - Nexus itself needs only the scope `data:read`.
   - Note the Client ID and the service account's email. They are not secrets, and they go into the Forma request in 1.3.
2. Put the five values into **your own** git-ignored `.env` on the demo laptop, and test them with `pnpm dev:local` (step 3).
   - For the demo, also in `.env.demo`, and only there: `pnpm demo:start --real` (P2-25-PREP, section 5, `laptop-demo.md` section 16) reads the five `AUTODESK_*` names from that file only; without `--real`, and in the terminal always, the demo scripts refuse them (`scripts/demo/lib.mjs`).
   - Leave `AUTODESK_VIEWER_TOKEN_CHOICE` blank until 1.4 has proved a one-file choice.
3. Start Nexus locally: `pnpm dev:local`. It passes the `AUTODESK_*` names only to the API and the worker. It never passes them to the build, the database steps or the web app (`scripts/dev-local.mjs`, `HIDE`).
4. **Check:**
   - the worker starts without "Invalid environment";
   - its log no longer says `bim-source-sync is not registered`;
   - the API no longer logs `Autodesk is not configured`.

   Until Forma access exists and the job number of Q600 is read, the run links no project. That is expected.
5. **The keys alone:** `pnpm keys:check autodesk` (Q775, answered by P2-KEYS-CHECK, Q810). Run it before step 3, and again after Forma access (1.3): the projects then count more than 0, and the manifest line reads one version.
   - The model bench (`tools/model-bench`, a developer tool outside the workspace) now reads the same two names first, `AUTODESK_CLIENT_ID` and `AUTODESK_CLIENT_SECRET` (Q820), with its own `APS_*` pair as the fallback. Its commands that write (`aps:prepare`, `aps:ifc-export`, `spike:prepare`) take the bench's own pair only (Q821).
   - After the key check, `pnpm --dir tools/model-bench spike:find` lists the buckets and objects the application can see, read-only: the start of the spike (1.2). With the service account set, `spike:find --forma` reads the hub list with it.

**Go back:** empty all five names in `.env` and restart. The worker runs without the model source, and model access answers 503 again. Nothing written so far is deleted.

### 1.2 The spike P2-41a (the frontend and backend agents, using Ahmed's application)

**It is pre-built (P2-41a-PREP).** The commands, in order, with their times and what each result switches: `tools/model-bench/README.md`, section "Day one with the APS keys: the spike". Main route: a model Innovo has uploaded to a bucket of the application, already translated (`spike:find`, `spike:measure`, `spike:page`, `spike:report`); second: a Forma project (`spike:find --project`); last, only if nothing is translated: `spike:prepare` on a sample file that is not Innovo's. Everything it writes stays in the bench's `out/spike/` folder on that machine (git-ignored).

The task is in `docs/sprints/P2.md`, "P2-41a · Spike: the Autodesk viewer on a sample file". In short:

- **The sample file:** a **dev-only** script with the scope `data:write` converts **one sample Revit file that is not Innovo's**, in an OSS bucket (Q431). The page it uses is thrown away and never merged. Nexus itself never gets `data:write`.
- **What it proves:**
  - floor isolation, the flip to a sheet, the viewer version pin and use on a tablet;
  - the metered calls of one opening, and the token choices of ADR 0025 decision 7;
  - since ADR 0026, also: whether the box and the levels share one zero, where the georeference is, the outline method, rooms and areas, what ties a view to a level, and the list in Q595.
- **What it must also settle:** where a Forma project's **job number** comes from (Q600). The link key of Q490 is `SourceModelProject.jobNumber`. The Autodesk connector does not fill it yet, so until it does, **no real project links and no model shows**.
- **Output:**
  - findings written into `docs/08-auth-and-access.md` and `docs/06-database.md` section 4a;
  - answers to Q430, Q433, Q434, Q438 and Q600;
  - answers to **the seven items of Q681**, which decide whether a real shape reader can be written (1.6).

**Check:** Q600 and each item of Q681 have an answer in `docs/open-questions.md`, with how it was measured.

### 1.3 Forma access (Ahmed, then the Forma hub admin, Q357)

1. Send the hub admin the Client ID and the service account's email.
2. The hub admin adds the Client ID under Hub Admin, Custom Integrations. Then they invite the service account to **each project Nexus should show, and only those**, with View and Download.
3. **Keep the membership to the projects Nexus links** (security review of p2-main).
   - The browser's viewer token can reach every model the service account can see, for up to about an hour (Q570: one token, shared by every viewer).
   - So each extra project is another set of models that any signed-in user could open.
4. **Check:** compare the service account's projects in the hub with the projects whose `core.project.code` matches a Forma job number (the link rule of Q490).
   - What the worker has linked: the rows of `bim.source_project` with `project_id` set (Q701). `GET /v1/admin/integrations/health?sourceSystem=autodesk_forma` shows the runs.
   - Repeat the check whenever a project is added to Nexus or finishes.

**Go back:** the hub admin removes the service account from a project. The worker then retires what it no longer sees. It never deletes.

### 1.4 The check P2-41b (on a real Forma file)

See `docs/sprints/P2.md`, row P2-41b and its note. It needs 1.2 and 1.3.

- It checks: the invite, the token choices on a Forma URN with the pass test, that `AECModelData.json` downloads (Q432), the publish set, and the time to the first picture.
- It answers Q430, Q432 and Q433.

**Then, if a one-file token choice is proved:**

1. Set `AUTODESK_VIEWER_TOKEN_CHOICE` to that choice, and restart the API.
2. `API_MAX_REPLICAS` (P2-SEC, Q780; `apps/api/src/config/env.ts`): the API refuses to start when a one-file token choice is set and `API_MAX_REPLICAS` is more than 5.
   - **On the laptop:** leave it blank (it means 1).
   - **In Azure:** a one-file choice needs the environment's `apiMaxReplicas` (Bicep) at 5 or less, and `API_MAX_REPLICAS` set to the same value. Otherwise stay on `service_account_viewables`.
   - **Prod has `apiMaxReplicas = 10`** (`infra/env/prod.bicepparam`), so a one-file choice there would stop the API. Lower it first, or keep the default.

**Check:** a model opens on the project page, and a second model with the same browser token is refused (the pass test of P2-41b).

**Go back:** empty `AUTODESK_VIEWER_TOKEN_CHOICE` (back to `service_account_viewables`) and restart the API.

### 1.5 The BIM team's answers come in here

How a Forma project is linked to a Nexus project, which files are models, and how views are tied to levels follow Q490, Q491 and Q492. See section 3.

### 1.6 Q681 confirmed: the building shapes (backend agent, then review)

1. The spike answers the seven items of Q681 and Q683 (how long one read may take), and the items of P2-48c that wait on it (Q761, Q762).
2. Set `AUTODESK_SHAPE_READER_ENABLED=true` for the worker (locally in your `.env`; in Azure a plain setting, which `infra/scripts/release.mjs` must list first, as in 1.8) and restart the worker. From then on, the step `shape-fill` runs right after `model-sync` in each `bim-source-sync` run.
3. If a version's outline cannot be read, the reader answers `outline_not_readable` for it, and the map shows no shape. That is the designed result, not a fault.
4. **Check:** after the next run, the buildings of a linked project have a shape on the map, and a model without a georeference has none (`docs/06` section 3 items 21 and 28).
5. **Go back:** set it to `false` (or empty) and restart the worker. Shapes already stored are not deleted.

### 1.7 The first real run and its call count (Q527)

Q527 stays open until the first real run is done and its call count is checked.

1. **Before the run:**
   - each project to show has its `core.project.code` filled in (Q490);
   - 1.3 is done;
   - the connector fills the job number (Q600).

   Without the job number, the run lists the projects but links none, walks nothing and shows no model (Q701: a project that feeds no Nexus project is never walked).
2. Start the worker with the five names set (1.1).
   - `bim-source-sync` runs once at start, then every `bim.source_poll_minutes` (default 15).
   - Its share of the Autodesk request limits is `bim.source_budget_share` (default 0.5).
   - Both are `core.setting` rows (migration `0032_bim_source`, `docs/06` section 3).
3. **Read the run:**
   - the worker's log line `bim source sync <status>: projects …, walks …, items …, versions …, calls N, warnings N`;
   - `GET /v1/admin/integrations/health?sourceSystem=autodesk_forma`: the job `bim_source_sync` and its `lastRun.apiCalls`. `budget` is `null` for this source by design (Q676);
   - `GET /v1/admin/integrations/runs?job=bim_source_sync`: the history, from `integration.sync_run.api_calls`.
4. **The call-count check:**
   - The synthetic connector counts one call fewer than it makes, because the hub list is not counted. Check the real count the same way: compare `calls N` with what the run says it did (projects listed, walks done, versions read).
   - **Nothing outside Nexus to compare it with is settled yet** (Q776). Nexus records no per-call rows for Autodesk (Q676), and the APS usage page may not count per run.
5. Write the result (never a key) into Q527. Close Q527 if the count matches.

**Go back:** either of these.

- Set `core.source_system.enabled` of `autodesk_forma` to false (Q717). This is a database change by the migration role, not an API call. The down step of migration `0038_autodesk_source_enabled` does the same.
- Or empty the five names and restart the worker.

### 1.8 Azure, when the hosting stage opens (P2-47; devops agent, then Ahmed)

**This needs a PR first.** P2-47 covers the Autodesk secret and key in Key Vault, the CSP hosts, the viewer pin of Q438 and the APS webhook. Its PR must add all of the following in one change, and the security review must read it:

- **Key Vault:**
  - the Key Vault items in `infra/main.bicep` (`vaultItems`);
  - the list of secrets the `ops` identity may write;
  - one read grant per identity that reads each secret (the pattern in `azure-environment.md` section 5).
- **Container Apps:** the secret references and env names in `infra/modules/containerApps.bicep`, for the API and the worker.
  - **Every `AUTODESK_*` secret is a Key Vault reference, never a plain env value** (security review of p2-main).
  - A plain value shows in the portal and in the deployment history.
- **Plain settings** (not secrets) in the same two places, `infra/modules/containerApps.bicep` and `KNOWN_SETTINGS`: `AUTODESK_VIEWER_TOKEN_CHOICE` and `API_MAX_REPLICAS` (API), `AUTODESK_SHAPE_READER_ENABLED` (worker).
- **Release script:** the names in `KNOWN_SETTINGS` and `FROM_VAULT` of `infra/scripts/release.mjs`, with `release.test.mjs`. `release.mjs` refuses any other name.
- **Placeholder script:** `infra/scripts/deploy-with-placeholders.sh` has a fixed `ALLOWED` list (the hand-made secrets of `opsWritableItems`), so it refuses an `autodesk-*` name until the list is extended. No test pins that list today.
- **Web:** the CSP hosts in `apps/web/public/staticwebapp.config.json` (Q438).

Two decisions go with this PR:

- **The secret names** (Q773).
- **Whether the API gets its own, narrower APS key** (Q774). Today the API holds the full service-account key, so it can mint `data:read` tokens. A separate key for the API would mean separate secrets, each read by one identity only.

`TICKET_SECRET` is not read by any code at b226005; only a made-up test value exists, in `.gitleaks.toml`. If a later PR adds it, the same rule applies.

**On the day, after that PR:**

1. An Owner creates the placeholders: `infra/scripts/deploy-with-placeholders.sh $ENV <name>[,<name>…]`, with the current images exported. The script refuses a name that already exists (`azure-environment.md` section 6, "Add a hand-made secret later").
2. Write each value from the ops container (`azure-environment.md` section 4.1 steps 3, 5 and 6).
3. Run a normal deploy (section 4.2), so each app gets its read grant. Then restart the API and the worker: they read the values only once, at start (`runbook.md` section 12a).
4. **Check:**
   - the checks of `azure-environment.md` section 7;
   - the worker log of 1.7;
   - a model opens;
   - in the portal, the Container Apps show the Autodesk names as secret references, not as values.

**Rotation:** see `runbook.md` section 12a. Autodesk advises a new service-account key every 30 days, 90 at most (`docs/07b` section 8.6).

**Go back:**

1. Disable the new secret version.
2. Write the previous key as a new version. The `ops` identity cannot read values, so either issue a new key or use break-glass (`azure-environment.md` section 6).
3. Restart the apps (`az containerapp revision restart`, or activate a revision with `az containerapp revision activate`, `release.md` section 5).

The references have no version, and a reference without a version reads the latest version, which must be enabled. A revision, old or new, reads it when it starts. Going back to an older revision only restarts the app; the secret version decides what it reads. Disabling only the newest version does **not** fall back to the version before it.

### 1.9 Models uploaded to Forge buckets (P2-OSS, ADR 0027; Ahmed, then whoever uploads)

**What it is.** A second model source beside Forma: models (Revit `.rvt` or `.ifc`, one per building) uploaded to Autodesk Platform Services buckets, which Nexus finds, converts once for the viewer and shows, with no step in Nexus (`docs/07b-other-sources.md` section 1.6). It uses **the same APS application** as section 1 (the five `AUTODESK_*`); the bucket reads use that application's two-legged token, so the buckets must belong to it.

**Config names (no values), worker only, not secrets:**

| Name | Notes |
|---|---|
| `AUTODESK_OSS_BUCKETS` | A comma list of bucket keys (names only), at most 20. Blank: no bucket source. Set without the five `AUTODESK_*`: the worker refuses to start |
| `AUTODESK_OSS_REGION` | The region of the converted copies: `US` (blank), `EMEA`, `AUS`, `CAN`, `DEU`, `IND`, `JPN` or `GBR`. Anything else stops the start |

**On the day:**

1. **Create the bucket(s)** (Ahmed, once), with the client id and secret of the SAME APS application as section 1, outside Nexus. Nexus never creates, writes or deletes a bucket or an object: its code never asks for a `bucket:create`, `bucket:update` or `bucket:delete` scope, and its one write-like token (the conversion order's) is pinned to `data:read data:write`, two-legged only (ADR 0027 decision 6).
   - **Tool:** the "Autodesk Platform Services" extension of VS Code (sign in with the application's client id and secret, then "Create bucket"), or Autodesk's own `POST https://developer.api.autodesk.com/oss/v2/buckets` with a two-legged token of scope `bucket:create`.
   - **Body:** `bucketKey` (lower case, digits, `-` `_` `.`, 3 to 128 characters, unique across all of APS; a made-up example: `innovo-models-prod`) and `policyKey` **`persistent`** (kept until deleted; never `transient` or `temporary`, which Autodesk deletes after 24 hours or 30 days).
   - **Region:** the header `x-ads-region`, `US` or `EMEA` (the bucket's storage region; `EMEA` is the nearest to the UAE, so prefer it). A bucket's region cannot be changed later.
   - **`AUTODESK_OSS_REGION`** (step 3) is the region of the converted copies (Model Derivative): set it to the same region as the bucket (`EMEA` for an `EMEA` bucket, blank for `US`), so the file and its copy stay in one region.
2. **Upload the models** (whoever uploads, e.g. the BIM team), with the same application's credentials and a token of scope `data:write` or `data:create`: the same VS Code extension ("Upload object"), or Autodesk's signed upload (`GET` then `POST .../objects/{objectKey}/signeds3upload`, a PUT of the bytes to the address it gives between them). Keys `<job number>/<building name>/<file>.rvt` (or `.ifc`) or `<job number>/<file>.rvt`, the job number exactly as the Nexus project's code, letters, digits, `-`, `_`, `.` only, no spaces: `docs/runbooks/how-to-name-uploads.md`. Nexus's own keys are never used to upload.
3. Set `AUTODESK_OSS_BUCKETS` (and `AUTODESK_OSS_REGION` when the buckets' copies are not in the US) in **your own** git-ignored `.env`, beside the five `AUTODESK_*`, and restart the worker (`pnpm dev:local`). Each name the worker reads for this source: `AUTODESK_OSS_BUCKETS`, `AUTODESK_OSS_REGION` (and the five of section 1).
4. Check the keys with `pnpm keys:check autodesk`: its line `autodesk.oss` reads one page of each of the first 3 buckets with the application's two-legged token and prints counts only (never a bucket name), and its line `autodesk.oss.order_token` asks for the two-legged `data:read data:write` token the conversion order needs, without sending any order (review L5). It reads the variable with the worker's own parser (Q815), so a value it accepts is one the worker accepts. `FAIL` with `HTTP 403`: the bucket is not this application's. Then step 5.
5. **Check:**
   - the worker log says `bim source sync ok` (or `partial`) for `bim-source-sync-oss`, and no longer `bim-source-sync-oss is not registered`;
   - `GET /v1/admin/integrations/health?sourceSystem=autodesk_oss` shows the runs; its `notShown[]` names each key that does not fit, each bucket not readable and each conversion that failed, with a fixed reason;
   - `GET /v1/admin/integrations/runs?job=bim_source_sync&sourceSystem=autodesk_oss`: the first run's `calls` include one conversion order per new file (step `model-translate`), and a run or two later the models show on their project pages.

**Kill switch:** `core.source_system.enabled` of `autodesk_oss` (migration `0041_autodesk_oss_source`), as for Forma (Q717): false, every run of the bucket source is skipped before any call.

**Go back:** empty `AUTODESK_OSS_BUCKETS` and restart: the bucket source and its job are gone, Forma is unchanged, and nothing written is deleted. Removing an object retires its file at the next runs.

**Azure (P2-47):** the two names are plain settings of the worker; they go into `infra/modules/containerApps.bicep` and `KNOWN_SETTINGS` of `infra/scripts/release.mjs` with the other Autodesk names of 1.8.

## 2. The DATOMS production key

**Run `pnpm keys:check datoms` first** (`runbook.md` section 12b): type `DATOMS` when it asks, and it sends four calls, one per permission (assets, bulk in id mode for one asset, sites, events of the last hour), page 1 each, with no fixture. It cannot tell the contract key from the non-prod key outside `APP_ENV=prod` (Q811), so it warns that the contract key spends prod's per-key limits (Q359). It replaces the four CLI calls of step 1 below for the first check.

**What arrives.** The contract key from DATOMS, with **all four permissions**: assets read, `bulk_latest_telemetry_read`, sites read and `events_read` (Q77).

- Also ask for a separate non-prod key (Q77, `runbook.md` section 12).
- Ask for an IP restriction to Nexus's outbound addresses if Innovo wants one.

**Config names (no values)** (`docs/04-tech-stack.md`; `packages/datoms-client/src/config.ts`; `apps/worker/src/config/env.ts`):

| Name | Where | Notes |
|---|---|---|
| `DATOMS_TOKEN` | worker only; Key Vault secret `datoms-token` | Wired only when the Bicep parameter `datomsLive` is true, which is **prod only** (ADR 0005). Never in dev's Key Vault |
| `DATOMS_LIVE` | worker; `infra/env/*.bicepparam` | Must be `true` in prod, or the worker refuses to start |
| `DATOMS_ORG_ID` | worker; Bicep parameter `datomsOrgId` | Innovo's org (public, `docs/04`) |
| `DATOMS_BASE_URL` | worker | Has a default, allow-listed host. Bicep never sets it, and `release.mjs` refuses it |
| `DATOMS_MAX_SHARE_CEILING` | worker | Required everywhere. Bicep clamps dev to at most 0.1 |
| `DATOMS_MONTHLY_CREDIT_ALLOWANCE` | worker | Q5 |

**Steps.** These steps are already written elsewhere; follow them there rather than copying them here.

1. **Check the key once** from an approved machine, before you install it: `pnpm keys:check datoms` (above). For more detail, the CLI (`docs/07-datoms-integration.md` section 4 item 9; `runbook.md` section 12 step 2). In PowerShell:
   - `$env:DATOMS_LIVE='true'; pnpm --filter @nexus/datoms-client live -- --env-file <path-to-.env> list`
   - then the same with `bulk <one id>`, `sites` and `events --hours 1` (one call each for the four permissions);
   - in Git Bash, `DATOMS_LIVE=true pnpm …` does the same.

   Do not record fixtures with it unless someone asked for that.
2. **Locally and on the demo laptop:** use the **non-prod** DATOMS key (Q77) in your git-ignored `.env` as `DATOMS_TOKEN`.
   - Use the contract (prod) key on a laptop only with Ahmed's go (Q359), and never while prod polls with it: the request limits and the events quota are per key (`runbook.md` section 12).
   - `pnpm dev:local` forces `DATOMS_LIVE=false` for the worker (`scripts/dev-local.mjs`), so a token there is not used. The demo scripts refuse `DATOMS_LIVE` other than `false` and any DATOMS key, except with `--live-datoms` (Q758, Q833): then `DATOMS_LIVE=true`, the key, the organisation and `DEMO_DATOMS_KEY_KIND` come from `.env.demo` only, another local database that polls live stops the start, and a typed confirmation is asked every time (section 5).
   - Outside prod, a live run without `poll.subset_external_ids` is refused, and the dev seed sets a small share and subset (`db/seeds/dev-datoms-scope.sql`).
3. **Prod:** only after S7-05, which adds `'prod'` back to `main.bicep`; today it allows only `dev`.
   - The first run passes `arcgis-api-key,datoms-token` to `deploy-with-placeholders.sh`.
   - Then the key is written from the ops container: `azure-environment.md` section 4.1 steps 3, 5 and 6, with `-n datoms-token` in the `az keyvault secret set` command of step 5 (section 4.3 step 4).
4. **Later rotations:** see `runbook.md` section 12.

**Check** (`runbook.md` section 12 step 4, section 6). On the integration health page (`/admin/integrations`):

- the cards "Catalogue sync", "Asset state" and "Live poll" show a last run of `ok` or `partial`. **The first prod runs are likely `partial`:** `creation_capped` (more new projects than the per-run cap; the rest come next run) and `unknown_ids` (bulk rows the catalogue does not know yet) are expected then (`runbook.md` section 6);
- the budget panel counts calls, with errors and 429s at or near 0, and shows the share `budget.max_share` = 1 in prod;
- the events and sites steps are not switched off (`events_forbidden`, `sites_forbidden`).

**The test data.** The data on the laptops came from the test key and can be thrown away. Prod starts with its own database, so nothing is carried over.

- On a laptop database that keeps its test data: the test key read the same live org, so the fleet should match. If it does not, the catalogue's guards stop a mass retire (`retire_blocked`, `site_retire_blocked`, `runbook.md` section 6), and a person decides.
- Nothing is deleted by hand (hard rule 8).

**Go back.** Turning `datomsLive` off in prod is not an option: the worker refuses fixtures in prod.

- **The first install** (there is no previous key): a 401 (or a 403 from the Asset List or the bulk endpoint) trips the worker's DATOMS auth gate (`apps/worker/src/jobs/datoms-auth-gate.ts`): every DATOMS job pauses and tries again after 15 minutes. A 403 from List Sites or Customer Events switches off only that feature (`sites_forbidden`, `events_forbidden`). Ask DATOMS for a corrected key and write it as a new version (as in step 3), then restart the worker. Until then, stop the worker if you do not want the failed runs.
- **A rotation:** write the previous key back as a new version only if it is not revoked yet (`runbook.md` section 12 step 5 revokes it once the new one works), disable the bad version and restart the worker. The `ops` identity cannot read values, so this needs the old key from its owner or break-glass (`azure-environment.md` section 6).

## 3. The BIM team's answers (Q356, P2-35)

**What arrives.** Answers to the questions Ahmed sent (Q356):

- which projects have models, and their Revit versions;
- the discipline split, linking and model size;
- how and how often they publish;
- the folder structure, and where sheets and zoning plans live;
- whether models have rooms, whether the AEC Data Model is on, and the Forma region.

**Who:** Ahmed passes the answers on. The architect does P2-35 (`docs/sprints/P2.md`, "P2-35"): a design check that maps each answer to what it decides.

**What changes** (no env var):

| Answer | Decides | Where |
|---|---|---|
| The job number on each Forma project | The link rule (Q490): `core.project.code` = the job number. Where the connector reads it is Q600 | `apps/worker/src/jobs/bim-model-sync/model-rules.ts` (marked "suggested answer, not confirmed") |
| The model folder of each project, and which files are models | Which files are models (Q491) | the same file |
| The publish set: 2D views and their names | What ties a view to a level (Q492) | the levels and plans step (P2-39) |
| Survey point, true north | Whether a model can have a shape | 1.6 |
| Rooms and storeys | The zones (P2-51, Q506, Q481) | the zones step, which is not in the list yet |
| Sizes, cadence, region | The poll rhythm and the load | the `core.setting` rows `bim.source_poll_minutes`, `bim.source_walk_hour_local`, `bim.source_file_types`, `bim.source_max_depth`, `bim.source_budget_share` and `bim.source_linked_walk_hours` (Q702). The region is read from the hub, so it needs no setting |

The BIM team also has to add each floor plan view to the Revit publish set. By default, only sheets and the default 3D view are published (`docs/sprints/P2.md` section 9).

**Steps:**

1. The architect writes the note (in `docs/proposals/phase2/`), changes the design files first, and marks Q490 and Q491 answered.
2. If an answer differs from the suggested one, a PR changes `model-rules.ts`.
3. An admin fills in `core.project.code` for each project.

**Check:** the next `bim-source-sync` run links each project that has a model (1.7), and links none of them twice. If the answers differ from the suggested ones, a PR changes `model-rules.ts`. With no answers by Sat 2 January, no Innovo model is in the demo.

**Go back:** the rules are code, so revert the PR. A wrong link is undone through the data (a changed project code), never by deleting rows.

## 4. The name of the materials system (P2-49)

**What arrives.** The name of the system that holds the long-lead materials (an ERP or a store system), and a contact who can give read-only API access or a sample export (`docs/sprints/P2.md`, "P2-49"; ADR 0026 decision 10). No open question asked for the name until now; Q777 is added for it.

**What exists today:** nothing is built.

- No materials package, env var or table exists.
- The contract shape is in `packages/shared/src/schemas/materials.ts`.
- ADR 0021 (the upload) is paused by ADR 0026.
- The plan says: "No project has a Materials tab until then."

**Who does what:**

1. Ahmed names the system and the contact.
2. The architect writes the P2-49 note: the connector, the tables of P2-10 as a read copy, the reader of P2-11 if the system exports sheets, and the read routes of P2-12. P2-10 and P2-11 are built but parked on their branches, not merged (`origin/P2-10-materials-migration`, `origin/P2-11-materials-sheet`, 2026-12-24): the note says what of them is resumed.
3. Ahmed asks the vendor for read-only API access and its documents only, with no process questions.

**Config names:** none yet. The P2-49 note names them. Secrets for a new source follow 1.8: Key Vault references, one read grant per identity.

**Check / go back:** defined by the P2-49 note.

## 5. Real content for the rehearsal (P2-25)

**Today: the laptop demo runs on synthetic content (P2-24, merged).** The details are in `docs/runbooks/laptop-demo.md`. The commands, from the repository root on the demo laptop:

| Command | What it does |
|---|---|
| `pnpm demo:start` | Creates `nexus_demo` if needed, loads the synthetic content once, starts the API (port 3710), the worker and the web app (5710) in the background (`laptop-demo.md` section 5) |
| `pnpm demo:check` | Twelve checks, each `PASS` or `FAIL`: API, database, worker, web, sign-in, portfolio, site layout, integration health (section 6) |
| `pnpm demo:stop` | Stops only the three processes that start started; the database is kept (section 7) |
| `pnpm demo:reset` | Deletes and rebuilds only `nexus_demo` (asks for the name; `--yes` in a script), with the demo stopped (section 8) |
| `pnpm demo:test` | The scripts' own tests (`scripts/demo/lib.test.mjs`, `process.test.mjs`) |

Without a switch the demo scripts refuse every `AUTODESK_*` name, `DATOMS_LIVE` other than `false` and any DATOMS key (Q754, Q758).

**Ready: the real-content mode (P2-25-PREP, `laptop-demo.md` section 16, Q830 to Q836).** The day the keys arrive:

| Command | What it does |
|---|---|
| `pnpm demo:reset --real --yes` | Makes the real-content database `nexus_demo_real` new: no sample projects, no synthetic content |
| `pnpm demo:start --real` | The five `AUTODESK_*` names from `.env.demo` only; the worker runs the production model sync against Forma (kill switch honoured) and the start ends with the first run's call count (Q527) |
| `pnpm demo:check --real` | The same twelve checks on real content (counts above 0, no "Sample project" or "Synthetic" name); `SKIP` where a key is missing |
| `pnpm demo:start --real --live-datoms` | Also live DATOMS, only with Ahmed's go (Q359): the key from `.env.demo`, a typed confirmation every time |

Known before the keys: the Autodesk connector does not read a project's job number yet (Q600), so no real project links until the spike settles it; `pnpm demo:start --real` runs `pnpm keys:check autodesk` on the keys in `.env.demo` first and stops on a `FAIL` (Q836).

**What arrives.** Real content only, from the sources:

- the models through Forma (sections 1 and 3);
- the project codes;
- live DATOMS on the demo laptop from 13 January (Q359).

Since ADR 0026, nothing is loaded by hand. A source that brought nothing is not shown.

**Who** (P2-25, `docs/sprints/P2.md`): QA with Ahmed.

- Ahmed: the go for live DATOMS (Q359). With real content the database is `nexus_demo_real` (Q830), not `nexus_demo`.
- The Forma hub admin: Q357.
- The BIM team: Q356, Q490 and Q491.
- An admin: the project codes (each real demo project's code equals its Forma job number, `laptop-demo.md` section 11).

**Steps and check:** two full rehearsals, one of them with live DATOMS. Before each one:

- `pnpm demo:start --real` (with `--live-datoms` for the live rehearsal), then `pnpm demo:check --real`: every line `PASS` or a `SKIP` with its reason;
- `pnpm perf:full` (`docs/14-testing-quality.md`, "Loading performance");
- open every project and model you will show once, to warm them up;
- the rest of the pre-demo checklist, `laptop-demo.md` section 11.

P2-25's row in `docs/sprints/P2.md` still names P2-33 (dropped) and Q355 (superseded), and its acceptance text still names admin loading, against ADR 0026 (Q778).

**Go back:** do not switch the demo database to `DATOMS_LIVE=false` during the rehearsal. Stop with `pnpm demo:stop`: the database is kept, and after a start the screens show the last values with their times. `pnpm demo:reset --real` goes back to a clean real-content database. After the demo, follow `laptop-demo.md` section 13 and rotate the secrets used on the laptop, **the Autodesk keys and the DATOMS key included**.

## 6. GitHub: secret scanning, branch protection, private again

**Who:** Ahmed, as the repository owner. Q26 decides the account, and Q293 the plan.

### 6.1 Secret scanning and push protection

No doc or workflow mentions them yet (Q779).

- In the repository's Settings, under Security (Advanced Security), turn on **Secret scanning** and **Push protection**.
- They are free on a public repository. On a private one they need a plan that includes them (Q293).
- They come on top of the gitleaks jobs `secrets` in `ci.yml` and `weekly-scan.yml`, which stay the gate (`release.md` section 6).

**Check:**

- the Security tab shows secret scanning as on;
- a push of a made-up value in a known provider's format to a throwaway branch is refused. Never use a real key for this test. If push protection is off, the value lands on a public branch: delete the branch at once, and expect one red daily run of the job `secrets` of `weekly-scan.yml` (it reads every branch).

### 6.2 Branch protection on `main` (Q28: a PR, one review, green checks)

- **Both `secrets` and `bicep` must be required checks** (`release.md` section 6): `secrets` runs the scan, and `bicep` runs the tests that pin it.
- A path-filtered job must never be required (`docs/14-testing-quality.md`).
- The full list of required checks is not decided (Q786). Q28 names `ci`, and `docs/14` leaves the `e2e` jobs to Ahmed.
- The job `ci` no longer runs the product test suites: they run in the `test (…)` matrix and `perf-check`. So a list that requires only `ci` lets a PR with failing tests merge.

**Check:** open a PR and see the required checks listed. A PR with a failing `secrets` job cannot be merged.

**Go back:** edit or remove the rule. Nothing in the repository depends on it.

### 6.3 While the repository is public (since 2026-12-24)

- Under Actions, General, set **"Require approval for all external contributors"** (security review of p2-main).
- Never add the labels `perf-full` or `bench-measure` to a pull request from a fork without reading it first.
- Keep secrets out of `pull_request` workflows. P2-SEC's guard test in `infra/scripts/release-checks.test.mjs` refuses a workflow started by a pull request that names a secret (Q791).
- **Watch the daily secret scan** in `weekly-scan.yml` (the line `cron: '47 2 * * *'`).
  - Under Actions, `weekly-scan`, there should be a scheduled run every day. None had been seen yet for 2026-12-30.
  - If it does not appear, run it by hand (`gh workflow run weekly-scan.yml`). A run by hand also runs the jobs `audit` and `records` (and `images` when there are released images), not only `secrets`. Check the next day that the schedule fired: `gh run list --workflow weekly-scan.yml --event schedule`.

### 6.4 Private again, before the Azure stage

1. In Settings, General, Danger zone, change the visibility to private.
2. The same day, open a PR that:
   - removes the daily `cron: '47 2 * * *'` line of `weekly-scan.yml`;
   - deletes the `if:` of the job `audit` outright (it only names the daily schedule);
   - in the job `records`, keeps the main-only half of its `if:` (`github.ref == 'refs/heads/main'`) and drops only the schedule clause;
   - changes `infra/scripts/release-checks.test.mjs` with it: `checkDailyGate` and the pin of the workflow's `on:` block;
   - updates the notes that say the repository is public: `docs/05-file-structure.md` (the `weekly-scan.yml` line), `.github/workflows/model-bench.yml` and `docs/proposals/phase2/model-route-bakeoff.md`.
3. **Check:** a CI run on a PR is green, and the next scheduled `weekly-scan` runs weekly only. Actions minutes now count against the plan (`docs/14`). There are no path filters today: adding them is a decision, and a filtered job must then leave the required list (6.2).

**Go back:** set the visibility back to public, and revert the PR.

## 7. The Azure stage items already recorded

### 7.1 The ingress timeout (Q580)

- `EXPORT_MAX_SEND_SECONDS` (API; default 230, range 10 to 540; not set by `infra/`) must stay below the Container Apps ingress timeout.
  - That timeout is believed to be about 240 s. Confirm it on the first deploy.
- Make sure nothing in front of the API retries a `POST`. A retry would run an export twice and write a second audit row.
- Make sure only one layer compresses: the API (`RESPONSE_COMPRESSION`, default `on`) or an edge in front of it (Q20), never both.
- `EXPORT_MAX_SEND_SECONDS` and `RESPONSE_COMPRESSION` are not in `KNOWN_SETTINGS.api` of `infra/scripts/release.mjs`, which refuses any other name. So changing either is a PR to `infra/modules/containerApps.bicep` plus `KNOWN_SETTINGS`.
- `SYNC_COMPRESSION_MAX_BYTES` is a constant in the code, not a setting: changing it is a code PR. Revisit it once the CPU size is known.

**Check:** a CSV export near the limit ends with a `csv_export_cut` log line at about 230 s, before any 504 or 240 s reset from the ingress.

**Go back:** revert the PR (the defaults apply again).

### 7.2 Alert hardening (Q718, optional)

- The `api-warnings` rule of `infra/modules/alerts.bicep` matches the bare text `audit.write_failed`. Make it match the structured field instead.
- The patterns are read by `apps/api/test/client-timings-db.test.ts` and `infra/scripts/alert-signals.test.mjs`, so change both in the same PR.
- What each alert means: `alerts.md` section 3.7.

**Check:** the two tests pass, and a test alert fires only on a real `audit.write_failed` line.

**Go back:** revert the PR.

### 7.3 Hosting items of the Autodesk route, and the webhook (P2-47)

- See 1.8 above.
- The APS webhook also needs a public HTTPS address (Q367, Q702). Until then, a new model version shows after the next periodic check (`bim.source_poll_minutes`).

**Check:** a new version saved in Forma shows in Nexus within the poll interval without the webhook, or within a minute with it.

### 7.4 Managed identity and the database

- There are four user-assigned identities (`infra/modules/identities.bicep`): api, worker, migrate and ops.
- The database sign-in uses Entra tokens of those identities and has no password (Q103). The steps are in `database-entra-auth.md`:
  - sections 3 and 4: the set-up window `NEXUS_PG_OPS_ADMIN=true`, `db-entra-principals.sh create`, the migrate job, and `check`;
  - section 4 step 4: the proofs;
  - section 4.1: closing the window;
  - section 7: the way back.
- Who gets access to the Azure resources (Q107) must be answered before the first deploy of dev.

**Check:** `azure-environment.md` section 7, checks 7.1 to 7.4.

### 7.5 The Entra gate: "assignment required" (security review of p2-main)

**Run `pnpm keys:check entra` first** when the tenant id, the two client ids and the audience are in your `.env` (`runbook.md` section 12b): the API's rules for them, then the tenant's discovery document and key set. No sign-in.

Since ADR 0024, every signed-in user sees every project, so the main gate is who may sign in at all (`docs/08-auth-and-access.md` section 1).

- Set **Assignment required? = Yes** on **both** enterprise apps, `nexus-api` and `nexus-web`, in **every** environment (`entra-app-registration.md` sections 3 and 4).
- Assign only the Nexus groups.
- Since P2-SEC (Q781) the API also refuses a guest account's token with 403 `guest_account_refused`. **For that check to work, add the optional claim `acct` to `nexus-api`'s access token, in every environment:** Entra admin center > App registrations > `nexus-api` (per environment, e.g. `nexus-api-dev`, `entra-app-registration.md` section 1) > Token configuration > Add optional claim > Access > `acct`. Without the claim the check does nothing, and "assignment required" stays the only gate.

**Check:** follow `entra-app-registration.md` section 7. A user outside the groups cannot sign in (section 5 says what they see). After adding `acct`, a member's access token carries `acct` = 0, and sign-in still works.

**Go back:** do not. Setting it back to No opens the app to the whole tenant.

### 7.6 Other items for Ahmed at this stage

One line each; the rows in `docs/open-questions.md` have the details.

- Q106: sizes, cost and geo-backup (decide before S7-05).
- Q293: the GitHub plan, and a second approver for prod.
- Q26 and Q28: where the repository lives, and branch protection.
- Q360: what to buy.
- Q367: phase 2 hosting needs.
- Q406: a CDN or Front Door (recommended: no).
- Q410: HTTP/2 at the ingress, a Container Apps job and Blob storage (see also Q787).
- Q436 and Q437: Autodesk cost and licence.
- Q438: the CSP hosts and the viewer pin.
- Q493: the cost of Model Derivative exports.
- Q662: the export cut metric.
- Q20, Q25, Q105 and Q108: for Innovo IT.

## 8. Open questions from this runbook

These were added to `docs/open-questions.md` on 2026-12-30 (P2-DOCS):

- Q770 and Q771: the docs link check (decided as built).
- Q772: answered by P2-48c (merged at b226005): the switch is `AUTODESK_SHAPE_READER_ENABLED` (Q764).
- Q773 and Q774: the Autodesk secrets in Azure, and a narrower key for the API.
- Q775 (answered by P2-KEYS-CHECK, Q810): `pnpm keys:check autodesk` tests the Autodesk keys alone.
- Q776: what the first run's call count is compared with.
- Q777: the name of the materials system.
- Q778 (answered): P2-24 merged at c6e4d0a; section 5 uses its commands. The real-content mode (`--real`) comes in its own PR.
- Q779: `.env.demo` (answered by P2-24: it takes an allow-list only, no keys), and secret scanning on GitHub (open).
- Q786: the list of required checks.
- Q787: the ingress transport `http`, and HTTP/2.
- Q820 to Q827 (P2-41a-PREP): the spike's credential names, the product application that only reads, the viewer version pins, the basemap host of S10(b), the bucket route's reads, the SVF output, the token life given to the viewer, and where the spike's results go.
