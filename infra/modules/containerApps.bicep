// The two long-running Container Apps:
//   api      NestJS API, external HTTPS ingress, 1..10 replicas on HTTP load (docs/03 section 2)
//   worker   the only DATOMS caller, no ingress, exactly 1 replica (leader lock; docs/03 section 2)
// The migrate job is in migrateJob.bicep (it must exist before the app secrets do).
// Settings follow docs/04 "Environment variables" and the deploy assertions of docs/12 section 6.
// Secrets are Key Vault references read with each app's own identity; no value is in this file.
// PostgreSQL sign-in (Q103 (a)): with databaseAuth 'entra' each app signs in as its own managed identity
// with an Entra token (DATABASE_AUTH=entra; AZURE_CLIENT_ID picks the identity), so its database URL holds
// a role name and no password and is a plain setting. With 'password' the URL is a Key Vault secret.
// Dev only: an empty image name runs the pinned public placeholder (before S0-03 builds images).
// Prod never falls back: an empty image there fails the deployment.
import { placeholderImage, kvReference, envValue, envFromVault } from 'shared.bicep'

param location string
param tags object
param environmentId string

@allowed(['dev', 'prod'])
param appEnv string

param keyVaultUri string
param registryServer string

@description('Key Vault item names, see main.bicep.')
param vaultItems object

param appInsightsName string
param apiName string
param workerName string
param apiIdentityId string
param apiIdentityClientId string
param workerIdentityId string
param workerIdentityClientId string

@allowed(['entra', 'password'])
param databaseAuth string

@description('PostgreSQL roles of the app identities (the identity names), used in the entra mode.')
param apiDatabaseRole string
param workerDatabaseRole string
param postgresFqdn string
param databaseName string
param apiImage string
param workerImage string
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

var placeholderAllowed = appEnv == 'dev'
var apiIsPlaceholder = placeholderAllowed && empty(apiImage)
var apiPort = apiIsPlaceholder ? 80 : 3000

// Not a secret: Application Insights accepts telemetry only with an Entra token (DisableLocalAuth).
// Only the api reads it (apps/api/src/common/observability/telemetry.ts) and signs in with its identity
// (AZURE_CLIENT_ID). Secrets reach the apps as Key Vault references below, so no app needs the vault address.
resource appInsights 'Microsoft.Insights/components@2020-02-02' existing = {
  name: appInsightsName
}

var telemetryEnv = envValue('APPLICATIONINSIGHTS_CONNECTION_STRING', appInsights.properties.ConnectionString)

var databaseEntra = databaseAuth == 'entra'
var databaseAddress = '${postgresFqdn}:5432/${databaseName}?sslmode=verify-full'

// ---------------------------------------------------------------------
// api
// ---------------------------------------------------------------------
var apiVaultRefs = concat(
  databaseEntra ? [] : [kvReference(vaultItems.databaseUrlApi, keyVaultUri, apiIdentityId)],
  arcgisKeyConfigured ? [kvReference(vaultItems.arcgisApiKey, keyVaultUri, apiIdentityId)] : []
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
    envValue('CORS_ALLOWED_ORIGINS', corsAllowedOrigins)
    // Container Apps ingress with nothing in front of it (Q46). Change only with docs/08 section 6.
    envValue('TRUST_PROXY', '1')
    envValue('WEB_PUBSUB_ENDPOINT', webPubSubEndpoint)
    envValue('WEB_PUBSUB_HUB', webPubSubHub)
    envValue('LIVE_MODE', liveMode)
    telemetryEnv
    envValue('LOG_LEVEL', logLevel)
    // Picks the user-assigned identity for @azure/identity (PostgreSQL, Web PubSub, Key Vault, Azure Monitor).
    envValue('AZURE_CLIENT_ID', apiIdentityClientId)
  ],
  databaseEntra
    ? [
        envValue('DATABASE_AUTH', 'entra')
        envValue('DATABASE_URL', 'postgresql://${uriComponent(apiDatabaseRole)}@${databaseAddress}')
      ]
    : [envFromVault('DATABASE_URL', vaultItems.databaseUrlApi)],
  arcgisKeyConfigured ? [envFromVault('ARCGIS_API_KEY', vaultItems.arcgisApiKey)] : []
)

// /health/* is the one @Public area (docs/10). The placeholder image has no such routes.
// Startup and liveness use /health/live, which never asks the database: a database outage must not
// make the platform restart healthy containers. Readiness uses /health/ready (S1-09b), which asks the
// database with a 2 s limit: a replica that cannot reach it gets no traffic until it can again.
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
  {
    type: 'Readiness'
    httpGet: {
      path: '/health/ready'
      port: apiPort
    }
    // The check answers within 2 s (READINESS_TIMEOUT_MS). Three misses in a row = 30 s without the database.
    periodSeconds: 10
    timeoutSeconds: 4
    failureThreshold: 3
    successThreshold: 1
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
      secrets: apiVaultRefs
    }
    template: {
      // On SIGTERM the api finishes the requests that are running (apps/api/src/common/http/shutdown.ts).
      // The longest one is a CSV export: it may run up to EXPORT_MAX_SEND_SECONDS (230 s), but on SIGTERM it is
      // cut within 55 s (EXPORT_SHUTDOWN_CUT_MS), and a statement of its read ends within 60 s
      // (EXPORT_DEADLINE_MS). So the platform waits 75 s before it kills the container, which leaves time to
      // close the pool and the LISTEN connection; its default of 30 s would kill a running export without its
      // csv_export_cut line. infra/scripts/alert-signals.test.mjs keeps these numbers in step.
      terminationGracePeriodSeconds: 75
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
var workerVaultRefs = concat(
  databaseEntra ? [] : [kvReference(vaultItems.databaseUrlWorker, keyVaultUri, workerIdentityId)],
  datomsLive ? [kvReference(vaultItems.datomsToken, keyVaultUri, workerIdentityId)] : []
)

// Unset (no monthly bound) when the contract figure is not known yet (Q5).
var monthlyAllowanceEnv = empty(datomsMonthlyCreditAllowance) ? [] : [envValue('DATOMS_MONTHLY_CREDIT_ALLOWANCE', datomsMonthlyCreditAllowance)]

var workerEnv = concat(
  [
    envValue('NODE_ENV', 'production')
    envValue('APP_ENV', appEnv)
    // Fixtures unless true. Outside prod a live worker also needs poll.subset_external_ids (ADR 0005).
    envValue('DATOMS_LIVE', datomsLive ? 'true' : 'false')
    envValue('DATOMS_ORG_ID', datomsOrgId)
    // Required in every environment: at most 0.1 in dev, 1 in prod (docs/12 section 6; main.bicep clamps dev).
    envValue('DATOMS_MAX_SHARE_CEILING', datomsMaxShareCeiling)
    envValue('WEB_PUBSUB_ENDPOINT', webPubSubEndpoint)
    envValue('WEB_PUBSUB_HUB', webPubSubHub)
    envValue('LIVE_MODE', liveMode)
    // No APPLICATIONINSIGHTS_CONNECTION_STRING: the worker sends no telemetry. Its health signal is the
    // heartbeat line in the log (nexus.worker.heartbeat), which the alert rules read (Q292).
    envValue('LOG_LEVEL', logLevel)
    envValue('AZURE_CLIENT_ID', workerIdentityClientId)
  ],
  databaseEntra
    ? [
        envValue('DATABASE_AUTH', 'entra')
        envValue('WORKER_DATABASE_URL', 'postgresql://${uriComponent(workerDatabaseRole)}@${databaseAddress}')
      ]
    : [envFromVault('WORKER_DATABASE_URL', vaultItems.databaseUrlWorker)],
  datomsLive ? [envFromVault('DATOMS_TOKEN', vaultItems.datomsToken)] : [],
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
      secrets: workerVaultRefs
    }
    template: {
      containers: [
        {
          name: 'worker'
          image: placeholderAllowed && empty(workerImage) ? placeholderImage : workerImage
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
      // On SIGTERM the worker waits up to 30 s for a running job, then gives the leader lock back
      // (apps/worker/src/scheduler/scheduler.service.ts). The default of 30 s would cut that off.
      terminationGracePeriodSeconds: 60
    }
  }
}

output apiFqdn string = api.properties.configuration.ingress.fqdn
output workerName string = worker.name
