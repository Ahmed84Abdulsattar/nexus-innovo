// Key Vault with Azure RBAC (no access policies). Holds every Nexus secret (docs/08 section 6).
// The apps get read access per secret in keyVaultSecretReaders.bicep, never on the whole vault.
// Public endpoint for now; S7-02 adds the private endpoint (docs/03 section 6, Q104).
param location string
param tags object
param name string
param purgeProtection bool

@description('Object ids of people or groups who may add and rotate the hand-made secrets.')
param secretOfficerIds array

param logAnalyticsWorkspaceId string

var keyVaultSecretsOfficerRoleId = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    tenantId: tenant().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    // Only true is accepted by Azure; false must be expressed by leaving the property out.
    enablePurgeProtection: purgeProtection ? true : null
    enabledForDeployment: false
    enabledForDiskEncryption: false
    enabledForTemplateDeployment: false
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Allow'
      bypass: 'AzureServices'
    }
  }
}

resource officers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for principalId in secretOfficerIds: {
    scope: vault
    name: guid(vault.id, principalId, keyVaultSecretsOfficerRoleId)
    properties: {
      principalId: principalId
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        keyVaultSecretsOfficerRoleId
      )
    }
  }
]

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: vault
  name: 'to-log-analytics'
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logs: [
      {
        categoryGroup: 'audit'
        enabled: true
      }
    ]
    metrics: [
      {
        category: 'AllMetrics'
        enabled: true
      }
    ]
  }
}

output name string = vault.name
output uri string = vault.properties.vaultUri
