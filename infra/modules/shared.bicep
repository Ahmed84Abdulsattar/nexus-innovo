// Helpers shared by containerApps.bicep and migrateJob.bicep (compile-time import, nothing deployed).

@description('Public "hello world" image (port 80), pinned by digest; used until S0-03 pushes real images (dev only).')
@export()
var placeholderImage = 'mcr.microsoft.com/k8se/quickstart@sha256:3a4d93c34c6753f24765ab17a36f1754aee9b02082b7d9553d17697b9e8252c4'

@description('A Container Apps secret that is a Key Vault reference, resolved with the given identity. A new revision (or a restart) picks up a rotated value (runbook.md section 7.6).')
// Seed of the id of the custom role "Nexus Secret Writer" (infra/roles.bicep): the role id is
// guid(tenant().tenantId, secretWriterRoleSeed), so main.bicep finds it without a parameter.
@export()
var secretWriterRoleSeed = 'nexus-secret-writer'

@export()
func kvReference(itemName string, vaultUri string, identityResourceId string) object => {
  name: itemName
  keyVaultUrl: '${vaultUri}secrets/${itemName}'
  identity: identityResourceId
}

@description('An environment variable with a plain (non-secret) value.')
@export()
func envValue(varName string, varValue string) object => {
  name: varName
  value: varValue
}

@description('An environment variable that reads one of the app\'s Key Vault references.')
@export()
func envFromVault(varName string, appItemName string) object => {
  name: varName
  secretRef: appItemName
}
