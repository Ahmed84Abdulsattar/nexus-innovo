// The secrets this template knows itself, written into Key Vault so no person or file ever holds them:
//   postgres-admin-password       the server administrator password (also the parameter of the next run)
//   database-admin-url            DATABASE_ADMIN_URL of the migration job (docs/04); TLS verify-full
//   appinsights-connection-string APPLICATIONINSIGHTS_CONNECTION_STRING of the api and worker
// Nothing here is an output. Every other secret is added by hand (runbook section 5).
param keyVaultName string
param appInsightsName string
param postgresFqdn string
param postgresAdminLogin string

@secure()
param postgresAdminPassword string

param databaseName string
param adminPasswordSecretName string
param adminUrlSecretName string
param appInsightsSecretName string

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' existing = {
  name: appInsightsName
}

resource adminPassword 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: adminPasswordSecretName
  properties: {
    value: postgresAdminPassword
    contentType: 'text/plain'
  }
}

resource adminUrl 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: adminUrlSecretName
  properties: {
    value: 'postgresql://${uriComponent(postgresAdminLogin)}:${uriComponent(postgresAdminPassword)}@${postgresFqdn}:5432/${databaseName}?sslmode=verify-full'
    contentType: 'text/plain'
  }
}

resource appInsightsConnection 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: vault
  name: appInsightsSecretName
  properties: {
    value: appInsights.properties.ConnectionString
    contentType: 'text/plain'
  }
}
