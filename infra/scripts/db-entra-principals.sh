#!/usr/bin/env bash
# Creates and checks the PostgreSQL roles of the Nexus managed identities, so the api, the worker and the
# migrate job sign in with Microsoft Entra tokens and no password (Q103 (a)). Runs INSIDE the ops
# container, signed in as the ops managed identity, which infra/modules/postgres.bicep makes an Entra
# administrator of the server (docs/runbooks/database-entra-auth.md sections 3 and 4):
#
#   API_OBJECT_ID=<id> WORKER_OBJECT_ID=<id> bash /mnt/ops/db-entra-principals.sh <env> create
#   API_OBJECT_ID=<id> WORKER_OBJECT_ID=<id> bash /mnt/ops/db-entra-principals.sh <env> check
#
# API_OBJECT_ID and WORKER_OBJECT_ID are the principal (object) ids of the api and worker identities: the
# deployment outputs apiIdentityPrincipalId and workerIdentityPrincipalId. They are REQUIRED. A role is
# bound to an identity by its object id, never by its name: a name is not unique in a tenant, so a lookup
# by name could bind the role to another identity that somebody named the same (security review L2).
#
# `create` (once per environment, before the first migration) is safe to run again: it only adds what is
# missing. It creates ONE thing: a login role for the api identity and one for the worker identity
# (pgaadauth_create_principal_with_oid: not an administrator). It grants nothing and creates no other role,
# so the ops identity is never the grantor of anything and can stop being an administrator afterwards
# without any loss. The migrate job does the rest as its own identity: it creates the three Nexus roles
# and makes each login a member of its ONE role (db/src/admin/role-bootstrap.ts, grantAppRoles).
# `check` (after the first run of the migrate job, and any time the set-up window is open) fails unless each
# app login exists, can log in, is bound to the expected object id, is not an administrator, has none of
# SUPERUSER, CREATEROLE, CREATEDB, REPLICATION and BYPASSRLS, and is a member of its one Nexus role and of
# nothing else, granted by the migrate identity. Both actions also fail while any OTHER role is a member of
# nexus_migrator, nexus_api or nexus_worker: a member of nexus_migrator can work as the owner of every table.
# The one exception is the password administrator while the server has one (dev with postgresLocalLogins = true,
# and during the way back): the migrate job makes it a member WITH ADMIN OPTION on purpose, and takes that back
# when password logins are off. Name it then, and only then:
#
#   PASSWORD_ADMIN_ROLE=nexusadmin API_OBJECT_ID=<id> WORKER_OBJECT_ID=<id> bash ... <env> check
#
# Its own grants (the password logins of the apps, during the way back) are reported all the same.
#
# No password exists anywhere in this flow. The token of the ops identity is kept in PGPASSWORD of this
# shell only, never printed, and is gone when the script ends. It is valid for about an hour.
# The ops identity is an Entra administrator only during the set-up window (main.bicep postgresOpsAdmin).
# PGFQDN, API_ROLE, WORKER_ROLE, MIGRATE_ROLE and OPS_ROLE may be set to override the names.
# PASSWORD_ADMIN_ROLE is empty unless set (see above).
# Never add `set -x`, `env` or `printenv` here.
set -euo pipefail

usage() {
  echo "usage: $0 <env> create|check" >&2
  exit 2
}
[[ $# -eq 2 ]] || usage

ENV_NAME=$1
ACTION=$2
[[ $ENV_NAME =~ ^(dev|prod)$ ]] || usage
[[ $ACTION == create || $ACTION == check ]] || usage

PGFQDN=${PGFQDN:-psql-nexus-$ENV_NAME.postgres.database.azure.com}
if [[ ! $PGFQDN =~ ^[a-z0-9-]+\.postgres\.database\.azure\.com$ ]]; then
  echo "PGFQDN must be <server>.postgres.database.azure.com" >&2
  exit 2
fi
API_ROLE=${API_ROLE:-id-nexus-$ENV_NAME-api}
WORKER_ROLE=${WORKER_ROLE:-id-nexus-$ENV_NAME-worker}
MIGRATE_ROLE=${MIGRATE_ROLE:-id-nexus-$ENV_NAME-migrate}
OPS_ROLE=${OPS_ROLE:-id-nexus-$ENV_NAME-ops}
PASSWORD_ADMIN_ROLE=${PASSWORD_ADMIN_ROLE:-}
API_OBJECT_ID=${API_OBJECT_ID:-}
WORKER_OBJECT_ID=${WORKER_OBJECT_ID:-}
# The rule for a login name. A COPY: the single source is LOGIN_NAME in db/src/admin/role-bootstrap.ts (the migrate
# job checks DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN with it), and infra/scripts/release.mjs holds the third
# copy. infra/scripts/release.test.mjs fails when the three differ. A name starts with a letter or a digit: never
# with - (psql would read it as an option) or _.
LOGIN_NAME='^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$'
for name in "$API_ROLE" "$WORKER_ROLE" "$MIGRATE_ROLE" "$OPS_ROLE"; do
  [[ $name =~ $LOGIN_NAME ]] || {
    echo "a role name may hold only letters, digits, - and _, starts with a letter or a digit, and has at most 63 characters" >&2
    exit 2
  }
done
if [[ -n $PASSWORD_ADMIN_ROLE && ! $PASSWORD_ADMIN_ROLE =~ $LOGIN_NAME ]]; then
  echo "PASSWORD_ADMIN_ROLE must be the name of the password administrator login, or not set" >&2
  exit 2
fi
for id in "$API_OBJECT_ID" "$WORKER_OBJECT_ID"; do
  [[ $id =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]] || {
    echo "API_OBJECT_ID and WORKER_OBJECT_ID are required: the principal ids of the api and worker identities" >&2
    echo "(deployment outputs apiIdentityPrincipalId and workerIdentityPrincipalId)" >&2
    exit 2
  }
done
if [[ ${API_OBJECT_ID,,} == "${WORKER_OBJECT_ID,,}" ]]; then
  echo "API_OBJECT_ID and WORKER_OBJECT_ID must be two different identities" >&2
  exit 2
fi
API_OBJECT_ID=${API_OBJECT_ID,,}
WORKER_OBJECT_ID=${WORKER_OBJECT_ID,,}

PSQL_MAJOR=$(psql -X --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')
if ((PSQL_MAJOR < 16)); then
  echo "psql 16 or newer is needed (sslrootcert=system); install the postgresql package (azure-environment.md 4.1)" >&2
  exit 1
fi

# Nothing from the caller's shell or home directory may change where psql connects or what it runs
# (security review L3): no service file, no extra options, no fixed address, and -X skips ~/.psqlrc.
unset PGOPTIONS PGSERVICE PGSERVICEFILE PGHOSTADDR
PSQL=(psql -X)

# The token of the ops identity is the password. verify-full: it is sent only to the real server.
trap 'unset PGPASSWORD' EXIT
PGPASSWORD=$(az account get-access-token --resource-type oss-rdbms --query accessToken -o tsv)
[[ -n $PGPASSWORD ]] || {
  echo "no token: sign in first with az login --identity --client-id <ops clientId>" >&2
  exit 1
}
export PGPASSWORD
# Entra roles are created from the `postgres` database; roles and memberships are server-wide.
CONN="host=$PGFQDN dbname=postgres user=$OPS_ROLE sslmode=verify-full sslrootcert=system"
VARS=(-v api="$API_ROLE" -v worker="$WORKER_ROLE" -v migrate="$MIGRATE_ROLE" -v ops="$OPS_ROLE"
  -v api_oid="$API_OBJECT_ID" -v worker_oid="$WORKER_OBJECT_ID" -v stage="$ACTION"
  -v password_admin="$PASSWORD_ADMIN_ROLE")

if [[ $ACTION == create ]]; then
  "${PSQL[@]}" "$CONN" -v ON_ERROR_STOP=1 -q "${VARS[@]}" <<'SQL'
-- Login roles of the api and worker identities, bound to their object ids: not administrators, no MFA
-- (they are not people). 'service' is the type of a managed identity. Nothing else is created or granted
-- here: the migrate job grants the memberships.
SELECT format('SELECT pgaadauth_create_principal_with_oid(%L, %L, %L, false, false)', p.name, p.oid, 'service')
FROM (VALUES (:'api', :'api_oid'), (:'worker', :'worker_oid')) AS p(name, oid)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p.name)
\gexec
SQL
  echo "logins created; checking"
fi

# One line per problem; nothing printed means all is as it must be.
# The columns of pgaadauth_list_principals are read by name without regard to case (through jsonb), so the
# check does not depend on how the server spells them.
# After `create` the memberships are not there yet (the migrate job grants them), so only `check` asks for
# them. Both refuse a membership or a grant that must not exist.
PROBLEMS=$(
  "${PSQL[@]}" "$CONN" -v ON_ERROR_STOP=1 -q -At "${VARS[@]}" <<'SQL'
WITH expected(login, nexus_role, administrator, object_id) AS (
  VALUES (:'api', 'nexus_api', false, :'api_oid'),
         (:'worker', 'nexus_worker', false, :'worker_oid'),
         (:'migrate', 'nexus_migrator', true, NULL)
), listed AS (
  SELECT max(value) FILTER (WHERE lower(key) = 'rolname') AS rolname,
         lower(max(value) FILTER (WHERE lower(key) = 'objectid')) AS object_id,
         max(value) FILTER (WHERE lower(key) = 'isadmin') AS is_admin
  FROM (SELECT row_number() OVER () AS n, to_jsonb(p) AS j FROM pgaadauth_list_principals(false) AS p) AS rows,
       LATERAL jsonb_each_text(rows.j)
  GROUP BY rows.n
), found AS (
  SELECT e.*, r.oid, r.rolcanlogin, r.rolsuper,
         array_remove(ARRAY[CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END,
                            CASE WHEN r.rolcreatedb THEN 'CREATEDB' END,
                            CASE WHEN r.rolreplication THEN 'REPLICATION' END,
                            CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END], NULL) AS attributes,
         ARRAY(SELECT b.rolname::text FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid
               WHERE m.member = r.oid ORDER BY 1) AS member_of,
         ARRAY(SELECT DISTINCT g.rolname::text FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid
               JOIN pg_roles g ON g.oid = m.grantor
               WHERE m.member = r.oid AND b.rolname = e.nexus_role ORDER BY 1) AS granted_by,
         l.rolname IS NOT NULL AS is_listed, l.object_id AS listed_object_id, l.is_admin
  FROM expected e
  LEFT JOIN pg_roles r ON r.rolname = e.login
  LEFT JOIN listed l ON l.rolname = e.login
)
SELECT login || ': the role does not exist' FROM found WHERE oid IS NULL
UNION ALL
SELECT login || ': cannot log in' FROM found WHERE oid IS NOT NULL AND NOT rolcanlogin
UNION ALL
SELECT login || ': is a superuser' FROM found WHERE rolsuper
UNION ALL
SELECT login || ': has ' || array_to_string(attributes, ', ') || ' (an app login must have none of them)'
FROM found WHERE oid IS NOT NULL AND NOT administrator AND attributes <> '{}'
UNION ALL
SELECT login || ': is not a member of ' || nexus_role || ' yet (the migrate job grants it: run it, then check again)'
FROM found WHERE :'stage' = 'check' AND oid IS NOT NULL AND NOT (nexus_role = ANY (member_of))
UNION ALL
SELECT login || ': must be a member of ' || nexus_role || ' only, but is a member of ' || array_to_string(member_of, ', ')
FROM found WHERE oid IS NOT NULL AND NOT administrator AND NOT (member_of <@ ARRAY[nexus_role])
UNION ALL
SELECT login || ': its membership of ' || nexus_role || ' must be granted by ' || :'migrate' || ' only, but was granted by ' || array_to_string(granted_by, ', ')
FROM found WHERE oid IS NOT NULL AND NOT administrator AND granted_by <> '{}' AND granted_by <> ARRAY[:'migrate']
UNION ALL
SELECT :'ops' || ': is the grantor of a membership of ' || b.rolname || ' (it must grant nothing: revoke it, the migrate job grants it again)'
FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid JOIN pg_roles g ON g.oid = m.grantor
WHERE g.rolname = :'ops' AND b.rolname IN ('nexus_migrator', 'nexus_api', 'nexus_worker')
UNION ALL
-- Nobody else may be a member of a Nexus role (the app logins are judged above). The password administrator is
-- let through only when it is named (PASSWORD_ADMIN_ROLE): the migrate job takes its membership back when the
-- server has no password logins any more (role-bootstrap.ts, revokeAdminMembership).
SELECT DISTINCT mem.rolname || ': is a member of ' || b.rolname || CASE WHEN m.admin_option THEN ' WITH ADMIN OPTION' ELSE '' END
       || ', granted by ' || g.rolname || ' (only ' || :'migrate' || ' and the login of that app may be: database-entra-auth.md section 7 step 3)'
FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid JOIN pg_roles mem ON mem.oid = m.member
     JOIN pg_roles g ON g.oid = m.grantor
WHERE b.rolname IN ('nexus_migrator', 'nexus_api', 'nexus_worker')
  AND mem.rolname NOT IN (:'api', :'worker', :'migrate')
  AND mem.rolname IS DISTINCT FROM nullif(:'password_admin', '')
UNION ALL
SELECT login || ': is not an Entra login of this server (not in pgaadauth_list_principals)'
FROM found WHERE oid IS NOT NULL AND NOT is_listed
UNION ALL
SELECT login || ': is bound to another object id than the expected one (drop the role and create it again)'
FROM found WHERE is_listed AND object_id IS NOT NULL AND listed_object_id IS DISTINCT FROM object_id
UNION ALL
SELECT login || ': is an Entra administrator of the server'
FROM found WHERE is_listed AND NOT administrator AND lower(coalesce(is_admin, '')) IN ('true', 't');
SQL
)

"${PSQL[@]}" "$CONN" -v ON_ERROR_STOP=1 -q "${VARS[@]}" <<'SQL'
\echo 'Entra logins of the server (the api and worker identities must be listed, and not as administrators):'
SELECT * FROM pgaadauth_list_principals(false);
\echo 'The Nexus identities and what they are members of:'
SELECT r.rolname AS login,
       ARRAY(SELECT b.rolname::text FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid
             WHERE m.member = r.oid ORDER BY 1) AS member_of
FROM pg_roles r WHERE r.rolname IN (:'api', :'worker', :'migrate') ORDER BY 1;
SQL

if [[ -n $PROBLEMS ]]; then
  echo "NOT READY:" >&2
  echo "$PROBLEMS" >&2
  exit 1
fi
if [[ $ACTION == create ]]; then
  echo "logins ready: $API_ROLE, $WORKER_ROLE (no memberships yet)."
  echo "Next: run the migrate job (it grants nexus_api and nexus_worker), then run this script with 'check'."
else
  echo "ready: $API_ROLE -> nexus_api, $WORKER_ROLE -> nexus_worker, granted by $MIGRATE_ROLE (administrator)"
fi
