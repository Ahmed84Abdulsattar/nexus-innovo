#!/usr/bin/env bash
# Platform-only deploy that also CREATES hand-made Key Vault secrets with a random placeholder, so the
# ops identity can be given write access to exactly them (docs/runbooks/azure-environment.md 4.1 step 1
# and section 6 "Add a hand-made secret later"). Run from the repository root in Azure Cloud Shell.
#
#   infra/scripts/deploy-with-placeholders.sh <env> <name>[,<name>...]
#   e.g. infra/scripts/deploy-with-placeholders.sh dev arcgis-api-key
# (database-url-api and database-url-worker are needed only for the password mode, the way back of
# docs/runbooks/database-entra-auth.md section 7: normally the apps sign in to PostgreSQL with Entra.)
#
# Azure Resource Manager would OVERWRITE a listed secret that exists (security re-check P1), so this
# script first asks the control plane for each name and aborts unless every one is NotFound.
# The deploy runs with NEXUS_DEPLOY_APPS=false (main.bicep ignores placeholders otherwise) and needs an
# Owner, because it assigns the custom role "Nexus Secret Writer" (runbook section 2).
# Passed through from the caller's shell: NEXUS_PG_ADMIN_PASSWORD (first run only) and the
# NEXUS_*_IMAGE variables. RG, KV and PARAMS may be set to override the default names.
# Never add `set -x`, `env` or `printenv` here.
set -euo pipefail

usage() {
  echo "usage: $0 <env> <secret-name>[,<secret-name>...]" >&2
  exit 2
}
[[ $# -eq 2 && -n $1 && -n $2 ]] || usage

ENV_NAME=$1
NAMES=$2
RG=${RG:-rg-nexus-$ENV_NAME}
KV=${KV:-kv-nexus-$ENV_NAME}
PARAMS=${PARAMS:-infra/env/$ENV_NAME.bicepparam}
# The hand-made secrets of main.bicep (opsWritableItems). Anything else is refused.
ALLOWED='^(database-url-api|database-url-worker|arcgis-api-key|datoms-token)$'

[[ -f infra/main.bicep && -f $PARAMS ]] || {
  echo "run from the repository root; $PARAMS not found" >&2
  exit 2
}

SUBSCRIPTION=$(az account show --query id -o tsv)
VAULT_ID="/subscriptions/$SUBSCRIPTION/resourceGroups/$RG/providers/Microsoft.KeyVault/vaults/$KV"

IFS=',' read -r -a ITEMS <<<"$NAMES"
for name in "${ITEMS[@]}"; do
  if [[ ! $name =~ $ALLOWED ]]; then
    echo "refused: '$name' is not a hand-made secret of main.bicep" >&2
    exit 1
  fi
  # main.bicep drops datoms-token unless datomsLive is true, which is prod only (ADR 0005).
  if [[ $name == datoms-token && $ENV_NAME != prod ]]; then
    echo "refused: datoms-token exists only in prod" >&2
    exit 1
  fi
  # Control plane only: works although Key Vault has no public endpoint, and never reads a value.
  if result=$(az resource show --ids "$VAULT_ID/secrets/$name" --query name -o tsv 2>&1); then
    echo "refused: $name already exists in $KV; a placeholder would overwrite it (runbook 4.1)" >&2
    exit 1
  fi
  case $result in
    *NotFound*) echo "$name: not in $KV yet, will be created with a placeholder" ;;
    *)
      echo "could not check $name, nothing deployed:" >&2
      echo "$result" >&2
      exit 1
      ;;
  esac
done

export NEXUS_VAULT_PLACEHOLDERS=$NAMES
export NEXUS_DEPLOY_APPS=false
# --confirm-with-what-if shows the changes and asks before anything is deployed.
az deployment group create \
  --name "nexus-$ENV_NAME-placeholders-$(date +%Y%m%d%H%M)" \
  --resource-group "$RG" --template-file infra/main.bicep --parameters "$PARAMS" \
  --confirm-with-what-if --query properties.provisioningState -o tsv
unset NEXUS_VAULT_PLACEHOLDERS NEXUS_DEPLOY_APPS
echo "done; now write the real values from the ops container (runbook 4.1 steps 3 to 6)"
