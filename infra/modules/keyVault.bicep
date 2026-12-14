// Key Vault with Azure RBAC (no access policies). Holds every Nexus secret (docs/08 section 6).
// Access is per secret only (keyVaultSecretReaders.bicep): the apps read their own, the ops identity
// reads the administrator password and writes the hand-made secrets. No person and no group has a
// standing grant on the vault (security review N5; an Owner can add one through PIM to break glass).
// No public endpoint: reachable only through its private endpoint (main.bicep, Q104). Secrets the
// template writes go through Azure Resource Manager, which the network rules do not block.
param location string
param tags object
param name string
param purgeProtection bool

param logAnalyticsWorkspaceId string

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
    // Deny everything public, trusted Azure services included: Container Apps resolves the Key Vault
    // references through the private endpoint. Keep 'None' if runbook check 7.5 passes on dev.
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'None'
    }
  }
}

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
