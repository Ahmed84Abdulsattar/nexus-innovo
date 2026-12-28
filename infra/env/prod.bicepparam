// Nexus prod environment (S7-05): the same templates as dev, with prod sizes and settings.
// Deploy: docs/runbooks/azure-environment.md. Nothing in this file is a secret.
//
// NOT DEPLOYABLE YET (security review M2): main.bicep allows only environmentName 'dev', and CI builds
// only dev.bicepparam. S7-05 adds 'prod' back to both, after S7-02 (private network, already in the
// templates since Q104 was answered) has passed its checks on dev. When rg-nexus-prod is created, assign
// the Deny policies first (runbook azure-environment.md section 4.3).
//
// Environment variables read at deploy time: the same as dev.bicepparam.
using '../main.bicep'

param environmentName = 'prod'
param deployApps = readEnvironmentVariable('NEXUS_DEPLOY_APPS', 'true') == 'true'

// Private network: its own /16, no overlap with dev; zone-redundant Container Apps environment.
param vnetAddressPrefix = '10.61.0.0/16'
param containerAppsZoneRedundant = true

// Monitoring: 90 days of logs, no daily cap (an incident must never stop the logs).
param logRetentionDays = 90
param logDailyCapGb = -1

// Alerts (S8-02, docs/runbooks/alerts.md). OFF in every environment until the pilot (Q294, Ahmed 2026-12-22).
// This line is the one switch: true creates the rules and the action group at the next template run, false
// creates nothing and costs nothing. Receivers come from the shell that deploys, as name=address pairs with
// commas between them, so no address is ever in this file (alerts.md section 2).
param alertsEnabled = false
var alertEmailList = readEnvironmentVariable('NEXUS_ALERT_EMAILS', '')
param alertEmailReceivers = [
  for pair in (empty(alertEmailList) ? [] : split(alertEmailList, ',')): {
    name: split(pair, '=')[0]
    emailAddress: split(pair, '=')[1]
  }
]
// About 80 % of max_connections of this PostgreSQL size (Standard_D2ds_v5: 859); check it on the first deploy.
param alertDatabaseConnections = 680

// PostgreSQL 16 (docs/12 section 5): General Purpose 2 vCores / 8 GiB, 256 GB with autogrow,
// zone-redundant HA, 35 days of PITR (docs/06 section 9).
param postgresSkuName = 'Standard_D2ds_v5'
param postgresSkuTier = 'GeneralPurpose'
param postgresStorageGb = 256
param postgresBackupRetentionDays = 35
param postgresHighAvailability = true
param postgresAdminPassword = readEnvironmentVariable('NEXUS_PG_ADMIN_PASSWORD', '')
// Sign-in (Q103 (a)): the api, the worker and the migrate job use Entra tokens of their managed identities.
param databaseAuth = 'entra'
// The prod server never accepts a password: it is created Entra-only (so NEXUS_PG_ADMIN_PASSWORD is not
// needed), and release.mjs refuses a prod release while password logins are on. Only the emergency way
// back turns this on, for as long as it lasts (docs/runbooks/database-entra-auth.md section 7).
param postgresLocalLogins = false
// The ops identity is an Entra administrator of the database only during the set-up window
// (docs/runbooks/database-entra-auth.md section 4): export NEXUS_PG_OPS_ADMIN=true for that deploy only.
param postgresOpsAdmin = readEnvironmentVariable('NEXUS_PG_OPS_ADMIN', 'false') == 'true'

// No standing Key Vault grant for people (N5): the ops identity writes the hand-made secrets.
var placeholderList = readEnvironmentVariable('NEXUS_VAULT_PLACEHOLDERS', '')
param vaultPlaceholderItems = empty(placeholderList) ? [] : split(placeholderList, ',')

// Platform SKUs (cost: runbook section 8). Premium registry only if S7-02 needs its private endpoint.
param containerRegistrySku = 'Standard'
param webPubSubSku = 'Standard_S1'
param webPubSubUnits = 1
param storageSku = 'Standard_ZRS'
param staticWebAppSku = 'Standard'
param keyVaultPurgeProtection = true

// Apps (docs/12 section 5: api 0.5 vCPU / 1 GiB, 1 to 10 replicas; worker 1 vCPU / 2 GiB).
// Prod has no placeholder: the three images must be set, or the deployment fails.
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
// The first admin group of a new database (Q340): the object id of the Entra group Nexus-Admins, in small
// letters, as Innovo IT sent it (docs/runbooks/entra-app-registration.md section 6). An id, not a secret. The
// migrate job maps it to the admin role only while the database has no admin group mapping, logs what it finds,
// and never changes an existing mapping. Empty: nothing is added, and nobody is an admin of a new database.
param bootstrapAdminGroupId = ''

// DATOMS: prod is the only environment that polls the full fleet (ADR 0005). The worker refuses
// fixtures in prod, so the secret datoms-token must exist before the apps are deployed.
param datomsLive = true
param datomsMaxShareCeiling = '1'

// The prod ArcGIS key (docs/runbooks/arcgis-key.md) must exist as the secret arcgis-api-key.
param arcgisKeyConfigured = true
