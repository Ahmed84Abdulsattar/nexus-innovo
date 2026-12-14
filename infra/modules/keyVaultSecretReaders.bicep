// Gives one managed identity read access (Key Vault Secrets User) to a list of Key Vault items, one
// role assignment per item, so the api cannot read the DATOMS token and the worker cannot read the
// ArcGIS key or the administrator password. Every item must exist already: a missing hand-made secret
// fails the deployment here, before an app would fail to start (runbook section 5).
param keyVaultName string
param principalId string

@description('Names of existing Key Vault secrets this identity may read.')
param itemNames array

var keyVaultSecretsUserRoleId = '4633458b-17de-408a-b874-0445c86b69e6'

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource items 'Microsoft.KeyVault/vaults/secrets@2023-07-01' existing = [
  for itemName in itemNames: {
    parent: vault
    name: itemName
  }
]

resource readers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (itemName, i) in itemNames: {
    scope: items[i]
    name: guid(vault.id, itemName, principalId, keyVaultSecretsUserRoleId)
    properties: {
      principalId: principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        keyVaultSecretsUserRoleId
      )
    }
  }
]
