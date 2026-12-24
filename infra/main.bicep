// =====================================================================
// Nexus: one Azure environment (dev or prod) in one resource group.
// The same file builds every environment; only the parameter file changes (infra/env/*.bicepparam,
// ADR 0008: dev and prod only). How to deploy: docs/runbooks/azure-environment.md.
//
// Rules this template keeps (docs/03 section 6, docs/04, docs/08 section 6, docs/12 section 6):
//   * Region UAE North for everything that holds data. Static Web Apps is not offered there (Q108).
//   * No secret in any file. Secrets live in Key Vault. The apps read them through Container Apps
//     Key Vault references with their own user-assigned managed identity, and each identity may
//     read only the secrets it needs (per-secret role assignments).
//   * PostgreSQL has no app password (Q103 (a)): the api, the worker and the migrate job sign in with
//     Entra tokens of their managed identities (docs/runbooks/database-entra-auth.md).
//   * APP_ENV is dev or prod, AUTH_MODE is never set, TRUST_PROXY=1, CORS is the web origin,
//     DATOMS_MAX_SHARE_CEILING is explicit (docs/12 section 6).
//   * No Front Door, no WAF, no archive job (ADR 0008; Q20, Q15). No Microsoft Graph secret.
//   * Private network in every environment (Q104, Ahmed 2026-12-14): VNet-integrated Container Apps,
//     PostgreSQL and Key Vault only through private endpoints, no public endpoint and no firewall rule.
//   * Dev only for now (security review M2): 'prod' is added back to environmentName by S7-05, after
//     S7-02 has passed its checks on dev.
// =====================================================================
targetScope = 'resourceGroup'

// ---------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------
@description('Cloud environment. Becomes APP_ENV of every app and the database marker (no test env, ADR 0008). Only dev until S7-05 adds prod back (with the CI build of prod.bicepparam).')
@allowed(['dev'])
param environmentName string

@description('Region of every resource that holds data. Nexus data stays in UAE North (docs/08 section 6).')
@allowed(['uaenorth'])
param location string = 'uaenorth'

@description('Optional suffix for the globally unique names (Key Vault, registry, storage, Postgres, Web PubSub) when the plain name is taken (Q105).')
@maxLength(6)
param uniqueSuffix string = ''

@description('Extra tags (for example ones an Azure Policy requires, Q25).')
param extraTags object = {}

@description('False on the very first run of a new environment: builds the platform and the migrate job only, so the database can be migrated and the hand-made Key Vault secrets added before the apps reference them (runbook section 4).')
param deployApps bool = true

@description('Address space of the environment VNet, a /16 that overlaps no other Nexus or Innovo network (Q104).')
param vnetAddressPrefix string

@description('Zone-redundant Container Apps environment (prod). Can only be set when the environment is created.')
param containerAppsZoneRedundant bool = false

// ---------------------------------------------------------------------
// Monitoring
// ---------------------------------------------------------------------
@description('Log Analytics retention in days (Q106).')
@minValue(30)
@maxValue(730)
param logRetentionDays int = 30

@description('Daily Log Analytics ingestion cap in GB; -1 means no cap (Q106).')
param logDailyCapGb int = -1

@description('The one switch for alerts (Q294): true creates the alert rules and the action group (S8-02), false creates nothing. Off in every environment until the pilot (Ahmed 2026-12-22); the log rules add a small monthly cost. Needs deployApps. How to switch on: docs/runbooks/alerts.md section 2.')
param alertsEnabled bool = false

@description('Alert receivers: [{ name: string, emailAddress: string }]. Read from the environment variable NEXUS_ALERT_EMAILS at deploy time; never write an address in a file (Q294).')
param alertEmailReceivers array = []

@description('Open database connections that raise an alert: about 80 % of max_connections of the chosen PostgreSQL size.')
param alertDatabaseConnections int = 340

// ---------------------------------------------------------------------
// PostgreSQL Flexible Server 16 (ADR 0003: no TimescaleDB)
// ---------------------------------------------------------------------
@description('Compute SKU, for example Standard_B2s (Burstable) or Standard_D2ds_v5 (General Purpose).')
param postgresSkuName string

@allowed(['Burstable', 'GeneralPurpose', 'MemoryOptimized'])
param postgresSkuTier string

@minValue(32)
param postgresStorageGb int

@description('Point-in-time restore window. Prod: 35 days (docs/06 section 9).')
@minValue(7)
@maxValue(35)
param postgresBackupRetentionDays int

@description('Zone-redundant HA (prod, docs/03 section 2). Needs General Purpose or Memory Optimized.')
param postgresHighAvailability bool

@description('How the api, the worker and the migrate job sign in to PostgreSQL (Q103 (a)). entra: with a Microsoft Entra token of their own managed identity, no password and no database secret in Key Vault. password: the way back only (docs/runbooks/database-entra-auth.md section 7): password logins with their URLs in Key Vault; needs postgresLocalLogins = true.')
@allowed(['entra', 'password'])
param databaseAuth string = 'entra'

@description('Server administrator login name (not a secret). A password login: used only while password logins are on (setting up an environment, and the way back). Letters, digits, - and _ only, and not a name that starts with "azure" or "pg_", nor "postgres": the migrate job refuses such a name in DATABASE_PASSWORD_ADMIN_LOGIN and stops (db/src/admin/role-bootstrap.ts).')
param postgresAdminLogin string = 'nexusadmin'

@description('New server administrator password, or empty to leave it unchanged (needed only when the server is created, and to rotate it). Never in a file: the parameter file reads NEXUS_PG_ADMIN_PASSWORD, and this template stores a new value in Key Vault.')
@secure()
param postgresAdminPassword string = ''

@description('Password logins on the server (the administrator, and the app logins of the password mode). The default is true only so that the password mode (the way back) and a dev set-up with a bootstrap password keep working; every parameter file states its value. prod.bicepparam says false: the prod server never accepts a password (docs/runbooks/database-entra-auth.md section 6), and infra/scripts/release.mjs refuses a prod release while it does.')
param postgresLocalLogins bool = true

@description('Makes the ops identity an Entra administrator of the PostgreSQL server. Only for the set-up window in which the ops container creates the database roles of the api and worker identities (docs/runbooks/database-entra-auth.md section 4); false at all other times (security review L4). Bicep does not remove an administrator: after the window, delete it as that runbook says.')
param postgresOpsAdmin bool = false

@description('Optional extra Entra administrator of the server for break-glass (Q107): { objectId, principalName } of an Entra GROUP. Always registered as a group, never a single user or a service principal. Empty objectId = none.')
param postgresEntraAdmin object = {
  objectId: ''
  principalName: ''
}

// ---------------------------------------------------------------------
// Other platform services
// ---------------------------------------------------------------------
@allowed(['Basic', 'Standard', 'Premium'])
param containerRegistrySku string

@description('Web PubSub SKU: Free_F1 (20 connections, no SLA) or Standard_S1 (1,000 connections per unit).')
@allowed(['Free_F1', 'Standard_S1', 'Premium_P1'])
param webPubSubSku string

@minValue(1)
param webPubSubUnits int = 1

@allowed(['Standard_LRS', 'Standard_ZRS'])
param storageSku string

@allowed(['Free', 'Standard'])
param staticWebAppSku string

@description('Static Web Apps is not offered in UAE North; it serves static files only, no Nexus data (Q108).')
@allowed(['westeurope', 'eastus2', 'centralus', 'westus2', 'eastasia'])
param staticWebAppLocation string = 'westeurope'

@description('Key Vault purge protection. Cannot be turned off again once on (Q106).')
param keyVaultPurgeProtection bool

@description('Hand-made Key Vault secrets to CREATE with a random placeholder on this run, so the ops identity can be granted write access to exactly them (a role cannot be scoped to a missing secret). Set only by infra/scripts/deploy-with-placeholders.sh, which refuses a name that exists; ignored when deployApps is true. Empty on routine runs.')
param vaultPlaceholderItems array = []

// ---------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------
@description('Full image names, for example crnexusdev.azurecr.io/nexus-api:<sha>. Empty = the pinned public placeholder image in dev (until S0-03 builds images); prod requires real images.')
param apiImage string = ''
param workerImage string = ''
param migrateImage string = ''

@description('Command of the migration job. Empty = the entrypoint of db/Dockerfile: migrate, then seed.')
param migrateCommand array = []

param apiCpu string = '0.5'
param apiMemory string = '1Gi'

@minValue(0)
param apiMinReplicas int = 1

@maxValue(10)
param apiMaxReplicas int = 10

param workerCpu string = '1'
param workerMemory string = '2Gi'

@description('Microsoft Entra tenant id (public). Defaults to the tenant of the subscription.')
param entraTenantId string = tenant().tenantId

@description('nexus-api application (client) id, from S0-04. Empty until then: the API refuses to start.')
param entraApiClientId string = ''

@description('nexus-api identifier URI, for example api://nexus-api (S0-04).')
param entraApiAudience string = ''

@description('nexus-web application (client) id, from S0-04.')
param entraWebClientId string = ''

@description('Object id of the Entra security group of the Nexus administrators (docs/runbooks/entra-app-registration.md section 6, Q340). The migrate job maps it to the admin role when the database has no admin group mapping, and never changes an existing one. Empty = no bootstrap.')
param bootstrapAdminGroupId string = ''

@description('Extra exact https origins for CORS (a custom domain later). The Static Web App origin is always added.')
param extraCorsOrigins array = []

@description('DATOMS_LIVE. False in dev (fixtures, ADR 0005); prod must be true (the worker refuses fixtures in prod).')
param datomsLive bool

@description('DATOMS_MAX_SHARE_CEILING: 0.1 in dev, 1 in prod, always explicit (docs/12 section 6). Dev is clamped to at most 0.1.')
@allowed(['0.001', '0.01', '0.05', '0.1', '0.2', '0.5', '1'])
param datomsMaxShareCeiling string

@description('DATOMS_ORG_ID (public). Innovo is 20283.')
param datomsOrgId string = '20283'

@description('DATOMS_MONTHLY_CREDIT_ALLOWANCE (Q5). Empty = not set = no monthly bound.')
param datomsMonthlyCreditAllowance string = ''

@description('True when the secret arcgis-api-key exists in Key Vault (Q23). False: the API runs without a map key.')
param arcgisKeyConfigured bool = false

@allowed(['pubsub', 'poll'])
param liveMode string = 'pubsub'

@description('LOG_LEVEL of the api and the worker. Never below info: the alert rules and the worker heartbeat read info lines, and both apps refuse to start with warn or error.')
@allowed(['info', 'debug', 'verbose'])
param logLevel string = 'info'

// ---------------------------------------------------------------------
// Names (CAF abbreviations; Q105)
// ---------------------------------------------------------------------
var baseName = 'nexus-${environmentName}'
var compactName = 'nexus${environmentName}${uniqueSuffix}'
var names = {
  logAnalytics: 'log-${baseName}'
  appInsights: 'appi-${baseName}'
  keyVault: 'kv-${baseName}${uniqueSuffix}'
  containerRegistry: 'cr${compactName}'
  postgres: 'psql-${baseName}${uniqueSuffix}'
  webPubSub: 'wps-${baseName}${uniqueSuffix}'
  storage: 'st${compactName}'
  staticWebApp: 'stapp-${baseName}'
  containerAppsEnvironment: 'cae-${baseName}'
  apiApp: 'ca-${baseName}-api'
  workerApp: 'ca-${baseName}-worker'
  migrateJob: 'caj-${baseName}-migrate'
  apiIdentity: 'id-${baseName}-api'
  workerIdentity: 'id-${baseName}-worker'
  migrateIdentity: 'id-${baseName}-migrate'
  opsIdentity: 'id-${baseName}-ops'
}
var tags = union(
  {
    application: 'nexus'
    environment: environmentName
    managedBy: 'bicep'
  },
  extraTags
)
var databaseName = 'nexus'
var webPubSubHub = 'nexus'

// Key Vault item names (docs/runbooks/azure-environment.md section 5).
var vaultItems = {
  // Written by this template when a new administrator password is given.
  postgresAdminPassword: 'postgres-admin-password'
  // Added by hand, from inside the VNet (never by a template, a pipeline or an agent).
  databaseUrlApi: 'database-url-api'
  databaseUrlWorker: 'database-url-worker'
  arcgisApiKey: 'arcgis-api-key'
  datomsToken: 'datoms-token'
}

// ADR 0005 / security review L3: a dev worker never gets more than a tenth of the shared DATOMS quota,
// whatever the parameter file says.
var devCeilings = ['0.001', '0.01', '0.05', '0.1']
var effectiveMaxShareCeiling = environmentName == 'dev' && !contains(devCeilings, datomsMaxShareCeiling) ? '0.1' : datomsMaxShareCeiling

// ---------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------
module monitoring 'modules/appInsights.bicep' = {
  name: 'monitoring'
  params: {
    location: location
    tags: tags
    logAnalyticsName: names.logAnalytics
    appInsightsName: names.appInsights
    retentionDays: logRetentionDays
    dailyCapGb: logDailyCapGb
    // Only the api sends telemetry (Q292). The worker gets no connection string, so it gets no right to
    // publish either: its health signal is a log line.
    publisherPrincipalIds: [
      identities.outputs.apiPrincipalId
    ]
  }
}

module network 'modules/network.bicep' = {
  name: 'network'
  params: {
    location: location
    tags: tags
    baseName: baseName
    addressPrefix: vnetAddressPrefix
  }
}

module identities 'modules/identities.bicep' = {
  name: 'identities'
  params: {
    location: location
    tags: tags
    apiIdentityName: names.apiIdentity
    workerIdentityName: names.workerIdentity
    migrateIdentityName: names.migrateIdentity
    opsIdentityName: names.opsIdentity
  }
}

module keyVault 'modules/keyVault.bicep' = {
  name: 'keyVault'
  params: {
    location: location
    tags: tags
    name: names.keyVault
    purgeProtection: keyVaultPurgeProtection
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
  }
}

module containerRegistry 'modules/acr.bicep' = {
  name: 'containerRegistry'
  params: {
    location: location
    tags: tags
    name: names.containerRegistry
    sku: containerRegistrySku
    pullPrincipalIds: [
      identities.outputs.apiPrincipalId
      identities.outputs.workerPrincipalId
      identities.outputs.migratePrincipalId
    ]
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
  }
}

// Entra administrators of the server.
//   migrate  always: the migrate job runs the migrations as its identity (a standing administrator;
//            docs/08 section 6 records it and who may use it).
//   ops      only while postgresOpsAdmin is true: the ops container creates the database roles of the api
//            and worker identities (docs/runbooks/database-entra-auth.md section 4).
//   group    optional, for break-glass (Q107). The type is forced to Group (security review L5).
var postgresEntraAdmins = concat(
  [
    {
      objectId: identities.outputs.migratePrincipalId
      principalName: names.migrateIdentity
      principalType: 'ServicePrincipal'
    }
  ],
  postgresOpsAdmin
    ? [
        {
          objectId: identities.outputs.opsPrincipalId
          principalName: names.opsIdentity
          principalType: 'ServicePrincipal'
        }
      ]
    : [],
  empty(postgresEntraAdmin.objectId)
    ? []
    : [
        {
          objectId: postgresEntraAdmin.objectId
          principalName: postgresEntraAdmin.principalName
          principalType: 'Group'
        }
      ]
)

module postgres 'modules/postgres.bicep' = {
  name: 'postgres'
  params: {
    location: location
    tags: tags
    name: names.postgres
    databaseName: databaseName
    skuName: postgresSkuName
    skuTier: postgresSkuTier
    storageGb: postgresStorageGb
    backupRetentionDays: postgresBackupRetentionDays
    highAvailability: postgresHighAvailability
    adminLogin: postgresAdminLogin
    adminPassword: postgresAdminPassword
    localLogins: postgresLocalLogins
    entraAdmins: postgresEntraAdmins
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
  }
}

module postgresEndpoint 'modules/privateEndpoint.bicep' = {
  name: 'postgresEndpoint'
  params: {
    location: location
    tags: tags
    name: 'pe-${names.postgres}'
    subnetId: network.outputs.privateEndpointSubnetId
    targetId: postgres.outputs.id
    groupId: 'postgresqlServer'
    dnsZoneId: network.outputs.postgresZoneId
  }
}

module keyVaultEndpoint 'modules/privateEndpoint.bicep' = {
  name: 'keyVaultEndpoint'
  params: {
    location: location
    tags: tags
    name: 'pe-${names.keyVault}'
    subnetId: network.outputs.privateEndpointSubnetId
    targetId: keyVault.outputs.id
    groupId: 'vault'
    dnsZoneId: network.outputs.keyVaultZoneId
  }
}

module webPubSub 'modules/webPubSub.bicep' = {
  name: 'webPubSub'
  params: {
    location: location
    tags: tags
    name: names.webPubSub
    sku: webPubSubSku
    units: webPubSubUnits
    ownerPrincipalIds: [
      identities.outputs.apiPrincipalId
      identities.outputs.workerPrincipalId
    ]
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
  }
}

module storage 'modules/storage.bicep' = {
  name: 'storage'
  params: {
    location: location
    tags: tags
    name: names.storage
    sku: storageSku
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
  }
}

module staticWebApp 'modules/staticWebApp.bicep' = {
  name: 'staticWebApp'
  params: {
    location: staticWebAppLocation
    tags: tags
    name: names.staticWebApp
    sku: staticWebAppSku
  }
}

module containerAppsEnvironment 'modules/containerAppsEnvironment.bicep' = {
  name: 'containerAppsEnvironment'
  params: {
    location: location
    tags: tags
    name: names.containerAppsEnvironment
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
    infrastructureSubnetId: network.outputs.acaSubnetId
    zoneRedundant: containerAppsZoneRedundant
  }
}

// The administrator password goes to Key Vault only when a new one is given (routine deploys leave it), and only
// when the server takes it (postgres.bicep sends it under the same condition): the secret never holds a password
// the server does not have.
module generatedSecrets 'modules/keyVaultGeneratedSecrets.bicep' = if (postgresLocalLogins && !empty(postgresAdminPassword)) {
  name: 'generatedSecrets'
  params: {
    keyVaultName: keyVault.outputs.name
    adminLoginItemName: vaultItems.postgresAdminPassword
    postgresAdminPassword: postgresAdminPassword
  }
}

// ---------------------------------------------------------------------
// Ops identity (security review N1): the temporary ops container signs in with it, so no personal
// Azure sign-in enters the container. It may read the administrator password and write exactly the
// hand-made secrets (custom role "Nexus Secret Writer": set, update, read metadata; no value read, no
// delete), nothing else.
// ---------------------------------------------------------------------
var opsWritableItems = concat(
  [vaultItems.databaseUrlApi, vaultItems.databaseUrlWorker, vaultItems.arcgisApiKey],
  datomsLive ? [vaultItems.datomsToken] : []
)

// Only names on the ops list are accepted, so a typo cannot create a stray secret. Never on a run that
// deploys the apps (security re-check P1): placeholders belong to the platform-only runs of
// infra/scripts/deploy-with-placeholders.sh, which first checks that each secret does not exist.
var newPlaceholderItems = deployApps
  ? []
  : filter(vaultPlaceholderItems, item => contains(opsWritableItems, item))

module vaultPlaceholders 'modules/keyVaultPlaceholders.bicep' = if (!empty(newPlaceholderItems)) {
  name: 'vaultPlaceholders'
  params: {
    keyVaultName: keyVault.outputs.name
    itemNames: newPlaceholderItems
  }
}

// Only on placeholder runs (P2): routine deploys do not re-send this grant, so they need no Owner.
// Existing grants stay (incremental deployments never remove them).
module opsWriteAccess 'modules/keyVaultSecretReaders.bicep' = if (!empty(newPlaceholderItems)) {
  name: 'opsWriteAccess'
  dependsOn: [vaultPlaceholders]
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: identities.outputs.opsPrincipalId
    itemNames: newPlaceholderItems
    access: 'write'
  }
}

module opsReadAccess 'modules/keyVaultSecretReaders.bicep' = if (postgresLocalLogins) {
  name: 'opsReadAccess'
  dependsOn: [generatedSecrets]
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: identities.outputs.opsPrincipalId
    itemNames: [vaultItems.postgresAdminPassword]
  }
}

// ---------------------------------------------------------------------
// Migrate job: always deployed, because it is how a new database is migrated from inside the VNet.
// It signs in to PostgreSQL as its own identity (databaseAuth 'entra'). It reads the administrator
// password only in the password mode, and only while password logins are on (N9).
// ---------------------------------------------------------------------
// The password mode on a server that accepts no password can never sign in: the apps would point at Key Vault
// URLs nobody can use, and the migrate job would get no PGPASSWORD. The deployment fails here instead, before any
// resource is touched (review OPS-1222, OPS-C B-1). Every use of the mode below reads this checked value.
var databaseAuthChecked = databaseAuth == 'password' && !postgresLocalLogins
  ? fail('databaseAuth = \'password\' needs postgresLocalLogins = true (the way back, docs/runbooks/database-entra-auth.md section 7). Nothing was deployed.')
  : databaseAuth
var databaseEntra = databaseAuthChecked == 'entra'

module migrateSecretAccess 'modules/keyVaultSecretReaders.bicep' = if (postgresLocalLogins && !databaseEntra) {
  name: 'migrateSecretAccess'
  dependsOn: [generatedSecrets]
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: identities.outputs.migratePrincipalId
    itemNames: [vaultItems.postgresAdminPassword]
  }
}

module migrateJob 'modules/migrateJob.bicep' = {
  name: 'migrateJob'
  dependsOn: [migrateSecretAccess, keyVaultEndpoint, postgresEndpoint]
  params: {
    location: location
    tags: tags
    environmentId: containerAppsEnvironment.outputs.id
    appEnv: environmentName
    keyVaultUri: keyVault.outputs.uri
    registryServer: containerRegistry.outputs.loginServer
    name: names.migrateJob
    identityId: identities.outputs.migrateId
    identityName: names.migrateIdentity
    apiIdentityName: names.apiIdentity
    workerIdentityName: names.workerIdentity
    identityClientId: identities.outputs.migrateClientId
    databaseAuth: databaseAuthChecked
    image: migrateImage
    command: migrateCommand
    postgresFqdn: postgres.outputs.fqdn
    postgresAdminLogin: postgresAdminLogin
    databaseName: databaseName
    adminLoginItemName: vaultItems.postgresAdminPassword
    localLogins: postgresLocalLogins
    bootstrapAdminGroupId: bootstrapAdminGroupId
  }
}

// ---------------------------------------------------------------------
// Apps (api, worker)
// ---------------------------------------------------------------------
// In the entra mode there is no database secret: the database URL holds a role name and no password.
var apiItems = concat(databaseEntra ? [] : [vaultItems.databaseUrlApi], arcgisKeyConfigured ? [vaultItems.arcgisApiKey] : [])
var workerItems = concat(databaseEntra ? [] : [vaultItems.databaseUrlWorker], datomsLive ? [vaultItems.datomsToken] : [])

// Each identity may read only its own secrets. A missing hand-made secret fails the deployment here.
module apiSecretAccess 'modules/keyVaultSecretReaders.bicep' = if (deployApps) {
  name: 'apiSecretAccess'
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: identities.outputs.apiPrincipalId
    itemNames: apiItems
  }
}

module workerSecretAccess 'modules/keyVaultSecretReaders.bicep' = if (deployApps) {
  name: 'workerSecretAccess'
  params: {
    keyVaultName: keyVault.outputs.name
    principalId: identities.outputs.workerPrincipalId
    itemNames: workerItems
  }
}

var webOrigin = 'https://${staticWebApp.outputs.defaultHostname}'

module containerApps 'modules/containerApps.bicep' = if (deployApps) {
  name: 'containerApps'
  dependsOn: [apiSecretAccess, workerSecretAccess, keyVaultEndpoint, postgresEndpoint]
  params: {
    location: location
    tags: tags
    environmentId: containerAppsEnvironment.outputs.id
    appEnv: environmentName
    keyVaultUri: keyVault.outputs.uri
    registryServer: containerRegistry.outputs.loginServer
    vaultItems: vaultItems
    appInsightsName: monitoring.outputs.appInsightsName
    apiName: names.apiApp
    workerName: names.workerApp
    apiIdentityId: identities.outputs.apiId
    apiIdentityClientId: identities.outputs.apiClientId
    workerIdentityId: identities.outputs.workerId
    workerIdentityClientId: identities.outputs.workerClientId
    databaseAuth: databaseAuthChecked
    apiDatabaseRole: names.apiIdentity
    workerDatabaseRole: names.workerIdentity
    postgresFqdn: postgres.outputs.fqdn
    databaseName: databaseName
    apiImage: apiImage
    workerImage: workerImage
    apiCpu: apiCpu
    apiMemory: apiMemory
    apiMinReplicas: apiMinReplicas
    apiMaxReplicas: apiMaxReplicas
    workerCpu: workerCpu
    workerMemory: workerMemory
    entraTenantId: entraTenantId
    entraApiClientId: entraApiClientId
    entraApiAudience: entraApiAudience
    entraWebClientId: entraWebClientId
    corsAllowedOrigins: join(concat([webOrigin], extraCorsOrigins), ',')
    webPubSubEndpoint: webPubSub.outputs.endpoint
    webPubSubHub: webPubSubHub
    liveMode: liveMode
    logLevel: logLevel
    datomsLive: datomsLive
    datomsMaxShareCeiling: effectiveMaxShareCeiling
    datomsOrgId: datomsOrgId
    datomsMonthlyCreditAllowance: datomsMonthlyCreditAllowance
    arcgisKeyConfigured: arcgisKeyConfigured
  }
}

// ---------------------------------------------------------------------
// Alerts (S8-02; docs/runbooks/alerts.md). They watch the apps, so they need a run that deploys them.
// ---------------------------------------------------------------------
module alerts 'modules/alerts.bicep' = if (deployApps && alertsEnabled) {
  name: 'alerts'
  dependsOn: [containerApps]
  params: {
    location: location
    tags: tags
    baseName: baseName
    logAnalyticsWorkspaceId: monitoring.outputs.logAnalyticsWorkspaceId
    postgresId: postgres.outputs.id
    apiAppId: resourceId('Microsoft.App/containerApps', names.apiApp)
    workerAppId: resourceId('Microsoft.App/containerApps', names.workerApp)
    apiAppName: names.apiApp
    workerAppName: names.workerApp
    migrateJobName: names.migrateJob
    emailReceivers: alertEmailReceivers
    databaseConnectionsThreshold: alertDatabaseConnections
  }
}

// ---------------------------------------------------------------------
// Outputs: names and public endpoints only, never a secret or a connection string.
// ---------------------------------------------------------------------
output environmentName string = environmentName
output keyVaultName string = keyVault.outputs.name
output keyVaultUri string = keyVault.outputs.uri
output containerRegistryName string = containerRegistry.outputs.name
output containerRegistryLoginServer string = containerRegistry.outputs.loginServer
output postgresServerName string = postgres.outputs.name
output postgresFqdn string = postgres.outputs.fqdn
output postgresDatabaseName string = databaseName
output webPubSubEndpoint string = webPubSub.outputs.endpoint
output webPubSubHub string = webPubSubHub
output storageAccountName string = storage.outputs.name
output staticWebAppName string = staticWebApp.outputs.name
output webOrigin string = webOrigin
output containerAppsEnvironmentName string = containerAppsEnvironment.outputs.name
output apiAppName string = names.apiApp
output workerAppName string = names.workerApp
output migrateJobName string = migrateJob.outputs.name
output vnetName string = network.outputs.vnetName
output opsSubnetName string = network.outputs.opsSubnetName
// The Container Apps FQDN is <app name>.<environment default domain>; known even before the apps exist.
output apiUrl string = 'https://${names.apiApp}.${containerAppsEnvironment.outputs.defaultDomain}'
output apiIdentityName string = names.apiIdentity
output apiIdentityPrincipalId string = identities.outputs.apiPrincipalId
output workerIdentityName string = names.workerIdentity
output workerIdentityPrincipalId string = identities.outputs.workerPrincipalId
output migrateIdentityName string = names.migrateIdentity
output migrateIdentityPrincipalId string = identities.outputs.migratePrincipalId
output databaseAuth string = databaseAuthChecked
output postgresOpsAdmin bool = postgresOpsAdmin
output opsIdentityName string = names.opsIdentity
output opsIdentityClientId string = identities.outputs.opsClientId
output opsIdentityPrincipalId string = identities.outputs.opsPrincipalId
@description('Fixed outbound address of the apps (NAT gateway), e.g. for a DATOMS allowlist.')
output egressIp string = network.outputs.egressIp
output appInsightsName string = monitoring.outputs.appInsightsName
output logAnalyticsWorkspaceName string = names.logAnalytics
