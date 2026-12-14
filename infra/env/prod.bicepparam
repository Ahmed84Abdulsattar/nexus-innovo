// Nexus prod environment (S7-05): the same templates as dev, with prod sizes and settings.
// Deploy: docs/runbooks/azure-environment.md. Nothing in this file is a secret.
//
// DO NOT DEPLOY BEFORE S7-02. docs/03 section 6 requires private networking in prod (VNet-integrated
// Container Apps environment, private endpoints for PostgreSQL and Key Vault). The templates do not have
// it yet (Q104), and a Container Apps environment cannot be moved into a VNet after it is created.
//
// Environment variables read at deploy time: the same as dev.bicepparam.
using '../main.bicep'

param environmentName = 'prod'
param deployApps = readEnvironmentVariable('NEXUS_DEPLOY_APPS', 'true') == 'true'

// Monitoring: 90 days of logs, no daily cap (an incident must never stop the logs).
param logRetentionDays = 90
param logDailyCapGb = -1

// PostgreSQL 16 (docs/12 section 5): General Purpose 2 vCores / 8 GiB, 256 GB with autogrow,
// zone-redundant HA, 35 days of PITR (docs/06 section 9).
param postgresSkuName = 'Standard_D2ds_v5'
param postgresSkuTier = 'GeneralPurpose'
param postgresStorageGb = 256
param postgresBackupRetentionDays = 35
param postgresHighAvailability = true
param postgresAdminPassword = readEnvironmentVariable('NEXUS_PG_ADMIN_PASSWORD', '')
// S7-02 sets this to false when the private endpoint exists.
param postgresAllowAzureServices = true

// Q107.
param keyVaultSecretOfficerIds = []

// Platform SKUs (cost: runbook section 8). Premium registry only if S7-02 needs its private endpoint.
param containerRegistrySku = 'Standard'
param webPubSubSku = 'Standard_S1'
param webPubSubUnits = 1
param storageSku = 'Standard_ZRS'
param staticWebAppSku = 'Standard'
param keyVaultPurgeProtection = true

// Apps (docs/12 section 5: api 0.5 vCPU / 1 GiB, 1 to 10 replicas; worker 1 vCPU / 2 GiB).
param apiImage = readEnvironmentVariable('NEXUS_API_IMAGE', '')
param workerImage = readEnvironmentVariable('NEXUS_WORKER_IMAGE', '')
param migrateImage = readEnvironmentVariable('NEXUS_MIGRATE_IMAGE', '')
param apiCpu = '0.5'
param apiMemory = '1Gi'
param apiMinReplicas = 1
param apiMaxReplicas = 10
param workerCpu = '1'
param workerMemory = '2Gi'

// Entra: the prod app registrations (S7-05 step 2, "separate keys and Entra settings").
param entraApiClientId = ''
param entraApiAudience = ''
param entraWebClientId = ''

// DATOMS: prod is the only environment that polls the full fleet (ADR 0005). The worker refuses
// fixtures in prod, so the secret datoms-token must exist before the apps are deployed.
param datomsLive = true
param datomsMaxShareCeiling = '1'

// The prod ArcGIS key (docs/runbooks/arcgis-key.md) must exist as the secret arcgis-api-key.
param arcgisKeyConfigured = true
