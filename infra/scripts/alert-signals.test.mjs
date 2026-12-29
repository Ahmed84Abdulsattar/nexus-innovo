// node --test infra/scripts/
// The log alerts (infra/modules/alerts.bicep) search for texts that the code writes. This test fails when
// such a text changes on one side only: otherwise the alert would stay silent and nobody would notice.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fillConfig } from './fill-web-config.mjs';

// Line ends as LF, whatever the checkout wrote (Windows may check out CRLF): the patterns below use \n and $.
const read = (path) =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const alerts = read('infra/modules/alerts.bicep');

/** [text in the alert query, source file, text in that file] */
const signals = [
  ['poll ok:', 'apps/worker/src/jobs/live-poll.job.ts', '`poll ${result.status}: mode'],
  ['poll partial:', 'apps/worker/src/poll/live-poller.ts', "'partial'"],
  ['live-poll: run failed:', 'apps/worker/src/scheduler/scheduler.ts', '${name}: run failed:'],
  ['live-poll: run failed:', 'apps/worker/src/jobs/live-poll.job.ts', "'live-poll'"],
  ['failed: HTTP', 'packages/datoms-client/src/api.ts', '`DATOMS ${info.endpoint} failed: HTTP'],
  ['DATOMS budget high: slowing polls down', 'packages/datoms-client/src/api.ts'],
  ['DATOMS monthly credit allowance past 80%', 'packages/datoms-client/src/api.ts'],
  ['(poll|rollup) (ok|partial)', 'apps/worker/src/jobs/rollup.job.ts', '`rollup ${details'],
  ['(\\d+) ms', 'apps/worker/src/jobs/rollup.job.ts', '${details.durationMs} ms`'],
  ['(\\d+) ms', 'apps/worker/src/jobs/live-poll.job.ts', '${d.durationMs} ms`'],
  ['nexus.sync.warning', 'packages/shared/src/sync-run.ts'],
  ['partition_missing', 'apps/worker/src/maintenance/run-maintenance.ts'],
  ['maintenance_retry_exhausted', 'apps/worker/src/jobs/maintenance.job.ts'],
  ['retire_blocked', 'packages/connectors/core/src/catalogue/sync.ts'],
  ['site_retire_blocked', 'packages/shared/src/sync-run.ts'],
  ['datoms_auth', 'apps/worker/src/jobs/live-poll.job.ts'],
  ['datoms_retry_after', 'packages/datoms-client/src/api.ts'],
  ['budget_share_clamped', 'apps/worker/src/jobs/jobs.module.ts'],
  ['unit_parked', 'apps/worker/src/rollup/rollup-runner.ts'],
  ['late_truncated', 'apps/worker/src/poll/live-poller.ts'],
  ['audit.write_failed', 'apps/api/src/common/audit/audit-writer.ts'],
  ['Group overage in token', 'apps/api/src/common/auth/entra-jwt.guard.ts'],
  ['JWKS unavailable', 'apps/api/src/common/auth/key-resolver.ts'],
  ['nexus.migrate.failed', 'db/docker/migrate-job.mjs'],
  ['readiness check failed', 'apps/api/src/modules/health/readiness.service.ts'],
  ['nexus.api.requests', 'apps/api/src/common/observability/request-timing.service.ts'],
  ['"p95Ms":', 'apps/api/src/common/observability/request-stats.ts', 'p95Ms: round('],
  ['"count":', 'apps/api/src/common/observability/request-stats.ts', 'count: this.count,'],
  ['nexus.worker.heartbeat', 'apps/worker/src/observability/heartbeat.ts'],
  ['"leader":"true"', 'apps/worker/src/observability/heartbeat.ts', "leader: this.options.isLeader() ? 'true' : 'false'"],
];

test('every text an alert searches for is written by the code', () => {
  for (const [inAlert, file, inSource = inAlert] of signals) {
    assert.ok(alerts.includes(inAlert), `alerts.bicep no longer searches for: ${inAlert}`);
    assert.ok(read(file).includes(inSource), `${file} no longer writes: ${inSource}`);
  }
});

test('the log lines have the form the queries expect', () => {
  const poll = '[LivePoll] poll partial: mode ids, requested 4, rows 4, slowdown x1, 31052 ms';
  assert.match(poll, /(poll|rollup) (ok|partial): .*, \d+ ms/);
  assert.equal(/, (\d+) ms/.exec(poll)[1], '31052');
  const warning = '{"metric":"nexus.sync.warning","value":1,"code":"datoms_auth","job":"live_poll"}';
  assert.equal(/"code":"([a-z_]+)"/.exec(warning)[1], 'datoms_auth');
  assert.match('DATOMS telemetry.bulk failed: HTTP 503 X', /DATOMS \S.* failed: HTTP \d+/);
  // The worker heartbeat and the api request summary, as LoggingMetrics and RequestTimingService write them
  // (apps/worker/test/heartbeat.test.ts and apps/api/test/request-timing.test.ts check the same texts).
  const beat = '{"metric":"nexus.worker.heartbeat","value":1,"leader":"true","running":1,"uptimeSeconds":60}';
  assert.ok(beat.includes('nexus.worker.heartbeat') && beat.includes('"leader":"true"'));
  const requests =
    '{"metric":"nexus.api.requests","windowSeconds":60,"count":412,"errors5xx":0,"p50Ms":18.2,"p95Ms":301.5,"p99Ms":640,"maxMs":911.4}';
  assert.equal(/"count":(\d+)/.exec(requests)[1], '412');
  assert.equal(/"p95Ms":([0-9.]+)/.exec(requests)[1], '301.5');
});

test('no query puts a log line, a user or an address in an alert', () => {
  const queries = [...alerts.matchAll(/query: '''\n([\s\S]*?)'''/g)].map((m) => m[1]);
  assert.equal(queries.length, 10);
  for (const query of queries) {
    // L9: each rule reads one app or job, whatever other containers write.
    assert.match(query, /^ContainerAppConsoleLogs\n\| where __SOURCE__\n/);
    const last = query.trim().split('\n').at(-1);
    assert.match(last, /^\| summarize Hits = count\(\)( by (Job|Code|Problem))?$/);
  }
});

test('Q294: alerts are off in every environment, behind one switch, and no file holds a receiver', () => {
  const main = read('infra/main.bicep');
  assert.match(main, /\nparam alertsEnabled bool = false\n/);
  // The module is created only by the switch; nothing else in the templates makes an alert rule.
  assert.match(main, /module alerts 'modules\/alerts\.bicep' = if \(deployApps && alertsEnabled\) \{/);
  const modules = readdirSync(new URL('../modules/', import.meta.url)).filter((f) => f !== 'alerts.bicep');
  for (const file of modules) {
    assert.doesNotMatch(read(`infra/modules/${file}`), /scheduledQueryRules|metricAlerts|actionGroups/, file);
  }
  const params = readdirSync(new URL('../env/', import.meta.url)).filter((f) => f.endsWith('.bicepparam'));
  assert.ok(params.includes('dev.bicepparam') && params.includes('prod.bicepparam'));
  for (const file of params) {
    const text = read(`infra/env/${file}`);
    assert.equal(text.match(/^param alertsEnabled = (\w+)$/gm)?.join(), 'param alertsEnabled = false', file);
    // Receivers come from the shell that deploys, never from a file.
    assert.ok(text.includes("readEnvironmentVariable('NEXUS_ALERT_EMAILS', '')"), file);
  }
  const address = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/;
  for (const file of ['infra/main.bicep', 'infra/modules/alerts.bicep', ...params.map((f) => `infra/env/${f}`)]) {
    assert.doesNotMatch(read(file), address, file);
  }
  assert.doesNotMatch(read('docs/runbooks/alerts.md'), address);
});

test('the api gets more time to stop than its longest request needs (Q291)', () => {
  const apps = read('infra/modules/containerApps.bicep');
  const api = apps.slice(apps.indexOf("resource api 'Microsoft.App/containerApps"), apps.indexOf('var workerEnv'));
  const grace = Number(/\n\s+terminationGracePeriodSeconds: (\d+)\n/.exec(api)?.[1]);
  const exportMs = Number(
    /export const EXPORT_DEADLINE_MS = ([\d_]+);/
      .exec(read('apps/api/src/modules/explorer/explorer.service.ts'))?.[1]
      .replaceAll('_', ''),
  );
  assert.ok(exportMs >= 1000, 'EXPORT_DEADLINE_MS not found');
  // A statement of the read that runs when SIGTERM comes may take the rest of the read deadline.
  assert.ok(grace >= exportMs / 1000 + 10, `grace ${grace} s for an export of ${exportMs} ms`);
  // On SIGTERM every running export is cut within EXPORT_SHUTDOWN_CUT_MS (export-send-limit.ts); then the
  // response, the HTTP server, the database pool and the LISTEN connection close. At least 10 s for those.
  const cutMs = Number(
    /export const EXPORT_SHUTDOWN_CUT_MS = ([\d_]+);/
      .exec(read('apps/api/src/modules/explorer/export-send-limit.ts'))?.[1]
      .replaceAll('_', ''),
  );
  assert.ok(cutMs >= 1000, 'EXPORT_SHUTDOWN_CUT_MS not found');
  assert.ok(cutMs / 1000 + 10 <= grace, `grace ${grace} s for a shutdown cut of ${cutMs} ms`);
  assert.ok(cutMs / 1000 + 10 <= 600, `a shutdown cut of ${cutMs} ms`);
  // The real worst case, one after the other: the last export ends at the later of its shutdown cut and its read
  // deadline (a statement that was running at SIGTERM), then the last telemetry is sent (TELEMETRY_STOP_MS in
  // request-timing.service.ts), and 5 s are left for the server, the pool and the LISTEN connection to close.
  const telemetryMs = Number(
    /(?:export )?const TELEMETRY_STOP_MS = ([\d_]+);/
      .exec(read('apps/api/src/common/observability/request-timing.service.ts'))?.[1]
      .replaceAll('_', ''),
  );
  assert.ok(telemetryMs >= 1000, 'TELEMETRY_STOP_MS not found');
  const worstS = Math.max(cutMs, exportMs) / 1000 + telemetryMs / 1000 + 5;
  assert.ok(worstS <= grace, `grace ${grace} s for a worst case of ${worstS} s`);
  // Container Apps allows 600 s at most.
  assert.ok(grace <= 600);
});

test('the checks above also hold for a checkout with CRLF line ends', () => {
  const crlf = "param alertsEnabled = false\r\nquery: '''\r\nContainerAppConsoleLogs\r\n| where __SOURCE__\r\n'''\r\n";
  const text = crlf.replaceAll('\r\n', '\n');
  assert.equal(text.match(/^param alertsEnabled = (\w+)$/gm)?.join(), 'param alertsEnabled = false');
  assert.equal([...text.matchAll(/query: '''\n([\s\S]*?)'''/g)].length, 1);
  // Without the normalising in read() the query pattern finds nothing, and the rule count would be 0.
  assert.equal([...crlf.matchAll(/query: '''\n([\s\S]*?)'''/g)].length, 0);
  assert.ok(!read('infra/modules/alerts.bicep').includes('\r'));
});

test('the web config takes plain https origins only', () => {
  const template = read('apps/web/public/staticwebapp.config.json');
  const good = { apiOrigin: 'https://api.example', signInOrigin: 'https://login.microsoftonline.com' };
  const filled = fillConfig(template, good);
  assert.ok(filled.includes("connect-src 'self' https://api.example https://login.microsoftonline.com "));
  for (const apiOrigin of [
    undefined,
    '',
    'http://api.example',
    'https://api.example/v1',
    'https://api.example; script-src *',
    'https://*.example',
  ]) {
    assert.throws(() => fillConfig(template, { ...good, apiOrigin }));
  }
  for (const signInOrigin of [undefined, '', 'https://login.example', 'http://login.microsoftonline.com']) {
    assert.throws(() => fillConfig(template, { ...good, signInOrigin }), /SIGN_IN_ORIGIN/);
  }
});

test('L7: the web app may reach only the named ArcGIS hosts', () => {
  const config = JSON.parse(read('apps/web/public/staticwebapp.config.json'));
  const csp = config.globalHeaders['Content-Security-Policy'];
  // A star would also allow the services of every other ArcGIS customer.
  assert.ok(!csp.includes('*'), 'no wildcard host');
  // Review L7: these two also serve the content of every other ArcGIS customer.
  assert.doesNotMatch(csp, /(www|cdn)\.arcgis\.com/);
  const rules = Object.fromEntries(csp.split('; ').map((rule) => rule.split(/ (.*)/).slice(0, 2)));
  const esri = (rule) => (rules[rule].match(/https:\/\/\S+/g) ?? []).map((url) => url.slice(8)).sort();
  // The list of docs/runbooks/release.md section 7 (L7). Change both together.
  const tiles = ['basemaps-api', 'basemaps3d', 'basemapstyles-api',  'ibasemaps-api', 'js', 'static'];
  const hosts = (names) => names.map((name) => `${name}.arcgis.com`).sort();
  assert.deepEqual(esri('img-src'), hosts(tiles));
  assert.deepEqual(esri('connect-src'), hosts([...tiles, 'elevation3d', ]));
  for (const rule of ['script-src', 'style-src', 'font-src']) {
    assert.deepEqual(esri(rule), ['js.arcgis.com'], rule);
  }
  // The 3D buildings layer of the map code is on one of them.
  const settings = read('apps/web/src/components/map/arcgis/settings.ts');
  const used = [...settings.matchAll(/https:\/\/([a-z0-9.-]+)\//g)].map((m) => m[1]);
  assert.ok(used.length > 0 && used.every((host) => esri('connect-src').includes(host)));
});

test('L8: only the empty redirect page may be framed, and only by Nexus itself', () => {
  const config = JSON.parse(read('apps/web/public/staticwebapp.config.json'));
  assert.match(config.globalHeaders['Content-Security-Policy'], /; frame-ancestors 'none';/);
  assert.equal(config.globalHeaders['X-Frame-Options'], 'DENY');
  const framed = config.routes.filter((r) => /frame-ancestors|X-Frame-Options/.test(JSON.stringify(r)));
  assert.equal(framed.length, 1);
  const [{ route, headers }] = framed;
  assert.equal(route, '/auth-redirect.html');
  assert.equal(
    headers['Content-Security-Policy'],
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  );
  // The general header would still forbid the frame, so the route replaces it too.
  assert.equal(headers['X-Frame-Options'], 'SAMEORIGIN');
  assert.equal(headers['Cache-Control'], 'no-store');
  // The page must be served as it is, never replaced by the app.
  assert.ok(config.navigationFallback.exclude.includes(route));
  const page = read('apps/web/public/auth-redirect.html').replace(/<!--[^]*?-->/g, '');
  assert.doesNotMatch(page, /<script|<link|<style|<img|<iframe|<form|<a |\son\w+=|javascript:/i);
  assert.match(page, /<body><\/body>/);
});
