# Runbook: the Nexus alerts

- **For:** whoever receives an alert, also on their first day.
- **State (2026-12-17):** the rules are written and compile. **They were never deployed and never fired.** S8-02 proves them: stop the dev worker and wait for "Sync stopped".
- **Rules:** `infra/modules/alerts.bicep`. A test (`infra/scripts/alert-signals.test.mjs`) fails when the code no longer writes a text that an alert searches for. Each log rule reads the lines of one app or job only (`ContainerAppName`, `JobName`), so another container cannot raise or hide an alert. If an app is ever renamed, the rule needs the template run that renames it.
- **Privacy:** an alert holds counts and names of jobs only. Never copy a log line with a user id, a token or a key into a chat or a ticket.

## 1. First steps for any alert

1. Is Nexus open in the browser, and is the "last update" time fresh? That tells you how urgent it is.
2. Was there a release in the last hour? Look at GitHub Actions. If yes, go to `release.md` section 4.
3. Open the integration health page (Admin). It shows every job with its last run (`runbook.md` section 6).
4. Read the log: portal, Log Analytics workspace `log-nexus-<env>`, Logs:
   ```
   ContainerAppConsoleLogs | where ContainerAppName == "ca-nexus-<env>-worker" | where TimeGenerated > ago(1h) | order by TimeGenerated desc | project TimeGenerated, Log
   ```

Severity 1 = look now. Severity 2 = look today. Severity 3 = look this week. An alert closes by itself when the cause is gone.

## 2. Switch the alerts on and choose who gets them [Q294]

`alertsEnabled` in the parameter file switches them on (off in dev, on in prod). The addresses are **never** written in the repository. Set them in the shell that deploys the template:
```
export NEXUS_ALERT_EMAILS='Ops=<address>,Backend=<address>'
```
Set it on **every** template run, or the receivers are removed and the alerts show in the portal only.

## 3. What each alert means

### 3.1 Sync stopped (severity 1)
No live poll succeeded for 10 minutes. Users see old values. Check in this order: is the worker running (`az containerapp replica list`); did a release leave it stopped (`release.md` section 5; after a failed migrate job that is intended, section 5.1); does the log say `DATOMS refused the credentials` (`runbook.md` 7.1); is DATOMS down (`runbook.md` section 14); does another worker hold the lock (`runbook.md` 7.4). **False alarm in dev:** the log limit of 1 GB a day was reached, so no line arrives until the next day.

### 3.2 Live poll fails (severity 2)
Three failed polls in 15 minutes. The log line `live-poll: run failed:` names the reason. If "Sync stopped" follows, treat it as 3.1.

### 3.3 DATOMS answers with errors (severity 2)
Five failed calls in 15 minutes. The status tells the cause: 401 or 403 the key (`runbook.md` 7.1), 429 the limits (7.2), 5xx a problem at DATOMS (section 14). Do not restart the worker: it already waits and tries again.

### 3.4 DATOMS budget near its limit (severity 2)
More than 80 % of a credit or request window, or of the monthly allowance, is used. Polling slows down by itself. The quota is shared by the whole organisation, so look for another user of the key first. Check that dev is on recorded answers (ADR 0005). See `runbook.md` section 5.

### 3.5 Poll or rollup takes over 30 seconds (severity 3)
The worker gets slow. Look at the database CPU (3.12). If it happens every day, it is the moment to scale (`docs/12` section 2). A known cause that is not such a sign by itself: once an hour the rollup also repairs the periods that got late packets (Q57), which can add to the rollup time at scale (at 20,000 assets about 45 s for each repaired period, up to 24 a run), so see first whether it comes only once an hour.

### 3.6 Worker warning that needs a person (severity 2)
The field `Code` names it:

| Code | Meaning and action |
|---|---|
| `partition_missing` | A table has no partition for the coming days. **Act today**: writes fail when the last one ends. Restart the worker; maintenance creates them at the start |
| `maintenance_retry_exhausted` | The daily maintenance failed repeatedly. Read its error; partitions are at risk |
| `retire_blocked` | DATOMS suddenly lists far fewer assets, so none was retired. Compare with the DATOMS portal and ask DATOMS before anyone changes the limit |
| `site_retire_blocked` | Sites are missing from the DATOMS list, but a safety stop kept them all. It repeats on every run while the site stays missing. Check in DATOMS that the site is really gone; then an admin with all projects uses **"Retire this site"** (Admin, Linking, DATOMS sites, filter "Missing from the list"). Not when the reason of the run is `empty_walk`: then ask DATOMS and retire nothing. See `runbook.md` section 6, the row `site_retire_blocked` |
| `datoms_auth` | DATOMS refuses the key (`runbook.md` 7.1) |
| `datoms_retry_after` | DATOMS asked for a long pause (`runbook.md` 7.2) |
| `budget_share_clamped` | `budget.max_share` is higher than this environment allows, so the lower limit was used. The setting or the environment is wrong. It is changed by a migration only (`runbook.md` section 10) |
| `unit_parked` | A rollup failed repeatedly for one period. It is tried again about once an hour. Read the error of the run; tell a backend developer if it stays |
| `late_truncated` | More than 100 finished periods got late packets at once, so some averages miss values until the hourly repair of the rollup job reaches them (Q57; at most 24 periods an hour, `runbook.md` section 6). Write down the time; tell a backend developer if it repeats or values are still missing a day later |

### 3.7 API problem that needs a person (severity 2)
`audit_write_failed`: a sign-in is missing in the audit log, often because of a missing partition (3.6). `group_overage`: a user is in too many groups, so Microsoft sends no list and Nexus refuses with 403; assign fewer groups to the app (ADR 0008). `sign_in_keys`: the api cannot read the keys of Microsoft, so nobody can sign in; check the outgoing network.

### 3.8 Migrate job failed (severity 1)
The release stopped, and the **worker is stopped on purpose**: users see old values, and "Sync stopped" (3.1) follows. The database may already be changed, so do not just switch the worker on: follow `release.md` section 5.1. If nobody is releasing, ask who started the job.

### 3.9 API error spike (severity 1)
More than 10 answers with a 5xx status in 5 minutes. Search the api log for `status=5`. Each line has a `correlationId`. Check the database (3.12 to 3.14) and the last release.

### 3.10 API answers slowly (severity 2)
The **average** was above 300 ms for 15 minutes. Check the database first. This is not the p95 of N-04 (section 4).

### 3.11 A container restarts (severity 2)
More than two restarts. The system log says why (`ContainerAppSystemLogs`): out of memory, a failed health check, or an error at the start, which is most often a setting or a login.

### 3.12 Database CPU high (severity 2)
Above 80 % for 15 minutes. Portal, the server, Query performance insight. In dev a small burstable server also slows down when its credits are used up.

### 3.13 Database storage nearly full (severity 1)
Above 80 %. At about 95 % the server becomes **read-only**. Increase the storage in the parameter file. It can never be made smaller again, and it costs more: ask Ahmed. Then look at the retention settings.

### 3.14 Database connections high (severity 2)
About 80 % of the limit. Count them by login: `SELECT usename, count(*) FROM pg_stat_activity GROUP BY 1`. Often an old revision still runs, or there are too many api replicas.

## 4. Signals that do not exist yet

These are gaps. No rule pretends to cover them.

| Wanted | Why it is missing | Where it belongs |
|---|---|---|
| API p95 above 300 ms | The platform has the average only; the code sends no request times | OpenTelemetry, S8-02 |
| Alerts in Application Insights | Nothing is sent there: no code reads `APPLICATIONINSIGHTS_CONNECTION_STRING` | S8-02. Remove `token=` from ArcGIS addresses first (S7-02 step 5) |
| "The database does not answer" as a health check | `/health/ready` is not built | S1-09b |
| Health of the worker | It has no health address; only its log lines and restarts are seen | S8-02 |
| Alerts from `integration.sync_run` | Azure alert rules cannot read the Nexus database | Log lines are used instead |
| A failed job that writes no line (killed, image missing) | `nexus.migrate.failed` needs a running script. `release.mjs` sees it, a person who starts the job by hand must look | S8-02: check on dev which system log line appears |
| Restore or backup failed | Not looked into without a server | S8-02 |
| Cost above plan | Azure budgets are S10-02 | S10-02 |

## 5. Restore test, every quarter (N-12)

The steps of a restore are in `runbook.md` 7.7. For the **test**, nothing live is touched:

1. Write down the time. Pick a restore point of a few hours ago.
2. Restore to a **new** server, named for the date, with **public access disabled** and a private endpoint. It costs money while it exists.
3. From the ops container (`azure-environment.md` 4.1 step 3), read only:
   - `SELECT environment FROM public.nexus_environment;` gives the right environment;
   - the newest row in `integration.sync_run` is just before the restore point;
   - the numbers of projects, assets and users are close to the live ones.
4. **Never connect the api or the worker to it.** A second worker would spend DATOMS credits.
5. Write down how long it took, then delete the server **and** its private endpoint, and look in the portal that both are gone.

| Date | Environment | Restore point | Time needed | Result | By |
|---|---|---|---|---|---|
| — | — | — | — | No test was done yet | — |
