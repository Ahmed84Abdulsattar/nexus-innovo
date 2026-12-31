# Runbook: release Nexus (first deploy, normal release, way back)

- **For:** the person who releases Nexus. You need no knowledge of the code.
- **The production stage is open (Ahmed, 2026-12-22); Azure access comes later.** Start with section 7.1, "First deploy checklist for Ahmed".
- **State (2026-12-22):** the files are written and checked as far as a machine without Azure allows; the open findings of the security review that needed only files are closed (section 7.2). **No image was ever built, no deploy workflow ever ran and nothing was ever deployed (`ci.yml` and `e2e.yml` do run on pull requests).** Expect small fixes on the first run and record them here.
- **Files:** `.github/workflows/deploy-dev.yml`, `deploy-prod.yml`, `build-web.yml`, `release.yml`, `weekly-scan.yml`; `infra/scripts/release.mjs` (the release), `infra/scripts/release-checks.mjs` (the checks around it); `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `db/Dockerfile`.
- **Related:** `azure-environment.md` (create an environment), `alerts.md` (what an alert means), `runbook.md` section 7.7 (restore a backup).
- **Secrets:** none in this file. Never paste a password, key, token or database URL into a workflow input, a log or a chat.

## 1. How a release works

1. You start `deploy-dev` by hand on `main`. It refuses a commit that is not on `main`, or whose `ci.yml` run after the push to `main` did not pass (a run cancelled by a newer push counts as not passed: start it again), and a GitHub environment that is not protected as in section 2.
2. It builds the three images and scans them. A known high or critical problem that has a fix, or any secret in an image, stops it. The migrate image is also run once, as the release runs it, against an empty PostgreSQL 16 that lives for that step only (migrate, then seed, with `APP_ENV=dev`); without its `nexus.migrate.done` line nothing is pushed. It builds the web app with the addresses of dev.
3. One job checks that the image files are the scanned ones and that the web app was built for this environment. Only then it signs in to Azure (OIDC, no stored credential), pushes the images and runs `infra/scripts/release.mjs`:
   1. checks the deployed settings (`docs/12` section 6). Dev must be on recorded DATOMS answers with at most a tenth of the quota (ADR 0005). An unsafe setting, or a setting that no template writes, stops the release before anything changes;
   2. prints the images that run now (the way back);
   3. stops the old worker and waits until it is gone (Q93);
   4. runs the migrate job: `migrate`, then `seed`;
   5. starts the new worker and watches it for 45 seconds;
   6. starts the new api. The old one answers until the new one is ready. **The API is deployed before the web app, always** (step 4 comes after this one): a new web build may read a field that only the new API sends. Where the web app can meet an older API for a moment, it reads the new field as optional (`arcgis.buildingShapes` of `GET /v1/config`, P2-48a: missing means no building shapes on the portfolio map);
   7. tests `/health/ready` (it asks the database), a refused `/v1/me` and, in prod, that `/docs` is closed.
4. It deploys the web app and checks its security headers.
5. It keeps `release.json` with the digests for 90 days.
6. You check dev. Then you start `deploy-prod` with the number of that dev run. It refuses a run that is not a successful, hand-started `deploy-dev` run of this repository on a commit of `main`. The summary page shows the approver the commit, the dev run, `skip_migrations` and `confirm_database`: **read it before you approve**. After the approval it copies **the same digests** to the prod registry and repeats steps 3 and 4. Only the web app is built again, from the same commit, because it holds the addresses of its environment.

One release per environment runs at a time; a second one waits. A running release is never cancelled by another one. **Do not cancel it by hand during the migrate job.**

## 2. What must be set up once in GitHub and Entra [waiting for Innovo IT, Q25, Q26]

**Do the steps in this order.** GitHub creates a missing environment by itself, without protection. A federated credential that already trusts it would then be open to every branch.

1. **Protect `main` and the name `main`** (repository rulesets):
   - branch `main`: changes only by pull request with at least one review, the checks `ci`, `bicep`, `secrets`, `audit` and `workflows` must pass, no force push, no deletion, no bypass;
   - tags: nobody may create a tag named `main`.
2. **Three GitHub environments**, `dev`, `prod` and `scan`. All three: "Deployment branches and tags" = "Selected branches and tags" with exactly one rule, the branch `main`. `scan` is only for the weekly image scan (`weekly-scan.yml`): it needs no reviewer, and its identity can only pull images (step 6). `prod` also: at least one **required reviewer**, "Prevent self-review" on, and "Allow administrators to bypass" off. The workflows check all of this and refuse to start otherwise. So a prod release always needs **two people**. On a private repository, required reviewers need a GitHub plan that has them (Q293).
3. **One Entra app registration per environment** for the pipeline (three: dev, prod, scan), with a **federated credential** and no client secret: issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange`, subject `repo:<owner>/<repository>:environment:dev` (or `prod`, or `scan`). Never give one registration two subjects: the scan must not be able to sign in as the dev pipeline.
4. **Variables of each GitHub environment** (ids and names, not secrets):

   | Variable | Value |
   |---|---|
   | `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | The pipeline identity of step 3. `scan` needs only these three and `REGISTRY_NAME` |
   | `REGISTRY_NAME` | The registry of this environment, for example `crnexusdev`. For `scan`: the **dev** registry |
   | `SOURCE_REGISTRY_NAME` | **prod only:** the exact name of the dev registry, the only one prod copies from |
   | `EXPECTED_API_ORIGIN`, `EXPECTED_SIGN_IN_ORIGIN`, `EXPECTED_ENTRA_TENANT_ID`, `EXPECTED_ENTRA_API_SCOPE`, `EXPECTED_ENTRA_WEB_CLIENT_ID` | The same values as in step 5. The release compares the finished web app with them, so a wrong or changed repository variable stops the release |

5. **Variables of the repository** (public values that end up in the browser). Without them the web build fails:

   | Variable | Value |
   |---|---|
   | `DEV_API_ORIGIN`, `PROD_API_ORIGIN` | The https address of the api, without a path. From the deployment outputs, or its own domain |
   | `DEV_ENTRA_TENANT_ID`, `DEV_ENTRA_API_SCOPE`, `DEV_ENTRA_WEB_CLIENT_ID`, and the same with `PROD_` | From `docs/runbooks/entra-app-registration.md` section 6, ids in small letters. Required, although no code reads them before S0-08 |
   | `SIGN_IN_ORIGIN` | `https://login.microsoftonline.com`. Nothing else is accepted |

6. **Rights of the pipeline identity**, on the resource group of its environment only:
   - Container Apps Contributor and Container Apps Jobs Contributor (update the apps, start the job, stop a revision);
   - Managed Identity Operator on the api, worker and migrate identities;
   - AcrPush on the registry;
   - read the deployment token of the Static Web App (`Microsoft.Web/staticSites/listSecrets/action` and `read`), through a small custom role;
   - prod only: AcrPull on the **dev** registry and `Microsoft.ContainerRegistry/registries/importImage/action` on the prod registry.
   - **The identity of `scan` gets none of the rights above.** Its only right is **AcrPull on the dev registry** (scope: the registry, not the resource group). It cannot push, change an app or read a secret.

   These rights are close to the rights of the apps themselves: who can change an app's image can read what the app reads. So a release needs `main`, and prod needs an approval. The exact role list is **reasoned, not tested**.

## 3. First deploy of an environment

1. Finish section 2, and `azure-environment.md` section 2.
2. The migrate image must exist before the database can be prepared, and the registry must exist before an image can be pushed. So:
   1. Run `azure-environment.md` 4.1 step 1 with `NEXUS_MIGRATE_IMAGE` unset (dev starts with the placeholder image). This creates the registry.
   2. Start `deploy-dev` with **push_only** ticked. It builds, scans, pushes and stops. The summary page of the run shows the three image names.
   3. Export the three names and run the template again as in 4.2, **with `NEXUS_DEPLOY_APPS=false`**, so the migrate job gets its image.
3. Go on with `azure-environment.md` 4.1 in this order (the database is signed in to with Entra identities, Q103; no app login and no database password is created):
   1. check the Entra administrators of the database server (step 2);
   2. open the ops container (step 3);
   3. create the database roles, then run the migrate job (step 4; without arguments it migrates, then seeds);
   4. deploy the apps (step 7).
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

"Failed" does **not** mean "nothing changed". The job first does its role steps (`db/src/admin/role-bootstrap.ts`; idempotent), then commits all pending migrations together, then writes the environment marker and the grants, then maps the first admin group when it is asked to (`db/src/admin/migrate.ts`). If it stops between these steps, the tables are new and the job still says `Failed`. An old worker could then write wrong values, so the release leaves it stopped. Do not just switch it on.

1. Look at the job: `az containerapp job execution list -g rg-nexus-<env> -n caj-nexus-<env>-migrate -o table`. If it is still running, wait: never start a second one.
2. Read its log (above). It names the step and the error.
3. Ask the database, read only, from the ops container (`azure-environment.md` 4.1 step 3): `SELECT name FROM public.pgmigrations ORDER BY id DESC LIMIT 3;`
   - **The new migration is not there:** nothing was changed. A backend developer may switch the old worker on again, so users get fresh values while you repair the cause.
   - **The new migration is there:** the database is new. Keep the old worker stopped. Repair the cause and release again; the job skips what is done and finishes the marker and the grants.
4. Never change `pgmigrations` by hand (`runbook.md` 7.5).

Messages of the job that have their own answer:

| The log says | State | What to do |
|---|---|---|
| `admin bootstrap: expected exactly one role with admin.users.manage and all projects, found N. Nothing was changed; map the admin group by hand.` | The migrations of this run **are** in the database (step 3, second case: keep the old worker stopped). No group was mapped, so nobody is an admin yet | The role seed of the migrations is wrong, not the deployment: the job maps the group only when exactly one role may manage users in all projects, and it only asks when a row would be written. Tell the backend owner. Either correct the roles with a new migration and release again, or the backend owner adds the one `access.group_role` row by hand and the read-back of `entra-app-registration.md` section 6 is done on the next run of the job (it logs the mappings every time) |
| A message about `APP_ENV`, the environment marker or `--confirm-database` | Nothing was changed where the database was already marked | `db/README.md` |
| `Could not make this login a member of ...`, `The login named by DATABASE_PASSWORD_ADMIN_LOGIN is not an administrator login of this server` | No migration was started | `database-entra-auth.md` section 9 |

## 6. Known limits

- **Nobody can sign in to a deployed web app yet.** The production build has no sign-in until S0-08 is built.
- A release changes images only. A new setting in `infra/` needs a template run first (`azure-environment.md` 4.2), with the current images exported.
- The web app is uploaded by Microsoft's client container, pinned by digest in `release.yml`. It gets the deployment token and a read-only copy of the web app, nothing else. Microsoft publishes it without version numbers; `renovate.json` follows the digest of `stable` and proposes the new one. How it is started follows the open source of Microsoft's own command line tool; it was never run here.
- The worker image holds the recorded DATOMS answers, also in prod. Accepted in the security review (L6): prod must run the very image that ran in dev, the recordings hold no token, and the worker refuses to use them in prod.
- The way back also uses today's checks and today's health address. `HEALTH_PATH` is `/health/ready` since S1-09b: an image from before that change has no such address and fails the smoke test.
- `.dockerignore` keeps every `.env` file out of a build, and the Dockerfiles still stop when they find one. A new file that an image needs must not match a line of `.dockerignore`: read its comments first.
- **Update pull requests of Renovate are reviewed by a person, always.** Nothing merges by itself. Two kinds need a closer look, because the 7-day waiting time does not protect them:
  - a **security fix** is proposed at once, without the 7 days. Read what changed in the package before you merge. If pnpm refuses it as too young, name the package under `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` in the same pull request, and remove the entry afterwards;
  - a **digest-only** update (Microsoft's upload client, the Node and distroless base images, an action) has no version number and no release notes. Check the new digest at its publisher before you merge, then release to dev first.
- **When the job `secrets` fails** (in `ci.yml`, or in `weekly-scan.yml` for a branch): the log names the file, the line, the rule and the commit, never the value. A real secret: replace it at its owner first (`runbook.md` 7.6); removing the line does not help, the history keeps it. A made-up test value: an allow-list for that rule, file and exact value in `.gitleaks.toml`, with its copy in `release-checks.test.mjs`. No allow-list opens a whole file (P2-SEC): each names its files AND its exact made-up values, and the two lockfiles are allowed only on a line that is `resolution: {integrity: sha512-…}` and nothing else (`regexTarget = "line"`). A finding in a `pnpm-lock.yaml` comes from the steps "Lockfile secret scan …" of `ci.yml` or of `weekly-scan.yml` (every branch and tag, Q788) (P2-SEC-b, `.gitleaks-lockfiles.toml`, with its copy `GITLEAKS_LOCKFILE_CONFIG`): a token in a registry or tarball address in the lockfile is a real secret (replace it at its owner, then fix `.npmrc` or the dependency); a lockfile of a third name, or a checksum line pnpm writes in a new form, needs its entry in that file and in `.gitleaks.toml`, with both copies.
- **A workflow that a pull request starts names no secret** (P2-SEC, `release-checks.test.mjs`): no `secrets.X`, `secrets['X']`, `toJSON(secrets)` and no `secrets:` handed to a called workflow, in it or in a workflow of this repository that it calls. Not even `secrets.GITHUB_TOKEN` (none uses it): a job that needs the token uses `github.token` and its `permissions`. A secret belongs in a workflow that runs by hand, on a schedule or on `main` only.
- **The canary of the job `secrets`** (P2-SEC, Q792; P2-SEC-b, Q790; the last step in `ci.yml`): the same gitleaks image and flags run three times on folders of `$RUNNER_TEMP` holding made-up secrets, built at run time and never written in the repository, at the paths the narrowed allow-lists name. The job fails unless:
  - `.gitleaks.toml` on the first folder ends with 1 and names the database password planted in `apps/api/test/config.test.ts`, the second Bearer token planted in `apps/api/test/qa-di-03-create.test.ts` and the random key planted in `apps/api/test/qa-di-02-data-issue-db.test.ts`, so an allow-list that opens its whole file again, or a scan that ends with an error, turns the job red. It must NOT name the planted `pnpm-lock.yaml`: gitleaks' own default config (taken in by `useDefault = true`) skips every lockfile;
  - `.gitleaks-lockfiles.toml` on the same folder ends with 1 and names nothing outside `pnpm-lock.yaml`. In that lockfile each of five blocks has a package line and a valid integrity line, which must not be named, and five planted lines: a token in a tarball address, an npm token, an AWS access key id, an AWS signature and an `_authToken` setting. Each kind must be named on all five of its lines, by line number;
  - `.gitleaks-lockfiles.toml` on a second folder, whose `pnpm-lock.yaml` holds only integrity lines, ends with 0 and names nothing: the integrity allow-list works in gitleaks itself. Each planted checksum is written without `/`, so without the allow-list it would be a finding.

  **If the canary fails on `.gitleaks.toml` naming the lockfile**, a gitleaks update started reading lockfiles in the main scans: check both lockfile allow-lists against the real lockfiles before moving the image. If it fails on the lockfile scan, read which of `.gitleaks-lockfiles.toml` changed (its rule paths or its allow-list). If it fails on a missing finding, read which allow-list of `.gitleaks.toml` changed. The step is pinned in `secretJobs` (`canaryScript`) with named checks (`checkCanary`).
- **The secret scan is pinned as data** (P1-GITLEAKS-PIN, `infra/scripts/release-checks.test.mjs`). The test parses `.gitleaks.toml` (with `smol-toml`) and compares the whole result with one object in the test, `GITLEAKS_CONFIG`: the title, `[extend]`, every allow-list, every rule and every setting of a rule (regex, `secretGroup`, `entropy`, `keywords`, its own lists). It parses `ci.yml` and `weekly-scan.yml` (with `yaml`) and compares each job `secrets` with its copy (`secretJobs`): runner, timeout, permissions, every step, every `with`, the `run` text and `shell: bash`. It also pins the top level of both files (no workflow-level `env` or `defaults`, the triggers, the permissions, the `concurrency`), a gitleaks image of at least v8.30.1 (Renovate may move it up, never down), the gates of the other jobs of `weekly-scan.yml`, one checkout commit with `persist-credentials: false` in every workflow, and `--text` in both `--log-opts` (so a `.gitattributes` line such as `*.ts -diff` cannot hide a file's history as "binary"). Next to that it reads the text of `.gitleaks.toml` line by line, in case gitleaks reads TOML differently from `smol-toml`: no `\u`, `\U` or `\x` codes, no `#` on a setting line or inside a list, only known headers and plain settings. All three files must also be free of CR, NEL, U+2028, U+2029 and other control characters (a tab is allowed): `yaml` reads them inside a comment as part of the comment, but GitHub's reader ends the line there, so a key such as `if: false` could hide behind one. The repository is LF (`.gitattributes` `eol=lf`), so a CRLF file is refused as well. And it refuses a `.gitleaksignore` anywhere and any `.gitattributes` except the root one as it is now (no `-diff`, `binary` or `diff=`). Any change to the scan therefore fails this test until the copy says the same.
- **To change the scan on purpose** (a new allow-list, a rule, a flag, the timeout): change `.gitleaks.toml` or the workflow, and change `GITLEAKS_CONFIG` or `secretJobs` in `release-checks.test.mjs` in the same way, in one pull request. The reviewer then reads both, and the test's error message shows the difference. A new rule or allow-list also needs a case in the mutation lists of the test if it adds a new kind of setting. Renovate's updates of the checkout commit and of the gitleaks image need no change to the test: it reads both from the files, and they must be the same everywhere.
- **The job `secrets` is not a required check yet**, because `main` has no branch protection (Ahmed's to-do). A skipped job shows as green. This is why the test refuses `if:`, `continue-on-error` and any timeout but 10 minutes on the job and its steps. When Ahmed adds branch protection to `main`, **both `secrets` and `bicep` must be required checks**: `secrets` runs the scan, and `bicep` runs `node --test infra/scripts/*.test.mjs`, which holds this pin. With only `secrets` required, a pull request that weakens the scan in a way the test refuses would still merge on a red `bicep`.
- **When `weekly-scan` or the `audit` job fails:** a problem became known in a package or in a released image. Read the log: it names the package and the fixed version. Take the Renovate pull request for it, or add an override in `pnpm-workspace.yaml`, then release. A failed step "Audit the lockfile of the model bench" is about the bench's own lockfile only: fix it there (`tools/model-bench`); nothing is released. A secret found in an image is an incident: `runbook.md` 7.6.
- **The web app may reach only the ArcGIS hosts named in `staticwebapp.config.json`** (section 7.4 has the table). A new map layer on another host shows nothing until its host is added there.

## 7. Before the first deploy

The security review of 2026-12-17 accepted the files for `main`. On 2026-12-22 everything that could be done in files was done (7.2). What is left needs Azure, GitHub or a person. This list must be empty before a real release. The numbers are those of the review.

### 7.1 First deploy checklist for Ahmed

In plain words: what must exist, and who gives it. Nothing here can be done by an agent.

- [ ] **Azure subscription and access.** A subscription for Nexus in the region UAE North, and a person with the Owner role on it for the first set-up (`azure-environment.md` section 2). Tell us who that person is.
- [ ] **Sizes and cost (Q106).** Say yes to the sizes of dev and prod in Q106, or change them. They decide the monthly bill; the database of prod is the largest part.
- [ ] **GitHub plan and a second approver (Q293).** The repository must be in a GitHub organisation whose plan has "required reviewers" for a private repository. Name a second person who approves a prod release: the person who starts a release cannot approve it.
- [ ] **GitHub settings, once** (section 2): protect `main`, create the environments `dev`, `prod` and `scan`, and make the checks `ci`, `bicep`, `secrets`, `audit` and `workflows` required for a pull request.
- [ ] **Renovate.** Install the Renovate GitHub app on the repository (free). It then opens update pull requests every Monday (`renovate.json`).
- [ ] **Entra app registrations by Innovo IT** (Q25, Q26): the Nexus web app and API (`entra-app-registration.md`), and three pipeline identities: dev, prod and the pull-only `scan` (section 2 step 3). The web app needs two redirect addresses: the site itself and `/auth-redirect.html`, written exactly so.
- [ ] **ArcGIS key** (Q4, Q23): one key per environment from Innovo's ArcGIS account, with basemaps, elevation and 3D only (`arcgis-key.md`).
- [ ] **DATOMS production key.** The contract key, for prod only. Dev never gets a key (ADR 0005). It goes straight into Key Vault (`azure-environment.md` 4.1), never into a mail or a chat.
- [ ] **Alerts (Q294).** Decided for now: no alerts. When they are wanted, give a shared mailbox, not personal addresses (L10 below).
- [ ] **Later, CCTV:** the cameras are on site networks. Before any CCTV work, Innovo IT must say how Azure can reach them (VPN, a relay on site, or the vendor's cloud). Nothing is built for it and nothing here waits for it.

### 7.2 Done in the files on 2026-12-22

Each one has a test in `infra/scripts/*.test.mjs` unless it says otherwise. "Done in the files" is not "proven": 7.4 lists what a real run must show.

- [x] **L4, `.dockerignore`** (Q295, Ahmed: block them all): `.env` files in every folder, keys, `.npmrc`, `.claude`, `.husky`, `infra`, `tests` and the web sources stay out of a build. No test: no image was built.
- [x] **L5, secret scan:** gitleaks with `.gitleaks.toml` in two places, and a step "Scan for secrets" in `deploy-dev` (Trivy, `.github/trivy-secret.yaml`). All without a severity filter, all with a rule for the DATOMS token. The CI job `secrets` reads the whole history of the commit under test and then the files of its tree (on a pull request: the branch, main and the merge). The job `secrets` of `weekly-scan.yml` reads every branch and tag, every day while the repository is public (weekly again once it is private), so a branch without a pull request is read too. The log names file, line and rule of a finding, never the value. A `gitleaks:allow` comment in a file allows nothing (`--ignore-gitleaks-allow`). Allow-lists by value name their rule, their exact files and the exact made-up value; `release-checks.test.mjs` holds a copy of each, so a new or wider one fails there until a reviewer has seen both; since P1-GITLEAKS-PIN the same test parses `.gitleaks.toml` and the two workflows and compares them whole with its copies (section 6, "The secret scan is pinned as data"), so a change to a scan fails until the copy in the test says the same. The history scans run with `--text`. The login of the throw-away CI database is allowed as one whole line of `ci.yml` only (`^\s+NAME: address\s*$`), so a second address on that line is still a finding.
- [x] **L7, CSP:** `*.arcgis.com` is replaced by seven named hosts. `www` and `cdn` are left out on purpose (7.4).
- [x] **L8, sign-in:** `/auth-redirect.html` is an empty page with its own `frame-ancestors 'self'`. The general rule is still `'none'`.
- [x] **L11, packages:** `renovate.json`, a CI job `audit` (`pnpm audit --audit-level high`), and `weekly-scan.yml` (every Monday: the audit, the audit of the model bench's own lockfile (`tools/model-bench`, P2-60; high or critical fails, the moderate minimatch advisories are accepted as at the root), and a scan of the released images by digest).
- [x] **L3, the rest:** the settings check refuses an app or job with more than one container, or with an init container, and every CORS origin that is not the web app of the same environment. Since the second review also: a CORS policy on the ingress, a secret that is not a Key Vault reference, Dapr, and any volume.
- [x] **Second review (2026-12-22), in the files:** the weekly scan signs in through its own environment `scan` with a pull-only identity; pnpm takes no version younger than 7 days (`minimumReleaseAge`); the secret scan allow-list names exact files and one exact line of `ci.yml`; a release checks that `auth-redirect.html` is there, holds no script and answers with its own headers.
- [x] **Q103, database sign-in with Entra identities: built, pending a real run** (7.4, "Database sign-in"). `database-entra-auth.md` is its runbook.
- [x] **Q291, the api finishes running requests when it stops:** on SIGTERM it stops listening, answers what runs, then closes the database connections. The api gets 75 seconds to stop (`terminationGracePeriodSeconds` in `containerApps.bicep`). A CSV export may run for 230 s (`EXPORT_MAX_SEND_SECONDS`), so on SIGTERM each running export is cut within 55 s (`EXPORT_SHUTDOWN_CUT_MS`, logged as `csv_export_cut ... reason=shutdown`); `infra/scripts/alert-signals.test.mjs` keeps that at least 10 s below the 75 s. Test: `apps/api/test/graceful-shutdown.test.ts`.
- [x] **S1-09b, `/health/ready`:** it asks the database. The smoke test of a release uses it (`HEALTH_PATH` in `release.mjs`), and the api has a `Readiness` probe on it (`containerApps.bicep`).
- [x] **Q292, signals:** request times once a minute (`nexus.api.requests`), a worker heartbeat once a minute (`nexus.worker.heartbeat`), telemetry of the api to Application Insights, and a working `LOG_LEVEL`. `KEY_VAULT_URI` is removed, and the worker no longer gets `APPLICATIONINSIGHTS_CONNECTION_STRING`.
- [x] **Q294, alerts:** off in dev and prod behind one switch (`alertsEnabled`), and no file holds a receiver. Test: `alert-signals.test.mjs`.
- [x] **Q340, Q341, sign-in:** the migrate job adds the first admin group mapping from `bootstrapAdminGroupId`, and never changes an existing one. The api and the settings check refuse a tenant id, an API id and a web id that are not three different ids.
- [x] **actionlint:** a CI job `workflows` runs it, with shellcheck, on every pull request. Its first run (pull request 27, 2026-12-28) found two unquoted variables, in `ci.yml` and `e2e.yml`; both are fixed. `release-checks.test.mjs` also checks that every checkout of every workflow sets `persist-credentials: false`.

### 7.3 Open: needs a decision by a person

- [ ] **L10, alert receivers:** their addresses stay readable in the deployment history of the resource group. Use a shared mailbox, not personal addresses. Applies on the day the alerts are switched on (Q294: off for now).
- [ ] **Info, emergency path** ("Without GitHub", section 4): whoever has the Azure rights can release without an approval and without the checks of the workflows. Decide who has these rights, and whether an alert on changes outside the pipeline is wanted.
- [ ] **Info, deployment token of the Static Web App:** it does not expire, and whoever can read it can replace the whole web app. The pipeline reads it for each release and stores it nowhere. Decide who may read it. Renew it after any suspicion: `az staticwebapp secrets reset-api-key`.
- [ ] **Weekly scan: the environment `scan` and its identity exist** (section 2 steps 2, 3, 4 and 6), and somebody has looked at the role list of that identity: AcrPull on the dev registry, nothing else. Until then `weekly-scan` fails after the first release, on purpose.
- [ ] **Sign-in: the Entra registrations exist and `entra-app-registration.md` section 7 passed on dev.**
- [ ] **Sign-in: the first admin mapping is in the database (Q340),** and a second person read it back (`azure-environment.md` 4.1 step 4.4, `entra-app-registration.md` section 6).
- [ ] **Sign-in (Q341): before the first prod release, compare by hand that `PROD_ENTRA_WEB_CLIENT_ID` differs from `DEV_ENTRA_WEB_CLIENT_ID` and the prod `entraApiClientId` differs from the dev one.** No check does this: each environment sees only its own ids.
- [ ] **Sign-in: `aud` narrowed to the form the real token has (Q29).**
- [x] **Q290** answered: `deploy-dev` is started by hand until three releases to dev by hand went well, one after the other. Then the trigger on a merge to `main` is added, in its own pull request.
- [x] **Q291** answered and built (7.2). Its proof in a real container is in 7.4.
- [x] **Q292** answered: all of them are built before the pilot (7.2). What a real run must show is in 7.4.
- [ ] **Q293** (Ahmed) GitHub plan, and the second person who approves prod.
- [x] **Q294** (Ahmed) answered: no alerts yet. Who receives them and their cost are decided on the day they are switched on (`alerts.md` section 2).

### 7.4 Open: needs a real run on GitHub and Azure

**New on 2026-12-22, never run**

- [ ] **L4:** the three images build with the new `.dockerignore`. If a build misses a file, the line to change is named in the comments of `.dockerignore`. After a build that a Dockerfile stopped because of an `.env`, run `docker builder prune`.
- [ ] **L5, repository:** the job `secrets` passes on `main`. It passed on the branch (pull request 27, 2026-12-28) with gitleaks itself: its first run found 13 values, all made up or public (a test JWT, two public Azure role ids, a placeholder key, and four test values on phase 2 branches; a fifth came with a later branch), and each has an allow-list by value. Still open: the first run on `main`, and the first run of the job `secrets` of `weekly-scan.yml` (every branch), which starts only once that file is on `main`; it was tried here with the same gitleaks version on every branch of the repository, with no finding. For a finding that is a made-up test value, add an allow-list for that rule, file and exact value to `.gitleaks.toml` and its copy to `release-checks.test.mjs`. For a real secret, replace the secret first (`runbook.md` 7.6).
- [ ] **L5, images:** the step "Scan for secrets" passes on the three images. Without the severity filter Trivy may report a test key inside a package of `node_modules`; then add an `allow-rules` entry for that one path to `.github/trivy-secret.yaml`.
- [ ] **actionlint:** the job `workflows` passes on `main`. It passed on the branch (pull request 27, 2026-12-28); the deploy workflows were read by it but have never run.
- [ ] **`pnpm audit`:** the job `audit` passes on `main`. It passed on the branch (pull request 27, 2026-12-28). A finding without a fix needs an override in `pnpm-workspace.yaml` or a decision.
- [ ] **Accepted advisories (`auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`):** one today, `GHSA-qxc2-j82w-r537` (`@faker-js/faker` 5.5.3, dev only, under the mock API `@stoplight/prism-cli` through `postman-collection`; phase 2). Accepted by the orchestrator on 2026-12-29 as the security decision for this repository. The job `audit` also runs `infra/scripts/audit-accepted.mjs` on the audit without the ignore list and on `pnpm-lock.yaml` itself: it fails when the advisory is reached by any other path, when the lockfile holds another `@faker-js/faker` below 10.5.0 or another package that depends on 5.5.3, when the entry is stale, or when an entry has no accepted path in that script. The lockfile part also runs with the ops tests (`audit-accepted.test.mjs`). **Look again by 2027-03-31** whether a fix can be taken; the job warns after that date.
- [ ] **Renovate:** its first run accepts `renovate.json` (it opens an issue when the file has a fault) and finds the tool images in the `docker run` lines.
- [ ] **`weekly-scan`:** after the first release, start it by hand once: it finds the records, pulls from the dev registry and scans. It uses the GitHub environment `scan`, so each run shows as a deployment of `scan` in GitHub; nothing is deployed. Prove that AcrPull alone is enough for `az acr login`; if Azure asks for more, add Reader on the registry only.
- [ ] **L3:** `az staticwebapp show` answers with `defaultHostname` and `customDomains` as the check expects, and the `length(...)` queries work on a real app. The fields `corsPolicy`, `dapr.enabled`, `volumes` and `secrets[].keyVaultUrl` come back as the check expects for the apps the template creates (no CORS policy, no Dapr, no volume, every secret with a Key Vault address).
- [ ] **Every pinned action commit and image digest is the one its publisher shows**, before the first run: the `uses:` lines of the workflows, the `FROM` lines of the three Dockerfiles, and the Trivy, gitleaks, actionlint and upload-client images in the `docker run` lines. The actions of `ci.yml` and `e2e.yml` and the gitleaks and actionlint images have run since (pull request 27, 2026-12-28), so they exist; nobody has compared them with their publisher yet. The actions of the deploy workflows, the Dockerfile images and the Trivy and upload-client images have never been used: a wrong one fails at its first use, a forged one would not.
- [x] **`postgres:16-bookworm` has a digest** in `ci.yml`, `e2e.yml` and `deploy-dev.yml` (the same one in all three), and `release-checks.test.mjs` fails on a PostgreSQL container without one. The containers hold test data only. Still open, as for every digest: nobody has compared it with Docker Hub (the item above); Renovate keeps it up to date (`docker:pinDigests`).
- [ ] **`az bicep install --version v0.49.2` in `ci.yml`** downloads the Bicep program at each run, by version and without a checksum. The job has no Azure sign-in and no secret. Decide whether that is enough, or add a checksum of the download.
- [ ] **`minimumReleaseAge`:** `pnpm install --frozen-lockfile` passes in CI and in the image builds with the 7-day rule. On 2026-12-23 it does **not** pass yet, on a laptop or in CI: of the 1152 entries of the lockfile, 11 are younger than 7 days. They came with `@azure/identity` and `@azure/monitor-opentelemetry`: `@azure/msal-browser` 5.32.0, `@azure/msal-common` 16.18.1 and `@azure/msal-node` 7.2.5 (published 2026-12-18), and eight `@opentelemetry` packages 2.12.2 (published 2026-12-16). The rule accepts all of them from 2026-12-25 09:00 UTC. The rule was not changed.
- [ ] **L7, the ArcGIS hosts.** With a real key, open the portfolio map and a project map in 2D, Satellite and 3D, with the browser console open. A line "Refused to connect to ..." or "Refused to load the image ..." names a missing host: add it to `staticwebapp.config.json` and to the test. Then compare the network list with this table and remove what was never called.

  | Host (`.arcgis.com`) | Used for | State |
  |---|---|---|
  | `js` | the SDK's own files (until they are self-hosted, `docs/09` section 1) | seen in runs without a key |
  | `static` | label fonts, attribution | seen in runs without a key |
  | `basemapstyles-api` | the basemap styles and their sessions | named in the SDK code; **confirm** |
  | `ibasemaps-api` | Satellite tiles | named in the SDK code; **confirm** |
  | `elevation3d` | 3D ground | named in the SDK code; **confirm** |
  | `basemaps3d` | 3D buildings (`settings.ts`) | in our code; **confirm with the key's 3D right** |
  | `basemaps-api` | 2D vector tiles of older style addresses | **may be unused: confirm or remove** |
  | `cdn` | style files and icons of Esri's basemap items | **not allowed. Add back only if the real-key run needs it** |
  | `www` | the ArcGIS portal (`sharing/rest`) | **not allowed. Add back only if the real-key run needs it** |

  `cdn.arcgis.com` and `www.arcgis.com` also serve the items of every other ArcGIS customer, so they stay out unless the map does not work without them. If one must come back, add it to `connect-src` only (and `cdn` to `img-src` only if an image is refused), and change the test with it.

- [ ] **L8:** a silent renewal works in a browser: the hidden frame ends on `/auth-redirect.html` and the console shows no frame error. The header check at the end of a release (`release.yml`) passes on the real host for `/` and for `/auth-redirect.html`. If the MSAL version that S0-08 installs needs a script on that page, add only that script, and give the route `script-src 'self'`.

**Database sign-in with Entra identities (Q103), built and never run**

- [ ] Both parameter files have `databaseAuth='entra'`; the api, the worker and the migrate job have `DATABASE_AUTH=entra`; there is no `PGPASSWORD` and no `database-url-*` secret.
- [ ] `db-entra-principals.sh <env> check` printed `ready: ... granted by id-nexus-<env>-migrate` after the first migrate run and before the window was closed.
- [ ] `az postgres flexible-server ad-admin list` shows only the migrate identity (and the break-glass group, if Q107 names one): window closed.
- [ ] The start-up logs of the api, the worker and the migrate job say `sign-in: Microsoft Entra token`; `pg_stat_activity` shows the identity names and no `nexusadmin`.
- [ ] Prod: `release.mjs check` passes without `ALLOW_DATABASE_PASSWORD_MODE`.
- [ ] In prod, password logins are off: `postgresLocalLogins=false`, `passwordAuth` is `Disabled`, and the old grant on the administrator password is removed (`database-entra-auth.md` section 6).
- [ ] The points of `database-entra-auth.md` section 10 are confirmed on dev.
- [ ] The settings check of a release (`release.mjs`) accepts the apps with these settings: its lists of known settings and of Key Vault secrets must match what the Entra templates write.

**Closed in the files on 2026-12-17, to be proven**

- [ ] **H1, M1:** set up section 2, then try a tag named `main`, a branch run and a run of a fork: each must be refused.
- [ ] **M2:** the upload container with its digest and a read-only folder really uploads the web app.
- [ ] **M3:** the checksums arrive in the release job, and `docker save` writes the expected names with the Docker version of the runner.
- [ ] **M4:** stop a migrate job on dev: the old worker stays stopped and the `WORKER:` line is right.
- [ ] **M5, L1:** a wrong `EXPECTED_API_ORIGIN` stops the release before the Azure sign-in.
- [ ] **L2:** a way back in prod without `skip_migrations` is refused.
- [ ] **L3:** the settings check accepts the apps as the template creates them. The known names are in `release.mjs`. They changed on 2026-12-22: `KEY_VAULT_URI` is gone; only the api may have `APPLICATIONINSIGHTS_CONNECTION_STRING`; new are `DATABASE_AUTH` (api, worker, job), and on the job `AZURE_CLIENT_ID`, `DATABASE_API_LOGIN`, `DATABASE_WORKER_LOGIN`, `DATABASE_PASSWORD_ADMIN_LOGIN` and `NEXUS_BOOTSTRAP_ADMIN_GROUP_ID`.
- [ ] **L9:** the columns `ContainerAppName` and `JobName` are filled in the real log, or "Sync stopped" fires all the time and the other log alerts never do.

**Never tested by anyone**

- [ ] The three image builds, the scan, and the start of each image.
- [ ] SIGTERM in a real container: the api answers its running requests and ends within its 75 seconds, the worker gives its leader lock back and ends within its 60 seconds. Tests prove both in a plain process only.
- [ ] The readiness probe: a new api revision gets traffic only after `/health/ready` answers 200, and a revision without a database never gets any.
- [ ] Request records of the api arrive in Application Insights, sent with the managed identity. The SDK was only run against a stand-in.
- [ ] The reduced seed list of the migrate image, with `APP_ENV=dev` on a server with TLS.
- [ ] Every workflow, the OIDC sign-in, and the rights of section 2 step 6.
- [ ] Every Azure CLI call of `release.mjs`: tests use a stand-in for the CLI.
- [ ] The template on Azure, and `prod.bicepparam` (it cannot be built before S7-05).
- [ ] The alert queries on real log lines, also those that read `nexus.api.requests` and `nexus.worker.heartbeat`, and one alert that really arrives (alerts are off until then, Q294).
- [ ] The web headers on a real host, with a real ArcGIS key and with Microsoft sign-in.
- [ ] The way back, the emergency path and the restore test.
