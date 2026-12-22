// Manual Container Apps job that runs the migrations as the server administrator before each app
// rollout. Image: db/Dockerfile. Without arguments it migrates, then seeds; infra/scripts/release.mjs
// starts it with `migrate` and then with `seed`. It runs inside the VNet, so it is also how the first
// migration of a new environment is done (PostgreSQL has no public endpoint).
// DATABASE_ADMIN_URL carries no password; the pg client takes it from PGPASSWORD, a Key Vault
// reference to postgres-admin-password, so the password is kept in exactly one place. With password
// logins off (Q103 (a)) there is no PGPASSWORD; the migration then needs Entra token sign-in.
// The entrypoint must never run env, printenv or set -x (docs/12 section 6).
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

@description('Password logins on the server (main.bicep postgresLocalLogins).')
param localLogins bool

@description('Object id of the Entra group of the Nexus administrators (main.bicep bootstrapAdminGroupId). Empty = not set.')
param bootstrapAdminGroupId string = ''

// The first admin group mapping of a new database (Q340, db/src/admin/bootstrap-admin.ts). An id, not a secret.
var bootstrapEnv = empty(bootstrapAdminGroupId)
  ? []
  : [envValue('NEXUS_BOOTSTRAP_ADMIN_GROUP_ID', toLower(bootstrapAdminGroupId))]
var vaultRefs = localLogins ? [kvReference(adminLoginItemName, keyVaultUri, identityId)] : []
var passwordEnv = localLogins ? [envFromVault('PGPASSWORD', adminLoginItemName)] : []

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
      secrets: vaultRefs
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
          env: concat(
            [
              envValue('NODE_ENV', 'production')
              // Written to the database as the environment marker (docs/06 section 8).
              envValue('APP_ENV', appEnv)
              envValue(
                'DATABASE_ADMIN_URL',
                'postgresql://${uriComponent(postgresAdminLogin)}@${postgresFqdn}:5432/${databaseName}?sslmode=verify-full'
              )
            ],
            passwordEnv,
            bootstrapEnv
          )
        }
      ]
    }
  }
}

output name string = job.name
