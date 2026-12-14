// Gives one managed identity read access (Key Vault Secrets User) to a list of secrets, one role
// assignment per secret, so the api cannot read the DATOMS token and the worker cannot read the
// ArcGIS key or the administrator URL. Every secret must exist already: a missing hand-made secret
// fails the deployment here, before an app would fail to start (runbook section 5).
param keyVaultName string
param principalId string
param secretNames array

var keyVaultSecretsUserRoleId = '4633458b-17de-408a-b874-0445c86b69e6'

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource secrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' existing = [
  for secretName in secretNames: {
    parent: vault
    name: secretName
  }
]

resource readers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for (secretName, i) in secretNames: {
    scope: secrets[i]
    name: guid(vault.id, secretName, principalId, keyVaultSecretsUserRoleId)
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
