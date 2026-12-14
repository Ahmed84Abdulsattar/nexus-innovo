// Container Apps environment for the api, the worker and the migration job. Workload-profile
// environment with the Consumption profile only. Logs go to Azure Monitor and from there to Log
// Analytics through a diagnostic setting (no workspace shared key in the template). App metrics stay on
// the Container Apps themselves (Azure Monitor metrics).
// No VNet yet (Q104). A VNet can only be given to an environment when it is created, so S7-02 must
// land before the first prod deploy (otherwise the prod environment has to be recreated).
param location string
param tags object
param name string
param logAnalyticsWorkspaceId string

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
    zoneRedundant: false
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
