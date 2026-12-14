// Creates hand-made secrets with a random placeholder value, only for the names listed on this run
// (main.bicep vaultPlaceholderItems): all of them on the first run of an environment, later only a new
// one such as datoms-token. A role can only be scoped to a secret that exists, and the ops identity may
// write exactly these secrets and no others. ARM would overwrite a listed secret that exists, so the
// list is set only by infra/scripts/deploy-with-placeholders.sh, which refuses such a name, and
// main.bicep ignores it on runs that deploy the apps (security re-check P1).
// The placeholder is a random GUID, never a real credential; the apps are not deployed until the ops
// container has replaced it.
param keyVaultName string

@description('Names of the hand-made secrets.')
param itemNames array

@secure()
param placeholderValue string = newGuid()

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource placeholders 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = [
  for itemName in itemNames: {
    parent: vault
    name: itemName
    properties: {
      value: placeholderValue
      contentType: 'placeholder: replace from the ops container'
    }
  }
]
