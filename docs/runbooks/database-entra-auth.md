# Runbook: database sign-in with Microsoft Entra (no passwords)

- **For:** the person who sets up or operates a Nexus environment in Azure (backend or DevOps).
- **Decision:** Q103, option (a), 2026-12-22: in Azure the API, the worker and the migrate job sign in to PostgreSQL as their **managed identities**, with Entra tokens. No database password is stored anywhere.
- **Code:** `db/src/entra-auth.ts` (`@nexus/db`). **Templates:** `infra/main.bicep` (`databaseAuth`, `postgresLocalLogins`, `postgresOpsAdmin`), `infra/modules/postgres.bicep`, `containerApps.bicep`, `migrateJob.bicep`. **Script:** `infra/scripts/db-entra-principals.sh`.
- **State (2026-12-22):** written and unit-tested before anyone had Azure access, then hardened after a security review the same day (URL allow-list, prod release rules, object ids, the set-up window). The Bicep compiles; **nothing here has run against a real Flexible Server**. Section 10 lists what must be confirmed on the first run. Record what differs in this file.
- **Secrets:** this file holds none, and this flow creates none. Never paste a token into a chat, a PR, a log or a file. Never run these commands with `--debug` or `set -x`.

Related: `azure-environment.md` (first run of an environment, the ops container), `docs/06` section 9 (roles and grants), `docs/12` section 6 (what a deployment must assert), `runbook.md` 7.7 (restore).

---

## 1. How it works

| Process | Managed identity | PostgreSQL role it signs in as | Member of | Created by |
|---|---|---|---|---|
| API | `id-nexus-<env>-api` | `id-nexus-<env>-api` | `nexus_api` only | The login: section 4 (script). The membership: the migrate job |
| Worker | `id-nexus-<env>-worker` | `id-nexus-<env>-worker` | `nexus_worker` only | The login: section 4 (script). The membership: the migrate job |
| Migrate job | `id-nexus-<env>-migrate` | `id-nexus-<env>-migrate` | `azure_pg_admin` (an Entra administrator of the server), `nexus_migrator` | Bicep; it creates the three Nexus roles and grants every membership itself |
| Ops container | `id-nexus-<env>-ops` | `id-nexus-<env>-ops` | `azure_pg_admin` (an Entra administrator), **only during the set-up window** | Bicep, while `postgresOpsAdmin` is true |

- The role name in PostgreSQL is the name of the identity. The grants stay on the three NOLOGIN roles of `db/roles.sql`; an identity only gets membership.
- **One grantor:** the migrate identity creates the three Nexus roles and grants all memberships (`bootstrapRoles` and `grantAppRoles` in `db/src/admin/role-bootstrap.ts`). The ops identity only creates the two login roles and grants nothing, so nothing in the database depends on it and it can stop being an administrator without any loss (section 4.1).
- **A sign-in:** the process asks the Azure identity endpoint for a token for its own identity (scope `https://ossrdbms-aad.database.windows.net/.default`) and sends it as the password of the new connection, inside TLS. The server checks the token only when a connection opens; open connections keep working after the token expires.
- **The token** lasts about an hour (Azure decides). `@nexus/db` keeps it in memory, gets a new one five minutes before it expires, never gives a new connection a token with less than a minute left, and never logs it. One cache per process: the pool, the API's LISTEN connection, the worker's leader-lock connection and the boot check share it.
- **Why the migrate job is an administrator:** a migration run creates the Nexus roles when they are missing, grants the memberships, changes rights on the database and on schema `public`, and then works as `nexus_migrator` (`db/src/admin/migrate.ts`; the role steps are in `db/src/admin/role-bootstrap.ts`). That needs what the password administrator had (`azure_pg_admin`). A login that is only a member of `nexus_migrator` cannot do the first part. This is the one **standing** administrator; `docs/08` section 6 records it and who may use it. The job's identity is used by nothing else, and the job can only go forward (`db/docker/migrate-job.mjs`).
- **Why the ops identity is an administrator during set-up:** only an Entra administrator can create the role of another identity, and the ops container is the one place a person can reach the server (no public endpoint, `azure-environment.md` 4.1 step 3). It is an administrator **only for the set-up window**: `postgresOpsAdmin` is `false` by default, is turned on for section 4, and is turned off again right after it (section 4.1). No personal sign-in enters the container.
- **People:** nobody signs in to the database in normal work. `postgresEntraAdmin` in the parameter file can add one Entra **group** as a further administrator for break-glass (Q107). The template always registers it as a group: a single user or a service principal cannot be put there.

### Settings (`docs/04` "Environment variables")

| Setting | Where | Value in Azure |
|---|---|---|
| `DATABASE_AUTH` | api, worker, migrate job | `entra`. Unset or `password` means "use the connection string as it is": local, tests and CI are unchanged |
| `DATABASE_URL`, `WORKER_DATABASE_URL`, `DATABASE_ADMIN_URL` | one each | `postgresql://<identity name>@<server>.postgres.database.azure.com:5432/nexus?sslmode=verify-full`: the role name, **no password**. A plain setting, not a secret. Allowed query parameters: `sslmode=verify-full` (exactly once), and optionally `application_name` and `connect_timeout` |
| `AZURE_CLIENT_ID` | api, worker, migrate job | The client id of the app's user-assigned identity (the templates set it). `DATABASE_ENTRA_CLIENT_ID` wins over it when set; with neither, the system-assigned identity is used |
| `DATABASE_API_LOGIN`, `DATABASE_WORKER_LOGIN` | migrate job only | The names of the api and worker identities (their logins in PostgreSQL). The job makes them members of `nexus_api` and `nexus_worker`, and of nothing else. Required with `DATABASE_AUTH=entra`, and refused without it. Letters, digits, `-` and `_`, starting with a letter or a digit, at most 63 characters (one rule, `LOGIN_NAME` in `db/src/admin/role-bootstrap.ts`; the set-up script and `release.mjs` hold copies that a test keeps equal); not a Nexus or server role; two different names. Read only for `up`: taking a migration back grants nothing |
| `DATABASE_PASSWORD_ADMIN_LOGIN` | migrate job only, optional | The password administrator login (`nexusadmin`). The template sets it only while the server has one (`postgresLocalLogins = true`) and the job signs in with Entra. The job then makes that login a member of the three Nexus roles WITH ADMIN OPTION where it is not yet, so the way back of section 7 can grant them and can migrate as `nexus_migrator`. **It may only name the real administrator:** the job refuses, before it changes anything, a login that cannot log in or is not a member of `azure_pg_admin`, and a login of the api or the worker; `release.mjs check` asks Azure and refuses a name that is not the `administratorLogin` of the server with password logins on, and refuses the setting on prod outside the way back. Never set it by hand. Not set (prod, and dev after section 6): nothing is granted, and the job takes back the memberships an earlier run gave (section 7 step 3) |

With `DATABASE_AUTH=entra` the process refuses to start when the URL holds a password, names no user or no database, does not have `sslmode=verify-full` exactly once, points at a host that is not `<server>.postgres.database.azure.com` (a token must never go to another host), or holds **any other query parameter** than `application_name` and `connect_timeout`. The last rule is an allow-list on purpose: parameters such as `connectionString`, `host`, `sslrootcert`, `sslcert`, `sslkey` and `options` could move the connection to another server or change which server is trusted. The connection is then built from the checked parts only (host, port, user, database, TLS with certificate and name check, the token), never from the raw URL.

The API and the worker make one connection at start-up (the boot check): an identity that cannot get a token, or has no role yet, stops the start there with a message that holds no token and no address. In dev and prod the boot check also refuses a login that is a superuser, a member of `nexus_migrator` or of `azure_pg_admin`, or has `CREATEROLE`, `CREATEDB`, `REPLICATION` or `BYPASSRLS`. Both apps write how they sign in to the start-up log (`sign-in: Microsoft Entra token ...`), and a **warning** when `APP_ENV=prod` signs in with a password.

## 2. What the templates do

`databaseAuth = 'entra'` is the default of `main.bicep` and is written in both parameter files.

- `postgres.bicep` turns Entra authentication on and makes the **migrate** identity an Entra administrator of the server, plus the **ops** identity while `postgresOpsAdmin` is true, plus the optional break-glass group.
- `containerApps.bicep` gives the api and the worker `DATABASE_AUTH=entra` and a database URL without a password. They have **no database secret in Key Vault**: `database-url-api` and `database-url-worker` are not created, not referenced and not granted.
- `migrateJob.bicep` gives the job `DATABASE_AUTH=entra`, `AZURE_CLIENT_ID`, a URL that names its identity, and `DATABASE_API_LOGIN` / `DATABASE_WORKER_LOGIN` (the names of the api and worker identities). It gets **no `PGPASSWORD`** and no grant on `postgres-admin-password`.
- `postgresLocalLogins` decides whether the server accepts password logins at all. **`prod.bicepparam` says `false`: the prod server is created without a password administrator and never accepts a password.** The default in `main.bicep` is `true` only so the way back (section 7) and a dev set-up with a bootstrap password keep working; `dev.bicepparam` states its own value. With `true`, the server has an administrator password, kept in Key Vault as `postgres-admin-password` and used by nothing in normal work.
- `infra/scripts/release.mjs` checks before every release (and in `check`), and changes nothing when a check fails:
  - each database URL is a plain setting that follows the same rules as the code (an Azure PostgreSQL host, a role name, no password, `sslmode=verify-full` once, no parameter outside the allow-list), and no `PGPASSWORD` is set with `DATABASE_AUTH=entra`;
  - the api, the worker and the migrate job use the **same** `DATABASE_AUTH`;
  - with `DATABASE_AUTH=entra`, the job's `DATABASE_API_LOGIN` and `DATABASE_WORKER_LOGIN` are exactly the logins in the api's and the worker's database URL, so the job cannot be told to make anything else a member;
  - **prod:** all three use `DATABASE_AUTH=entra`, and the server refuses password logins (`authConfig.passwordAuth` is `Disabled`; a read-only `az postgres flexible-server list`);
  - the two prod rules can be lifted only with `ALLOW_DATABASE_PASSWORD_MODE=true` in the shell of the release, for the way back of section 7. The script then prints a loud warning with what it accepted. Never set it in a workflow file or leave it in a shell.

## 3. What must exist first

1. The platform is deployed (`azure-environment.md` 4.1 step 1) **with the set-up window open**: `export NEXUS_PG_OPS_ADMIN=true` in the deploy shell for that one deploy (the parameter files read it into `postgresOpsAdmin`), and `unset NEXUS_PG_OPS_ADMIN` right after. Check that the server lists both identities as administrators:
   ```
   az postgres flexible-server ad-admin list -g "$RG" -s "$PG" -o table
   ```
   It must show `id-nexus-$ENV-migrate` and `id-nexus-$ENV-ops` (type `ServicePrincipal`), and the break-glass group if one is set (type `Group`).
2. The ops container is open and signed in as the ops identity, with `psql` 16 installed (`azure-environment.md` 4.1 step 3). The script is mounted at `/mnt/ops/db-entra-principals.sh`. Have the two principal ids ready (Cloud Shell): `az deployment group show -g "$RG" -n <name> --query "properties.outputs.{api: apiIdentityPrincipalId.value, worker: workerIdentityPrincipalId.value}"`. They are ids, not secrets.
3. **Do the first step of section 4 before the first run of the migrate job.** With `DATABASE_AUTH=entra` the job stops with "the database logins of the managed identities are not set up yet" while a login is missing, so the order cannot go wrong.

## 4. One-time setup per environment

Four steps, in this order: **logins (ops container), migrate job, check (ops container), apps.**

**Step 1: the two logins.** In the ops container:

```
API_OBJECT_ID=<apiIdentityPrincipalId> WORKER_OBJECT_ID=<workerIdentityPrincipalId> \
  bash /mnt/ops/db-entra-principals.sh "$ENV" create
```

Both ids are **required**. A role is bound to an identity by its object id, never by its name: a name is not unique in a tenant, so a look-up by name could bind the role to another identity that somebody gave the same name.

With a `uniqueSuffix`, set `PGFQDN=<server>.postgres.database.azure.com` first. The script gets a token for the ops identity (kept in `PGPASSWORD` of that shell only, never shown), clears `PGOPTIONS`, `PGSERVICE`, `PGSERVICEFILE` and `PGHOSTADDR`, runs `psql -X` (no `~/.psqlrc`), connects to the `postgres` database as `id-nexus-$ENV-ops`, and runs only this (it only adds what is missing, so it is safe to run again):

```sql
-- A login role for each app identity, bound to its object id: a managed identity ('service'),
-- not an administrator, no MFA (not a person)
SELECT pgaadauth_create_principal_with_oid('id-nexus-<env>-api', '<API_OBJECT_ID>', 'service', false, false);
SELECT pgaadauth_create_principal_with_oid('id-nexus-<env>-worker', '<WORKER_OBJECT_ID>', 'service', false, false);
```

- **It creates no other role and grants nothing.** The ops identity must never be the grantor of a membership: PostgreSQL refuses to drop a role that is one, and a forced removal revokes what it granted.
- The script never uses `pgaadauth_create_principal` (the look-up by name).
- These statements are **not** in `db/migrations`, `db/roles.sql` or the seeds, on purpose: they are server-wide (Q73, `pnpm db:check` refuses them there), and they name identities of one environment.
- It must end with `logins ready: ...`. At this point the logins are members of nothing.

**Step 2: the migrate job** (from Cloud Shell, `azure-environment.md` 4.1 step 4). Where the database is already marked, it first checks `APP_ENV` and `--confirm-database` against the marker and stops with nothing changed when they do not fit (on the very first run there is no marker and no `nexus_migrator` to read it with, so that check comes right after the roles exist). Then, as its own identity, it creates the three Nexus roles when they are missing, makes itself a member of `nexus_migrator` only, and only where it may not yet `SET ROLE` to it (PostgreSQL 16 gives the creator of a role the right to grant it, not the right to use it; the job never works as `nexus_api` or `nexus_worker`). It then checks `APP_ENV` against the marker once more as `nexus_migrator`, **before any grant**, so a run that is refused only here leaves the three roles and the database rights and no membership. Then it runs:

```sql
GRANT nexus_api    TO "id-nexus-<env>-api";      -- the name in DATABASE_API_LOGIN
GRANT nexus_worker TO "id-nexus-<env>-worker";   -- the name in DATABASE_WORKER_LOGIN
```

only where the membership is missing, so every later run grants nothing (its log says `granted nexus_api to the api login` the first time). The two names are checked strictly before the job connects and are quoted by PostgreSQL (`format('%I')`). The job grants nothing else to them. When `DATABASE_PASSWORD_ADMIN_LOGIN` is set its log also says one of: `granted ADMIN OPTION on ... to the administrator login`, `the administrator login already holds ADMIN OPTION on the Nexus roles: nothing granted`, or `the login named by DATABASE_PASSWORD_ADMIN_LOGIN was not found on this server: nothing granted`.

**Step 3: check.** In the ops container, with the same two ids: `... bash /mnt/ops/db-entra-principals.sh "$ENV" check`. It must print `ready: ...`. Where the server has a password administrator (dev while `postgresLocalLogins = true`, and during the way back), put `PASSWORD_ADMIN_ROLE=nexusadmin` in front: `check` fails for every other member of a Nexus role, and that login is one on purpose until section 7 step 3.4 is done. The check fails, and names the reason, unless each app login:

- exists, can log in, and is an Entra login of the server **bound to the expected object id**;
- is **not** an Entra administrator and not a superuser, and has none of `CREATEROLE`, `CREATEDB`, `REPLICATION`, `BYPASSRLS`;
- is a member of its one Nexus role and of nothing else, **granted by the migrate identity** (and the ops identity is the grantor of no membership of a Nexus role):

| Login | Member of | Granted by |
|---|---|---|
| `id-nexus-<env>-api` | `{nexus_api}` and nothing else | `id-nexus-<env>-migrate` |
| `id-nexus-<env>-worker` | `{nexus_worker}` and nothing else | `id-nexus-<env>-migrate` |
| `id-nexus-<env>-migrate` | `azure_pg_admin`, `nexus_migrator` | itself |

**Step 4: deploy the apps** (`azure-environment.md` 4.1 step 7). The proof that it works:

1. The migrate job ends `Succeeded`, and its log says `database sign-in: Microsoft Entra token (user-assigned managed identity)`.
2. The worker log says `sign-in: Microsoft Entra token (user-assigned managed identity)` and it takes the leader lock; the API answers `/health/live` and a signed-in request works.
3. From an ops container, while the window is open (the container of the set-up was deleted before the apps were deployed: create a new one as in `azure-environment.md` 4.1 step 3 and delete it right after; a token as in section 9): `SELECT usename, application_name FROM pg_stat_activity WHERE datname = 'nexus';` shows `id-nexus-<env>-api` and `id-nexus-<env>-worker`, and no `nexusadmin`.
4. No secret named `database-url-*` exists in Key Vault, and no app has a `PGPASSWORD`.
5. `node infra/scripts/release.mjs check` passes (it reads the server from Azure: on prod that password logins are off, and wherever the job names a password administrator, that the name is the administrator login of the server).

### 4.1 Close the set-up window

Do this as soon as the proofs hold, the same day. Until it is done, anyone who may assign or use the ops identity can become an administrator of the database (`docs/08` section 6).

1. Deploy once more **without** `NEXUS_PG_OPS_ADMIN` (`postgresOpsAdmin` is then `false`; `azure-environment.md` 4.2). Bicep never removes an administrator, so this alone changes nothing on the server; it only stops the template from putting the ops identity back.
2. Remove the administrator by hand (an Owner, Cloud Shell): `az postgres flexible-server ad-admin delete -g "$RG" -s "$PG" --object-id "$(az deployment group show -g "$RG" -n <name> --query properties.outputs.opsIdentityPrincipalId.value -o tsv)" --yes`.
3. Check: `ad-admin list` (section 3) shows the migrate identity and the group only.
4. Restart the worker and then the API (`release.md`), and see both start and sign in. Then start the migrate job once; it must end `Succeeded` and grant nothing.

**Closing the window loses nothing:** the ops identity created only the two login roles and is the grantor of no membership (step 3 of section 4 checks exactly that), so nothing in the database depends on it. A test on PostgreSQL 16 keeps this true (`db/test/entra-app-roles.test.ts`: after the grants by the migrate login, a plain `DROP ROLE` of the ops stand-in succeeds and both memberships stay).

**Do step 2 on dev first and verify (steps 3 and 4), then on prod.** What the Azure command does to the PostgreSQL role of a removed administrator has not been seen on a real server yet (section 10 item 9). If the command is refused, leave the administrator in place, keep `postgresOpsAdmin` false, and tell the backend owner.

To open the window again later (a re-created identity, section 7): section 3 item 1, the work, then 4.1 again.

## 5. An environment whose roles already exist

If the migrate job stops with "Could not make this login a member of nexus_migrator: permission denied to grant role ... This login must hold ADMIN OPTION on the Nexus roles" (it is the first thing the job does with the roles, so this is the message to expect; the same cause later reads "Could not make the login named by DATABASE_API_LOGIN a member of nexus_api ..."), another login created `nexus_migrator`, `nexus_api` and `nexus_worker`: the password administrator, on an environment that was first migrated in the password mode. Nothing was changed by that run. PostgreSQL 16 lets only a role that holds ADMIN OPTION on a role grant it, and the creator has that. That login hands the right to the **migrate** identity once. In the ops container, with password logins still on:

```
unset PGOPTIONS PGSERVICE PGSERVICEFILE PGHOSTADDR
export PGPASSWORD="$(az keyvault secret show --vault-name "$KV" -n postgres-admin-password --query value -o tsv)"
psql -X "host=$PGFQDN dbname=postgres user=nexusadmin sslmode=verify-full sslrootcert=system require_auth=scram-sha-256" \
  -c "GRANT nexus_migrator, nexus_api, nexus_worker TO \"id-nexus-${ENV}-migrate\" WITH ADMIN OPTION"
unset PGPASSWORD
```

Then start the migrate job again (a plain `GRANT ... WITH ADMIN OPTION` also lets the migrate identity `SET ROLE` to them, so the job has nothing left to grant to itself). **On such a server the password administrator stays a member of the three roles for good:** it is their creator, PostgreSQL recorded that membership itself, and the job takes back only what the job granted. So `db-entra-principals.sh check` must always be run with `PASSWORD_ADMIN_ROLE=nexusadmin` there, also after password logins are off; the only way to be rid of it is to build the server again. This case cannot happen on prod as the templates stand: its server never had a password administrator, so the migrate identity creates the roles on its first run.

If the environment used password logins before, remove them once the apps run with Entra: `DROP ROLE nexus_api_login, nexus_worker_login;` and delete the secrets `database-url-api` and `database-url-worker` (and their role assignments, `azure-environment.md` check 7.4).

## 6. Password logins are off

**Prod:** `prod.bicepparam` says `postgresLocalLogins = false` from the first deploy, so the server is created without a password administrator, and `release.mjs` refuses a prod release while `authConfig.passwordAuth` is not `Disabled`. There is nothing to turn off; only check it (step 2).

**An environment that was set up with password logins** (dev with `postgresLocalLogins = true`, or after the way back): once the proofs of section 4 hold,

1. In `infra/env/<env>.bicepparam` set `param postgresLocalLogins = false` (a PR), then deploy as in `azure-environment.md` 4.2.
2. Check: `az postgres flexible-server show -g "$RG" -n "$PG" --query "authConfig"` says `passwordAuth: Disabled`, `activeDirectoryAuth: Enabled`.
3. The template no longer grants the ops identity `postgres-admin-password`. Bicep never removes a grant: remove the old role assignment on that secret by hand (`azure-environment.md` check 7.4). Keep the secret itself: it is the administrator password for the way back, and no identity can read it any more.
4. Release once more (or restart the worker, then the API) and repeat the proofs of section 4. A password sign-in must now fail: from the ops container, `psql -X "host=$PGFQDN dbname=nexus user=nexusadmin sslmode=verify-full sslrootcert=system" -c "select 1"` is refused (answer the password prompt with anything).

## 7. The emergency way back

Use it only when Entra sign-in itself is broken (an Azure incident, a deleted identity) and the apps are down. Each step is a normal deploy; none needs a change of code.

1. **Password logins on, with a new administrator password.** In the parameter file set `postgresLocalLogins = true`; in the deploy shell set `NEXUS_PG_ADMIN_PASSWORD` to a new random value (`azure-environment.md` 4.1 step 1 shows how, never typed or shown); keep `databaseAuth = 'entra'`; deploy with the current images; `unset` the variable. The template sets the administrator login and password on the server and stores the password as a new version of `postgres-admin-password`. If the Entra side still works for some processes, nothing else changes. On prod this is the first time the server gets a password administrator (section 10 item 7).
   **1a. Start the migrate job once, still with `databaseAuth = 'entra'`.** With password logins on, the template gives the job `DATABASE_PASSWORD_ADMIN_LOGIN`, and the job (as the migrate identity, the creator of the Nexus roles) gives `nexusadmin` ADMIN OPTION on `nexus_migrator`, `nexus_api` and `nexus_worker`; its log says `granted ADMIN OPTION on ... to the administrator login`. PostgreSQL 16 lets nobody else do this. On dev (password logins on from the start) every migrate run has already done it. **On prod this needs the migrate identity to sign in with Entra one more time.** If Entra is down for that identity too, the way back cannot be finished on a server that never had a password administrator (section 10 item 11): restore service through Azure support, or restore the database to a new server (`runbook.md` 7.7).
2. **Apps on password logins.** Run `infra/scripts/deploy-with-placeholders.sh $ENV database-url-api,database-url-worker` (an Owner, as on a first run). Open the ops container as in `azure-environment.md` 4.1 step 3, **with `app-logins.sh` mounted** instead of the set-up script: `--secrets app-logins.sh="$(cat infra/scripts/app-logins.sh)" --secrets-mount-path /mnt/ops`. In it, run `bash /mnt/ops/app-logins.sh $ENV create`: it creates `nexus_api_login` and `nexus_worker_login`, members of one role each, and writes the two URLs to Key Vault. It signs in as `nexusadmin`, which may grant the Nexus roles because the migrate job gave it ADMIN OPTION on them (step 1a). Delete the container in the same Cloud Shell session. Then set `databaseAuth = 'password'` in the parameter file (the template refuses that value while `postgresLocalLogins` is `false`) and deploy: the apps read `DATABASE_URL` and `WORKER_DATABASE_URL` from Key Vault again and the migrate job gets `PGPASSWORD`. On prod, every release and `release.mjs check` in this state needs `ALLOW_DATABASE_PASSWORD_MODE=true` in the shell (it prints a warning each time), and both apps log a warning at every start.
3. **Back to Entra** when the cause is fixed, in this order:
   1. `databaseAuth = 'entra'`, deploy, proofs of section 4.
   2. Drop the two login roles and the two secrets (section 5, last paragraph).
   3. Section 6 again (`postgresLocalLogins = false`). The template then no longer gives the job `DATABASE_PASSWORD_ADMIN_LOGIN`.
   4. **Take the Nexus roles back from the password administrator.** Start the migrate job once. Signed in as the migrate identity, with no administrator login named, it runs `REVOKE nexus_migrator FROM nexusadmin GRANTED BY "id-nexus-<env>-migrate"`, and the same for `nexus_api` and `nexus_worker` (each membership it granted WITH ADMIN OPTION, one by one, never with `CASCADE`). The **whole membership** goes, not only the right to grant: a plain member of `nexus_migrator` could still `SET ROLE` to it and work as the owner of every table. The log says `took the membership of nexus_api (with ADMIN OPTION) back from a login that DATABASE_PASSWORD_ADMIN_LOGIN no longer names`, once per role. Only the grantor can take a grant back and nobody can sign in as the migrate identity by hand, which is why the job does it.
      - **If the log says `NOT taken back: ...`**, a password login of step 2 (`nexus_api_login`, `nexus_worker_login`) still exists: `nexusadmin` granted it its role, and PostgreSQL does not take a membership away while grants made with it stand. The migration itself still succeeds, and the line comes back on every run until this is repaired. Only `nexusadmin` can drop those two logins, and with password logins off it cannot sign in. So: **turn password logins on again** (sub-step 3 the other way round: `postgresLocalLogins = true` and a new `NEXUS_PG_ADMIN_PASSWORD`, as in step 1), **drop the two logins** (sub-step 2), **turn password logins off** (sub-step 3), then start the job again. That is why sub-step 2 comes before sub-step 3.
      - Until this is done, a login that cannot be used any more (password logins are off) is still a member of `nexus_migrator` and may grant it; it becomes usable the moment password logins are turned on again. `db-entra-principals.sh check` without `PASSWORD_ADMIN_ROLE` fails while it is so (`nexusadmin: is a member of nexus_migrator WITH ADMIN OPTION ...`), whenever the set-up window is next open.
   5. `unset ALLOW_DATABASE_PASSWORD_MODE`. A release without that variable must pass before the way back counts as closed.

A broken release is not a reason for this: use the way back of `release.md` section 5. A lost identity is repaired faster by a redeploy of the template (the identities are in `identities.bicep`) followed by section 4: a re-created identity has a **new** object id, so open the set-up window (section 3 item 1), drop its old role (`DROP ROLE "id-nexus-<env>-api";`), let the script create it again with the new id, and close the window (4.1). `check` reports a role that is bound to another object id than the expected one.

## 8. Rotation

**There is nothing to rotate.** No database password of an app exists; Azure issues and renews the tokens. The 90-day rotation of `database-url-api` and `database-url-worker` (`runbook.md` 7.6) ends with this change.

- The administrator password (`postgres-admin-password`) exists only for the way back. While password logins are off it cannot be used. Rotate it when section 7 is used (step 1 does that), not on a schedule.
- Restarting an app is never needed for a token: every new connection gets a valid one.

## 9. Checks and problems

A token for ad-hoc `psql` in the ops container (as the ops identity, so only while the set-up window is open; it lasts about an hour; `unset PGPASSWORD` when done). Always `psql -X`, and clear the variables that could send `psql` somewhere else:

```
unset PGOPTIONS PGSERVICE PGSERVICEFILE PGHOSTADDR
export PGPASSWORD="$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)"
ADMIN="host=$PGFQDN dbname=nexus user=id-nexus-$ENV-ops sslmode=verify-full sslrootcert=system"
psql -X "$ADMIN" -c "SELECT current_user"
```

| What you see | Meaning | Do |
|---|---|---|
| Start-up stops with `Could not get a Microsoft Entra token for the database sign-in (DATABASE_AUTH=entra): CredentialUnavailableError` | The app has no usable managed identity | Check the identity is assigned to the app and `AZURE_CLIENT_ID` is its client id (`az containerapp show ... --query identity`). Redeploy the template |
| The same with `AuthenticationError`, or `AggregateAuthenticationError` | Entra refused the token request | Usually a wrong client id, or the identity was deleted and re-created. Redeploy, then section 4 |
| `password authentication failed for user "id-nexus-<env>-api"` (SQLSTATE 28P01), or `role ... does not exist` (28000) | The server knows no Entra role for this identity, or the role belongs to an older identity with the same name | Section 4 (`check`, then `create`; drop a stale role first) |
| `Database check failed: The database login ... is a member of nexus_migrator` (or `... of azure_pg_admin`, or `... has CREATEROLE ...`) | An app identity got a wrong membership or attribute, or is an administrator of the server | Open the set-up window; `REVOKE <role> FROM "<login>";` or `ALTER ROLE "<login>" NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;`; an app identity must never be in `ad-admin list`. Then `check` |
| `DATABASE_URL must not hold a password when DATABASE_AUTH=entra`, `... must point at <server>.postgres.database.azure.com ...`, `... must use sslmode=verify-full ...`, `... may have only these query parameters, each once: ...` | A hand-made setting | Remove it; the templates write these settings. `release.mjs` refuses unknown settings |
| The migrate job stops with `the database logins of the managed identities are not set up yet` | Step 1 of section 4 was not done on this server, or an identity was re-created under a new name | Section 4 step 1, then start the job again |
| The migrate job stops with `DATABASE_API_LOGIN is required ...` or `... must be the name of a managed identity` | The job was not deployed by the template, or a setting was changed by hand | Redeploy the template; `release.mjs check` |
| The migrate job stops with `Could not make this login a member of nexus_migrator: permission denied to grant role ...` (or, later in the same run, `Could not make the login named by ... a member of ...`, `Could not give the login named by DATABASE_PASSWORD_ADMIN_LOGIN ADMIN OPTION on ...`) | The migrate identity does not hold ADMIN OPTION on the Nexus roles: another login created them | Section 5 |
| The migrate job stops with `The login named by DATABASE_PASSWORD_ADMIN_LOGIN is not an administrator login of this server`, or `DATABASE_PASSWORD_ADMIN_LOGIN must not be the login of the api or the worker`; `release.mjs`: `DATABASE_PASSWORD_ADMIN_LOGIN must be the administrator login of <server>, with password logins on` | The setting was changed by hand, or names a login that is not the password administrator. Nothing was granted | Redeploy the template (it sets the name only while the server has a password administrator). Treat a hand-made value as an incident: `docs/08` section 6 |
| The migrate job stops before any change with a message about `APP_ENV`, the environment marker or `--confirm-database` | The job points at a database of another environment, or at one it has never migrated | `db/README.md` (the marker); nothing was changed, not even the roles, when the database was already marked |
| `check` says `<login>: is a member of nexus_migrator WITH ADMIN OPTION, granted by ...` (or of `nexus_api`, `nexus_worker`) | A role other than the migrate identity and the app login is a member of a Nexus role. The password administrator is one while the server has password logins (dev, the way back) | While password logins are on: run `check` with `PASSWORD_ADMIN_ROLE=nexusadmin`. After they are off: section 7 step 3.4 (the job takes it back). On a server whose roles the password administrator created (section 5) the creator's membership stays for good: always run `check` with `PASSWORD_ADMIN_ROLE` there, or build the server again. `nexus_api_login` or `nexus_worker_login`: section 5, last paragraph. Anybody else: an incident, `docs/08` section 6 |
| `check` says `its membership of ... must be granted by ...` or `<ops>: is the grantor of a membership` | Somebody granted a role by hand | As the grantor (window open): `REVOKE <role> FROM "<login>";`, start the migrate job (it grants it again), then `check` |
| `release.mjs`: `DATABASE_AUTH must be entra in prod`, `must sign in to PostgreSQL the same way`, `password logins are not off on <server>`, `DATABASE_PASSWORD_ADMIN_LOGIN must not be set in prod` | Prod is not in the state this runbook requires | Deploy the template with `databaseAuth = 'entra'` and `postgresLocalLogins = false`. Only during the way back: `ALLOW_DATABASE_PASSWORD_MODE=true` |
| The script says `API_OBJECT_ID and WORKER_OBJECT_ID are required`, or `check` says `is bound to another object id` | The ids are missing, or the role belongs to an older identity of the same name | Section 3 item 2 for the ids; section 7, last paragraph, for a stale role |
| The migrate job fails with `permission denied` or `must be owner of database` | The migrate identity is not an administrator of the server | Section 3 item 1 (`ad-admin list`); redeploy the template |
| Sign-ins fail about an hour after a start, new connections only | Should not happen (tokens are renewed); it would mean the identity endpoint is failing | The log shows `DatabaseAuthError` with the class of the Azure error. If Azure is at fault and it lasts, section 7 |

Server-side sign-in failures are in Log Analytics (`AzureDiagnostics | where ResourceProvider == "MICROSOFT.DBFORPOSTGRESQL" and Message contains "authentication failed"`).

## 10. Not yet checked on a real server

Nothing below could be tested without Azure. Confirm each on the first run on dev and record the result here.

1. A user-assigned managed identity can be an Entra administrator through Bicep (`principalType: 'ServicePrincipal'`, `principalName` = the identity name), two of them plus a group, and they deploy one after the other without a conflict.
2. The ops identity, as that administrator, may run `pgaadauth_create_principal_with_oid` from the `postgres` database. The migrate identity, as an administrator that is not a superuser, may `CREATE ROLE` the three Nexus roles and then grant them (PostgreSQL 16: the creator holds ADMIN OPTION).
3. `pgaadauth_create_principal_with_oid(<name>, <object id>, 'service', false, false)` accepts the principal id of a user-assigned managed identity, and `pgaadauth_list_principals(false)` returns columns named `rolname`, `objectId` and `isAdmin` (the check reads them without regard to case; if a name differs, the check says `is not an Entra login of this server` for a login that is one).
4. The migrate identity can do what `migrate()` does on a database created by the template: `GRANT`/`REVOKE` on the database and on schema `public`, `SET ROLE nexus_migrator`, the migrations, `roles.sql`, the seeds. **The creator case in particular:** on a new server the migrate identity creates the three roles itself, and PostgreSQL 16 then makes it a member WITH ADMIN OPTION but without the right to `SET ROLE` (`pg_auth_members`: `admin_option` true, `set_option` false). The job therefore grants itself the plain membership of `nexus_migrator` (that role only) where `pg_has_role(current_user, 'nexus_migrator', 'SET')` is false, and only then does `SET ROLE nexus_migrator`. A test does exactly this with a `CREATEROLE` stand-in (`db/test/entra-app-roles.test.ts`); confirm that the first job run on dev gets past `SET ROLE` and that a second run grants nothing. (The same question was open for the password administrator: `docs/12` section 6, "Real Flexible Server check".)
5. `az account get-access-token --resource-type oss-rdbms` works for the ops identity inside the ops container, and `psql` accepts the token through `PGPASSWORD`.
6. The token lifetime the server accepts, and that connections opened earlier stay usable after it (documented by Microsoft; watch the worker for a day).
7. A server **created** with `passwordAuth: Disabled` and no administrator login (prod), and giving it an administrator login and password later (section 7 step 1). Also `passwordAuth: Disabled` on a server that was created with an administrator password (dev).
8. After a point-in-time restore to a new server (`runbook.md` 7.7): the roles and memberships come with the backup; the Entra administrators and the app settings come from the template pointing at the new server.
9. What `az postgres flexible-server ad-admin delete` does to the PostgreSQL role of the removed administrator (section 4.1). Nothing depends on the ops role any more, so either outcome is safe; record which one it is.
10. `az postgres flexible-server list -g <rg> --query "[].{name: name, passwordAuth: authConfig.passwordAuth, administratorLogin: administratorLogin}"` returns `Disabled` / `Enabled` in the second field and the name of the password administrator in the third (`release.mjs` reads them for dev and prod). If `administratorLogin` is not empty on a server that was created without one (prod), record what it holds: `release.mjs` uses it only where the job names an administrator login.
11. The emergency way back on prod, section 7 step 1a: the migrate job gives `nexusadmin` ADMIN OPTION on the Nexus roles only when the template names that login, and prod has none until step 1. So on prod the way back still needs one sign-in of the migrate identity with Entra after password logins are turned on. Confirm on dev that (a) the job logs the three grants on its first run with password logins on, and (b) `app-logins.sh create` and a migrate run in the password mode then work as `nexusadmin`. A way back that survives a total Entra outage on prod would need the password administrator to exist there in advance, which the security review ruled out (M2).
12. The password administrator is a member of `azure_pg_admin` and can log in (`SELECT rolcanlogin, pg_has_role(oid, 'azure_pg_admin', 'MEMBER') FROM pg_roles WHERE rolname = 'nexusadmin'`): the job refuses to give ADMIN OPTION to a login that is not. Confirm with the first dev run (its log says `granted ADMIN OPTION on ... to the administrator login`).
13. Taking the memberships back (section 7 step 3.4): after `postgresLocalLogins = false` on dev, the next job run logs `took the membership of ... (with ADMIN OPTION) back ...` three times, `nexusadmin` is then a member of no Nexus role (`SELECT roleid::regrole FROM pg_auth_members WHERE member = 'nexusadmin'::regrole` shows `azure_pg_admin` and no `nexus_*`), and the run after that logs nothing about it. Also that the Azure administrator, which is not a superuser, may `REVOKE ... GRANTED BY` its own grant.
14. `db-entra-principals.sh check` and the members of the Nexus roles: on a real server nobody but the migrate identity, the two app logins and (named with `PASSWORD_ADMIN_ROLE`) the password administrator is a member of `nexus_migrator`, `nexus_api` or `nexus_worker`. If Azure itself puts a role of its own there (for example `azure_pg_admin`), `check` reports it: record its name here and add it to the exceptions of the script in a PR; do not ignore the line.
