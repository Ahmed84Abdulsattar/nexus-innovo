// node --test infra/scripts/
// The log alerts (infra/modules/alerts.bicep) search for texts that the code writes. This test fails when
// such a text changes on one side only: otherwise the alert would stay silent and nobody would notice.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fillConfig } from './fill-web-config.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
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
});

test('no query puts a log line, a user or an address in an alert', () => {
  const queries = [...alerts.matchAll(/query: '''\n([\s\S]*?)'''/g)].map((m) => m[1]);
  assert.equal(queries.length, 8);
  for (const query of queries) {
    // L9: each rule reads one app or job, whatever other containers write.
    assert.match(query, /^ContainerAppConsoleLogs\n\| where __SOURCE__\n/);
    const last = query.trim().split('\n').at(-1);
    assert.match(last, /^\| summarize Hits = count\(\)( by (Job|Code|Problem))?$/);
  }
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
