// Manual Container Apps job that runs the migrations as an administrator of the server before each app
// rollout. Image: db/Dockerfile. Without arguments it migrates, then seeds; infra/scripts/release.mjs
// starts it with `migrate` and then with `seed`. It runs inside the VNet, so it is also how the first
// migration of a new environment is done (PostgreSQL has no public endpoint).
// DATABASE_ADMIN_URL never carries a password.
//   databaseAuth 'entra' (Q103 (a), the normal case): the job signs in as its own managed identity, which
//     postgres.bicep makes an Entra administrator of the server. DATABASE_AUTH=entra makes @nexus/db send
//     an Entra token as the password; there is no PGPASSWORD and no Key Vault reference. The job is also the
//     only grantor of role memberships: DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN name the PostgreSQL
//     logins of the api and worker identities, which it makes members of nexus_api and nexus_worker
//     (db/src/admin/role-bootstrap.ts). They are names, not secrets.
//   databaseAuth 'password' (the way back, docs/runbooks/database-entra-auth.md section 7): the job signs
//     in as the administrator login; the pg client takes the password from PGPASSWORD, a Key Vault
//     reference to postgres-admin-password. Needs password logins on.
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

@description('Name of the job identity: its user name in PostgreSQL in the entra mode.')
param identityName string

@description('Name of the api identity: its login in PostgreSQL, which the job makes a member of nexus_api (entra mode).')
param apiIdentityName string

@description('Name of the worker identity: its login in PostgreSQL, which the job makes a member of nexus_worker (entra mode).')
param workerIdentityName string

@description('Client id of the job identity, for @azure/identity.')
param identityClientId string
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

@allowed(['entra', 'password'])
param databaseAuth string

var usePassword = databaseAuth == 'password' && localLogins
var vaultRefs = usePassword ? [kvReference(adminLoginItemName, keyVaultUri, identityId)] : []
var passwordEnv = usePassword ? [envFromVault('PGPASSWORD', adminLoginItemName)] : []
var entraEnv = databaseAuth == 'entra'
  ? [
      envValue('DATABASE_AUTH', 'entra')
      // Picks the user-assigned identity for @azure/identity.
      envValue('AZURE_CLIENT_ID', identityClientId)
      envValue('DATABASE_API_LOGIN', apiIdentityName)
      envValue('DATABASE_WORKER_LOGIN', workerIdentityName)
    ]
  : []
// While the server has a password administrator (password logins on) and the job signs in with Entra, the job
// gives that login ADMIN OPTION on the three Nexus roles, so the emergency way back can grant them
// (db/src/admin/role-bootstrap.ts, grantAdminOption). No password administrator (prod, and dev once password
// logins are off): nothing is granted, and the job takes back what an earlier run gave (revokeAdminMembership).
var adminLoginEnv = databaseAuth == 'entra' && localLogins
  ? [envValue('DATABASE_PASSWORD_ADMIN_LOGIN', postgresAdminLogin)]
  : []
var databaseUser = databaseAuth == 'entra' ? identityName : postgresAdminLogin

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
                'postgresql://${uriComponent(databaseUser)}@${postgresFqdn}:5432/${databaseName}?sslmode=verify-full'
              )
            ],
            entraEnv,
            adminLoginEnv,
            passwordEnv,
            bootstrapEnv
          )
        }
      ]
    }
  }
}

output name string = job.name
