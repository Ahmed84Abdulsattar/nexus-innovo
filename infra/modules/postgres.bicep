// Azure Database for PostgreSQL Flexible Server 16 (ADR 0003: native partitions, no TimescaleDB).
// One server per environment: roles are server-wide, so dev and prod never share a server (docs/06
// section 9). The schema, roles and grants come from `pnpm db:migrate`, never from this template.
//
// Network (Q104, Ahmed 2026-12-14): no public endpoint and no firewall rule at all. The server is
// reached only through its private endpoint (main.bicep) from inside the VNet.
// Authentication: Entra on. Password logins stay on until @nexus/db can use Entra tokens (Q103 (a));
// then set localLogins to false. The administrator password is optional after creation: an empty value
// leaves it unchanged, so routine deploys never touch it.
param location string
param tags object
param name string
param databaseName string
param skuName string
param skuTier string
param storageGb int
param backupRetentionDays int
param highAvailability bool
param adminLogin string

@description('New administrator password, or empty to keep the current one (required when the server is created).')
@secure()
param adminPassword string

@description('Password logins (the administrator and the interim app logins, Q103). False once Entra token sign-in exists.')
param localLogins bool

@description('{ objectId, principalName, principalType } of the Entra administrator; empty objectId = none.')
param entraAdmin object

param logAnalyticsWorkspaceId string

// The password is sent only when a new one is given (union keeps it out of the request otherwise).
var passwordProperty = empty(adminPassword) ? {} : { administratorLoginPassword: adminPassword }

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: skuName
    tier: skuTier
  }
  properties: union(
    {
      version: '16'
      administratorLogin: adminLogin
      authConfig: {
        activeDirectoryAuth: 'Enabled'
        passwordAuth: localLogins ? 'Enabled' : 'Disabled'
        tenantId: tenant().tenantId
      }
      storage: {
        storageSizeGB: storageGb
        autoGrow: 'Enabled'
      }
      backup: {
        backupRetentionDays: backupRetentionDays
        // Geo-redundant backup would copy data to the paired region; decide before prod (Q106 (b)).
        geoRedundantBackup: 'Disabled'
      }
      highAvailability: {
        mode: highAvailability ? 'ZoneRedundant' : 'Disabled'
      }
      network: {
        publicNetworkAccess: 'Disabled'
      }
    },
    passwordProperty
  )
}

// UTF8 is required: migration 0013 refuses any other encoding.
resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: server
  name: databaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// Server settings. Flexible Server refuses parallel changes, so each waits for the one before.
// db/schema.sql needs pg_trgm, and Azure allows only listed extensions. Nothing else (no TimescaleDB).
resource extensions 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: server
  name: 'azure.extensions'
  dependsOn: [database]
  properties: {
    value: 'PG_TRGM'
    source: 'user-defined'
  }
}

// TLS is on by default; stated here so a portal change shows up as drift in what-if.
resource requireTls 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: server
  name: 'require_secure_transport'
  dependsOn: [extensions]
  properties: {
    value: 'on'
    source: 'user-defined'
  }
}

resource minTls 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: server
  name: 'ssl_min_protocol_version'
  dependsOn: [requireTls]
  properties: {
    value: 'TLSv1.2'
    source: 'user-defined'
  }
}

// Slows down repeated failed password sign-ins (a Flexible Server parameter; confirm it is listed for
// version 16 on the first deploy, runbook section 7).
resource connectionThrottle 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: server
  name: 'connection_throttle.enable'
  dependsOn: [minTls]
  properties: {
    value: 'on'
    source: 'user-defined'
  }
}

resource admin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2024-08-01' = if (!empty(entraAdmin.objectId)) {
  parent: server
  name: empty(entraAdmin.objectId) ? 'none' : entraAdmin.objectId
  dependsOn: [connectionThrottle]
  properties: {
    principalName: entraAdmin.principalName
    principalType: entraAdmin.principalType
    tenantId: tenant().tenantId
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: server
  name: 'to-log-analytics'
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logs: [
      {
        categoryGroup: 'allLogs'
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

output id string = server.id
output name string = server.name
output fqdn string = server.properties.fullyQualifiedDomainName
