# Runbook: the Azure environment (dev and prod)

- **For:** the person who builds or changes a Nexus environment in Azure (backend or DevOps). Backlog S0-02 (dev) and S7-05 (prod).
- **Templates:** `infra/main.bicep`, `infra/modules/*.bicep`, `infra/env/dev.bicepparam`, `infra/env/prod.bicepparam`. One set of templates; only the parameter file changes (ADR 0008: dev and prod only, no test environment).
- **State (2026-12-14):** written before anyone had Azure access (Q25), on a machine without a Bicep compiler. The `bicep` job in `.github/workflows/ci.yml` compiles and lints the templates and both parameter files; run it (or `az bicep build --file infra/main.bicep`) before the first deploy. The templates **have never been deployed**: expect small fixes on the first run, and record them here.
- **Rules that win over this file:** `CLAUDE.md` and `docs/` (`03` section 6, `04`, `08` section 6, `12` section 6).
- **Secrets:** this file holds none. Never paste a password, key, token, connection string or database URL into a chat, a PR, a log, a parameter file or this file. Never open `.env` with an agent.

Related: `docs/runbooks/runbook.md` (operations: section 7.5 migrations, 7.6 secret rotation, 7.7 restore, 8 deploy), `docs/runbooks/arcgis-key.md` (the ArcGIS key).

---

## 1. What the templates build

Everything is in one resource group per environment, in **UAE North**, except the Static Web App (not offered in UAE North; it holds static files only, Q108).

| Resource | Name (dev; prod uses `prod`) | Module | Purpose |
|---|---|---|---|
| Log Analytics workspace | `log-nexus-dev` | `appInsights.bicep` | All logs and diagnostic settings |
| Application Insights | `appi-nexus-dev` | `appInsights.bicep` | App telemetry (workspace-based) |
| Managed identities | `id-nexus-dev-api`, `id-nexus-dev-worker`, `id-nexus-dev-migrate` | `identities.bicep` | One per process; no passwords for Azure access |
| Key Vault | `kv-nexus-dev` | `keyVault.bicep` | Every secret (section 5). RBAC mode, soft delete |
| Container Registry | `crnexusdev` | `acr.bicep` | Images; no admin user, pulls by managed identity |
| PostgreSQL Flexible Server 16 | `psql-nexus-dev`, database `nexus` | `postgres.bicep` | The database. `azure.extensions = PG_TRGM`, TLS required, Entra auth on, no TimescaleDB |
| Web PubSub | `wps-nexus-dev`, hub `nexus` | `webPubSub.bicep` | Live push. Access keys off; managed identities only |
| Storage account | `stnexusdev` | `storage.bicep` | Hook for later (files, phase 2). No containers, no shared keys, no public blobs |
| Static Web App | `stapp-nexus-dev` | `staticWebApp.bicep` | `apps/web` (deployed by S0-07) |
| Container Apps environment | `cae-nexus-dev` | `containerAppsEnvironment.bicep` | Hosts the apps; logs to Log Analytics |
| Container App `api` | `ca-nexus-dev-api` | `containerApps.bicep` | External HTTPS ingress, port 3000, 1 to N replicas |
| Container App `worker` | `ca-nexus-dev-worker` | `containerApps.bicep` | No ingress, exactly 1 replica |
| Container Apps job `migrate` | `caj-nexus-dev-migrate` | `containerApps.bicep` | Manual job: `pnpm db:migrate` before each rollout (image and command from S0-03) |

Every resource that supports it sends its logs and metrics to the Log Analytics workspace through a diagnostic setting.

**Not built, on purpose:** Front Door and WAF (Q20), the archive job and Blob containers (Q15), a test environment, a Microsoft Graph secret (ADR 0008), a DATOMS token in dev (ADR 0005, Q7, Q77), and private networking (Q104, S7-02).

**Global names.** Key Vault, the registry, the storage account, the Postgres server and Web PubSub need names that are unique in all of Azure. If one is taken, set `uniqueSuffix` (up to 6 lower-case letters or digits) in the parameter file; it is added to those five names (Q105).

## 2. What must exist first

1. **An Azure subscription and an empty resource group in UAE North**, for example `rg-nexus-dev` (Q25 a). Ask Innovo IT which Azure Policies apply (allowed SKUs, required tags, public network access; Q25 c). Required tags go into `extraTags`.
2. **Your rights on that resource group:** Owner, or Contributor plus Role Based Access Control Administrator. The templates create role assignments for the managed identities (Q25 b).
3. **Resource providers registered** in the subscription (once, needs subscription rights):
   `Microsoft.App`, `Microsoft.DBforPostgreSQL`, `Microsoft.KeyVault`, `Microsoft.ContainerRegistry`, `Microsoft.SignalRService`, `Microsoft.Web`, `Microsoft.OperationalInsights`, `Microsoft.Insights`, `Microsoft.ManagedIdentity`, `Microsoft.Storage`.
   ```
   az provider register --namespace Microsoft.App
   ```
   (repeat for each; `az provider show -n <namespace> --query registrationState` must say `Registered`).
4. **Azure CLI** 2.60 or newer, signed in to the right tenant and subscription (`az login`, `az account set --subscription <id>`). It brings Bicep (`az bicep install`, `az bicep version`).
5. **The Entra app registrations from S0-04** (`nexus-api`, `nexus-web`; Q16, Q24). Put their public ids in the parameter file (`entraApiClientId`, `entraApiAudience`, `entraWebClientId`). You can deploy before S0-04: everything is created, but the API refuses to start until the ids are set.
6. **The people who may write secrets** (`keyVaultSecretOfficerIds`, object ids of a group is best) and, optionally, the **Entra administrator of the database** (`postgresEntraAdmin`). Who they are is Q107. Without an officer, nobody can add the hand-made secrets of section 5 (Owner on the resource group does not include reading or writing secrets).

## 3. Parameters and deploy-time variables

The parameter files hold sizes and public settings only. Three kinds of input come from **environment variables of the shell that runs the deploy**, so they are never written to a file:

| Variable | Needed | What |
|---|---|---|
| `NEXUS_PG_ADMIN_PASSWORD` | always | The Postgres server administrator password. First run: a new random value. Every later run: the current value from Key Vault (`postgres-admin-password`). Changing it rotates the password (section 6). |
| `NEXUS_DEPLOY_APPS` | first run only | `false` builds the platform without the api, worker and migrate job (section 4, step 1). Default `true`. |
| `NEXUS_API_IMAGE`, `NEXUS_WORKER_IMAGE`, `NEXUS_MIGRATE_IMAGE` | after S0-03 | Full image names, e.g. `crnexusdev.azurecr.io/nexus-api:<git sha>`. Empty = a public placeholder image. **Always pass the currently deployed images** when you redeploy the infra, or the apps go back to the placeholder. |

Settings the templates fix for every environment (`docs/12` section 6): `APP_ENV` = `dev` or `prod`; `AUTH_MODE` unset; `TRUST_PROXY=1`; `CORS_ALLOWED_ORIGINS` = the Static Web App origin (plus `extraCorsOrigins`); `DATOMS_MAX_SHARE_CEILING` explicit (`0.1` dev, `1` prod); `DATOMS_LIVE=false` in dev, `true` in prod.

## 4. Deploy

All commands run from the repository root, in bash (Azure Cloud Shell or Git Bash). Nothing here prints a secret; keep it that way (no `echo`, no `set -x`).

**Check first, every time** (shows what would change, changes nothing):
```
az deployment group what-if \
  --resource-group rg-nexus-dev \
  --template-file infra/main.bicep \
  --parameters infra/env/dev.bicepparam
```

### 4.1 The very first run of a new environment

1. **Platform only.** Generate the administrator password straight into the shell (never shown, never saved), then deploy without the apps:
   ```
   export NEXUS_PG_ADMIN_PASSWORD="$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | cut -c1-40)Aa9-"
   export NEXUS_DEPLOY_APPS=false
   az deployment group create \
     --name nexus-dev-$(date +%Y%m%d%H%M) \
     --resource-group rg-nexus-dev \
     --template-file infra/main.bicep \
     --parameters infra/env/dev.bicepparam
   ```
   This creates every resource in section 1 except the three apps, and writes `postgres-admin-password`, `database-admin-url` and `appinsights-connection-string` into Key Vault. Read the outputs (`az deployment group show -g rg-nexus-dev -n <name> --query properties.outputs`): they are names and URLs only.
2. **Migrate the empty database** as the administrator (until S0-03 provides the migrate image, from a developer machine):
   1. Add a temporary firewall rule for your own public IP (`az postgres flexible-server firewall-rule create -g rg-nexus-dev -n psql-nexus-dev --rule-name tmp-<you> --start-ip-address <ip> --end-ip-address <ip>`).
   2. Load the admin URL into the shell, not a file: `export DATABASE_ADMIN_URL="$(az keyvault secret show --vault-name kv-nexus-dev -n database-admin-url --query value -o tsv)"`.
   3. `APP_ENV=dev pnpm db:migrate`, then `APP_ENV=dev pnpm db:seed` (the seeds for dev). The database is new and empty, so no `--confirm-database` is needed (`db/README.md`).
   4. Do the **real Flexible Server check** of `docs/12` section 6 (marker owned by `nexus_migrator`, roles and grants applied).
   5. `unset DATABASE_ADMIN_URL` and delete the firewall rule (`az postgres flexible-server firewall-rule delete … --rule-name tmp-<you> --yes`).
3. **Create the app logins** (interim, Q103). Each is a member of its role **only**; the apps refuse to boot as a superuser or a member of `nexus_migrator`. As the administrator, in `psql` (Azure Cloud Shell can reach the server through the "Azure services" rule):
   ```sql
   CREATE ROLE nexus_api_login    LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
   CREATE ROLE nexus_worker_login LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
   GRANT nexus_api    TO nexus_api_login;
   GRANT nexus_worker TO nexus_worker_login;
   \password nexus_api_login
   \password nexus_worker_login
   ```
   `\password` asks for the password without echoing it and sends only a hash. Use a new random password for each.
4. **Add the hand-made secrets** (section 5): at least `database-url-api` and `database-url-worker`; in prod also `datoms-token` and `arcgis-api-key`. Use the portal (Key Vault, Secrets, Generate/Import) or `az keyvault secret set --vault-name kv-nexus-dev -n <name> --file <path>` from a file you delete straight after. Never `--value` (it lands in the shell history).
5. **Full run.** `export NEXUS_DEPLOY_APPS=true` (or unset it) and run the same `az deployment group create` again. It grants each identity its own secrets and creates the api, worker and migrate job.
6. **Checks** (section 7).

### 4.2 Every later run

```
export NEXUS_PG_ADMIN_PASSWORD="$(az keyvault secret show --vault-name kv-nexus-dev -n postgres-admin-password --query value -o tsv)"
export NEXUS_API_IMAGE=... NEXUS_WORKER_IMAGE=... NEXUS_MIGRATE_IMAGE=...   # the images running now (after S0-03)
az deployment group what-if  --resource-group rg-nexus-dev --template-file infra/main.bicep --parameters infra/env/dev.bicepparam
az deployment group create   --resource-group rg-nexus-dev --template-file infra/main.bicep --parameters infra/env/dev.bicepparam
```
`what-if` cannot see secret values, so the three generated Key Vault secrets may always show as "modify"; everything else should show no change.

If a run fails with "unable to fetch secret" or "forbidden" on a Container App, the new role assignment had not reached Key Vault yet. Wait five minutes and run it again.

### 4.3 Prod (S7-05)

The same commands with `rg-nexus-prod`, `kv-nexus-prod` and `infra/env/prod.bicepparam`. Before the first prod run:

- **S7-02 must be merged.** `docs/03` section 6 requires a VNet-integrated Container Apps environment and private endpoints for PostgreSQL and Key Vault in prod. The templates do not have them yet (Q104), and a Container Apps environment cannot be moved into a VNet after it is created.
- Separate prod Entra app registrations and a separate prod ArcGIS key (S7-05 step 2, `arcgis-key.md`).
- The prod DATOMS key as `datoms-token` (prod runs `DATOMS_LIVE=true`; the worker refuses fixtures in prod).
- Deploys to prod need a manual approval in the pipeline (S0-03, S7-05).

## 5. Secrets in Key Vault

The apps never see Key Vault directly: Container Apps resolves each secret with the app's own managed identity and passes it in as an environment variable. Each identity may read **only its own secrets** (one role assignment per secret), so the API cannot read the DATOMS token and the worker cannot read the ArcGIS key or the administrator URL.

| Secret | Written by | Read by | Becomes | Notes |
|---|---|---|---|---|
| `postgres-admin-password` | the template | the person or pipeline that deploys | `NEXUS_PG_ADMIN_PASSWORD` | Server administrator. Only the migration step uses it |
| `database-admin-url` | the template | `migrate` job | `DATABASE_ADMIN_URL` | `postgresql://nexusadmin:…@<server>:5432/nexus?sslmode=verify-full` |
| `appinsights-connection-string` | the template | api, worker | `APPLICATIONINSIGHTS_CONNECTION_STRING` | |
| `database-url-api` | **by hand** (section 4.1 step 4) | api | `DATABASE_URL` | `postgresql://nexus_api_login:<password>@<server fqdn>:5432/nexus?sslmode=verify-full`; port 5432, never 6432 |
| `database-url-worker` | **by hand** | worker | `WORKER_DATABASE_URL` | the same with `nexus_worker_login` |
| `arcgis-api-key` | **by hand** (`arcgis-key.md`) | api | `ARCGIS_API_KEY` | Only when `arcgisKeyConfigured = true` (dev: after Q23) |
| `datoms-token` | **by hand** (`runbook.md` section 12) | worker | `DATOMS_TOKEN` | Only when `datomsLive = true`: **prod only** for now. Never in dev Key Vault (ADR 0005, Q7, Q77) |

A hand-made secret that is missing makes the full run fail at the role assignment, before an app would fail to start. Rotation: `runbook.md` section 7.6 (new version, then a new revision); the administrator password: section 6.

## 6. Changes and maintenance

- **Rotate the administrator password:** generate a new value into `NEXUS_PG_ADMIN_PASSWORD` (as in 4.1 step 1, with `NEXUS_DEPLOY_APPS` unset and the current images exported) and run the deployment. The template sets it on the server and writes both Key Vault secrets. The apps do not use it; the migrate job reads the new URL on its next run.
- **Rotate an app login password:** `\password nexus_api_login` as the administrator, then a new version of `database-url-api`, then restart the api's active revision (`az containerapp revision restart`) or redeploy. The same for the worker.
- **Scale:** change the parameter file (`apiMaxReplicas`, `postgresSkuName`, `webPubSubUnits`, …) in a PR, then deploy. `docs/12` section 2 says when.
- **Delete an environment:** delete the resource group. Key Vault stays soft-deleted for 90 days and keeps its name; in prod purge protection stops anyone from purging it early. Postgres backups go with the server.

## 7. Checks after a deploy

1. `az resource list -g rg-nexus-dev -o table` shows every resource of section 1.
2. Postgres: `az postgres flexible-server show -g rg-nexus-dev -n psql-nexus-dev --query "{version:version, ha:highAvailability.mode, backup:backup.backupRetentionDays}"` says version 16; `az postgres flexible-server parameter show -g rg-nexus-dev -s psql-nexus-dev -n azure.extensions --query value` says `PG_TRGM` (no TimescaleDB).
3. Key Vault: the secrets of section 5 exist; `az role assignment list --scope <secret id>` shows only the identity that needs it.
4. The worker: `az containerapp show -g rg-nexus-dev -n ca-nexus-dev-worker --query "properties.template.containers[0].env[?name=='DATOMS_LIVE'].value"` says `false` in dev; min and max replicas are 1.
5. No secret in the repository: `infra/` and the parameter files contain no password, key, token or connection string (security review, `docs/14`).
6. After S0-03 and S0-07, with real images: `GET https://<api>/health/live` is 200; the **public-IP check** of `docs/08` section 6 (Q46); `/docs` and `/openapi.json` answer 404 in prod.

## 8. Cost-relevant SKUs

Check prices for UAE North in the Azure pricing calculator before the first deploy; they are not copied here because they change. The main cost drivers, from largest:

| Resource | dev | prod | What drives the cost |
|---|---|---|---|
| PostgreSQL Flexible Server | Burstable `Standard_B2s`, 32 GB, 7 days PITR, no HA | General Purpose `Standard_D2ds_v5`, 256 GB, 35 days PITR, **zone-redundant HA** (doubles compute) | vCores, HA, storage, backup beyond the storage size |
| Container Apps (Consumption) | api 0.5 vCPU / 1 GiB, 1 to 2 replicas; worker 0.5 vCPU / 1 GiB | api 0.5 vCPU / 1 GiB, 1 to 10; worker 1 vCPU / 2 GiB | vCPU and memory seconds; `apiMinReplicas` keeps one api always on |
| Log Analytics | 30 days, 1 GB/day cap | 90 days, no cap | GB ingested (log level, diagnostic settings), retention beyond 31 days |
| Web PubSub | `Free_F1` (20 connections, no SLA) | `Standard_S1`, 1 unit (1,000 connections) | units |
| Static Web Apps | Free | Standard | flat per app |
| Container Registry | Basic | Standard (Premium only if S7-02 needs a private endpoint) | SKU, storage |
| Key Vault, Storage, managed identities | standard / LRS | standard / ZRS | almost nothing at Nexus volumes |

Set Azure cost alerts per resource group (S10-02).

## 9. Choices made here, and what is still open

| Choice (default now) | Why | Open question |
|---|---|---|
| Apps sign in to Postgres with password logins kept in Key Vault; Entra auth is switched on but not used by the apps | `@nexus/db` connects with a URL and has no Entra token support yet; `docs/06` section 9 prefers Entra managed identities | Q103 |
| No VNet and no private endpoints in dev; Postgres allows only "Azure services"; Key Vault, registry, Web PubSub and storage have public endpoints with Entra-only access | The docs ask for private networking in prod only (S7-02); the S0 plan says no network module in S0-02 | Q104 |
| CAF-style names (`kv-nexus-dev`), optional `uniqueSuffix`, tags `application`, `environment`, `managedBy` | Matches the examples in `docs/04` (`kv-nexus-dev`, `wps-nexus-dev`) | Q105 |
| Dev sizes below `docs/12` section 5; dev PITR 7 days; no geo-redundant backup; purge protection prod only; log retention 30 / 90 days | Cost; dev has no real data | Q106 |
| No Key Vault secret officers and no Postgres Entra admin set in the files | Who gets access is Innovo's decision | Q107 |
| Static Web App in West Europe | Not offered in UAE North; static files only | Q108 |
| User-assigned identities, one per process, per-secret Key Vault access | Least privilege; grants exist before the apps start | — |
| Web PubSub with access keys disabled | No connection string to keep; the apps use their identities | — |
