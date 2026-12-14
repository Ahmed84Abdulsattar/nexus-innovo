// The one secret this template knows itself: the PostgreSQL administrator password, written into Key
// Vault so the migrate job can read it (as PGPASSWORD) and no person or file has to keep it.
// main.bicep deploys this module only when a new password is given, so routine deploys never touch
// the secret. Nothing here is an output. Every other secret is added by hand (runbook section 5).
param keyVaultName string
param adminLoginItemName string

@secure()
param postgresAdminPassword string

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource adminLoginItem 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: adminLoginItemName
  properties: {
    value: postgresAdminPassword
    contentType: 'text/plain'
  }
}
