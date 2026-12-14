// The three Container Apps resources:
//   api      NestJS API, external HTTPS ingress, 1..10 replicas on HTTP load (docs/03 section 2)
//   worker   the only DATOMS caller, no ingress, exactly 1 replica (leader lock; docs/03 section 2)
//   migrate  a manual job that runs `pnpm db:migrate` as the server administrator before each rollout
//            (S0-03 sets its image and command)
// Settings follow docs/04 "Environment variables" and the deploy assertions of docs/12 section 6.
// Secrets are Key Vault references read with each app's own identity; no value is in this file.
// With an empty image name the public placeholder image runs (before S0-03 builds real images).
param location string
param tags object
param environmentId string

@allowed(['dev', 'prod'])
param appEnv string

param keyVaultUri string
param registryServer string

@description('Key Vault secret names, see main.bicep.')
param secretNames object

param apiName string
param workerName string
param migrateJobName string
param apiIdentityId string
param apiIdentityClientId string
param workerIdentityId string
param workerIdentityClientId string
param migrateIdentityId string
param apiImage string
param workerImage string
param migrateImage string
param migrateCommand array
param apiCpu string
param apiMemory string
param apiMinReplicas int
param apiMaxReplicas int
param workerCpu string
param workerMemory string
param entraTenantId string
param entraApiClientId string
param entraApiAudience string
param entraWebClientId string
param corsAllowedOrigins string
param webPubSubEndpoint string
param webPubSubHub string
param liveMode string
param logLevel string
param datomsLive bool

param datomsMaxShareCeiling string

param datomsOrgId string
param datomsMonthlyCreditAllowance string
param arcgisKeyConfigured bool

// Public "hello world" image (listens on port 80), used until S0-03 pushes real images.
var placeholderImage = 'mcr.microsoft.com/k8se/quickstart:latest'
var apiIsPlaceholder = empty(apiImage)
var apiPort = apiIsPlaceholder ? 80 : 3000

// A Key Vault reference: the app resolves the latest version with the given identity. A new revision
// (or a restart) picks up a rotated value (runbook.md section 7.6).
func kvSecret(secretName string, vaultUri string, identityResourceId string) object => {
  name: secretName
  keyVaultUrl: '${vaultUri}secrets/${secretName}'
  identity: identityResourceId
}

// One environment variable with a plain (non-secret) value, or one that reads a secret of the app.
func envValue(varName string, varValue string) object => {
  name: varName
  value: varValue
}

func envSecret(varName string, appSecretName string) object => {
  name: varName
  secretRef: appSecretName
}

// ---------------------------------------------------------------------
// api
// ---------------------------------------------------------------------
var apiSecretRefs = concat(
  [
    kvSecret(secretNames.databaseUrlApi, keyVaultUri, apiIdentityId)
    kvSecret(secretNames.appInsightsConnectionString, keyVaultUri, apiIdentityId)
  ],
  arcgisKeyConfigured ? [kvSecret(secretNames.arcgisApiKey, keyVaultUri, apiIdentityId)] : []
)

// AUTH_MODE is deliberately absent (never `dev` outside local, docs/08 section 7). PORT keeps its default 3000.
var apiEnv = concat(
  [
    envValue('NODE_ENV', 'production')
    envValue('APP_ENV', appEnv)
    envValue('ENTRA_TENANT_ID', entraTenantId)
    envValue('ENTRA_API_CLIENT_ID', entraApiClientId)
    envValue('ENTRA_API_AUDIENCE', entraApiAudience)
    envValue('ENTRA_WEB_CLIENT_ID', entraWebClientId)
    envSecret('DATABASE_URL', secretNames.databaseUrlApi)
    envValue('CORS_ALLOWED_ORIGINS', corsAllowedOrigins)
    // Container Apps ingress with nothing in front of it (Q46). Change only with docs/08 section 6.
    envValue('TRUST_PROXY', '1')
    envValue('KEY_VAULT_URI', keyVaultUri)
    envValue('WEB_PUBSUB_ENDPOINT', webPubSubEndpoint)
    envValue('WEB_PUBSUB_HUB', webPubSubHub)
    envValue('LIVE_MODE', liveMode)
    envSecret('APPLICATIONINSIGHTS_CONNECTION_STRING', secretNames.appInsightsConnectionString)
    envValue('LOG_LEVEL', logLevel)
    // Picks the user-assigned identity for @azure/identity (Web PubSub, Key Vault).
    envValue('AZURE_CLIENT_ID', apiIdentityClientId)
  ],
  arcgisKeyConfigured ? [envSecret('ARCGIS_API_KEY', secretNames.arcgisApiKey)] : []
)

// /health/live is the one @Public route (docs/10). The placeholder image has no such route.
var apiHealthProbes = [
  {
    type: 'Startup'
    httpGet: {
      path: '/health/live'
      port: apiPort
    }
    periodSeconds: 5
    failureThreshold: 24
  }
  {
    type: 'Liveness'
    httpGet: {
      path: '/health/live'
      port: apiPort
    }
    periodSeconds: 30
    failureThreshold: 3
  }
]
var apiProbes = apiIsPlaceholder ? [] : apiHealthProbes

resource api 'Microsoft.App/containerApps@2024-03-01' = {
  name: apiName
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${apiIdentityId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: apiPort
        transport: 'http'
        allowInsecure: false
        traffic: [
          {
            latestRevision: true
            weight: 100
          }
        ]
      }
      registries: [
        {
          server: registryServer
          identity: apiIdentityId
        }
      ]
      secrets: apiSecretRefs
    }
    template: {
      containers: [
        {
          name: 'api'
          image: apiIsPlaceholder ? placeholderImage : apiImage
          resources: {
            cpu: json(apiCpu)
            memory: apiMemory
          }
          env: apiEnv
          probes: apiProbes
        }
      ]
      scale: {
        minReplicas: apiMinReplicas
        maxReplicas: apiMaxReplicas
        rules: [
          {
            name: 'http-load'
            http: {
              metadata: {
                concurrentRequests: '50'
              }
            }
          }
        ]
      }
    }
  }
}

// ---------------------------------------------------------------------
// worker
// ---------------------------------------------------------------------
var workerSecretRefs = concat(
  [
    kvSecret(secretNames.databaseUrlWorker, keyVaultUri, workerIdentityId)
    kvSecret(secretNames.appInsightsConnectionString, keyVaultUri, workerIdentityId)
  ],
  datomsLive ? [kvSecret(secretNames.datomsToken, keyVaultUri, workerIdentityId)] : []
)

// Unset (no monthly bound) when the contract figure is not known yet (Q5).
var monthlyAllowanceEnv = empty(datomsMonthlyCreditAllowance) ? [] : [envValue('DATOMS_MONTHLY_CREDIT_ALLOWANCE', datomsMonthlyCreditAllowance)]

var workerEnv = concat(
  [
    envValue('NODE_ENV', 'production')
    envValue('APP_ENV', appEnv)
    envSecret('WORKER_DATABASE_URL', secretNames.databaseUrlWorker)
    // Fixtures unless true. Outside prod a live worker also needs poll.subset_external_ids (ADR 0005).
    envValue('DATOMS_LIVE', datomsLive ? 'true' : 'false')
    envValue('DATOMS_ORG_ID', datomsOrgId)
    // Required in every environment: 0.1 in dev, 1 in prod (docs/12 section 6).
    envValue('DATOMS_MAX_SHARE_CEILING', datomsMaxShareCeiling)
    envValue('KEY_VAULT_URI', keyVaultUri)
    envValue('WEB_PUBSUB_ENDPOINT', webPubSubEndpoint)
    envValue('WEB_PUBSUB_HUB', webPubSubHub)
    envValue('LIVE_MODE', liveMode)
    envSecret('APPLICATIONINSIGHTS_CONNECTION_STRING', secretNames.appInsightsConnectionString)
    envValue('LOG_LEVEL', logLevel)
    envValue('AZURE_CLIENT_ID', workerIdentityClientId)
  ],
  datomsLive ? [envSecret('DATOMS_TOKEN', secretNames.datomsToken)] : [],
  monthlyAllowanceEnv
)

resource worker 'Microsoft.App/containerApps@2024-03-01' = {
  name: workerName
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${workerIdentityId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      registries: [
        {
          server: registryServer
          identity: workerIdentityId
        }
      ]
      secrets: workerSecretRefs
    }
    template: {
      containers: [
        {
          name: 'worker'
          image: empty(workerImage) ? placeholderImage : workerImage
          resources: {
            cpu: json(workerCpu)
            memory: workerMemory
          }
          env: workerEnv
        }
      ]
      // Exactly one replica. During a revision change two may overlap briefly; the leader lock makes
      // that safe (runbook.md section 7.4).
      scale: {
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}

// ---------------------------------------------------------------------
// migrate (manual job, started by the deploy pipeline before the app rollout)
// ---------------------------------------------------------------------
resource migrate 'Microsoft.App/jobs@2024-03-01' = {
  name: migrateJobName
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${migrateIdentityId}': {}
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
          identity: migrateIdentityId
        }
      ]
      secrets: [
        kvSecret(secretNames.databaseAdminUrl, keyVaultUri, migrateIdentityId)
      ]
    }
    template: {
      containers: [
        {
          name: 'migrate'
          image: empty(migrateImage) ? placeholderImage : migrateImage
          command: empty(migrateCommand) ? null : migrateCommand
          resources: {
            cpu: json('0.5')
            memory: '1Gi'
          }
          env: [
            envValue('NODE_ENV', 'production')
            // Written to the database as the environment marker (docs/06 section 8).
            envValue('APP_ENV', appEnv)
            envSecret('DATABASE_ADMIN_URL', secretNames.databaseAdminUrl)
          ]
        }
      ]
    }
  }
}

output apiFqdn string = api.properties.configuration.ingress.fqdn
output workerName string = worker.name
output migrateJobName string = migrate.name
