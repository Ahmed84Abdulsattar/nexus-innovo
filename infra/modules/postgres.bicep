// Azure Database for PostgreSQL Flexible Server 16 (ADR 0003: native partitions, no TimescaleDB).
// One server per environment: roles are server-wide, so dev and prod never share a server (docs/06
// section 9). The schema, roles and grants come from `pnpm db:migrate`, never from this template.
//
// Authentication: Entra and password both on. Password logins exist because @nexus/db connects with a
// URL today and has no Entra token support yet (Q103). The administrator password comes in as a secure
// parameter and is stored in Key Vault by keyVaultGeneratedSecrets.bicep.
// Network: public endpoint, TLS required, no open IP range. Only the "Azure services" rule while
// Container Apps has no VNet (Q104). S7-02 adds the private endpoint and turns public access off.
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

@secure()
param adminPassword string

param allowAzureServices bool

@description('{ objectId, principalName, principalType } of the Entra administrator; empty objectId = none.')
param entraAdmin object

param logAnalyticsWorkspaceId string

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: skuName
    tier: skuTier
  }
  properties: {
    version: '16'
    administratorLogin: adminLogin
    administratorLoginPassword: adminPassword
    authConfig: {
      activeDirectoryAuth: 'Enabled'
      passwordAuth: 'Enabled'
      tenantId: tenant().tenantId
    }
    storage: {
      storageSizeGB: storageGb
      autoGrow: 'Enabled'
    }
    backup: {
      backupRetentionDays: backupRetentionDays
      // Geo-redundant backup would copy data to the paired region (Q106); off until decided.
      geoRedundantBackup: 'Disabled'
    }
    highAvailability: {
      mode: highAvailability ? 'ZoneRedundant' : 'Disabled'
    }
    network: {
      publicNetworkAccess: 'Enabled'
    }
  }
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

// db/schema.sql needs pg_trgm, and Azure allows only listed extensions. Nothing else (no TimescaleDB).
// The server settings are changed one after another: Flexible Server refuses parallel changes.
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
    value: 'ON'
    source: 'user-defined'
  }
}

// 0.0.0.0 - 0.0.0.0 is Azure's special rule "allow public access from Azure services" (any tenant's
// Azure resources may try to connect; they still need a login). No internet range is ever opened here.
resource allowAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = if (allowAzureServices) {
  parent: server
  name: 'AllowAllAzureServicesAndResourcesWithinAzureIps'
  dependsOn: [requireTls]
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

resource admin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2024-08-01' = if (!empty(entraAdmin.objectId)) {
  parent: server
  name: empty(entraAdmin.objectId) ? 'none' : entraAdmin.objectId
  dependsOn: [requireTls, allowAzure]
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

output name string = server.name
output fqdn string = server.properties.fullyQualifiedDomainName
