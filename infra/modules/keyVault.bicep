// Key Vault with Azure RBAC (no access policies). Holds every Nexus secret (docs/08 section 6).
// The apps get read access per secret in keyVaultSecretReaders.bicep, never on the whole vault.
// No public endpoint: reachable only through its private endpoint (main.bicep, Q104). Secrets the
// template writes go through Azure Resource Manager, which the network rules do not block.
param location string
param tags object
param name string
param purgeProtection bool

@description('Object ids of Entra groups whose members may add and rotate the hand-made secrets (Key Vault Secrets Officer; use PIM where available, Q107).')
param officerGroupIds array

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
    publicNetworkAccess: 'Disabled'
    // Deny everything public. The trusted-services bypass stays on in case Container Apps resolves Key
    // Vault references through it; verify on the first deploy (runbook section 7).
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'AzureServices'
    }
  }
}

resource officers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for groupId in officerGroupIds: {
    scope: vault
    name: guid(vault.id, groupId, keyVaultSecretsOfficerRoleId)
    properties: {
      principalId: groupId
      principalType: 'Group'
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

output id string = vault.id
output name string = vault.name
output uri string = vault.properties.vaultUri
