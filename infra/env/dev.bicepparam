// Nexus dev environment (S0-02). Shared integration; runs on DATOMS fixtures (ADR 0005).
// Deploy: docs/runbooks/azure-environment.md. Nothing in this file is a secret, and nothing secret may
// ever be added: secrets come from the environment variables below or from Key Vault.
//
// Environment variables read at deploy time (never written to a file):
//   NEXUS_PG_ADMIN_PASSWORD  only on the first run (a new random value) and to rotate it. Unset on
//                            every other run: the password is then left unchanged (runbook section 4).
//   NEXUS_DEPLOY_APPS        'false' only on the very first run (platform and migrate job); default 'true'.
//   NEXUS_VAULT_PLACEHOLDERS  set ONLY by infra/scripts/deploy-with-placeholders.sh (it refuses names that
//                            exist; ARM would overwrite them). Ignored when NEXUS_DEPLOY_APPS is true.
//   NEXUS_API_IMAGE, NEXUS_WORKER_IMAGE, NEXUS_MIGRATE_IMAGE
//                            image names from S0-03; empty = the public placeholder image.
//
// Dev sizes are smaller than docs/12 section 5 (allowed by the S0 plan; Q106 asks to confirm them).
using '../main.bicep'

param environmentName = 'dev'
param deployApps = readEnvironmentVariable('NEXUS_DEPLOY_APPS', 'true') == 'true'

// Private network (Q104, Ahmed 2026-12-14). One /16 per environment; prod uses 10.61.0.0/16.
param vnetAddressPrefix = '10.60.0.0/16'
param containerAppsZoneRedundant = false

// Monitoring: 30 days of logs, at most 1 GB a day (dev only; prod has no cap).
param logRetentionDays = 30
param logDailyCapGb = 1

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
// About 80 % of max_connections of this PostgreSQL size (Standard_B2s: 429); check it on the first deploy.
param alertDatabaseConnections = 340

// PostgreSQL 16: Burstable 2 vCores / 4 GiB, 32 GB with autogrow, 7 days of PITR, no HA.
param postgresSkuName = 'Standard_B2s'
param postgresSkuTier = 'Burstable'
param postgresStorageGb = 32
param postgresBackupRetentionDays = 7
param postgresHighAvailability = false
param postgresAdminPassword = readEnvironmentVariable('NEXUS_PG_ADMIN_PASSWORD', '')
// Sign-in (Q103 (a)): the api, the worker and the migrate job use Entra tokens of their managed identities.
param databaseAuth = 'entra'
// Password logins stay on while the environment is set up. Set false once the Entra sign-in has been
// checked (docs/runbooks/database-entra-auth.md section 6).
param postgresLocalLogins = true

// Who administers the database through Entra: Q107.
// Always a group (the template forces the type).
// param postgresEntraAdmin = { objectId: '<group object id>', principalName: '<group name>' }

// The ops identity is an Entra administrator of the database only during the set-up window
// (docs/runbooks/database-entra-auth.md section 4): export NEXUS_PG_OPS_ADMIN=true for that deploy only.
param postgresOpsAdmin = readEnvironmentVariable('NEXUS_PG_OPS_ADMIN', 'false') == 'true'

// Hand-made secrets to create with a random placeholder (comma-separated; empty on routine runs). Set
// only by infra/scripts/deploy-with-placeholders.sh (runbook section 4.1).
var placeholderList = readEnvironmentVariable('NEXUS_VAULT_PLACEHOLDERS', '')
param vaultPlaceholderItems = empty(placeholderList) ? [] : split(placeholderList, ',')

// Platform SKUs (cost: runbook section 8).
param containerRegistrySku = 'Basic'
param webPubSubSku = 'Free_F1'
param storageSku = 'Standard_LRS'
param staticWebAppSku = 'Free'
param keyVaultPurgeProtection = false

// Apps.
param apiImage = readEnvironmentVariable('NEXUS_API_IMAGE', '')
param workerImage = readEnvironmentVariable('NEXUS_WORKER_IMAGE', '')
param migrateImage = readEnvironmentVariable('NEXUS_MIGRATE_IMAGE', '')
param apiCpu = '0.5'
param apiMemory = '1Gi'
param apiMinReplicas = 1
param apiMaxReplicas = 2
param workerCpu = '0.5'
param workerMemory = '1Gi'

// Entra (S0-04 fills these; public identifiers, not secrets). The API refuses to start while empty.
param entraApiClientId = ''
param entraApiAudience = ''
param entraWebClientId = ''
// The first admin group of a new database (Q340): the object id of the Entra group Nexus-Admins, in small
// letters, as Innovo IT sent it (docs/runbooks/entra-app-registration.md section 6). An id, not a secret. The
// migrate job maps it to the admin role only while the database has no admin group mapping, logs what it finds,
// and never changes an existing mapping. Empty: nothing is added, and nobody is an admin of a new database.
param bootstrapAdminGroupId = ''

// DATOMS: fixtures only, and at most a tenth of the shared quota if dev ever goes live (ADR 0005).
// No DATOMS token in dev Key Vault (S0 plan; Q7, Q77).
param datomsLive = false
param datomsMaxShareCeiling = '0.1'

// The dev ArcGIS key (Q23) is not in Key Vault yet; set true once the secret arcgis-api-key exists.
param arcgisKeyConfigured = false
