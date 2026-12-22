#!/usr/bin/env bash
# Creates and checks the PostgreSQL roles of the Nexus managed identities, so the api, the worker and the
# migrate job sign in with Microsoft Entra tokens and no password (Q103 (a)). Runs INSIDE the ops
# container, signed in as the ops managed identity, which infra/modules/postgres.bicep makes an Entra
# administrator of the server (docs/runbooks/database-entra-auth.md sections 3 and 4):
#
#   bash /mnt/ops/db-entra-principals.sh <env> create   # once per environment, before the first migration
#   bash /mnt/ops/db-entra-principals.sh <env> check    # any time: who may sign in, and as what
#
# `create` is safe to run again: it only adds what is missing.
#   1. the three NOLOGIN roles nexus_migrator, nexus_api, nexus_worker (the same ones `db:migrate` would
#      create; made here first so this identity holds the right to grant them);
#   2. a login role for the api identity and one for the worker identity (pgaadauth_create_principal:
#      not an administrator), each a member of ONE Nexus role;
#   3. membership of nexus_migrator for the migrate identity (already an administrator through Bicep);
#   4. the right to grant the three roles for the password administrator, for the way back.
#
# No password exists anywhere in this flow. The token of the ops identity is kept in PGPASSWORD of this
# shell only, never printed, and is gone when the script ends. It is valid for about an hour.
# PGFQDN, PGADMINUSER, API_ROLE, WORKER_ROLE, MIGRATE_ROLE and OPS_ROLE may be set to override the names.
# API_OBJECT_ID and WORKER_OBJECT_ID (the principal ids of the identities, deployment outputs
# apiIdentityPrincipalId and workerIdentityPrincipalId) make `create` find the identities by id instead
# of by name; needed only if another identity in the tenant has the same name.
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
ADMIN_LOGIN=${PGADMINUSER:-nexusadmin}
API_OBJECT_ID=${API_OBJECT_ID:-}
WORKER_OBJECT_ID=${WORKER_OBJECT_ID:-}
for name in "$API_ROLE" "$WORKER_ROLE" "$MIGRATE_ROLE" "$OPS_ROLE" "$ADMIN_LOGIN"; do
  [[ $name =~ ^[A-Za-z0-9_-]{1,63}$ ]] || {
    echo "a role name may hold only letters, digits, - and _" >&2
    exit 2
  }
done
for id in "$API_OBJECT_ID" "$WORKER_OBJECT_ID"; do
  [[ -z $id || $id =~ ^[0-9a-fA-F-]{36}$ ]] || {
    echo "API_OBJECT_ID and WORKER_OBJECT_ID must be object ids (GUIDs)" >&2
    exit 2
  }
done

PSQL_MAJOR=$(psql --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')
if ((PSQL_MAJOR < 16)); then
  echo "psql 16 or newer is needed (sslrootcert=system); install the postgresql package (azure-environment.md 4.1)" >&2
  exit 1
fi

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
VARS=(-v api="$API_ROLE" -v worker="$WORKER_ROLE" -v migrate="$MIGRATE_ROLE" -v admin="$ADMIN_LOGIN"
  -v api_oid="$API_OBJECT_ID" -v worker_oid="$WORKER_OBJECT_ID")

if [[ $ACTION == create ]]; then
  psql "$CONN" -v ON_ERROR_STOP=1 -q "${VARS[@]}" <<'SQL'
-- 1. The Nexus roles (db/roles.sql and `db:migrate` create the same three when they are missing).
SELECT format('CREATE ROLE %I NOLOGIN', r)
FROM unnest(ARRAY['nexus_migrator', 'nexus_api', 'nexus_worker']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
\gexec

-- PostgreSQL 16: only a role that holds ADMIN OPTION on a role may grant it (its creator gets that).
DO $$
BEGIN
  IF (SELECT count(*) FROM unnest(ARRAY['nexus_migrator', 'nexus_api', 'nexus_worker']) AS r
      WHERE pg_has_role(current_user, r, 'MEMBER WITH ADMIN OPTION')) <> 3 THEN
    RAISE EXCEPTION 'This identity may not grant the Nexus roles: another login created them.'
      USING HINT = 'As that login, run the grants of docs/runbooks/database-entra-auth.md section 5, then run this script again.';
  END IF;
END $$;

-- 2. Login roles of the api and worker identities: not administrators, no MFA (they are not people).
SELECT CASE
         WHEN p.oid = '' THEN format('SELECT pgaadauth_create_principal(%L, false, false)', p.name)
         ELSE format('SELECT pgaadauth_create_principal_with_oid(%L, %L, %L, false, false)', p.name, p.oid, 'service')
       END
FROM (VALUES (:'api', :'api_oid'), (:'worker', :'worker_oid')) AS p(name, oid)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p.name)
\gexec

-- 3. One Nexus role each. The api and the worker refuse to start as a member of nexus_migrator.
GRANT nexus_api TO :"api";
GRANT nexus_worker TO :"worker";
GRANT nexus_migrator TO :"migrate";

-- 4. The way back: the password administrator may grant the roles too (it cannot sign in while
--    password logins are off).
SELECT format('GRANT nexus_migrator, nexus_api, nexus_worker TO %I WITH ADMIN OPTION', :'admin')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'admin')
\gexec
SQL
  echo "roles created and granted; checking"
fi

# One line per problem; nothing printed means all is as it must be.
PROBLEMS=$(
  psql "$CONN" -v ON_ERROR_STOP=1 -q -At "${VARS[@]}" <<'SQL'
WITH expected(login, nexus_role, administrator) AS (
  VALUES (:'api', 'nexus_api', false), (:'worker', 'nexus_worker', false), (:'migrate', 'nexus_migrator', true)
), found AS (
  SELECT e.*, r.oid, r.rolcanlogin, r.rolsuper,
         ARRAY(SELECT b.rolname::text FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid
               WHERE m.member = r.oid ORDER BY 1) AS member_of
  FROM expected e LEFT JOIN pg_roles r ON r.rolname = e.login
)
SELECT login || ': the role does not exist' FROM found WHERE oid IS NULL
UNION ALL
SELECT login || ': cannot log in' FROM found WHERE oid IS NOT NULL AND NOT rolcanlogin
UNION ALL
SELECT login || ': is a superuser' FROM found WHERE rolsuper
UNION ALL
SELECT login || ': is not a member of ' || nexus_role FROM found
WHERE oid IS NOT NULL AND NOT (nexus_role = ANY (member_of))
UNION ALL
SELECT login || ': must be a member of ' || nexus_role || ' only, but is a member of ' || array_to_string(member_of, ', ')
FROM found WHERE oid IS NOT NULL AND NOT administrator AND member_of <> ARRAY[nexus_role];
SQL
)

psql "$CONN" -v ON_ERROR_STOP=1 -q "${VARS[@]}" <<'SQL'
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
echo "ready: $API_ROLE -> nexus_api, $WORKER_ROLE -> nexus_worker, $MIGRATE_ROLE -> nexus_migrator (administrator)"
