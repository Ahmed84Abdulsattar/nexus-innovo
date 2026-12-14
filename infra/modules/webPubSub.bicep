// Azure Web PubSub for live push (ADR 0008: hub `nexus`, one group per project, joins done on the
// server). Live push is deferred in phase 1 (ADR 0017, on another branch), so nothing uses this resource
// yet; it is kept so the push work needs no infra change. Browsers reach it directly, so it keeps a
// public endpoint (Entra only). Access keys are off (disableLocalAuth): the api and worker use their managed identities
// (Web PubSub Service Owner), so there is no connection string to keep. The hub needs no resource of its
// own: Nexus uses no upstream event handler.
param location string
param tags object
param name string

@allowed(['Free_F1', 'Standard_S1', 'Premium_P1'])
param sku string

param units int
param ownerPrincipalIds array
param logAnalyticsWorkspaceId string

var webPubSubServiceOwnerRoleId = '12cf5a90-567b-43ae-8102-96cf46c7d9b4'

resource service 'Microsoft.SignalRService/webPubSub@2024-03-01' = {
  name: name
  location: location
  tags: tags
  sku: {
    name: sku
    capacity: sku == 'Free_F1' ? 1 : units
  }
  properties: {
    disableLocalAuth: true
    disableAadAuth: false
    publicNetworkAccess: 'Enabled'
    tls: {
      clientCertEnabled: false
    }
  }
}

resource owners 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for principalId in ownerPrincipalIds: {
    scope: service
    name: guid(service.id, principalId, webPubSubServiceOwnerRoleId)
    properties: {
      principalId: principalId
      principalType: 'ServicePrincipal'
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        webPubSubServiceOwnerRoleId
      )
    }
  }
]

resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: service
  name: 'to-log-analytics'
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    // Not HttpRequestLogs (or allLogs): request URIs can carry client access tokens.
    logs: [
      {
        category: 'ConnectivityLogs'
        enabled: true
      }
      {
        category: 'MessagingLogs'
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

output name string = service.name
output endpoint string = 'https://${service.properties.hostName}'
