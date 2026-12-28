// One user-assigned managed identity per process (docs/08 section 1: nexus-worker never signs in as a
// user). User-assigned, not system-assigned, so the registry pull and the Key Vault reads are granted
// before the Container App exists and its first revision can start.
//   api     -> Key Vault (its own secrets), registry pull, Web PubSub; PostgreSQL as a member of nexus_api
//   worker  -> Key Vault (its own secrets), registry pull, Web PubSub; PostgreSQL as a member of nexus_worker
//   migrate -> registry pull; PostgreSQL as an Entra administrator (migrations). Key Vault (the
//              administrator password) only in the password mode
//   ops     -> Key Vault: reads the administrator password, writes the hand-made secrets; PostgreSQL as an
//              Entra administrator (creates the database roles of the identities). Used only by the
//              temporary ops container, so no personal Azure sign-in ever enters it (runbook 4.1)
// The PostgreSQL sign-in is by Entra token (Q103 (a)): postgres.bicep makes migrate and ops administrators
// of the server, docs/runbooks/database-entra-auth.md creates the roles of api and worker.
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
output migrateClientId string = migrate.properties.clientId
output opsPrincipalId string = ops.properties.principalId
output opsClientId string = ops.properties.clientId
