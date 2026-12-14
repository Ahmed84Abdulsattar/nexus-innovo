# Runbook: the Azure environment (dev, and prod from S7-05)

- **For:** the person who builds or changes a Nexus environment in Azure (backend or DevOps). Backlog S0-02 (dev), S7-02 (network checks) and S7-05 (prod).
- **Templates:** `infra/main.bicep`, `infra/modules/*.bicep`, `infra/env/dev.bicepparam`, `infra/env/prod.bicepparam`. One set of templates; only the parameter file changes (ADR 0008: dev and prod only, no test environment).
- **Dev only for now** (security review M2): `main.bicep` accepts only `environmentName = 'dev'`, and CI builds only `dev.bicepparam`. S7-05 adds `prod` back to both, after S7-02 has passed its checks on dev.
- **State (2026-12-14):** written before anyone had Azure access (Q25), on a machine without a Bicep compiler. The `bicep` job in `.github/workflows/ci.yml` compiles and lints the template and the dev parameter file (Bicep v0.49.2); run it, or `az bicep build --file infra/main.bicep`, before the first deploy. The templates **have never been deployed**: expect small fixes on the first run, and record them here.
- **Rules that win over this file:** `CLAUDE.md` and `docs/` (`03` section 6, `04`, `08` section 6, `12` section 6).
- **Secrets:** this file holds none. Never paste a password, key, token, connection string or database URL into a chat, a PR, a log, a parameter file or this file. Never open `.env` with an agent. Never run these commands with `--debug` (it prints request bodies, including secure parameters).

Related: `docs/runbooks/runbook.md` (operations: section 7.5 migrations, 7.6 secret rotation, 7.7 restore, 8 deploy), `docs/runbooks/arcgis-key.md` (the ArcGIS key).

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
| Managed identities | `id-nexus-dev-api`, `id-nexus-dev-worker`, `id-nexus-dev-migrate`, `id-nexus-dev-ops` | `identities.bicep` | One per process; no passwords for Azure access. `ops` is used only by the ops container of section 4.1, so no personal Azure sign-in enters it |
| Key Vault | `kv-nexus-dev` | `keyVault.bicep` | Every secret (section 5). RBAC mode, soft delete, **no public endpoint** |
| Container Registry | `crnexusdev` | `acr.bicep` | Images; no admin user, pulls by managed identity. Public endpoint (Entra only) |
| PostgreSQL Flexible Server 16 | `psql-nexus-dev`, database `nexus` | `postgres.bicep` | **No public endpoint, no firewall rule.** `PG_TRGM` allowed, TLS 1.2+, connection throttling, Entra auth on, no TimescaleDB |
| Web PubSub | `wps-nexus-dev`, hub `nexus` | `webPubSub.bicep` | Live push. **Unused for now:** push is deferred in phase 1 (ADR 0017, on another branch); kept so the push work needs no infra change. Access keys off |
| Storage account | `stnexusdev` | `storage.bicep` | Hook for later (files, phase 2). No containers, no shared keys, **no public endpoint** |
| Static Web App | `stapp-nexus-dev` | `staticWebApp.bicep` | `apps/web` (deployed by S0-07) |
| Container Apps environment | `cae-nexus-dev` | `containerAppsEnvironment.bicep` | VNet-integrated (`snet-aca`), external ingress for the api only |
| Container App `api` | `ca-nexus-dev-api` | `containerApps.bicep` | External HTTPS ingress, port 3000, 1 to N replicas |
| Container App `worker` | `ca-nexus-dev-worker` | `containerApps.bicep` | No ingress, exactly 1 replica |
| Container Apps job `migrate` | `caj-nexus-dev-migrate` | `migrateJob.bicep` | Manual job: `pnpm db:migrate` before each rollout, from inside the VNet (image and command from S0-03) |

Every resource that supports it sends its logs and metrics to the Log Analytics workspace through a diagnostic setting. Web PubSub sends only `ConnectivityLogs` and `MessagingLogs`, because request URIs can carry client access tokens.

**Not built, on purpose:** Front Door and WAF (Q20), the archive job and Blob containers (Q15), a test environment, a Microsoft Graph secret (ADR 0008), a DATOMS token in dev (ADR 0005, Q7, Q77).

**Global names.** Key Vault, the registry, the storage account, the Postgres server and Web PubSub need names that are unique in all of Azure. If one is taken, set `uniqueSuffix` (up to 6 lower-case letters or digits) in the parameter file; it is added to those five names (Q105).

## 2. What must exist first

1. **An Azure subscription and an empty resource group in UAE North**, `rg-nexus-dev` (Q25 a). Ask Innovo IT which Azure Policies apply (allowed SKUs, required tags; Q25 c). Required tags go into `extraTags`. Ask whether `10.60.0.0/16` (dev) and `10.61.0.0/16` (prod) clash with any Innovo network that may be peered later (Q104).
2. **The deployer's rights on that resource group** (Q25 b, Q107 d): Contributor plus **Role Based Access Control Administrator with a condition** ("Allow user to only assign selected roles to selected principals"): only Key Vault Secrets User `4633458b-17de-408a-b874-0445c86b69e6`, AcrPull `7f951dda-4ed3-4680-a7ca-43fe172d538d`, Web PubSub Service Owner `12cf5a90-567b-43ae-8102-96cf46c7d9b4` and Monitoring Metrics Publisher `3913510d-42f4-4e42-8a64-420c390055eb`, and only to service principals.
   - **Key Vault Secrets Officer is not in that list** (security review N5): a deployer who may assign it can give themselves every secret. The template assigns it once, at secret scope, to the `ops` identity; for that run an **Owner** of the resource group deploys, or activates the RBAC Administrator role through PIM with a condition pinned to the principal id of `id-nexus-<env>-ops` (output `opsIdentityPrincipalId`).
   - **Contributor on the resource group effectively means every secret an app can read**: a Contributor can change an app's command or image, or start a container with an app's or the ops identity, and read what that identity reads. Give Contributor only to the people who would be trusted with the secrets anyway (Q107), through PIM where Innovo has it.
3. **Resource providers registered** in the subscription (once, needs subscription rights): `Microsoft.App`, `Microsoft.ContainerInstance`, `Microsoft.DBforPostgreSQL`, `Microsoft.KeyVault`, `Microsoft.ContainerRegistry`, `Microsoft.Network`, `Microsoft.SignalRService`, `Microsoft.Web`, `Microsoft.OperationalInsights`, `Microsoft.Insights`, `Microsoft.ManagedIdentity`, `Microsoft.Storage`.
   ```
   az provider register --namespace Microsoft.App
   ```
   (repeat for each; `az provider show -n <namespace> --query registrationState` must say `Registered`).
4. **Azure CLI** 2.60 or newer, signed in to the right tenant and subscription. **Azure Cloud Shell (bash) is the simplest place** to run everything in this runbook: nothing is installed on a laptop and no secret touches a laptop disk.
5. **The Entra app registrations from S0-04** (`nexus-api`, `nexus-web`; Q16, Q24). Put their public ids in the parameter file (`entraApiClientId`, `entraApiAudience`, `entraWebClientId`). You can deploy before S0-04: everything is created, but the API refuses to start until the ids are set.
6. **Who operates the environment (Q107, answer before the first deploy):** who holds Contributor (and so runs the ops container of section 4.1), who may be Owner for the runs that assign Key Vault Secrets Officer, and, optionally, the **Entra administrator group of the database** (`postgresEntraAdmin`). No person or group gets a standing Key Vault grant: the hand-made secrets are written by the `ops` identity from the ops container.
7. **The migrate image from S0-03.** A new database can only be migrated from inside the VNet, which is what the migrate job does. Until S0-03 pushes the image, the first deploy stops after section 4.1 step 1.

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
| `NEXUS_PG_ADMIN_PASSWORD` | **only** the first run, and to rotate the password | A new random administrator password. The template sets it on the server and stores it in Key Vault (`postgres-admin-password`). Unset (the normal case), the password is left as it is. **`unset` it straight after the deploy.** |
| `NEXUS_VAULT_PLACEHOLDERS` | first run only, or when a new hand-made secret is added (e.g. `datoms-token` when prod goes live) | Comma-separated names of hand-made secrets to **create** with a random placeholder, so the `ops` identity can be given write access to exactly them (a role cannot be scoped to a missing secret). **A listed secret that exists is overwritten:** never list one that holds a real value. **`unset` it straight after the deploy.** |
| `NEXUS_DEPLOY_APPS` | first run only | `false` builds the platform and the migrate job without the api and worker (section 4.1, step 1). Default `true`. |
| `NEXUS_API_IMAGE`, `NEXUS_WORKER_IMAGE`, `NEXUS_MIGRATE_IMAGE` | after S0-03 | Full image names, e.g. `crnexusdev.azurecr.io/nexus-api:<git sha>`. Empty = the pinned public placeholder image (dev only; prod fails without real images). **Always pass the currently deployed images** when you redeploy the infra, or the apps go back to the placeholder. |

Settings the templates fix (`docs/12` section 6): `APP_ENV` = `dev`; `AUTH_MODE` unset; `TRUST_PROXY=1`; `CORS_ALLOWED_ORIGINS` = the Static Web App origin (plus `extraCorsOrigins`); `DATOMS_MAX_SHARE_CEILING` explicit, and never above `0.1` in dev (the template clamps it); `DATOMS_LIVE=false` in dev.

## 4. Deploy

All commands are bash (Cloud Shell). Nothing here prints a secret; keep it that way (no `echo`, no `set -x`, no `--debug`).

**Check first, every time** (shows what would change, changes nothing):
```
az deployment group what-if --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
```

### 4.1 The very first run of a new environment

1. **Platform and migrate job.** Generate the administrator password straight into the shell (never shown, never saved), deploy without the apps, then forget the password:
   ```
   export NEXUS_PG_ADMIN_PASSWORD="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | cut -c1-40)Aa9-"
   export NEXUS_DEPLOY_APPS=false
   export NEXUS_VAULT_PLACEHOLDERS=database-url-api,database-url-worker,arcgis-api-key
   export NEXUS_MIGRATE_IMAGE=<the S0-03 migrate image>
   az deployment group create --name nexus-$ENV-$(date +%Y%m%d%H%M) \
     --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
   unset NEXUS_PG_ADMIN_PASSWORD NEXUS_VAULT_PLACEHOLDERS
   ```
   This creates every resource in section 1 except the api and worker, writes `postgres-admin-password` into Key Vault, creates the three hand-made secrets with a random placeholder (not a credential; replaced in steps 4 and 5) and gives the `ops` identity write access to exactly those three.
   **This run assigns Key Vault Secrets Officer, so an Owner runs it** (section 2, item 2). Read the outputs (`az deployment group show -g $RG -n <name> --query properties.outputs`): they are names and URLs only.
2. **Migrate the empty database with the migrate job** (it runs inside the VNet; S0-03 sets its command to `pnpm db:migrate`, then `pnpm db:seed` for dev):
   ```
   az containerapp job start -g $RG -n caj-nexus-$ENV-migrate
   az containerapp job execution list -g $RG -n caj-nexus-$ENV-migrate -o table
   ```
   Wait for `Succeeded`; the logs are in Log Analytics (`ContainerAppConsoleLogs`). The database is new and empty, so no `--confirm-database` is needed (`db/README.md`). Then do the **real Flexible Server check** of `docs/12` section 6 from the ops container (next step).
3. **Open the ops container** (a temporary jump host in `snet-ops`; PostgreSQL and Key Vault have no public endpoint, so this is the only place a person can reach them). It runs as the **`ops` managed identity**: it may read `postgres-admin-password` and write the hand-made secrets, nothing else, and **no personal Azure sign-in ever enters it** (security review N1). From Cloud Shell:
   ```
   OPS_ID=$(az identity show -g $RG -n id-nexus-$ENV-ops --query id -o tsv)
   az container create -g $RG -n aci-nexus-$ENV-ops \
     --image mcr.microsoft.com/azure-cli@sha256:32a819682322c5479caff119b47bf5d74ee2c745f779220b719046560c37903a \
     --vnet vnet-nexus-$ENV --subnet snet-ops --os-type Linux --cpu 1 --memory 1.5 \
     --assign-identity $OPS_ID --restart-policy Never --command-line "sleep 1800"
   az identity show -g $RG -n id-nexus-$ENV-ops --query clientId -o tsv    # note it for the next block
   az container exec -g $RG -n aci-nexus-$ENV-ops --exec-command /bin/bash
   ```
   **Hard rule: delete the container in the same Cloud Shell session** (step 6), even if a step fails. It stops by itself after 30 minutes (`sleep 1800`), but a stopped container group still exists until it is deleted; check 7.1 looks for a leftover one.
   Inside the container (it has no volume; everything is gone when it is deleted):
   ```
   az login --identity --client-id <ops clientId> --allow-no-subscriptions
   tdnf install -y postgresql          # psql; check `psql --version` says 16 (package name: verify on first use)
   python3 --version                   # used in step 4 (the azure-cli image runs on Python)
   ENV=dev; KV=kv-nexus-$ENV; PGFQDN=psql-nexus-$ENV.postgres.database.azure.com
   export PGPASSWORD="$(az keyvault secret show --vault-name $KV -n postgres-admin-password --query value -o tsv)"
   ADMIN="host=$PGFQDN dbname=nexus user=nexusadmin sslmode=verify-full sslrootcert=system"
   ```
   If Container Instances in a VNet is not offered in UAE North, `--assign-identity` is refused for a VNet container, or `az container exec` does not work, stop and record it here; the fallback is a small VM in `snet-ops` with the same `ops` identity, reached through Azure Bastion (more cost, more setup). **Never enable public network access on Key Vault or PostgreSQL to work around this.**
4. **Create the app logins** (interim, Q103). Each is a member of its role **only**; the apps refuse to boot as a superuser or a member of `nexus_migrator`. Passwords are generated, never typed. PostgreSQL never receives the password itself: the container computes a **SCRAM-SHA-256 verifier** (the form PostgreSQL stores; RFC 7677 keys, 4096 iterations, random 16-byte salt) and sends that, so the plain password cannot end up in a server log or `pg_stat_statements` (security review N3). The values reach psql through environment variables (`\getenv`), never the command line:
   ```
   psql "$ADMIN" -v ON_ERROR_STOP=1 <<'SQL'
   CREATE ROLE nexus_api_login    LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
   CREATE ROLE nexus_worker_login LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
   GRANT nexus_api    TO nexus_api_login;
   GRANT nexus_worker TO nexus_worker_login;
   SQL
   for who in api worker; do
     export NEXUS_LOGIN_PW="$(python3 -c 'import secrets,string; a=string.ascii_letters+string.digits; print("".join(secrets.choice(a) for _ in range(40)))')"
     export NEXUS_LOGIN_VERIFIER="$(python3 - <<'PY'
   import base64, hashlib, hmac, os
   pw = os.environ["NEXUS_LOGIN_PW"].encode()
   salt, it = os.urandom(16), 4096
   salted = hashlib.pbkdf2_hmac("sha256", pw, salt, it)
   client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
   server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
   b64 = lambda b: base64.b64encode(b).decode()
   print(f"SCRAM-SHA-256${it}:{b64(salt)}${b64(hashlib.sha256(client_key).digest())}:{b64(server_key)}")
   PY
   )"
     psql "$ADMIN" -v ON_ERROR_STOP=1 -v login="nexus_${who}_login" <<'SQL'
   \getenv verifier NEXUS_LOGIN_VERIFIER
   ALTER ROLE :"login" PASSWORD :'verifier';
   SQL
     printf 'postgresql://nexus_%s_login:%s@%s:5432/nexus?sslmode=verify-full' "$who" "$NEXUS_LOGIN_PW" "$PGFQDN" \
       | az keyvault secret set --vault-name $KV -n database-url-$who --file /dev/stdin --query name -o tsv
     unset NEXUS_LOGIN_PW NEXUS_LOGIN_VERIFIER
   done
   ```
   Check: `psql "$ADMIN" -c "SELECT rolname, left(rolpassword, 14) FROM pg_authid WHERE rolname LIKE 'nexus_%_login'"` shows `SCRAM-SHA-256$` for both (only the prefix; never select the whole column). If `pg_authid` is not readable on Flexible Server, skip this check: the api and worker reaching `/health/ready` proves it.
5. **Other hand-made secrets** (section 5; dev has none until Q23 gives an ArcGIS key, so `arcgis-api-key` keeps its placeholder and `arcgisKeyConfigured` stays `false`). Type or paste the value into a silent prompt, never into a file or a command line:
   ```
   read -rs VALUE && printf '%s' "$VALUE" | az keyvault secret set --vault-name $KV -n arcgis-api-key --file /dev/stdin --query name -o tsv; unset VALUE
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
   It grants each identity its own secrets and creates the api and worker.
8. **Checks** (section 7).

### 4.2 Every later run

```
export NEXUS_API_IMAGE=... NEXUS_WORKER_IMAGE=... NEXUS_MIGRATE_IMAGE=...   # the images running now
az deployment group what-if --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
az deployment group create  --resource-group $RG --template-file infra/main.bicep --parameters $PARAMS
```
No password and no `NEXUS_VAULT_PLACEHOLDERS` are needed; `what-if` should show no change.

If a run fails with "unable to fetch secret" or "forbidden" on a Container App, the new role assignment had not reached Key Vault yet. Wait five minutes and run it again.

### 4.3 Prod (S7-05)

Not possible yet: `main.bicep` allows only `dev` (security review M2). **S7-05** adds `'prod'` back to `environmentName` and `infra/env/prod.bicepparam` back to the CI `bicep` job, once S7-02's checks have passed on dev. Then:

1. **When `rg-nexus-prod` is created, before anything is deployed,** assign the built-in policies with effect **Deny** on it: "Azure PostgreSQL flexible server should have public network access disabled" (or the current built-in with that meaning) and "Azure Key Vault should disable public network access". Find their ids with `az policy definition list --query "[?contains(displayName, 'public network access')].{name:name, displayName:displayName}" -o table`.
2. The same steps as 4.1, with `ENV=prod` and `infra/env/prod.bicepparam`. Prod has no placeholder: the three images must be set.
3. Separate prod Entra app registrations and a separate prod ArcGIS key (S7-05 step 2, `arcgis-key.md`).
4. The prod DATOMS contract key as `datoms-token` (prod runs `DATOMS_LIVE=true`; the worker refuses fixtures in prod). Only that key, never the provisional test key. In prod the first run lists four names in `NEXUS_VAULT_PLACEHOLDERS` (the three of 4.1 plus `datoms-token`).
5. Deploys to prod need a manual approval in the pipeline (S0-03, S7-05).

## 5. Secrets in Key Vault

The apps never see Key Vault directly: Container Apps resolves each secret through the private endpoint with the app's own managed identity and passes it in as an environment variable. Each identity may read **only its own secrets** (one role assignment per secret), so the API cannot read the DATOMS token and the worker cannot read the ArcGIS key or the administrator password.

| Secret | Written by | Read by | Becomes | Notes |
|---|---|---|---|---|
| `postgres-admin-password` | the template (first run, rotation) | `migrate` job; the ops container (`ops` identity) | `PGPASSWORD` | Server administrator. The job's `DATABASE_ADMIN_URL` (`postgresql://nexusadmin@<server>:5432/nexus?sslmode=verify-full`) has no password in it; the pg client takes `PGPASSWORD` |
| `database-url-api` | **by hand** from the ops container (4.1 step 4) | api | `DATABASE_URL` | `postgresql://nexus_api_login:<password>@<server fqdn>:5432/nexus?sslmode=verify-full`; port 5432, never 6432 |
| `database-url-worker` | **by hand** from the ops container (4.1 step 4) | worker | `WORKER_DATABASE_URL` | the same with `nexus_worker_login` |
| `arcgis-api-key` | **by hand** from the ops container (4.1 step 5, `arcgis-key.md`) | api | `ARCGIS_API_KEY` | Only when `arcgisKeyConfigured = true` (dev: after Q23) |
| `datoms-token` | **by hand** from the ops container (4.1 step 5, `runbook.md` section 12) | worker | `DATOMS_TOKEN` | Only when `datomsLive = true`: **prod only**, and only the contract key. Never in dev Key Vault (ADR 0005, Q7, Q77) |

Not a secret any more: the Application Insights connection string. Local authentication is off, so it cannot be used to send telemetry without an Entra token; it is a plain setting.

Every hand-made secret is created by the template with a random placeholder (`NEXUS_VAULT_PLACEHOLDERS`, first run only) and then written **only from the ops container** with the `ops` identity, which may write exactly those secrets (Key Vault Secrets Officer at secret scope) and read only `postgres-admin-password`. No person or group has a standing grant on the vault. A secret that was never created makes the deployment fail at its role assignment, before an app would fail to start. Rotation: `runbook.md` section 7.6 (new version from the ops container, then a new revision); the administrator password: section 6.

## 6. Changes and maintenance

- **Rotate the administrator password:** set a new value in `NEXUS_PG_ADMIN_PASSWORD` (as in 4.1 step 1, with `NEXUS_DEPLOY_APPS` unset and the current images exported), run the deployment, `unset` it. The template sets it on the server and writes the Key Vault secret. The apps do not use it; the migrate job reads the new value on its next run.
- **Rotate an app login password:** open the ops container (4.1 step 3), run the loop of 4.1 step 4 for that login (without the `CREATE ROLE` part), delete the container (4.1 step 6), then restart the app's active revision (`az containerapp revision restart`) or redeploy.
- **Add a hand-made secret later** (e.g. `datoms-token`): deploy once with `NEXUS_VAULT_PLACEHOLDERS=<that one name>` (an Owner runs it, section 2), `unset` it, then write the value from the ops container.
- **Turn password logins off** once Q103 (a) is built (apps and migrations sign in with Entra tokens): `postgresLocalLogins = false` in the parameter file and deploy. The migrate job then gets no `PGPASSWORD`, and neither the job nor the `ops` identity is granted `postgres-admin-password` any more. Remove the old grants by hand (check 7.4), then delete `database-url-*` and `postgres-admin-password`.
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
3. **Postgres:** `az postgres flexible-server show -g $RG -n $PG --query "{version:version, ha:highAvailability.mode, backup:backup.backupRetentionDays}"` says version 16; `az postgres flexible-server parameter show -g $RG -s $PG -n azure.extensions --query value` says `PG_TRGM` (no TimescaleDB); `ssl_min_protocol_version` is `TLSv1.2`, `require_secure_transport` is `on`, and `connection_throttle.enable` is `on`. **First deploy:** confirm `connection_throttle.enable` exists for version 16 (`az postgres flexible-server parameter list -g $RG -s $PG --query "[?name=='connection_throttle.enable']"`); this could not be checked without Azure. If it does not, delete the `connectionThrottle` resource from `postgres.bicep` and record it here.
4. **Role assignments and stale grants:** `az role assignment list -g $RG --include-inherited --all -o table` (and `az role assignment list --scope <secret id> -o table` per secret). Each identity has only the grants of section 5 plus AcrPull (and, for api and worker, Web PubSub Service Owner and Monitoring Metrics Publisher); `ops` has Secrets Officer on the hand-made secrets and Secrets User on `postgres-admin-password`, nothing else. **No person or group has a role on the Key Vault** (N5). Bicep only adds grants: **remove by hand** any assignment, firewall rule or private endpoint the templates no longer define (Azure deployment stacks could do this later).
5. **Key Vault references resolve through the private endpoint:** the api and worker revisions are `Running`, with no "unable to fetch secret" in their system logs. Key Vault has **no trusted-services bypass** (`bypass: 'None'` in `keyVault.bicep`, security review N4); keep it that way if this check passes on dev. If the references fail although the role assignments exist, record it here and ask before setting `AzureServices`. **Never enable public network access on Key Vault or PostgreSQL to work around a failure.**
6. The worker: `az containerapp show -g $RG -n ca-nexus-$ENV-worker --query "properties.template.containers[0].env[?name=='DATOMS_LIVE' || name=='DATOMS_MAX_SHARE_CEILING']"` says `false` and at most `0.1` in dev; min and max replicas are 1.
7. **Egress through the NAT gateway** (N7): `az network public-ip show -g $RG -n pip-nexus-$ENV-nat --query ipAddress -o tsv` matches the deployment output `egressIp`. Then two outbound calls must work:
   - the **worker**: one poll tick reaches DATOMS (prod) or, in dev on fixtures, the worker log shows the tick and the leader lock without errors; `az containerapp logs show -g $RG -n ca-nexus-$ENV-worker --tail 50`.
   - the **api**: an authenticated request (any `/v1` endpoint with a real Entra token) is not refused for a JWKS fetch error, which proves the api reaches `login.microsoftonline.com`.
   If either fails with a timeout, check that the subnet has the NAT gateway (check 2) before anything else.
8. No secret in the repository: `infra/` and the parameter files contain no password, key, token or connection string (security review, `docs/14`).
9. After S0-03 and S0-07, with real images: `GET https://<api>/health/live` is 200; the **public-IP check** of `docs/08` section 6 (Q46); `/docs` and `/openapi.json` answer 404 in prod. Once telemetry is wired: data arrives in Application Insights (the exporter must use the managed identity credential, section 9).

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
| Ops container | only while 4.1 steps 3 to 6 run | the same | per second; delete it after use |
| VNet, Key Vault, Storage, managed identities | free / standard / LRS | free / standard / ZRS | almost nothing at Nexus volumes |

Set Azure cost alerts per resource group (S10-02).

## 9. Choices made here, and what is still open

| Choice (default now) | Why | Open question |
|---|---|---|
| Apps sign in to Postgres with password logins kept in Key Vault; Entra auth is on but not used by the apps; `postgresLocalLogins` turns passwords off later | `@nexus/db` connects with a URL and has no Entra token support yet; `docs/06` section 9 prefers Entra managed identities | Q103 |
| **Private network in dev and prod**: VNet-integrated Container Apps, PostgreSQL and Key Vault only through private endpoints, Storage with no endpoint at all; the registry, Web PubSub, Log Analytics and the api ingress stay public (Entra only, or a public API) | Ahmed 2026-12-14 (Q104 (a)); prod reuses the tested module | Q104 (remaining: IP ranges, private registry) |
| Admin work inside the VNet through a temporary ops container (Container Instances) started from Cloud Shell, signed in as the `ops` managed identity (per-secret write, admin password read), deleted in the same session | The simplest path with no permanent jump host and no public endpoint; no personal token enters the container (N1) | — (record here if it does not work) |
| Hand-made secrets created as random placeholders by the template (`NEXUS_VAULT_PLACEHOLDERS`) | A role can only be scoped to an existing secret; this keeps the `ops` grant per secret instead of vault-wide | — |
| NSG on every subnet; NAT gateway (one fixed egress IP) on `snet-aca` and `snet-ops` | Least network access; Azure's default outbound access is being retired; a fixed IP is what a DATOMS allowlist needs | — |
| Subnets defined inside the VNet resource, not as child resources | A redeploy of the VNet never tries to remove a subnet that is in use | — |
| App Insights with local auth off and Monitoring Metrics Publisher for the api and worker | The connection string stops being a secret. **Follow-up for the telemetry task (S8-02):** pass `credential: new ManagedIdentityCredential(AZURE_CLIENT_ID)` to `@azure/monitor-opentelemetry` (`azureMonitorExporterOptions.credential`), or no telemetry arrives | — |
| CAF-style names (`kv-nexus-dev`), optional `uniqueSuffix`, tags `application`, `environment`, `managedBy` | Matches the examples in `docs/04` | Q105 |
| Dev sizes below `docs/12` section 5; dev PITR 7 days; no geo-redundant backup; purge protection prod only; log retention 30 / 90 days | Cost; dev has no real data | Q106 |
| No standing Key Vault grant for people; database-admin group not set in the files | Who operates the environment is Innovo's decision | Q107 (answer before the first deploy) |
| Static Web App in West Europe | Not offered in UAE North; static files only | Q108 |
| User-assigned identities, one per process, per-secret Key Vault access; principalType on every role assignment | Least privilege; grants exist before the apps start | — |
| Placeholder image pinned by digest, dev only | A public image must not change under us; prod must run real images | — |
