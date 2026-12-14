// One user-assigned managed identity per process (docs/08 section 1: nexus-worker never signs in as a
// user). User-assigned, not system-assigned, so the registry pull and the Key Vault reads are granted
// before the Container App exists and its first revision can start.
//   api     -> Key Vault (its own secrets), registry pull, Web PubSub
//   worker  -> Key Vault (its own secrets), registry pull, Web PubSub
//   migrate -> Key Vault (the administrator password only), registry pull
//   ops     -> Key Vault: reads the administrator password, writes the hand-made secrets. Used only by
//              the temporary ops container, so no personal Azure sign-in ever enters it (runbook 4.1)
param location string
param tags object
param apiIdentityName string
param workerIdentityName string
param migrateIdentityName string
param opsIdentityName string

resource api 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: apiIdentityName
  location: location
  tags: tags
}

resource worker 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: workerIdentityName
  location: location
  tags: tags
}

resource migrate 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: migrateIdentityName
  location: location
  tags: tags
}

output apiId string = api.id
output apiPrincipalId string = api.properties.principalId
output apiClientId string = api.properties.clientId
output workerId string = worker.id
output workerPrincipalId string = worker.properties.principalId
output workerClientId string = worker.properties.clientId
resource ops 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: opsIdentityName
  location: location
  tags: tags
}

output migrateId string = migrate.id
output migratePrincipalId string = migrate.properties.principalId
output opsPrincipalId string = ops.properties.principalId
output opsClientId string = ops.properties.clientId
