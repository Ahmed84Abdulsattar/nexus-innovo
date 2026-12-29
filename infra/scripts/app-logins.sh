#!/usr/bin/env bash
# ONLY FOR THE WAY BACK (docs/runbooks/database-entra-auth.md section 7). Normally the api and the worker
# sign in to PostgreSQL with Entra tokens of their managed identities and have no password (Q103 (a)).
# Creates or rotates the password logins of the api and worker (databaseAuth = 'password') and writes
# their database URLs to Key Vault. Runs INSIDE the ops container, signed in as the ops managed identity
# (docs/runbooks/azure-environment.md 4.1 step 3 and section 6 "The password mode"):
#
#   bash /mnt/ops/app-logins.sh <env> create            # first run: both logins
#   bash /mnt/ops/app-logins.sh <env> rotate api|worker  # new password for one login
#
# Passwords are generated here and never shown. PostgreSQL receives only a SCRAM-SHA-256 verifier
# (RFC 7677 keys, 4096 iterations, random 16-byte salt), so the password cannot reach a server log
# (security re-check N3). Values reach psql through environment variables (\getenv), never the
# command line. If a run stops between ALTER ROLE and the Key Vault write, run `rotate` again.
# KV, PGFQDN and PGADMINUSER may be set to override the default names.
# Never add `set -x`, `env` or `printenv` here.
set -euo pipefail

usage() {
  echo "usage: $0 <env> create | rotate <api|worker>" >&2
  exit 2
}
[[ $# -ge 2 ]] || usage

ENV_NAME=$1
[[ $ENV_NAME =~ ^(dev|prod)$ ]] || usage
case $2 in
  create) WHO=(api worker) ;;
  rotate)
    [[ ${3:-} == api || ${3:-} == worker ]] || usage
    WHO=("$3")
    ;;
  *) usage ;;
esac

KV=${KV:-kv-nexus-$ENV_NAME}
PGFQDN=${PGFQDN:-psql-nexus-$ENV_NAME.postgres.database.azure.com}
if [[ ! $PGFQDN =~ ^[a-z0-9-]+\.postgres\.database\.azure\.com$ ]]; then
  echo "PGFQDN must be <server>.postgres.database.azure.com" >&2
  exit 2
fi
# require_auth: libpq refuses to send the admin password unless the server asks for SCRAM-SHA-256.
ADMIN="host=$PGFQDN dbname=nexus user=${PGADMINUSER:-nexusadmin} sslmode=verify-full sslrootcert=system require_auth=scram-sha-256"

# No service file, extra options, fixed address or ~/.psqlrc may change where psql connects or what it
# runs (security review L3).
unset PGOPTIONS PGSERVICE PGSERVICEFILE PGHOSTADDR
PSQL_MAJOR=$(psql -X --version | sed -E 's/^[^0-9]*([0-9]+).*/\1/')
if ((PSQL_MAJOR < 16)); then
  echo "psql 16 or newer is needed (require_auth, \\getenv); install the postgresql package (runbook 4.1 step 3)" >&2
  exit 1
fi
command -v python3 >/dev/null || {
  echo "python3 is needed" >&2
  exit 1
}

trap 'unset PGPASSWORD NEXUS_LOGIN_PW NEXUS_LOGIN_VERIFIER' EXIT
if [[ -z ${PGPASSWORD:-} ]]; then
  PGPASSWORD=$(az keyvault secret show --vault-name "$KV" -n postgres-admin-password --query value -o tsv)
fi
export PGPASSWORD

if [[ $2 == create ]]; then
  # Each login is a member of its role only; the apps refuse to boot as a superuser or a member of
  # nexus_migrator. Safe to run again: existing logins are left as they are.
  psql -X "$ADMIN" -v ON_ERROR_STOP=1 -q <<'SQL'
SELECT format('CREATE ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', r)
FROM unnest(ARRAY['nexus_api_login', 'nexus_worker_login']) AS r
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
\gexec
GRANT nexus_api TO nexus_api_login;
GRANT nexus_worker TO nexus_worker_login;
SQL
fi

for who in "${WHO[@]}"; do
  NEXUS_LOGIN_PW=$(python3 -c 'import secrets, string; a = string.ascii_letters + string.digits; print("".join(secrets.choice(a) for _ in range(40)))')
  export NEXUS_LOGIN_PW
  NEXUS_LOGIN_VERIFIER=$(
    python3 - <<'PY'
import base64, hashlib, hmac, os
pw = os.environ["NEXUS_LOGIN_PW"].encode()
salt, it = os.urandom(16), 4096
salted = hashlib.pbkdf2_hmac("sha256", pw, salt, it)
client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
b64 = lambda b: base64.b64encode(b).decode()
print(f"SCRAM-SHA-256${it}:{b64(salt)}${b64(hashlib.sha256(client_key).digest())}:{b64(server_key)}")
PY
  )
  export NEXUS_LOGIN_VERIFIER

  psql -X "$ADMIN" -v ON_ERROR_STOP=1 -q -v login="nexus_${who}_login" <<'SQL'
\getenv verifier NEXUS_LOGIN_VERIFIER
ALTER ROLE :"login" PASSWORD :'verifier';
SQL

  printf 'postgresql://nexus_%s_login:%s@%s:5432/nexus?sslmode=verify-full' "$who" "$NEXUS_LOGIN_PW" "$PGFQDN" |
    az keyvault secret set --vault-name "$KV" -n "database-url-$who" --file /dev/stdin --query name -o tsv
  unset NEXUS_LOGIN_PW NEXUS_LOGIN_VERIFIER
  echo "nexus_${who}_login: new password set; database-url-$who written"
done
