// Log Analytics workspace + workspace-based Application Insights (docs/03 section 7: pino and
// OpenTelemetry to Azure Monitor). Every other module sends its diagnostic settings to this workspace.
// Local authentication is off: telemetry is accepted only with an Entra token, so the connection string
// is not a secret (it is passed as a plain setting). Only the api identity gets Monitoring Metrics
// Publisher: the api is the only sender (apps/api/src/common/observability/telemetry.ts, which gives the
// exporter the managed identity credential). The worker sends no telemetry and has no such right.
param location string
param tags object
param logAnalyticsName string
param appInsightsName string

@minValue(30)
@maxValue(730)
param retentionDays int

@description('Daily ingestion cap in GB; -1 = no cap.')
param dailyCapGb int

@description('Managed identities that send telemetry.')
param publisherPrincipalIds array

var monitoringMetricsPublisherRoleId = '3913510d-42f4-4e42-8a64-420c390055eb'

resource workspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: logAnalyticsName
  location: location
  tags: tags
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: retentionDays
    workspaceCapping: {
      dailyQuotaGb: dailyCapGb
    }
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: appInsightsName
  location: location
  tags: tags
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: workspace.id
    IngestionMode: 'LogAnalytics'
    DisableLocalAuth: true
    publicNetworkAccessForIngestion: 'Enabled'
    publicNetworkAccessForQuery: 'Enabled'
  }
}

resource publishers 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for principalId in publisherPrincipalIds: {
    scope: appInsights
    name: guid(appInsights.id, principalId, monitoringMetricsPublisherRoleId)
    properties: {
      principalId: principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        monitoringMetricsPublisherRoleId
      )
    }
  }
]

output logAnalyticsWorkspaceId string = workspace.id
output appInsightsName string = appInsights.name
