// One user-assigned managed identity per process (docs/08 section 1: nexus-worker never signs in as a
// user). User-assigned, not system-assigned, so the registry pull and the Key Vault reads are granted
// before the Container App exists and its first revision can start.
//   api     -> Key Vault (its own secrets), registry pull, Web PubSub
//   worker  -> Key Vault (its own secrets), registry pull, Web PubSub
//   migrate -> Key Vault (the admin database URL only), registry pull
param location string
param tags object
param apiIdentityName string
param workerIdentityName string
param migrateIdentityName string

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
output migrateId string = migrate.id
output migratePrincipalId string = migrate.properties.principalId
