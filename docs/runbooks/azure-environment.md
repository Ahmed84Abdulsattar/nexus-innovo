# Runbook: the Azure environment (dev, and prod from S7-05)

- **For:** the person who builds or changes a Nexus environment in Azure (backend or DevOps). Backlog S0-02 (dev), S7-02 (network checks) and S7-05 (prod).
- **Templates:** `infra/main.bicep`, `infra/modules/*.bicep`, `infra/env/dev.bicepparam`, `infra/env/prod.bicepparam`. One set of templates; only the parameter file changes (ADR 0008: dev and prod only, no test environment).
- **Dev only for now** (security review M2): `main.bicep` accepts only `environmentName = 'dev'`, and CI builds only `dev.bicepparam`. S7-05 adds `prod` back to both, after S7-02 has passed its checks on dev.
- **State (2026-12-14):** written before anyone had Azure access (Q25), on a machine without a Bicep compiler. The `bicep` job in `.github/workflows/ci.yml` compiles and lints the template and the dev parameter file (Bicep v0.49.2); run it, or `az bicep build --file infra/main.bicep`, before the first deploy. The templates **have never been deployed**: expect small fixes on the first run, and record them here.
- **Rules that win over this file:** `CLAUDE.md` and `docs/` (`03` section 6, `04`, `08` section 6, `12` section 6).
- **Secrets:** this file holds none. Never paste a password, key, token, connection string or database URL into a chat, a PR, a log, a parameter file or this file. Never open `.env` with an agent. Never run these commands with `--debug` (it prints request bodies, including secure parameters).

Related: `docs/runbooks/database-entra-auth.md` (how the apps sign in to PostgreSQL without passwords, Q103), `docs/runbooks/runbook.md` (operations: section 7.5 migrations, 7.6 secret rotation, 7.7 restore, 8 deploy), `docs/runbooks/arcgis-key.md` (the ArcGIS key).

---

## 1. What the templates build

Everything is in one resource group per environment, in **UAE North**, except the Static Web App (not offered in UAE North; it holds static files only, Q108).

| Resource | Name (dev) | Module | Purpose |
|---|---|---|---|
| Virtual network | `vnet-nexus-dev` (`10.60.0.0/16`) with `snet-aca`, `snet-pe`, `snet-ops` | `network.bicep` | Private network (Q104). `snet-ops` is empty except while the ops container of section 4.1 runs |
| Network security groups | `nsg-nexus-dev-aca`, `-pe`, `-ops` | `network.bicep` | `snet-aca`: Azure defaults plus HTTPS in to the api. `snet-pe`: in only from `snet-aca` and `snet-ops` on 5432 and 443. `snet-ops`: nothing in; out only to `snet-pe` (5432, 443) and to the internet on 443 |
| NAT gateway | `ng-nexus-dev` with public IP `pip-nexus-dev-nat` | `network.bicep` | All outbound traffic of `snet-aca` and `snet-ops` (DATOMS, Entra, registry) leaves from **one fixed IP** (output `egressIp`), e.g. for a DATOMS allowlist. No subnet uses Azure's default outbound access |
| Private DNS zones | `privatelink.postgres.database.azure.com`, `privatelink.vaultcore.azure.net` | `network.bicep` | The normal host names resolve to the private endpoints inside the VNet |
| Private endpoints | `pe-psql-nexus-dev`, `pe-kv-nexus-dev` | `privateEndpoint.bicep` | The only way to PostgreSQL and Key Vault |
| Log Analytics workspace | `log-nexus-dev` | `appInsights.bicep` | All logs and diagnostic settings |
| Application Insights | `appi-nexus-dev` | `appInsights.bicep` | App telemetry (workspace-based). Local auth off: Entra tokens only |
| Managed identities | `id-nexus-dev-api`, `id-nexus-dev-worker`, `id-nexus-dev-migrate`, `id-nexus-dev-ops` | `identities.bicep` | One per process; no passwords for Azure access, **and none for PostgreSQL**: each process signs in to the database as its identity (`database-entra-auth.md`). `ops` is used only by the ops container of section 4.1, so no personal Azure sign-in enters it. It is an administrator of the database only during the set-up window (`postgresOpsAdmin`) |
| Key Vault | `kv-nexus-dev` | `keyVault.bicep` | Every secret (section 5). RBAC mode, soft delete, **no public endpoint** |
| Container Registry | `crnexusdev` | `acr.bicep` | Images; no admin user, pulls by managed identity. Public endpoint (Entra only) |
| PostgreSQL Flexible Server 16 | `psql-nexus-dev`, database `nexus` | `postgres.bicep` | **No public endpoint, no firewall rule.** `PG_TRGM` allowed, TLS 1.2+, connection throttling, Entra auth on. Its Entra administrators: the `migrate` identity, plus the `ops` identity only while the set-up window is open (after it is closed, `ad-admin list` shows `migrate` and, if one is set, the break-glass group), no TimescaleDB |
| Web PubSub | `wps-nexus-dev`, hub `nexus` | `webPubSub.bicep` | Live push. **Unused for now:** push is deferred in phase 1 (ADR 0017); kept so the push work needs no infra change. Access keys off |
| Storage account | `stnexusdev` | `storage.bicep` | Hook for later (files, phase 2). No containers, no shared keys, **no public endpoint** |
| Static Web App | `stapp-nexus-dev` | `staticWebApp.bicep` | `apps/web` (deployed by S0-07) |
| Container Apps environment | `cae-nexus-dev` | `containerAppsEnvironment.bicep` | VNet-integrated (`snet-aca`), external ingress for the api only |
| Container App `api` | `ca-nexus-dev-api` | `containerApps.bicep` | External HTTPS ingress, port 3000, 1 to N replicas |
| Container App `worker` | `ca-nexus-dev-worker` | `containerApps.bicep` | No ingress, exactly 1 replica |
| Container Apps job `migrate` | `caj-nexus-dev-migrate` | `migrateJob.bicep` | Manual job: migrations and seeds before each rollout, from inside the VNet (`db/Dockerfile`) |
| Alert rules and action group | `alert-nexus-dev-*`, `ag-nexus-dev` | `alerts.bicep` | Only with `alertsEnabled`: off in dev and prod until the pilot (Q294). `alerts.md` section 2 |

Every resource that supports it sends its logs and metrics to the Log Analytics workspace through a diagnostic setting. Web PubSub sends only `ConnectivityLogs` and `MessagingLogs`, because request URIs can carry client access tokens.

**Not built, on purpose:** Front Door and WAF (Q20), the archive job and Blob containers (Q15), a test environment, a Microsoft Graph secret (ADR 0008), a DATOMS token in dev (ADR 0005, Q7, Q77).

**Global names.** Key Vault, the registry, the storage account, the Postgres server and Web PubSub need names that are unique in all of Azure. If one is taken, set `uniqueSuffix` (up to 6 lower-case letters or digits) in the parameter file; it is added to those five names (Q105).

## 2. What must exist first

1. **An Azure subscription and an empty resource group in UAE North**, `rg-nexus-dev` (Q25 a). Ask Innovo IT which Azure Policies apply (allowed SKUs, required tags; Q25 c). Required tags go into `extraTags`. Ask whether `10.60.0.0/16` (dev) and `10.61.0.0/16` (prod) clash with any Innovo network that may be peered later (Q104).
2. **The deployer's rights on that resource group** (Q25 b, Q107 d): Contributor plus **Role Based Access Control Administrator with a condition** ("Allow user to only assign selected roles to selected principals"): only Key Vault Secrets User `4633458b-17de-408a-b874-0445c86b69e6`, AcrPull `7f951dda-4ed3-4680-a7ca-43fe172d538d`, Web PubSub Service Owner `12cf5a90-567b-43ae-8102-96cf46c7d9b4` and Monitoring Metrics Publisher `3913510d-42f4-4e42-8a64-420c390055eb`, and only to service principals.
   - **Nexus Secret Writer (item 8) and Key Vault Secrets Officer are not in that list** (security review N5): a deployer who may assign them can give themselves the secrets. The template assigns Nexus Secret Writer, at secret scope, to the `ops` identity **only on placeholder runs** (`infra/scripts/deploy-with-placeholders.sh`: the first run, and when a hand-made secret is added). An **Owner** of the resource group runs those, or activates the RBAC Administrator role through PIM with a condition pinned to the principal id of `id-nexus-<env>-ops` (output `opsIdentityPrincipalId`). Routine deploys do not send that grant again (it stays) and need no Owner.
   - **Contributor on the resource group effectively means every secret an app can read**: a Contributor can change an app's command or image, or start a container with an app's or the ops identity, and read what that identity reads. Give Contributor only to the people who would be trusted with the secrets anyway (Q107), through PIM where Innovo has it.
3. **Resource providers registered** in the subscription (once, needs subscription rights): `Microsoft.App`, `Microsoft.ContainerInstance`, `Microsoft.DBforPostgreSQL`, `Microsoft.KeyVault`, `Microsoft.ContainerRegistry`, `Microsoft.Network`, `Microsoft.SignalRService`, `Microsoft.Web`, `Microsoft.OperationalInsights`, `Microsoft.Insights`, `Microsoft.ManagedIdentity`, `Microsoft.Storage`.
   ```
   az provider register --namespace Microsoft.App
   ```
   (repeat for each; `az provider show -n <namespace> --query registrationState` must say `Registered`).
4. **Azure CLI** 2.60 or newer, signed in to the right tenant and subscription. **Azure Cloud Shell (bash) is the simplest place** to run everything in this runbook: nothing is installed on a laptop and no secret touches a laptop disk.
5. **The Entra app registrations from S0-04** (`nexus-api`, `nexus-web`; Q16, Q24). Put their public ids in the parameter file (`entraApiClientId`, `entraApiAudience`, `entraWebClientId`). You can deploy before S0-04: everything is created, but the API refuses to start until the ids are set. The parameter `bootstrapAdminGroupId` takes the object id of the Entra group of the Nexus administrators, in small letters (Q340; `entra-app-registration.md` section 6). It is an id, not a secret. The migrate job gets it as `NEXUS_BOOTSTRAP_ADMIN_GROUP_ID` and maps the group to the role `admin` when the database has no admin group mapping yet; it never changes an existing mapping. Empty (the default): the job adds nothing, and nobody is an admin of a new database.
6. **Who operates the environment (Q107, answer before the first deploy):** who holds Contributor (and so runs the ops container of section 4.1), who may be Owner for the placeholder runs, who is in the **break-glass group** (section 6), and, optionally, an **Entra administrator group of the database** for break-glass (`postgresEntraAdmin`; the `migrate` and `ops` identities are administrators without it). No person or group gets a standing Key Vault grant: the hand-made secrets are written by the `ops` identity from the ops container.
7. **The migrate image** (`db/Dockerfile`, pushed by `deploy-dev` with `push_only`; order: `release.md` section 3). A new database can only be migrated from inside the VNet, which is what the migrate job does. Until the image is pushed, the first deploy stops after section 4.1 step 1.
8. **The custom role "Nexus Secret Writer"** (security re-check P3), once per tenant, before the first environment. An Owner of the subscription runs:
   ```
   az deployment sub create --location uaenorth --template-file infra/roles.bicep
   ```
   It may set a secret, change its attributes (expiry, disable a version) and list its versions; it can **not read a value and not delete** (Key Vault Secrets Officer could do both). The `ops` identity gets it on the hand-made secrets only. Its id is derived from the tenant id, so `main.bicep` finds it without a parameter. It is assignable only in the Nexus resource groups (`assignableResourceGroupIds`, default `rg-nexus-dev`), so create the resource group (item 1) first.

## 3. Variables used by every command

Set these once per shell. They hold names only, never a secret:
```
ENV=dev
RG=rg-nexus-$ENV
KV=kv-nexus-$ENV
PG=psql-nexus-$ENV
PARAMS=infra/env/$ENV.bicepparam
```

The parameter files hold sizes and public settings. Three kinds of input come from **environment variables of the shell that runs the deploy**, so they are never written to a file:

| Variable | When | What |
|---|---|---|
| `NEXUS_PG_ADMIN_PASSWORD` | **only** the first run, and for the way back of `database-entra-auth.md` section 7 | A new random administrator password. The template sets it on the server and stores it in Key Vault (`postgres-admin-password`). Nothing uses it in normal work: every process signs in with Entra. **Not for prod:** its server is created without a password administrator (`postgresLocalLogins = false`). Unset (the normal case), the password is left as it is. **`unset` it straight after the deploy.** |
| `NEXUS_PG_OPS_ADMIN` | **only** the deploy that opens the set-up window (4.1 step 1; `database-entra-auth.md` sections 3 and 4.1) | `true` makes the `ops` identity an Entra administrator of the database (`postgresOpsAdmin`). Unset (the normal case) the template does not. **`unset` it straight after the deploy**, and close the window the same day |
| `NEXUS_VAULT_PLACEHOLDERS` | **never set by hand** | Set only inside `infra/scripts/deploy-with-placeholders.sh` (first run; adding a hand-made secret later). Comma-separated names of hand-made secrets to **create** with a random placeholder, so the `ops` identity can be given write access to exactly them (a role cannot be scoped to a missing secret). Azure Resource Manager would **overwrite** a listed secret that exists, so the script first checks that every name is not found and aborts otherwise; `main.bicep` ignores the list on any run that deploys the apps. |
| `NEXUS_DEPLOY_APPS` | set by the placeholder script | `false` builds the platform and the migrate job without the api and worker (section 4.1, step 1). Default `true`. |
| `NEXUS_ALERT_EMAILS` | every run, once alerts are on | Alert receivers as `name=address` pairs with commas between them (`alerts.md` section 2). Unset = the receivers are removed |
| `NEXUS_API_IMAGE`, `NEXUS_WORKER_IMAGE`, `NEXUS_MIGRATE_IMAGE` | after S0-03 | Full image names, e.g. `crnexusdev.azurecr.io/nexus-api@sha256:<digest>`; `node infra/scripts/release.mjs current <env>` prints the running ones. Empty = the pinned public placeholder image (dev only; prod fails without real images). **Always pass the currently deployed images** when you redeploy the infra, or the apps go back to the placeholder. |

Settings the templates fix (`docs/12` section 6): `APP_ENV` = `dev`; `AUTH_MODE` unset; `DATABASE_AUTH=entra` with database URLs that hold no password; `TRUST_PROXY=1`; `CORS_ALLOWED_ORIGINS` = the Static Web App origin (plus `extraCorsOrigins`); `DATOMS_MAX_SHARE_CEILING` explicit, and never above `0.1` in dev (the template clamps it); `DATOMS_LIVE=false` in dev.

## 4. Deploy

All commands are bash (Cloud Shell). Nothing here prints a secret; keep it that way (no `echo`, no `set -x`, no `--debug`).

**Check first, every time** (shows what would change, changes nothing):
```
az deployment group what-if --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
```

### 4.1 The very first run of a new environment

1. **Platform and migrate job, with the set-up window open.** Deploy without the apps through the placeholder script. Only where the parameter file says `postgresLocalLogins = true` (dev), generate the administrator password straight into the shell first (never shown, never saved); **leave that line out for prod**, whose server has no password administrator:
   ```
   export NEXUS_PG_ADMIN_PASSWORD="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-40)Aa9-"   # not for prod
   export NEXUS_PG_OPS_ADMIN=true
   export NEXUS_MIGRATE_IMAGE=<the S0-03 migrate image>
   infra/scripts/deploy-with-placeholders.sh "$ENV" arcgis-api-key
   unset NEXUS_PG_ADMIN_PASSWORD NEXUS_PG_OPS_ADMIN
   ```
   The script checks through the control plane that the secret does not exist (it aborts otherwise), then deploys with `NEXUS_DEPLOY_APPS=false` and shows a what-if to confirm. With a `uniqueSuffix`, set `RG` and `KV` to the real names first.
   This creates every resource in section 1 except the api and worker, makes the `migrate` identity and, for the set-up window, the `ops` identity Entra administrators of the PostgreSQL server, writes `postgres-admin-password` into Key Vault where a password was given (kept only for the way back), creates the hand-made secret with a random placeholder (not a credential; replaced in step 5) and gives the `ops` identity write access to exactly it. There is **no database secret**: the apps sign in to PostgreSQL with Entra tokens (`database-entra-auth.md`).
   **This run assigns Nexus Secret Writer, so an Owner runs it** (section 2, items 2 and 8). Read the outputs (`az deployment group show -g $RG -n <name> --query properties.outputs`): they are names and URLs only.
2. **Check the Entra administrators of the database.** The migration comes in step 4, after the database roles exist:
   ```
   az postgres flexible-server ad-admin list -g "$RG" -s "$PG" -o table
   az deployment group show -g "$RG" -n <name> --query "properties.outputs.{api: apiIdentityPrincipalId.value, worker: workerIdentityPrincipalId.value}"
   ```
   The first must list `id-nexus-$ENV-migrate` and `id-nexus-$ENV-ops` (`ServicePrincipal`). The second gives the two principal ids that step 4, sub-step 1 needs (ids, not secrets).
3. **Open the ops container** (a temporary jump host in `snet-ops`; PostgreSQL and Key Vault have no public endpoint, so this is the only place a person can reach them). It runs as the **`ops` managed identity**: it is an Entra administrator of the database during the set-up window only, may write the hand-made secrets and (only while password logins are on) read `postgres-admin-password`, nothing else, and **no personal Azure sign-in ever enters it** (security review N1). From Cloud Shell:
   ```
   OPS_ID=$(az identity show -g $RG -n id-nexus-$ENV-ops --query id -o tsv)
   az container create -g $RG -n aci-nexus-$ENV-ops \
     --image mcr.microsoft.com/azure-cli@sha256:32a819682322c5479caff119b47bf5d74ee2c745f779220b719046560c37903a \
     --vnet vnet-nexus-$ENV --subnet snet-ops --os-type Linux --cpu 1 --memory 1.5 \
     --assign-identity $OPS_ID --restart-policy Never --command-line "sleep 7200" \
     --secrets db-entra-principals.sh="$(cat infra/scripts/db-entra-principals.sh)" --secrets-mount-path /mnt/ops
   az identity show -g $RG -n id-nexus-$ENV-ops --query clientId -o tsv    # note it for the next block
   az container exec -g $RG -n aci-nexus-$ENV-ops --exec-command /bin/bash
   ```
   **Hard rule: delete the container in the same Cloud Shell session** (step 6), even if a step fails. It stops by itself after two hours (`sleep 7200`: step 4 leaves it, waits for the migrate job and comes back), but a stopped container group still exists until it is deleted; check 7.1 looks for a leftover one. **If it has stopped before the work is done** (`az container exec` is refused), delete it (step 6) and create a new one with the commands of this step: nothing is kept in it, so only the `az login`, the `tdnf install` and the variables below are repeated.
   The `--secrets` volume only carries the script of step 4 (not a secret; read-only at `/mnt/ops`). The way back of `database-entra-auth.md` section 7 mounts `app-logins.sh` the same way. If the CLI refuses the file content there, leave both options out and, in the container, run `cat > /tmp/db-entra-principals.sh`, paste the file from the Cloud Shell editor, press Ctrl-D, and use `/tmp/db-entra-principals.sh` below.
   Inside the container (no other volume; everything is gone when it is deleted):
   ```
   az login --identity --client-id <ops clientId> --allow-no-subscriptions
   tdnf install -y postgresql          # psql; check `psql --version` says 16 (package name: verify on first use)
   ENV=dev; KV=kv-nexus-$ENV; PGFQDN=psql-nexus-$ENV.postgres.database.azure.com
   # For ad-hoc psql only (the script of step 4 gets its own token). A token of the ops identity, not a
   # password: it lasts about an hour and is never shown.
   # Always `psql -X "$ADMIN" ...` (no ~/.psqlrc), after clearing what could send psql somewhere else.
   unset PGOPTIONS PGSERVICE PGSERVICEFILE PGHOSTADDR
   export PGPASSWORD="$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)"
   ADMIN="host=$PGFQDN dbname=nexus user=id-nexus-$ENV-ops sslmode=verify-full sslrootcert=system"
   ```
   If Container Instances in a VNet is not offered in UAE North, `--assign-identity` is refused for a VNet container, or `az container exec` does not work, stop and record it here; the fallback is a small VM in `snet-ops` with the same `ops` identity, reached through Azure Bastion (more cost, more setup). **Never enable public network access on Key Vault or PostgreSQL to work around this.**
4. **Create the logins of the identities, migrate, read back, check** (Q103 (a); the full description, the checks and what to do when it fails are in `database-entra-auth.md` sections 3 to 5). Five sub-steps, in this order:
   1. **Create the two logins.** In the ops container:
      ```
      API_OBJECT_ID=<apiIdentityPrincipalId> WORKER_OBJECT_ID=<workerIdentityPrincipalId> \
        bash /mnt/ops/db-entra-principals.sh "$ENV" create
      ```
      Both ids are required (step 2): a role is bound to an identity by its object id, never by its name. It creates a login role for the api identity and one for the worker identity, **and nothing else: no other role and no grant**. No password is made: each process signs in with a token of its own managed identity. It must end with `logins ready: ...`. It is safe to run again. With a `uniqueSuffix`, set `PGFQDN` first.
   2. **Leave the container shell** with `exit`. The container keeps running (step 3: two hours from its start).
   3. **Migrate the empty database with the migrate job**, from Cloud Shell (it runs inside the VNet; without arguments its image runs the migrations, then the seeds of this environment):
      ```
      az containerapp job start -g $RG -n caj-nexus-$ENV-migrate
      az containerapp job execution list -g $RG -n caj-nexus-$ENV-migrate -o table
      ```
      Wait for `Succeeded`. As its own identity the job creates the three Nexus roles and makes the api login a member of `nexus_api` only and the worker login a member of `nexus_worker` only. The database is new and empty, so no `--confirm-database` is needed (`db/README.md`). If the job says "the database logins of the managed identities are not set up yet", sub-step 1 has not run on this server.
   4. **Read back the first admin group** (only where `bootstrapAdminGroupId` is set; then mandatory, and a second person does the comparison: `entra-app-registration.md` section 6 step 3). The job itself reads the mappings back after it has committed, and logs them. In Log Analytics (`log-nexus-$ENV`, Logs; a new line can take a few minutes to arrive):
      ```
      ContainerAppConsoleLogs | where JobName == "caj-nexus-<env>-migrate" | where Log contains "admin bootstrap:" | order by TimeGenerated asc | project TimeGenerated, Log
      ```
      The newest run must say `admin bootstrap: read-back: 1 admin group mapping in this database.` and then `admin bootstrap: read-back: group <id> is mapped to "admin"`. The second person compares that `<id>`, letter by letter, with the object id of `Nexus-Admins` in the message Innovo IT sent, not with the parameter file. No such lines, another count (the line then reads `read-back: 0 admin group mappings in this database (exactly 1 is expected after a first set-up).`, or 2 and more), or another id: stop, nobody signs in. Exactly one is expected on dev as well: the dev seed adds its demo admin group only to a database marked `local` (`db/seeds/dev-roles.sql`). The lines hold a group id and a role code, no person. **Nobody reads the table by hand for this, and the `ops` identity gets no right on the Nexus schemas for it:** it can create logins and nothing more.
   5. **Back into the container, and check.** `az container exec -g $RG -n aci-nexus-$ENV-ops --exec-command /bin/bash` (a new shell: set `ENV`, `KV` and `PGFQDN` again as in step 3; the script gets its own token). Run the command of sub-step 1 with `check` instead of `create`; it must end with `ready: ...`. **Where the server has a password administrator** (dev with `postgresLocalLogins = true`), put `PASSWORD_ADMIN_ROLE=nexusadmin` in front of it: the job has made that login a member of the Nexus roles WITH ADMIN OPTION for the way back, and `check` refuses every member it is not told about. Never set it on prod. Then do the **real Flexible Server check** of `docs/12` section 6.
5. **Other hand-made secrets** (section 5; dev has none until Q23 gives an ArcGIS key, so `arcgis-api-key` keeps its placeholder and `arcgisKeyConfigured` stays `false`). Type or paste the value into a silent prompt, never into a file or a command line:
   ```
   read -rs VALUE && [ -n "$VALUE" ] && printf '%s' "$VALUE" | az keyvault secret set --vault-name $KV -n arcgis-api-key --file /dev/stdin --query name -o tsv; unset VALUE
   ```
   The `ops` identity can write only the secrets created in step 1; any other name is refused.
6. **Close the ops container, in the same Cloud Shell session:** `unset PGPASSWORD`, `exit`, then from Cloud Shell
   ```
   az container delete -g $RG -n aci-nexus-$ENV-ops --yes
   az container list -g $RG -o table      # must be empty
   ```
7. **Full run** (password unset, apps on):
   ```
   unset NEXUS_DEPLOY_APPS
   export NEXUS_API_IMAGE=... NEXUS_WORKER_IMAGE=... NEXUS_MIGRATE_IMAGE=...
   az deployment group create --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
   ```
   It grants each identity its own secrets and creates the api and worker, which sign in to the database with Entra (`DATABASE_AUTH=entra`).
8. **Checks** (section 7), then the proofs of `database-entra-auth.md` section 4. **Proof 3 there needs an ops container, and the one of step 3 is gone:** create a new one with the commands of step 3 (the set-up window is still open, so the `ops` identity can still sign in to the database), run the one query, and delete it as in step 6, in the same Cloud Shell session. Then **close the set-up window** (`database-entra-auth.md` section 4.1: the `ops` identity is no longer an administrator of the database; on dev first). Where password logins were on (dev), **turn them off** (section 6 there: `postgresLocalLogins = false`). Prod has them off from the first deploy, and `release.mjs` refuses a prod release otherwise.

### 4.2 Every later run

```
export NEXUS_API_IMAGE=... NEXUS_WORKER_IMAGE=... NEXUS_MIGRATE_IMAGE=...   # the images running now
az deployment group what-if --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
az deployment group create  --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
```
No password and no placeholders are needed; `what-if` should show no change.

**For the S0-03 pipeline:** its deploy job fails at once if `NEXUS_VAULT_PLACEHOLDERS` is set (`test -z "${NEXUS_VAULT_PLACEHOLDERS:-}"` as the first step) and never runs `deploy-with-placeholders.sh`. Placeholder runs are manual, by an Owner.

If a run fails with "unable to fetch secret" or "forbidden" on a Container App, the new role assignment had not reached Key Vault yet. Wait five minutes and run it again.

### 4.3 Prod (S7-05)

Not possible yet: `main.bicep` allows only `dev` (security review M2). **S7-05** adds `'prod'` back to `environmentName` and `infra/env/prod.bicepparam` back to the CI `bicep` job, once S7-02's checks have passed on dev. Then:

1. **When `rg-nexus-prod` is created, before anything is deployed,** assign the built-in policies with effect **Deny** on it: "Azure PostgreSQL flexible server should have public network access disabled" (or the current built-in with that meaning) and "Azure Key Vault should disable public network access". Find their ids with `az policy definition list --query "[?contains(displayName, 'public network access')].{name:name, displayName:displayName}" -o table`.
2. The same steps as 4.1, with `ENV=prod` and `infra/env/prod.bicepparam`. Prod has no placeholder: the three images must be set. Before 4.1 step 1, an Owner adds the id of `rg-nexus-prod` to `assignableResourceGroupIds` in `infra/roles.bicep` (PR) and runs it again (section 2 item 8).
3. Separate prod Entra app registrations and a separate prod ArcGIS key (S7-05 step 2, `arcgis-key.md`).
4. The prod DATOMS contract key as `datoms-token` (prod runs `DATOMS_LIVE=true`; the worker refuses fixtures in prod). Only that key, never the provisional test key. In prod the first run passes two names to `deploy-with-placeholders.sh` (`arcgis-api-key,datoms-token`).
5. Deploys to prod need a manual approval in the pipeline (S0-03, S7-05).

## 5. Secrets in Key Vault

The apps never see Key Vault directly: Container Apps resolves each secret through the private endpoint with the app's own managed identity and passes it in as an environment variable. Each identity may read **only its own secrets** (one role assignment per secret), so the API cannot read the DATOMS token and the worker cannot read the ArcGIS key or the administrator password.

| Secret | Written by | Read by | Becomes | Notes |
|---|---|---|---|---|
| `postgres-admin-password` | the template (first run, the way back) | nobody in normal work. While password logins are on: the ops container (`ops` identity); in the password mode also the `migrate` job (as `PGPASSWORD`) | — | Server administrator password, kept for the way back only (`database-entra-auth.md` section 7). Unusable while password logins are off |
| `database-url-api`, `database-url-worker` | **do not exist** with `databaseAuth = 'entra'` | — | — | The apps have no database password: `DATABASE_URL` and `WORKER_DATABASE_URL` are plain settings, `postgresql://id-nexus-<env>-api@<server fqdn>:5432/nexus?sslmode=verify-full` (port 5432, never 6432), and `DATABASE_AUTH=entra`. Only the password mode of the way back creates these two secrets (`app-logins.sh`) |
| `arcgis-api-key` | **by hand** from the ops container (4.1 step 5, `arcgis-key.md`) | api | `ARCGIS_API_KEY` | Only when `arcgisKeyConfigured = true` (dev: after Q23) |
| `datoms-token` | **by hand** from the ops container (4.1 step 5, `runbook.md` section 12) | worker | `DATOMS_TOKEN` | Only when `datomsLive = true`: **prod only**, and only the contract key. Never in dev Key Vault (ADR 0005, Q7, Q77) |

Not a secret any more: the Application Insights connection string. Local authentication is off, so it cannot be used to send telemetry without an Entra token; it is a plain setting.

Every hand-made secret is created by the template with a random placeholder (`infra/scripts/deploy-with-placeholders.sh`, which refuses a name that exists) and then written **only from the ops container** with the `ops` identity. It may write exactly those secrets (custom role Nexus Secret Writer at secret scope: set, update, list versions; **no value read, no delete**) and read only `postgres-admin-password` (and that only while password logins are on). No person or group has an active grant on the vault; the break-glass group is only eligible (section 6). A secret that was never created makes the deployment fail at its role assignment, before an app would fail to start. Rotation: `runbook.md` section 7.6 (new version from the ops container, then a new revision). The database sign-in has nothing to rotate (`database-entra-auth.md` section 8).

## 6. Changes and maintenance

- **Database sign-in:** nothing to rotate. The api, the worker and the migrate job sign in with Entra tokens of their managed identities (`database-entra-auth.md`; section 8 there).
- **The administrator password** is used only in the way back (`database-entra-auth.md` section 7), which sets a new one: `NEXUS_PG_ADMIN_PASSWORD` as in 4.1 step 1, with `NEXUS_DEPLOY_APPS` unset and the current images exported, run the deployment, `unset` it. The template sets it on the server and writes the Key Vault secret.
- **The password mode** (`databaseAuth = 'password'`, the way back only): the apps use the password logins `nexus_api_login` and `nexus_worker_login` with their URLs in Key Vault, made and rotated with `infra/scripts/app-logins.sh` (`create`, `rotate api|worker`; mount it in the ops container like the script of 4.1 step 3), and the migrate job signs in as `nexusadmin` with `PGPASSWORD`. Needs `postgresLocalLogins = true`.
- **Add a hand-made secret later** (e.g. `datoms-token` in prod): an Owner runs `infra/scripts/deploy-with-placeholders.sh $ENV datoms-token` (with the current images exported; it refuses a name that exists), then writes the value from the ops container (4.1 steps 3, 5 and 6), then runs a normal deploy (4.2) so the app gets its read grant.
- **A placeholder overwrote a real value anyway** (e.g. a hand-run deploy with the list set): from the ops container, `az keyvault secret list-versions --vault-name $KV -n <name> --query "[].{id:id, created:attributes.created, enabled:attributes.enabled}" -o table` shows the versions (metadata only). Then:
  - `database-url-api` or `database-url-worker` (they exist only in the password mode): do not restore it; run `app-logins.sh $ENV rotate <api|worker>` (new password, new URL) and restart the app.
  - `arcgis-api-key` or `datoms-token`: the `ops` identity cannot read values, so either issue a new key at the issuer and write it (preferred), or use break-glass (next item) to copy the previous version into a new one without showing it: `V=$(az keyvault secret show --id <previous version id> --query value -o tsv) && [ -n "$V" ] && printf %s "$V" | az keyvault secret set --vault-name $KV -n <name> --file /dev/stdin --query name -o tsv; unset V` (the `[ -n ]` guard stops an empty value from becoming the newest version).
  - Then disable the placeholder version (`az keyvault secret set-attributes --id <placeholder version id> --enabled false`) and restart the app that reads it.
- **Break-glass** (security re-check P4; who is in the group is Q107): a named group, e.g. `Nexus-BreakGlass-<env>`, is **eligible, never active**, for Key Vault Administrator (`00482a5a-887f-4fb3-b363-3b7fe8e74483`) on that environment's vault through PIM, with approval and a short activation (one hour). An Owner sets this up in PIM by hand; it is not in Bicep, which could only make it active.
  1. Activate the role in PIM with a ticket reference; wait for the approval.
  2. Open the ops container as in 4.1 step 3, **without** `--assign-identity`, and sign in as yourself: `az login --use-device-code`. This puts a personal token in the container, the risk N1 removed for normal work; it is accepted here because break-glass is rare and short. Do only the task, then delete the container in the same Cloud Shell session (4.1 step 6) and end the PIM activation.
  3. Afterwards, check the Key Vault audit log in Log Analytics (`AzureDiagnostics | where ResourceProvider == "MICROSOFT.KEYVAULT" and Category == "AuditEvent" | project TimeGenerated, OperationName, id_s, identity_claim_upn_s, identity_claim_oid_g, ResultSignature`; managed identities have no upn, only the object id) and write what was done (never a value) in the team log.
  - **Control-plane write path:** anyone with `Microsoft.KeyVault/vaults/secrets/write` on the vault's control plane (Contributor, Key Vault Contributor) can **write** (not read) a secret through Azure Resource Manager without any network access, from Cloud Shell:
    ```
    VAULT_ID=$(az keyvault show -n $KV --query id -o tsv)
    read -rs VALUE && [ -n "$VALUE" ] && export VALUE && \
      jq -n '{properties: {value: env.VALUE}}' | az rest --method put --url "$VAULT_ID/secrets/<name>?api-version=2023-07-01" --body @/dev/stdin --query name -o tsv
    unset VALUE
    ```
    Use it only for break-glass writes. It shows in the Activity log of the resource group, not in the Key Vault audit log; check both.
  - **Never enable public network access on Key Vault or PostgreSQL to get in.**
- **Turn password logins off** after the set-up of an environment that had them on (`database-entra-auth.md` section 6): `postgresLocalLogins = false` in the parameter file and deploy. The `ops` identity is then no longer granted `postgres-admin-password`; remove the old grant by hand (check 7.4). Keep the secret: it is the administrator password of the way back. `prod.bicepparam` says `false` from the start.
- **The set-up window** (`postgresOpsAdmin`, read from `NEXUS_PG_OPS_ADMIN`): open only to create or repair the database roles of the identities, closed the same day (`database-entra-auth.md` section 4.1). Bicep never removes an administrator, so closing it includes `az postgres flexible-server ad-admin delete`.
- **Scale:** change the parameter file (`apiMaxReplicas`, `postgresSkuName`, `webPubSubUnits`, ...) in a PR, then deploy. `docs/12` section 2 says when.
- **Delete an environment:** delete the resource group. Key Vault stays soft-deleted for 90 days and keeps its name; in prod purge protection stops anyone from purging it early. Postgres backups go with the server.

## 7. Checks after a deploy

1. `az resource list -g $RG -o table` shows every resource of section 1, and no `aci-nexus-*-ops` container is left over (`az container list -g $RG -o table` is empty).
2. **Network:**
   - `az postgres flexible-server firewall-rule list -g $RG -n $PG -o table` is **empty**.
   - `az postgres flexible-server show -g $RG -n $PG --query network.publicNetworkAccess` says `Disabled`.
   - `az keyvault show -n $KV --query properties.publicNetworkAccess` says `Disabled`.
   - `az storage account show -g $RG -n stnexus$ENV --query publicNetworkAccess` says `Disabled`.
   - From a laptop, `nslookup $PG.postgres.database.azure.com` gives no reachable public address, and a connection attempt fails.
   - `az network vnet subnet list -g $RG --vnet-name vnet-nexus-$ENV --query "[].{name:name, nsg:networkSecurityGroup.id, nat:natGateway.id}" -o table`: every subnet has an NSG; `snet-aca` and `snet-ops` have the NAT gateway.
3. **Postgres:** `az postgres flexible-server show -g $RG -n $PG --query "{version:version, ha:highAvailability.mode, backup:backup.backupRetentionDays}"` says version 16; `az postgres flexible-server parameter show -g $RG -s $PG -n azure.extensions --query value` says `PG_TRGM` (no TimescaleDB); `ssl_min_protocol_version` is `TLSv1.2`, `require_secure_transport` is `on`, and `connection_throttle.enable` is `on`. `az postgres flexible-server show -g $RG -n $PG --query authConfig` says `activeDirectoryAuth: Enabled` and, once `database-entra-auth.md` section 6 is done (always in prod), `passwordAuth: Disabled`; `az postgres flexible-server ad-admin list -g $RG -s $PG -o table` lists the `migrate` identity (and the break-glass group, if one is set) and nobody else; the `ops` identity is in the list only while the set-up window is open (`database-entra-auth.md` section 4.1). **First deploy:** confirm `connection_throttle.enable` exists for version 16 (`az postgres flexible-server parameter list -g $RG -s $PG --query "[?name=='connection_throttle.enable']"`); this could not be checked without Azure. If it does not, delete the `connectionThrottle` resource from `postgres.bicep` and record it here.
4. **Role assignments and stale grants:** `az role assignment list -g $RG --include-inherited --all -o table` (and `az role assignment list --scope <secret id> -o table` per secret). Each identity has only the grants of section 5 plus AcrPull (and, for api and worker, Web PubSub Service Owner; for the **api only**, Monitoring Metrics Publisher: the worker sends no telemetry); `ops` has Nexus Secret Writer on the hand-made secrets and, only while password logins are on, Secrets User on `postgres-admin-password`, nothing else; no identity has a grant on a `database-url-*` secret. **No person or group has an active role on the Key Vault** (N5); the break-glass group appears only as PIM-eligible. Bicep only adds grants: **remove by hand** any assignment, firewall rule or private endpoint the templates no longer define (Azure deployment stacks could do this later).
5. **Key Vault references resolve through the private endpoint:** the api and worker revisions are `Running`, with no "unable to fetch secret" in their system logs. Key Vault has **no trusted-services bypass** (`bypass: 'None'` in `keyVault.bicep`, security review N4); keep it that way if this check passes on dev. If the references fail although the role assignments exist, record it here and ask before setting `AzureServices`. **Never enable public network access on Key Vault or PostgreSQL to work around a failure.**
6. The worker: `az containerapp show -g $RG -n ca-nexus-$ENV-worker --query "properties.template.containers[0].env[?name=='DATOMS_LIVE' || name=='DATOMS_MAX_SHARE_CEILING']"` says `false` and at most `0.1` in dev; min and max replicas are 1.
7. **Egress through the NAT gateway** (N7): `az network public-ip show -g $RG -n pip-nexus-$ENV-nat --query ipAddress -o tsv` matches the deployment output `egressIp`. Then two outbound calls must work:
   - the **worker**: one poll tick reaches DATOMS (prod) or, in dev on fixtures, the worker log shows the tick and the leader lock without errors; `az containerapp logs show -g $RG -n ca-nexus-$ENV-worker --tail 50`.
   - the **api**: an authenticated request (any `/v1` endpoint with a real Entra token) is not refused for a JWKS fetch error, which proves the api reaches `login.microsoftonline.com`.
   If either fails with a timeout, check that the subnet has the NAT gateway (check 2) before anything else.
8. No secret in the repository: `infra/` and the parameter files contain no password, key, token or connection string (security review, `docs/14`).
9. After S0-03 and S0-07, with real images: `GET https://<api>/health/live` and `/health/ready` are 200 (the second proves the database login); the **public-IP check** of `docs/08` section 6 (Q46); `/docs` and `/openapi.json` answer 404 in prod. Telemetry is wired (Q292): requests of the api arrive in Application Insights, sent with the managed identity of the api (section 9). The worker sends none.

## 8. Cost-relevant SKUs

Check prices for UAE North in the Azure pricing calculator before the first deploy; they are not copied here because they change. The main cost drivers, from largest:

| Resource | dev | prod (S7-05) | What drives the cost |
|---|---|---|---|
| PostgreSQL Flexible Server | Burstable `Standard_B2s`, 32 GB, 7 days PITR, no HA | General Purpose `Standard_D2ds_v5`, 256 GB, 35 days PITR, **zone-redundant HA** (doubles compute) | vCores, HA, storage, backup beyond the storage size |
| Container Apps (Consumption) | api 0.5 vCPU / 1 GiB, 1 to 2 replicas; worker 0.5 vCPU / 1 GiB | api 0.5 vCPU / 1 GiB, 1 to 10; worker 1 vCPU / 2 GiB; zone-redundant environment | vCPU and memory seconds; `apiMinReplicas` keeps one api always on |
| Log Analytics | 30 days, 1 GB/day cap | 90 days, no cap | GB ingested (log level, diagnostic settings), retention beyond 31 days |
| Private endpoints and DNS | 2 endpoints, 2 private DNS zones | the same | per endpoint-hour plus data; a few cents a month per zone |
| NAT gateway and its public IP | 1 Standard NAT gateway, 1 Standard static IPv4 | the same | per gateway-hour (always on, about the size of a small VM a month) plus per GB processed, plus the IP-hour. The price of a fixed egress IP; NSGs are free |
| Web PubSub | `Free_F1` (20 connections, no SLA) | `Standard_S1`, 1 unit (1,000 connections) | units (unused until push is built, ADR 0017) |
| Static Web Apps | Free | Standard | flat per app |
| Container Registry | Basic | Standard | SKU, storage |
| Alert rules | off | 10 log rules, 7 metric rules (`infra/modules/alerts.bicep`) | per rule a month, more for the rules that run every 5 minutes. Metric rules cost very little |
| Ops container | only while 4.1 steps 3 to 6 run | the same | per second; delete it after use |
| VNet, Key Vault, Storage, managed identities | free / standard / LRS | free / standard / ZRS | almost nothing at Nexus volumes |

Set Azure cost alerts per resource group (S10-02).

## 9. Choices made here, and what is still open

| Choice (default now) | Why | Open question |
|---|---|---|
| The api, the worker and the migrate job sign in to Postgres with Entra tokens of their managed identities (`databaseAuth = 'entra'`); no database password in Key Vault; `migrate` is the one standing Entra administrator, `ops` only during the set-up window (`postgresOpsAdmin`), a break-glass administrator can only be a group; prod never accepts a password (`postgresLocalLogins = false`, checked by `release.mjs`), with a documented way back | Q103 answered 2026-12-22: option (a). Nothing to rotate, nothing to leak; `docs/06` section 9. Details: `database-entra-auth.md` | — (first run on a real server: `database-entra-auth.md` section 10) |
| **Private network in dev and prod**: VNet-integrated Container Apps, PostgreSQL and Key Vault only through private endpoints, Storage with no endpoint at all; the registry, Web PubSub, Log Analytics and the api ingress stay public (Entra only, or a public API) | Ahmed 2026-12-14 (Q104 (a)); prod reuses the tested module | Q104 (remaining: IP ranges, private registry) |
| Admin work inside the VNet through a temporary ops container (Container Instances) started from Cloud Shell, signed in as the `ops` managed identity (per-secret write, admin password read), deleted in the same session | The simplest path with no permanent jump host and no public endpoint; no personal token enters the container (N1) | — (record here if it does not work) |
| Hand-made secrets created as random placeholders by the template, only through `deploy-with-placeholders.sh` (refuses existing names) and never on app runs | A role can only be scoped to an existing secret; this keeps the `ops` grant per secret instead of vault-wide | — |
| Custom role Nexus Secret Writer for the `ops` identity (set, update, list versions; no read, no delete); PIM-eligible break-glass Key Vault Administrator | The ops container cannot read or delete the hand-made secrets, prod DATOMS token included | Q107 (break-glass group) |
| NSG on every subnet; NAT gateway (one fixed egress IP) on `snet-aca` and `snet-ops` | Least network access; Azure's default outbound access is being retired; a fixed IP is what a DATOMS allowlist needs | — |
| Subnets defined inside the VNet resource, not as child resources | A redeploy of the VNet never tries to remove a subnet that is in use | — |
| App Insights with local auth off and Monitoring Metrics Publisher for the api only | The connection string stops being a secret. **Done in the code (Q292):** the API passes `new ManagedIdentityCredential({ clientId: AZURE_CLIENT_ID })` to `@azure/monitor-opentelemetry` (`apps/api/src/common/observability/telemetry.ts`). Only the api gets the connection string and the Monitoring Metrics Publisher role; the worker sends no telemetry and has neither. Check on dev that records arrive | — |
| CAF-style names (`kv-nexus-dev`), optional `uniqueSuffix`, tags `application`, `environment`, `managedBy` | Matches the examples in `docs/04` | Q105 |
| Dev sizes below `docs/12` section 5; dev PITR 7 days; no geo-redundant backup; purge protection prod only; log retention 30 / 90 days | Cost; dev has no real data | Q106 |
| No standing Key Vault grant for people; database-admin group not set in the files | Who operates the environment is Innovo's decision | Q107 (answer before the first deploy) |
| Static Web App in West Europe | Not offered in UAE North; static files only | Q108 |
| User-assigned identities, one per process, per-secret Key Vault access; principalType on every role assignment | Least privilege; grants exist before the apps start | — |
| Placeholder image pinned by digest, dev only | A public image must not change under us; prod must run real images | — |
