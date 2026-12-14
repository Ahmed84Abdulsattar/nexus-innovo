// Manual Container Apps job that runs `pnpm db:migrate` as the server administrator before each app
// rollout (S0-03 sets the image and command). It runs inside the VNet, so it is also how the first
// migration of a new environment is done (PostgreSQL has no public endpoint).
// DATABASE_ADMIN_URL carries no password; the pg client takes it from PGPASSWORD, a Key Vault
// reference to postgres-admin-password, so the password is kept in exactly one place.
import { placeholderImage, kvReference, envValue, envFromVault } from 'shared.bicep'

param location string
param tags object
param environmentId string

@allowed(['dev', 'prod'])
param appEnv string

param keyVaultUri string
param registryServer string
param name string
param identityId string
param image string
param command array
param postgresFqdn string
param postgresAdminLogin string
param databaseName string

@description('Key Vault item that holds the administrator password.')
param adminLoginItemName string

resource job 'Microsoft.App/jobs@2024-03-01' = {
  name: name
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${identityId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Manual'
      replicaTimeout: 1800
      replicaRetryLimit: 0
      manualTriggerConfig: {
        parallelism: 1
        replicaCompletionCount: 1
      }
      registries: [
        {
          server: registryServer
          identity: identityId
        }
      ]
      secrets: [
        kvReference(adminLoginItemName, keyVaultUri, identityId)
      ]
    }
    template: {
      containers: [
        {
          name: 'migrate'
          // Prod never falls back to the placeholder: an empty image there fails the deployment.
          image: appEnv == 'dev' && empty(image) ? placeholderImage : image
          command: empty(command) ? null : command
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            envValue('NODE_ENV', 'production')
            // Written to the database as the environment marker (docs/06 section 8).
            envValue('APP_ENV', appEnv)
            envValue(
              'DATABASE_ADMIN_URL',
              'postgresql://${uriComponent(postgresAdminLogin)}@${postgresFqdn}:5432/${databaseName}?sslmode=verify-full'
            )
            envFromVault('PGPASSWORD', adminLoginItemName)
          ]
        }
      ]
    }
  }
}

output name string = job.name
