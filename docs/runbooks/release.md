# Runbook: release Nexus (first deploy, normal release, way back)

- **For:** the person who releases Nexus. You need no knowledge of the code.
- **DevOps work is paused (Ahmed, 2026-12-17) until the last stage of the project.** Start again with section 7, "Before the first deploy".
- **State (2026-12-17):** the files are written and checked as far as a machine without Azure allows. **No image was ever built, no workflow ever ran and nothing was ever deployed.** Expect small fixes on the first run and record them here.
- **Files:** `.github/workflows/deploy-dev.yml`, `deploy-prod.yml`, `build-web.yml`, `release.yml`; `infra/scripts/release.mjs` (the release), `infra/scripts/release-checks.mjs` (the checks around it); `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `db/Dockerfile`.
- **Related:** `azure-environment.md` (create an environment), `alerts.md` (what an alert means), `runbook.md` section 7.7 (restore a backup).
- **Secrets:** none in this file. Never paste a password, key, token or database URL into a workflow input, a log or a chat.

## 1. How a release works

1. You start `deploy-dev` by hand on `main`. It refuses a commit that is not on `main`, or whose `ci.yml` run after the push to `main` did not pass (a run cancelled by a newer push counts as not passed: start it again), and a GitHub environment that is not protected as in section 2.
2. It builds the three images and scans them. A known high or critical problem that has a fix, or a secret in an image, stops it. The migrate image is also run once, as the release runs it, against an empty PostgreSQL 16 that lives for that step only (migrate, then seed, with `APP_ENV=dev`); without its `nexus.migrate.done` line nothing is pushed. It builds the web app with the addresses of dev.
3. One job checks that the image files are the scanned ones and that the web app was built for this environment. Only then it signs in to Azure (OIDC, no stored credential), pushes the images and runs `infra/scripts/release.mjs`:
   1. checks the deployed settings (`docs/12` section 6). Dev must be on recorded DATOMS answers with at most a tenth of the quota (ADR 0005). An unsafe setting, or a setting that no template writes, stops the release before anything changes;
   2. prints the images that run now (the way back);
   3. stops the old worker and waits until it is gone (Q93);
   4. runs the migrate job: `migrate`, then `seed`;
   5. starts the new worker and watches it for 45 seconds;
   6. starts the new api. The old one answers until the new one is ready. **The API is deployed before the web app, always** (step 4 comes after this one): a new web build may read a field that only the new API sends. Where the web app can meet an older API for a moment, it reads the new field as optional (`arcgis.buildingShapes` of `GET /v1/config`, P2-48a: missing means no building shapes on the portfolio map);
   7. tests `/health/live`, a refused `/v1/me` and, in prod, that `/docs` is closed.
4. It deploys the web app and checks its security headers.
5. It keeps `release.json` with the digests for 90 days.
6. You check dev. Then you start `deploy-prod` with the number of that dev run. It refuses a run that is not a successful, hand-started `deploy-dev` run of this repository on a commit of `main`. The summary page shows the approver the commit, the dev run, `skip_migrations` and `confirm_database`: **read it before you approve**. After the approval it copies **the same digests** to the prod registry and repeats steps 3 and 4. Only the web app is built again, from the same commit, because it holds the addresses of its environment.

One release per environment runs at a time; a second one waits. A running release is never cancelled by another one. **Do not cancel it by hand during the migrate job.**

## 2. What must be set up once in GitHub and Entra [waiting for Innovo IT, Q25, Q26]

**Do the steps in this order.** GitHub creates a missing environment by itself, without protection. A federated credential that already trusts it would then be open to every branch.

1. **Protect `main` and the name `main`** (repository rulesets):
   - branch `main`: changes only by pull request with at least one review, the `ci` and `bicep` checks must pass, no force push, no deletion, no bypass;
   - tags: nobody may create a tag named `main`.
2. **Two GitHub environments**, `dev` and `prod`. Both: "Deployment branches and tags" = "Selected branches and tags" with exactly one rule, the branch `main`. `prod` also: at least one **required reviewer**, "Prevent self-review" on, and "Allow administrators to bypass" off. The workflows check all of this and refuse to start otherwise. So a prod release always needs **two people**. On a private repository, required reviewers need a GitHub plan that has them (Q293).
3. **One Entra app registration per environment** for the pipeline, with a **federated credential** and no client secret: issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange`, subject `repo:<owner>/<repository>:environment:dev` (or `prod`).
4. **Variables of each GitHub environment** (ids and names, not secrets):

   | Variable | Value |
   |---|---|
   | `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | The pipeline identity of step 3 |
   | `REGISTRY_NAME` | The registry of this environment, for example `crnexusdev` |
   | `SOURCE_REGISTRY_NAME` | **prod only:** the exact name of the dev registry, the only one prod copies from |
   | `EXPECTED_API_ORIGIN`, `EXPECTED_SIGN_IN_ORIGIN`, `EXPECTED_ENTRA_TENANT_ID`, `EXPECTED_ENTRA_API_SCOPE`, `EXPECTED_ENTRA_WEB_CLIENT_ID` | The same values as in step 5. The release compares the finished web app with them, so a wrong or changed repository variable stops the release |

5. **Variables of the repository** (public values that end up in the browser). Without them the web build fails:

   | Variable | Value |
   |---|---|
   | `DEV_API_ORIGIN`, `PROD_API_ORIGIN` | The https address of the api, without a path. From the deployment outputs, or its own domain |
   | `DEV_ENTRA_TENANT_ID`, `DEV_ENTRA_API_SCOPE`, `DEV_ENTRA_WEB_CLIENT_ID`, and the same with `PROD_` | From S0-04, ids in small letters. Required, although no code reads them before S0-08 |
   | `SIGN_IN_ORIGIN` | `https://login.microsoftonline.com`. Nothing else is accepted |

6. **Rights of the pipeline identity**, on the resource group of its environment only:
   - Container Apps Contributor and Container Apps Jobs Contributor (update the apps, start the job, stop a revision);
   - Managed Identity Operator on the api, worker and migrate identities;
   - AcrPush on the registry;
   - read the deployment token of the Static Web App (`Microsoft.Web/staticSites/listSecrets/action` and `read`), through a small custom role;
   - prod only: AcrPull on the **dev** registry and `Microsoft.ContainerRegistry/registries/importImage/action` on the prod registry.

   These rights are close to the rights of the apps themselves: who can change an app's image can read what the app reads. So a release needs `main`, and prod needs an approval. The exact role list is **reasoned, not tested**.

## 3. First deploy of an environment

1. Finish section 2, and `azure-environment.md` section 2.
2. The migrate image must exist before the database can be prepared, and the registry must exist before an image can be pushed. So:
   1. Run `azure-environment.md` 4.1 step 1 with `NEXUS_MIGRATE_IMAGE` unset (dev starts with the placeholder image). This creates the registry.
   2. Start `deploy-dev` with **push_only** ticked. It builds, scans, pushes and stops. The summary page of the run shows the three image names.
   3. Export the three names and run the template again as in 4.2, **with `NEXUS_DEPLOY_APPS=false`**, so the migrate job gets its image.
3. Go on with `azure-environment.md` 4.1 from step 2: run the migrate job (without arguments it migrates, then seeds), create the logins, deploy the apps.
4. Start `deploy-dev` again, normally. From now on section 4 is all you need.
5. Do the checks of `azure-environment.md` section 7 and of `runbook.md` section 8.

**`--confirm-database`** is only for an existing database that holds tables and has no environment marker yet (`docs/12` section 6). A new database does not need it. Check the host and the database name first. Then type the database name in `confirm_database` for that one run.

**Prod:** not before S7-05. The template has no placeholder there, so the images come first: create the registry, then run `deploy-prod` with `push_only`. After that the migrate job must run one of these images before a normal release works: the release asks the job which commit migrated the database last.

## 4. The way back

Pick the first line that fits. **An older release always runs with `skip_migrations`**, also when it had no new migration: an older migrate image does not know the newer migrations. The release stops if you forget it, and also if you tick it for a newer commit.

| Situation | Do this |
|---|---|
| The release stopped before the migrate job started | Nothing. The old api runs, and the old worker was switched on again (read the `WORKER:` line). Fix the cause and release again |
| The migrate job did not end with `Succeeded` | The old worker is stopped on purpose. Section 5.1 |
| Dev is broken after a release | Revert the commit on `main` and release again |
| Prod is broken; the release had **no** new migration | Start `deploy-prod` with the `dev_run_id` of the last good release, and tick **skip_migrations**. Takes about 10 minutes plus the approval |
| Prod is broken; the release **had** a migration, and the older code can work with the newer database | The same. A backend developer decides this. Migration notes in `docs/06` and `runbook.md` 7.5 say what an older worker would do wrong |
| Prod is broken and the older code does not fit the database | Fix forward: a new commit through dev. There is no `down` in prod: it drops tables |
| Data is damaged | Stop the worker, then restore (`runbook.md` 7.7) |

The database keeps its newer schema in every case. The digests are in the summary of each run; `release.json` is kept for 90 days.

**Without GitHub** (GitHub is down, or prod is down and waiting is worse): from Azure Cloud Shell, with a clone of the repository and your own rights:
```
node infra/scripts/release.mjs current prod      # what runs now
export REGISTRY_NAME=<the prod registry> WEB_API_ORIGIN=<https address of the prod api>
export API_IMAGE=... WORKER_IMAGE=... MIGRATE_IMAGE=...   # the last good digests
RELEASE_ID=manual-1 SKIP_MIGRATIONS=true node infra/scripts/release.mjs deploy prod
```
This skips the approval, the check of the dev run and the check for older commits. Only the settings check remains. Two people look at the command together; write it in the team log.

## 5. When a release stops

The log ends with `STOPPED:`, the reason, and a line `WORKER:` that says whether a worker is switched on, stopped or unknown. **Believe the `WORKER:` line, not this table, if they differ.**

| Message | State | What to do |
|---|---|---|
| `unsafe settings, nothing was changed` | Old version runs | Correct the parameter file and deploy the template (`azure-environment.md` 4.2). Do not change a setting in the portal: the next template run would undo it |
| `the old worker did not stop`, `the migrate job did not get its image` | Old version runs. No migration was started | If `WORKER:` does not say "switched on", start it by hand (below). Then release again |
| `the migrate job ended as: ...` | Old api runs, **worker stopped**, the database **may already be changed** | Section 5.1 |
| `the seed ended as: ...` | Old api runs on the new schema, **worker stopped** | Fix the seed and release again soon: users see old values |
| `OLDER than the database`, `NEWER than the database` | Old version runs, nothing was changed | Tick or untick `skip_migrations` (section 4) |
| `the web app was built with another ...` | Old version runs, nothing was changed | The repository variable and the environment variable differ (section 2, steps 4 and 5). Find out who changed which one, then correct it |
| `the image file is not the one that was scanned` | Old version runs, nothing was changed | Start the release again. If it happens twice, treat it as an attack and tell Ahmed |
| `the new worker does not stay up` | Old api runs, new worker restarts | Read its log. Most often a missing setting or a wrong login |
| `timed out waiting for ... to be ready` | The old revision still answers | Read the log of the new revision |
| `... answered 503, expected ...` after the new api | **The new api is live but not healthy** | Way back, section 4 |

```
az containerapp logs show -g rg-nexus-<env> -n ca-nexus-<env>-worker --tail 100
az containerapp revision activate -g rg-nexus-<env> -n ca-nexus-<env>-worker --revision <name>
```
Start an old worker by hand only if no migration was started, or after section 5.1. The migrate job's log is in Log Analytics:
```
ContainerAppConsoleLogs | where JobName == "caj-nexus-<env>-migrate" | order by TimeGenerated desc | project TimeGenerated, Log
```

While the worker is stopped, no DATOMS value is read. The live map shows old values with their time. Missed minutes are not read again later (ADR 0010).

### 5.1 The migrate job did not succeed

"Failed" does **not** mean "nothing changed". The job first commits all pending migrations together, then writes the environment marker and the grants (`db/src/admin/migrate.ts`). If it stops between these steps, the tables are new and the job still says `Failed`. An old worker could then write wrong values, so the release leaves it stopped. Do not just switch it on.

1. Look at the job: `az containerapp job execution list -g rg-nexus-<env> -n caj-nexus-<env>-migrate -o table`. If it is still running, wait: never start a second one.
2. Read its log (above). It names the step and the error.
3. Ask the database, read only, from the ops container (`azure-environment.md` 4.1 step 3): `SELECT name FROM public.pgmigrations ORDER BY id DESC LIMIT 3;`
   - **The new migration is not there:** nothing was changed. A backend developer may switch the old worker on again, so users get fresh values while you repair the cause.
   - **The new migration is there:** the database is new. Keep the old worker stopped. Repair the cause and release again; the job skips what is done and finishes the marker and the grants.
4. Never change `pgmigrations` by hand (`runbook.md` 7.5).

## 6. Known limits

- **Nobody can sign in to a deployed web app yet.** The production build has no sign-in until S0-08 is built.
- **The api stops hard.** It does not finish running requests when an old revision stops (Q291).
- `/health/live` does not check the database. When S1-09b adds `/health/ready`, switch it in two places: `HEALTH_PATH` in `infra/scripts/release.mjs`, and a `Readiness` probe in `infra/modules/containerApps.bicep`.
- A release changes images only. A new setting in `infra/` needs a template run first (`azure-environment.md` 4.2), with the current images exported.
- The web app is uploaded by Microsoft's client container, pinned by digest in `release.yml`. It gets the deployment token and a read-only copy of the web app, nothing else. Microsoft publishes it without version numbers, so nobody is told about updates: look up the digest of `stable` again every few months. How it is started follows the open source of Microsoft's own command line tool; it was never run here.
- The worker image holds the recorded DATOMS answers, also in prod. Accepted in the security review (L6): prod must run the very image that ran in dev, the recordings hold no token, and the worker refuses to use them in prod.
- The way back also uses today's checks and today's health address. When `HEALTH_PATH` changes, an image from before that change fails the smoke test.
- `.dockerignore` keeps only the `.env` of the top folder out of a build. The Dockerfiles therefore stop when they find any `.env` file. Build from a clean clone, as the workflow does.

## 7. Before the first deploy

The security review of 2026-12-17 accepted the files for `main`. This list must be empty before a real release. The numbers are those of the review.

**Findings that are still open**

- [ ] **L4, `.dockerignore`** (Q295): it keeps out only the top-level `.env`. Add `**/.env`, `**/.env.*` (not `.env.example`), `**/*.pem`, `**/*.pfx`, `**/.npmrc` and `.claude`. After a build that a Dockerfile stopped because of an `.env`, run `docker builder prune`.
- [ ] **L5, secret scan:** Trivy filters secrets by severity too and has no rule for a DATOMS token. Scan for secrets in a step of its own, without the severity filter and with a rule for that token.
- [ ] **L7, CSP:** `*.arcgis.com` also covers services of other ArcGIS customers. List only the hosts seen in a run of the 2D, Satellite and 3D maps.
- [ ] **L8, sign-in (S0-08):** `frame-ancestors 'none'` blocks a silent MSAL renewal that returns to our own page. Give one empty redirect page its own `frame-ancestors 'self'`; do not loosen the general rule.
- [ ] **L10, alert receivers:** their addresses stay readable in the deployment history of the resource group. Use a shared mailbox, not personal addresses.
- [ ] **L11, packages:** docs/08 section 6 names Renovate and `pnpm audit` in CI, and neither exists. Trivy does not see the packages inside the web bundle. Add both, and a scheduled scan of released images.
- [ ] **L3, the rest:** the settings check reads only the first container of an app or job, and it accepts a dev web address in the CORS list of prod. Refuse a second container and any origin that is not the one of the environment.
- [ ] **Info, emergency path** ("Without GitHub", section 4): whoever has the Azure rights can release without an approval and without the checks of the workflows. Decide who has these rights, and whether an alert on changes outside the pipeline is wanted.
- [ ] **Info, deployment token of the Static Web App:** it does not expire, and whoever can read it can replace the whole web app. The pipeline reads it for each release and stores it nowhere. Decide who may read it. Renew it after any suspicion: `az staticwebapp secrets reset-api-key`.

**Closed in the files, to be proven on GitHub and Azure**

- [ ] **H1, M1:** set up section 2, then try a tag named `main`, a branch run and a run of a fork: each must be refused.
- [ ] **M2:** the upload container with its digest and a read-only folder really uploads the web app.
- [ ] **M3:** the checksums arrive in the release job, and `docker save` writes the expected names with the Docker version of the runner.
- [ ] **M4:** stop a migrate job on dev: the old worker stays stopped and the `WORKER:` line is right.
- [ ] **M5, L1:** a wrong `EXPECTED_API_ORIGIN` stops the release before the Azure sign-in.
- [ ] **L2:** a way back in prod without `skip_migrations` is refused.
- [ ] **L3:** the settings check accepts the apps as the template creates them. The known names are in `release.mjs`; compared with the review on 2026-12-17 (what is missing is listed above).
- [ ] **L9:** the columns `ContainerAppName` and `JobName` are filled in the real log, or "Sync stopped" fires all the time and the other log alerts never do.

**Never tested by anyone**

- [ ] The three image builds, the scan, and the start of each image. SIGTERM: the worker gives its leader lock back.
- [ ] The reduced seed list of the migrate image, with `APP_ENV=dev` on a server with TLS.
- [ ] Every workflow, the OIDC sign-in, and the rights of section 2 step 6.
- [ ] Every Azure CLI call of `release.mjs`: tests use a stand-in for the CLI.
- [ ] `actionlint` on the workflows (it is not installed here; only YAML, shell syntax, inputs, outputs and permissions were checked).
- [ ] The template on Azure, and `prod.bicepparam` (it cannot be built before S7-05).
- [ ] The alert queries on real log lines, and one alert that really arrives.
- [ ] The web headers on a real host, with a real ArcGIS key and with Microsoft sign-in.
- [ ] The way back, the emergency path and the restore test.

**Questions to answer** (`docs/open-questions.md`)

- [ ] **Q290** when dev deploys by itself on a merge.
- [ ] **Q291** the api cuts running requests when it stops.
- [ ] **Q292** which missing signals are built before the pilot.
- [ ] **Q293** (Ahmed) GitHub plan, and the second person who approves prod.
- [ ] **Q294** (Ahmed) who gets the alerts, and their small monthly cost.
- [ ] **Q295** (Ahmed) `.dockerignore`: `.env` files in subfolders are not kept out of a build. The Dockerfiles stop when they find one, but the file was already copied into a local build layer by then. Build only from a clean clone until this is decided.
