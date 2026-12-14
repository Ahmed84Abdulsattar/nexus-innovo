// Custom role "Nexus Secret Writer" (security re-check P3). Deployed ONCE per tenant by an Owner of the
// subscription, before the first environment (runbook azure-environment.md section 2):
//   az deployment sub create --location uaenorth --template-file infra/roles.bicep
// When prod gets its own subscription, add it to assignableSubscriptionIds and run it again.
// The ops identity gets this role on each hand-made secret: it may write a new version, change the
// attributes (expiry, disable an old version) and list versions, but never read a value and never
// delete. Key Vault Secrets Officer would allow both.
targetScope = 'subscription'

import { secretWriterRoleSeed } from 'modules/shared.bicep'

@description('Subscription ids where the role may be assigned (dev and prod).')
param assignableSubscriptionIds array = [subscription().subscriptionId]

resource secretWriter 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  // The same id in every subscription of the tenant; main.bicep computes it from the same seed.
  name: guid(tenant().tenantId, secretWriterRoleSeed)
  properties: {
    roleName: 'Nexus Secret Writer'
    description: 'Set and update Key Vault secrets and read their metadata. No value read, no delete. Nexus ops identity only.'
    type: 'CustomRole'
    permissions: [
      {
        actions: []
        notActions: []
        dataActions: [
          'Microsoft.KeyVault/vaults/secrets/setSecret/action'
          'Microsoft.KeyVault/vaults/secrets/readMetadata/action'
          'Microsoft.KeyVault/vaults/secrets/update/action'
        ]
        notDataActions: []
      }
    ]
    assignableScopes: [for id in assignableSubscriptionIds: '/subscriptions/${id}']
  }
}

output roleDefinitionId string = secretWriter.id
