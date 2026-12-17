# Runbook: release Nexus (first deploy, normal release, way back)

- **For:** the person who releases Nexus. You need no knowledge of the code.
- **State (2026-12-17):** the files are written and checked as far as a machine without Azure allows. **No image was ever built, no workflow ever ran and nothing was ever deployed.** Expect small fixes on the first run and record them here.
- **Files:** `.github/workflows/deploy-dev.yml`, `deploy-prod.yml`, `build-web.yml`, `release.yml`; `infra/scripts/release.mjs`; `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `db/Dockerfile`.
- **Related:** `azure-environment.md` (create an environment), `alerts.md` (what an alert means), `runbook.md` section 7.7 (restore a backup).
- **Secrets:** none in this file. Never paste a password, key, token or database URL into a workflow input, a log or a chat.

## 1. How a release works

1. You start `deploy-dev` by hand on `main`. It refuses a commit whose `ci.yml` run did not pass.
2. It builds the three images and scans them. A known high or critical problem that has a fix, or a secret in an image, stops it. It builds the web app with the addresses of dev.
3. One job signs in to Azure (OIDC, no stored credential), pushes the images and runs `infra/scripts/release.mjs`:
   1. checks the deployed settings (`docs/12` section 6). Dev must be on recorded DATOMS answers with at most a tenth of the quota (ADR 0005). An unsafe setting stops the release before anything changes;
   2. prints the images that run now (the way back);
   3. stops the old worker and waits until it is gone (Q93);
   4. runs the migrate job: `migrate`, then `seed`;
   5. starts the new worker and watches it for 45 seconds;
   6. starts the new api. The old one answers until the new one is ready;
   7. tests `/health/live`, a refused `/v1/me` and, in prod, that `/docs` is closed.
4. It deploys the web app and checks its security headers.
5. It keeps `release.json` with the digests for 90 days.
6. You check dev. Then you start `deploy-prod` with the number of that dev run. After the approval it copies **the same digests** to the prod registry and repeats steps 3 and 4. Only the web app is built again, from the same commit, because it holds the addresses of its environment.

One release per environment runs at a time; a second one waits. A running release is never cancelled by another one. **Do not cancel it by hand during the migrate job.**

## 2. What must be set up once in GitHub and Entra [waiting for Innovo IT, Q25, Q26]

1. **Two GitHub environments**, `dev` and `prod`. Limit both to the branch `main`. Give `prod` at least one **required reviewer** and tick "prevent self-review". `deploy-prod` refuses to start without a reviewer. On a private repository, required reviewers need a GitHub plan that has them (Q293).
2. **One Entra app registration per environment** for the pipeline, with a **federated credential** and no client secret: issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange`, subject `repo:<owner>/<repository>:environment:dev` (or `prod`).
3. **Variables of each GitHub environment** (ids and names, not secrets): `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `REGISTRY_NAME` (for example `crnexusdev`).
4. **Variables of the repository** (public values that end up in the browser). Without them the web build fails:

   | Variable | Value |
   |---|---|
   | `DEV_API_ORIGIN`, `PROD_API_ORIGIN` | The https address of the api, without a path. From the deployment outputs, or its own domain |
   | `DEV_ENTRA_TENANT_ID`, `DEV_ENTRA_API_SCOPE`, `DEV_ENTRA_WEB_CLIENT_ID`, and the same with `PROD_` | From S0-04. No code reads them before S0-08 |
   | `SIGN_IN_ORIGIN` | The address of the Microsoft sign-in page, without a path |

5. **Rights of the pipeline identity**, on the resource group of its environment only:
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

**Prod:** not before S7-05. The template has no placeholder there, so the images come first: create the registry, then run `deploy-prod` with `push_only`.

## 4. The way back

Pick the first line that fits.

| Situation | Do this |
|---|---|
| The release stopped before or during `migrate` | Nothing. All pending migrations are one transaction, so a failed one changed nothing, and the old api and worker run. Fix the cause and release again |
| Dev is broken after a release | Revert the commit on `main` and release again |
| Prod is broken; the release had **no** new migration | Start `deploy-prod` with the `dev_run_id` of the last good release. Takes about 10 minutes plus the approval |
| Prod is broken; the release **had** a migration, and the older code can work with the newer database | The same, with **skip_migrations** ticked. A backend developer decides this. Migration notes in `docs/06` and `runbook.md` 7.5 say what an older worker would do wrong |
| Prod is broken and the older code does not fit the database | Fix forward: a new commit through dev. There is no `down` in prod: it drops tables |
| Data is damaged | Stop the worker, then restore (`runbook.md` 7.7) |

The database keeps its newer schema in every case. The digests are in the summary of each run; `release.json` is kept for 90 days.

**Without GitHub** (GitHub is down, or prod is down and waiting is worse): from Azure Cloud Shell, with a clone of the repository and your own rights:
```
node infra/scripts/release.mjs current prod      # what runs now
export API_IMAGE=... WORKER_IMAGE=... MIGRATE_IMAGE=...   # the last good digests
RELEASE_ID=manual-1 SKIP_MIGRATIONS=true node infra/scripts/release.mjs deploy prod
```
This skips the approval, so tell the team, and write it in the team log.

## 5. When a release stops

The last line in the log starts with `STOPPED:` and says which state the system is in.

| Message | State | What to do |
|---|---|---|
| `unsafe settings, nothing was changed` | Old version runs | Correct the parameter file and deploy the template (`azure-environment.md` 4.2). Do not change a setting in the portal: the next template run would undo it |
| `the migration failed` | Old version runs | Read the job's log (below). The message says which migration |
| `the migration did not finish` | Old api runs, **worker stopped** | Look at the job: `az containerapp job execution list -g rg-nexus-<env> -n caj-nexus-<env>-migrate -o table`. Running: wait. Succeeded: start the release again. Failed: start the old worker (below), then fix |
| `the seed failed` | Old api runs on the new schema, **worker stopped** | Fix the seed and release again soon: users see old values |
| `the new worker does not stay up` | Old api runs, new worker restarts | Read its log. Most often a missing setting or a wrong login |
| `timed out waiting for ... to be ready` | The old revision still answers | Read the log of the new revision |
| `... answered 503, expected ...` after the new api | **The new api is live but not healthy** | Way back, section 4 |

```
az containerapp logs show -g rg-nexus-<env> -n ca-nexus-<env>-worker --tail 100
az containerapp revision activate -g rg-nexus-<env> -n ca-nexus-<env>-worker --revision <name>
```
The migrate job's log is in Log Analytics:
```
ContainerAppConsoleLogs | where JobName == "caj-nexus-<env>-migrate" | order by TimeGenerated desc | project TimeGenerated, Log
```

While the worker is stopped, no DATOMS value is read. The live map shows old values with their time. Missed minutes are not read again later (ADR 0010).

## 6. Known limits

- **Nobody can sign in to a deployed web app yet.** The production build has no sign-in until S0-08 is built.
- **The api stops hard.** It does not finish running requests when an old revision stops (Q291).
- `/health/live` does not check the database. When S1-09b adds `/health/ready`, switch it in two places: `HEALTH_PATH` in `infra/scripts/release.mjs`, and a `Readiness` probe in `infra/modules/containerApps.bicep`.
- A release changes images only. A new setting in `infra/` needs a template run first (`azure-environment.md` 4.2), with the current images exported.
- The action that uploads the web app starts a Microsoft container without a fixed version. It is the only part that is not pinned.
- `.dockerignore` keeps only the `.env` of the top folder out of a build. The Dockerfiles therefore stop when they find any `.env` file. Build from a clean clone, as the workflow does.
