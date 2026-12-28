// Alert rules and the action group (S8-02). What each alert means and what to do: docs/runbooks/alerts.md.
//
// OFF in every environment until the pilot (Q294, Ahmed 2026-12-22: no alerts yet). One switch creates all of
// this: `alertsEnabled` in infra/env/<env>.bicepparam. While it is false this module is not deployed at all,
// so there is no rule, no action group and no cost. How to switch on: docs/runbooks/alerts.md section 2.
//
// Every rule uses a signal that exists today: a line the api, the worker or the migrate job writes to
// the console (Container Apps sends it to Log Analytics), or an Azure platform metric. The searched
// texts are checked against the source code by infra/scripts/alert-signals.test.mjs, so a renamed log
// line fails CI instead of silencing an alert. Signals that are missing are listed in
// docs/runbooks/alerts.md section 4; nothing is invented here.
//
// Privacy: the log queries return counts and names of jobs or events only. No log line, user id,
// address, token or key is put in an alert.
// Cost: a log rule costs a little every month, more when it runs more often; metric rules cost almost
// nothing (docs/runbooks/azure-environment.md section 8).
param location string
param tags object
param baseName string
param logAnalyticsWorkspaceId string
param postgresId string
param apiAppId string
param workerAppId string

@description('Names of the api, the worker and the migrate job. Each log rule reads the lines of one of them only.')
param apiAppName string
param workerAppName string
param migrateJobName string

@description('Who gets the alerts: [{ name: string, emailAddress: string }]. Empty (the default) = alerts show in the Azure portal only. Never put an address in a file of the repository: main.bicep hands over what the parameter file reads from the environment variable NEXUS_ALERT_EMAILS at deploy time (runbook alerts.md section 2).')
param emailReceivers array = []

@description('No successful live poll in this many minutes raises "sync stopped". Not below 10: logs arrive a few minutes late, and the budget slow-down may stretch the poll interval to 5 minutes.')
@minValue(10)
param syncStoppedMinutes int = 10

@description('Open database connections that raise an alert. About 80 % of max_connections of the chosen size.')
param databaseConnectionsThreshold int

@description('API response time in milliseconds that raises an alert (N-04: p95 under 300 ms). Used for the p95 of the api log line nexus.api.requests and for the platform average.')
param apiResponseTimeMs int = 300

@description('No heartbeat line of a leading worker in this many minutes raises "no worker leads". The worker writes one line a minute; not below 10, because logs arrive a few minutes late.')
@minValue(10)
param workerSilentMinutes int = 10

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-${baseName}'
  location: 'global'
  tags: tags
  properties: {
    groupShortName: 'nexus'
    enabled: true
    emailReceivers: [
      for receiver in emailReceivers: {
        name: receiver.name
        emailAddress: receiver.emailAddress
        useCommonAlertSchema: true
      }
    ]
  }
}

// ---------------------------------------------------------------------
// Log rules. Each query returns the column Hits (and at most one dimension column).
// __SOURCE__ becomes the app or job that writes the line, so no other container can raise or hide an alert.
// __P95_MS__ becomes apiResponseTimeMs.
// `contains`, not `has`: the texts hold punctuation, which `has` treats as a word border.
// ---------------------------------------------------------------------
var sources = {
  api: 'ContainerAppName == "${apiAppName}"'
  worker: 'ContainerAppName == "${workerAppName}"'
  migrate: 'JobName == "${migrateJobName}"'
}

var logRules = [
  {
    key: 'sync-stopped'
    source: 'worker'
    title: 'Sync stopped'
    description: 'No live poll of DATOMS succeeded in the last ${syncStoppedMinutes} minutes. Users see old values. Runbook: alerts.md 3.1.'
    severity: 1
    // Counting without a group always returns one row, also when there is no log line at all.
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "poll ok:" or Log contains "poll partial:"
| summarize Hits = count()
'''
    dimension: ''
    operator: 'LessThan'
    threshold: 1
    windowMinutes: syncStoppedMinutes
    everyMinutes: 5
  }
  {
    key: 'worker-no-leader'
    source: 'worker'
    title: 'No worker leads'
    description: 'No worker reported that it holds the leader lock in the last ${workerSilentMinutes} minutes: the worker is down, stuck, or cannot take the lock, so nothing is synced. Runbook: alerts.md 3.15.'
    severity: 2
    // The heartbeat, one line a minute: {"metric":"nexus.worker.heartbeat","value":1,"leader":"true",...}.
    // Counting without a group always returns one row, also when there is no log line at all.
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "nexus.worker.heartbeat" and Log contains '"leader":"true"'
| summarize Hits = count()
'''
    dimension: ''
    operator: 'LessThan'
    threshold: 1
    windowMinutes: workerSilentMinutes
    everyMinutes: 5
  }
  {
    key: 'poll-failures'
    source: 'worker'
    title: 'Live poll fails'
    description: 'The live poll failed three times or more in 15 minutes. Runbook: alerts.md 3.2.'
    severity: 2
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "live-poll: run failed:" or Log contains "poll failed:"
| summarize Hits = count()
'''
    dimension: ''
    operator: 'GreaterThanOrEqual'
    threshold: 3
    windowMinutes: 15
    everyMinutes: 5
  }
  {
    key: 'datoms-errors'
    source: 'worker'
    title: 'DATOMS answers with errors'
    description: 'Five or more failed DATOMS calls in 15 minutes. Runbook: alerts.md 3.3.'
    severity: 2
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log matches regex @"DATOMS \S.* failed: HTTP \d+"
| summarize Hits = count()
'''
    dimension: ''
    operator: 'GreaterThanOrEqual'
    threshold: 5
    windowMinutes: 15
    everyMinutes: 15
  }
  {
    key: 'datoms-budget'
    source: 'worker'
    title: 'DATOMS budget near its limit'
    description: 'More than 80 % of a DATOMS credit or request window, or of the monthly allowance, is used: polling slows down by itself. Runbook: alerts.md 3.4.'
    severity: 2
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "DATOMS budget high: slowing polls down" or Log contains "DATOMS monthly credit allowance past 80%"
| summarize Hits = count()
'''
    dimension: ''
    operator: 'GreaterThanOrEqual'
    threshold: 1
    windowMinutes: 15
    everyMinutes: 15
  }
  {
    key: 'slow-jobs'
    source: 'worker'
    title: 'Poll or rollup takes over 30 seconds'
    description: 'A live poll or a rollup run took more than 30 s, three times or more in 15 minutes (docs/12 section 2: a trigger to scale). Runbook: alerts.md 3.5.'
    severity: 3
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log matches regex @"(poll|rollup) (ok|partial): .*, \d+ ms"
| extend Job = extract(@"(poll|rollup) (ok|partial): ", 1, Log), DurationMs = tolong(extract(@", (\d+) ms", 1, Log))
| where DurationMs > 30000
| summarize Hits = count() by Job
'''
    dimension: 'Job'
    operator: 'GreaterThanOrEqual'
    threshold: 3
    windowMinutes: 15
    everyMinutes: 15
  }
  {
    key: 'worker-warnings'
    source: 'worker'
    title: 'Worker warning that needs a person'
    description: 'The worker reported a warning that does not solve itself; the dimension Code names it. Runbook: alerts.md 3.6.'
    severity: 2
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "nexus.sync.warning"
| extend Code = extract(@'"code":"([a-z_]+)"', 1, Log)
| where Code in ("partition_missing", "maintenance_retry_exhausted", "retire_blocked", "site_retire_blocked", "datoms_auth", "datoms_retry_after", "budget_share_clamped", "unit_parked", "late_truncated")
| summarize Hits = count() by Code
'''
    dimension: 'Code'
    operator: 'GreaterThanOrEqual'
    threshold: 1
    windowMinutes: 15
    everyMinutes: 15
  }
  {
    key: 'api-warnings'
    source: 'api'
    title: 'API problem that needs a person'
    description: 'A sign-in could not be written to the audit log, a token was refused for too many groups, the Microsoft sign-in keys could not be read, or the api could not reach its database (/health/ready answered 503); the dimension Problem names it. Runbook: alerts.md 3.7.'
    severity: 2
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| extend Problem = case(Log contains "audit.write_failed", "audit_write_failed", Log contains "Group overage in token", "group_overage", Log contains "JWKS unavailable", "sign_in_keys", Log contains "readiness check failed", "database_not_ready", "")
| where isnotempty(Problem)
| summarize Hits = count() by Problem
'''
    dimension: 'Problem'
    operator: 'GreaterThanOrEqual'
    threshold: 1
    windowMinutes: 15
    everyMinutes: 15
  }
  {
    key: 'api-p95'
    source: 'api'
    title: 'API p95 above the limit'
    description: 'The p95 response time of an api replica was above ${apiResponseTimeMs} ms in five or more one-minute windows of the last 15 minutes (N-04). Runbook: alerts.md 3.10.'
    severity: 2
    // One line a minute and replica: {"metric":"nexus.api.requests","windowSeconds":60,"count":N,...,"p95Ms":N,...}.
    // A window with fewer than 20 requests is left out: one slow request would be its p95.
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "nexus.api.requests"
| extend Requests = tolong(extract(@'"count":(\d+)', 1, Log)), P95Ms = todouble(extract(@'"p95Ms":([0-9.]+)', 1, Log))
| where Requests >= 20 and P95Ms > __P95_MS__
| summarize Hits = count()
'''
    dimension: ''
    operator: 'GreaterThanOrEqual'
    threshold: 5
    windowMinutes: 15
    everyMinutes: 15
  }
  {
    key: 'migrate-failed'
    source: 'migrate'
    title: 'Migrate job failed'
    description: 'The migrate job stopped with an error, so the release did not go on. Runbook: alerts.md 3.8.'
    severity: 1
    query: '''
ContainerAppConsoleLogs
| where __SOURCE__
| where Log contains "nexus.migrate.failed"
| summarize Hits = count()
'''
    dimension: ''
    operator: 'GreaterThanOrEqual'
    threshold: 1
    windowMinutes: 15
    everyMinutes: 5
  }
]

resource logAlerts 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = [
  for rule in logRules: {
    name: 'alert-${baseName}-${rule.key}'
    location: location
    tags: tags
    kind: 'LogAlert'
    properties: {
      displayName: 'Nexus ${baseName}: ${rule.title}'
      description: rule.description
      severity: rule.severity
      enabled: true
      scopes: [logAnalyticsWorkspaceId]
      evaluationFrequency: 'PT${rule.everyMinutes}M'
      windowSize: 'PT${rule.windowMinutes}M'
      criteria: {
        allOf: [
          {
            query: replace(replace(rule.query, '__SOURCE__', sources[rule.source]), '__P95_MS__', string(apiResponseTimeMs))
            timeAggregation: 'Total'
            metricMeasureColumn: 'Hits'
            dimensions: empty(rule.dimension)
              ? []
              : [
                  {
                    name: rule.dimension
                    operator: 'Include'
                    values: ['*']
                  }
                ]
            operator: rule.operator
            threshold: rule.threshold
            failingPeriods: {
              numberOfEvaluationPeriods: 1
              minFailingPeriodsToAlert: 1
            }
          }
        ]
      }
      autoMitigate: true
      // A new workspace has no ContainerAppConsoleLogs table until the first log line arrives.
      skipQueryValidation: true
      actions: {
        actionGroups: [actionGroup.id]
      }
    }
  }
]

// ---------------------------------------------------------------------
// Metric rules (platform metrics of Container Apps and PostgreSQL).
// ---------------------------------------------------------------------
var metricRules = [
  {
    key: 'api-errors'
    title: 'API error spike'
    description: 'More than 10 answers with a 5xx status in 5 minutes. Runbook: alerts.md 3.9.'
    severity: 1
    scope: apiAppId
    metricNamespace: 'Microsoft.App/containerApps'
    metric: 'Requests'
    aggregation: 'Total'
    threshold: 10
    windowMinutes: 5
    dimensions: [
      {
        name: 'statusCodeCategory'
        operator: 'Include'
        values: ['5xx']
      }
    ]
  }
  {
    key: 'api-slow'
    title: 'API answers slowly'
    description: 'The average response time was above ${apiResponseTimeMs} ms for 15 minutes (platform metric; the p95 has its own rule). Runbook: alerts.md 3.10.'
    severity: 2
    scope: apiAppId
    metricNamespace: 'Microsoft.App/containerApps'
    metric: 'ResponseTime'
    aggregation: 'Average'
    threshold: apiResponseTimeMs
    windowMinutes: 15
    dimensions: []
  }
  {
    key: 'api-restarts'
    title: 'API container restarts'
    description: 'An API container restarted more than twice. Runbook: alerts.md 3.11.'
    severity: 2
    scope: apiAppId
    metricNamespace: 'Microsoft.App/containerApps'
    metric: 'RestartCount'
    aggregation: 'Maximum'
    threshold: 2
    windowMinutes: 15
    dimensions: []
  }
  {
    key: 'worker-restarts'
    title: 'Worker container restarts'
    description: 'The worker container restarted more than twice. Runbook: alerts.md 3.11.'
    severity: 2
    scope: workerAppId
    metricNamespace: 'Microsoft.App/containerApps'
    metric: 'RestartCount'
    aggregation: 'Maximum'
    threshold: 2
    windowMinutes: 15
    dimensions: []
  }
  {
    key: 'db-cpu'
    title: 'Database CPU high'
    description: 'The database CPU was above 80 % for 15 minutes. Runbook: alerts.md 3.12.'
    severity: 2
    scope: postgresId
    metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers'
    metric: 'cpu_percent'
    aggregation: 'Average'
    threshold: 80
    windowMinutes: 15
    dimensions: []
  }
  {
    key: 'db-storage'
    title: 'Database storage nearly full'
    description: 'More than 80 % of the database storage is used. Runbook: alerts.md 3.13.'
    severity: 1
    scope: postgresId
    metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers'
    metric: 'storage_percent'
    aggregation: 'Average'
    threshold: 80
    windowMinutes: 15
    dimensions: []
  }
  {
    key: 'db-connections'
    title: 'Database connections high'
    description: 'More than ${databaseConnectionsThreshold} open database connections for 15 minutes. Runbook: alerts.md 3.14.'
    severity: 2
    scope: postgresId
    metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers'
    metric: 'active_connections'
    aggregation: 'Average'
    threshold: databaseConnectionsThreshold
    windowMinutes: 15
    dimensions: []
  }
]

resource metricAlerts 'Microsoft.Insights/metricAlerts@2018-03-01' = [
  for rule in metricRules: {
    name: 'alert-${baseName}-${rule.key}'
    location: 'global'
    tags: tags
    properties: {
      description: '${rule.title}. ${rule.description}'
      severity: rule.severity
      enabled: true
      scopes: [rule.scope]
      evaluationFrequency: 'PT5M'
      windowSize: 'PT${rule.windowMinutes}M'
      criteria: {
        'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
        allOf: [
          {
            name: rule.key
            criterionType: 'StaticThresholdCriterion'
            metricNamespace: rule.metricNamespace
            metricName: rule.metric
            timeAggregation: rule.aggregation
            operator: 'GreaterThan'
            threshold: rule.threshold
            dimensions: rule.dimensions
          }
        ]
      }
      autoMitigate: true
      actions: [
        {
          actionGroupId: actionGroup.id
        }
      ]
    }
  }
]

output actionGroupName string = actionGroup.name
