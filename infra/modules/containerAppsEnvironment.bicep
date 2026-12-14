// Container Apps environment for the api, the worker and the migration job. Workload-profile
// environment with the Consumption profile only. Logs go to Azure Monitor and from there to Log
// Analytics through a diagnostic setting (no workspace shared key in the template). App metrics stay on
// the Container Apps themselves (Azure Monitor metrics).
// VNet-integrated (Q104): the infrastructure subnet can only be set when the environment is created.
// External: the api keeps a public HTTPS ingress (browsers, Q20); everything else stays private.
param location string
param tags object
param name string
param logAnalyticsWorkspaceId string

@description('snet-aca of network.bicep (delegated to Microsoft.App/environments).')
param infrastructureSubnetId string

@description('Spread replicas over availability zones (prod).')
param zoneRedundant bool

resource managedEnvironment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: name
  location: location
  tags: tags
  properties: {
    appLogsConfiguration: {
      destination: 'azure-monitor'
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
    vnetConfiguration: {
      infrastructureSubnetId: infrastructureSubnetId
      internal: false
    }
    zoneRedundant: zoneRedundant
  }
}

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: managedEnvironment
  name: 'to-log-analytics'
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logs: [
      {
        categoryGroup: 'allLogs'
        enabled: true
      }
    ]
  }
}

output id string = managedEnvironment.id
output name string = managedEnvironment.name
output defaultDomain string = managedEnvironment.properties.defaultDomain
