// Gives one managed identity access to a list of Key Vault items, one role assignment per item (never
// the whole vault), so the api cannot read the DATOMS token and the worker cannot read the ArcGIS key
// or the administrator password.
//   read   Key Vault Secrets User     (the apps, the migrate job, the ops identity for the admin password)
//   write  Nexus Secret Writer        (custom role, infra/roles.bicep; the ops identity only, for the
//                                      hand-made secrets: set, update, read metadata; no value read)
// Every item must exist already (a role cannot be scoped to a missing secret): a missing hand-made
// secret fails the deployment here, before an app would fail to start (runbook section 5).
import { secretWriterRoleSeed } from 'shared.bicep'

param keyVaultName string
param principalId string

@description('Names of existing Key Vault secrets.')
param itemNames array

@allowed(['read', 'write'])
param access string = 'read'

var roleIds = {
  read: '4633458b-17de-408a-b874-0445c86b69e6'
  write: guid(tenant().tenantId, secretWriterRoleSeed)
}
var roleId = roleIds[access]

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource items 'Microsoft.KeyVault/vaults/secrets@2023-07-01' existing = [
  for itemName in itemNames: {
    parent: vault
    name: itemName
  }
]

resource grants 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (itemName, i) in itemNames: {
    scope: items[i]
    name: guid(vault.id, itemName, principalId, roleId)
    properties: {
      principalId: principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleId)
    }
  }
]
