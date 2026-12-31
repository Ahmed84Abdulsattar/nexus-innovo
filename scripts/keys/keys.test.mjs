// pnpm keys:test (node --test, CI job `ci`). `pnpm keys:check` against a MOCKED fetch on every path: a key that
// works, a wrong key (401), a missing scope, a missing variable, a network error, the call caps, misuse, and no
// value in the output. Every "secret" here is made at run time (random bytes): none is written in this file.
// Nothing leaves the machine: a test fetch that is not mocked fails the test.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkArcgis, basemapOf, ARCGIS_SETTINGS_FILE } from './arcgis.mjs';
import { AUTODESK_STEP_CALLS, checkAutodesk } from './autodesk.mjs';
// The Autodesk host by the connector's constant: no file outside the connector names an Autodesk host
// (packages/config/test/no-conversion.guard.test.ts).
import {
  AUTODESK_API_HOST as AD,
  TRANSLATE_JOB_SCOPES,
} from '../../packages/connectors/autodesk-forma/dist/index.js';
import { checkDatoms, keyKindOf, refusesLatest } from './datoms.mjs';
import { checkEntra, jwksUrlOf, issuerOf, PLACEHOLDER_IDS } from './entra.mjs';
import {
  CALL_CAPS,
  CallCapReached,
  CallCounter,
  EXIT,
  MIN_PLAIN_LENGTH,
  Redactor,
  RequestRefused,
  guardedFetch,
  readEnv,
  runKeyChecks,
} from './lib.mjs';
// The laptop demo's own call of the key check (P2-25-PREP, Q836): it runs here, after keys:build, with the real check.
import { demoKeysCheck, loadDemoConfig } from '../demo/lib.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const readText = (path) => readFile(join(root, path), 'utf8');
const checks = { autodesk: checkAutodesk, datoms: checkDatoms, arcgis: checkArcgis, entra: checkEntra };

/** A made-up value, new on every run. */
const plant = (tag) => `${tag}-${randomBytes(16).toString('hex')}`;
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A fake access token: a JWT whose payload carries the scopes (and a planted value that must never be printed). */
function fakeJwt(scopes, marker) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ scope: scopes, jti: marker })}.${randomBytes(24).toString('base64url')}`;
}

/** Runs the command with a mocked fetch. `handler(url, init)` answers; an unmatched request fails the test. */
async function run(argv, { env = {}, handler = () => undefined, confirm = async () => false } = {}) {
  const calls = [];
  const lines = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ method: String(init.method ?? 'GET').toUpperCase(), url, init });
    const answer = await handler(url, init);
    if (answer instanceof Error) throw answer;
    if (!answer) throw new Error(`unexpected request in a test: ${url.hostname}${url.pathname}`);
    return answer;
  };
  const code = await runKeyChecks(argv, {
    env,
    fetch,
    write: (line) => lines.push(line),
    confirm,
    now: Date.now,
    readText,
    checks,
  });
  return { code, out: lines.join('\n'), calls };
}

const lineOf = (out, id) => out.split('\n').find((l) => l.includes(` ${id} `)) ?? '';
const statusOf = (out, id) => lineOf(out, id).trim().split(/\s+/)[0];
function assertNoneShown(out, values) {
  for (const v of values) {
    if (typeof v !== 'string' || v.length < 4) continue;
    assert.ok(!out.includes(v), `a configured value or a token was printed (${v.slice(0, 3)}…)`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Autodesk
// ---------------------------------------------------------------------------------------------------------------

function autodeskEnv({ oneLinePem = false } = {}) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    AUTODESK_CLIENT_ID: plant('client'),
    AUTODESK_CLIENT_SECRET: plant('secret'),
    AUTODESK_SERVICE_ACCOUNT_ID: plant('account'),
    AUTODESK_SERVICE_ACCOUNT_KEY_ID: plant('kid'),
    AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: oneLinePem ? pem.replace(/\n/g, '\\n') : pem,
  };
}

const VERSION_URN = 'urn:adsk.wipprod:fs.file:vf.model1?version=3';

/** A small Forma: one hub, one project, Project Files > Tower.rvt, version 3 with a manifest. */
function autodeskHandler({
  tokenStatus = 200,
  scopesOf = (asked) => asked,
  tokens = [],
  projectsPaged = false,
  bucketStatus = 200,
} = {}) {
  return (url, init) => {
    const path = url.pathname;
    const bucket = /^\/oss\/v2\/buckets\/([^/]+)\/objects$/.exec(path);
    if (bucket && init.method === 'GET') {
      assert.match(String(init.headers.authorization), /^Bearer /);
      if (bucketStatus !== 200) return json({ reason: 'echo' }, bucketStatus);
      return json({ items: [{ bucketKey: bucket[1], objectKey: 'a.rvt' }, { bucketKey: bucket[1], objectKey: 'b.rvt' }], next: 'https://example.invalid/next' });
    }
    if (init.method === 'POST' && path === '/authentication/v2/token') {
      if (tokenStatus !== 200) return json({ developerMessage: 'echo of the request' }, tokenStatus);
      const asked = new URLSearchParams(String(init.body)).get('scope').split(' ');
      const token = fakeJwt(scopesOf(asked), plant('jti'));
      tokens.push(token);
      return json({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
    }
    if (path === '/project/v1/hubs') {
      return json({ data: [{ type: 'hubs', id: 'b.hub-1', attributes: { name: 'Hub', region: 'EMEA' } }] });
    }
    if (path === '/project/v1/hubs/b.hub-1/projects') {
      const page = Number(url.searchParams.get('page[number]'));
      return json({
        data: [{ type: 'projects', id: `b.project-${page}`, attributes: { name: `Project ${page}` } }],
        ...(projectsPaged ? { links: { next: { href: 'https://example.invalid/next' } } } : {}),
      });
    }
    if (path.endsWith('/topFolders')) {
      return json({ data: [{ type: 'folders', id: 'urn:folder:top', attributes: { name: 'Project Files' } }] });
    }
    if (path.endsWith('/contents')) {
      return json({
        data: [
          { type: 'items', id: 'urn:item:tower', attributes: { displayName: 'Tower.rvt' }, relationships: { tip: { data: { id: VERSION_URN } } } },
        ],
        included: [{ type: 'versions', id: VERSION_URN, attributes: { versionNumber: 3, fileType: 'rvt' } }],
      });
    }
    if (path.endsWith('/versions')) {
      return json({ data: [{ type: 'versions', id: VERSION_URN, attributes: { versionNumber: 3, storageSize: 10 } }] });
    }
    if (path.endsWith('/manifest')) {
      return json({ type: 'manifest', status: 'success', progress: 'complete', urn: 'x', derivatives: [] });
    }
    return undefined;
  };
}

test('autodesk: keys that work pass every check, within the cap, with GETs and token POSTs only', async () => {
  const env = autodeskEnv();
  const tokens = [];
  const { code, out, calls } = await run(['autodesk'], { env, handler: autodeskHandler({ tokens }) });
  assert.equal(code, EXIT.ok, out);
  for (const id of ['autodesk.config', 'autodesk.token.two-legged', 'autodesk.token.service', 'autodesk.projects', 'autodesk.manifest']) {
    assert.equal(statusOf(out, id), 'PASS', `${id}: ${out}`);
  }
  assert.match(lineOf(out, 'autodesk.projects'), /hubs with projects 1, projects 1, .* job number the link reads 0/);
  assert.match(lineOf(out, 'autodesk.projects'), /Q600/);
  assert.match(lineOf(out, 'autodesk.manifest'), /state success/);
  assert.ok(calls.length <= CALL_CAPS.autodesk);
  assert.match(out, new RegExp(`autodesk calls: ${calls.length} of at most ${CALL_CAPS.autodesk}`));
  for (const c of calls) {
    if (c.method === 'POST') assert.equal(c.url.pathname, '/authentication/v2/token');
    else assert.equal(c.method, 'GET');
  }
  // Three exchanges: two-legged data:read, then the service account's data:read and viewables:read.
  assert.equal(calls.filter((c) => c.method === 'POST').length, 3);
  assertNoneShown(out, [...Object.values(env), ...tokens]);
});

test('autodesk: a one-line PEM key (literal \\n) is accepted, as by the worker', async () => {
  const { code, out } = await run(['autodesk'], { env: autodeskEnv({ oneLinePem: true }), handler: autodeskHandler() });
  assert.equal(code, EXIT.ok, out);
  assert.equal(statusOf(out, 'autodesk.config'), 'PASS');
});

test('autodesk: a wrong key (401 at the token address) fails the token checks and skips the reads', async () => {
  const env = autodeskEnv();
  const { code, out, calls } = await run(['autodesk'], { env, handler: autodeskHandler({ tokenStatus: 401 }) });
  assert.equal(code, EXIT.fail);
  assert.equal(statusOf(out, 'autodesk.token.two-legged'), 'FAIL');
  assert.match(lineOf(out, 'autodesk.token.two-legged'), /auth, HTTP 401: the credentials were refused/);
  assert.equal(statusOf(out, 'autodesk.token.service'), 'FAIL');
  assert.equal(statusOf(out, 'autodesk.projects'), 'SKIP');
  assert.ok(calls.every((c) => c.method === 'POST'));
  assertNoneShown(out, Object.values(env));
});

test('autodesk: a token without a scope the app needs fails, naming the scope', async () => {
  const env = autodeskEnv();
  const handler = autodeskHandler({ scopesOf: (asked) => asked.filter((s) => s !== 'viewables:read') });
  const { code, out } = await run(['autodesk'], { env, handler });
  assert.equal(code, EXIT.fail);
  assert.equal(statusOf(out, 'autodesk.token.service'), 'FAIL');
  assert.match(lineOf(out, 'autodesk.token.service'), /viewables:read token lacks the scope/);
  // The worker's own token is fine, so the reads still run.
  assert.equal(statusOf(out, 'autodesk.projects'), 'PASS');
});

test('autodesk: a missing variable fails the config by name (the worker would not start), the app token is still checked', async () => {
  const env = autodeskEnv();
  delete env.AUTODESK_SERVICE_ACCOUNT_KEY_ID;
  const { code, out } = await run(['autodesk'], { env, handler: autodeskHandler() });
  assert.equal(code, EXIT.fail);
  assert.equal(statusOf(out, 'autodesk.config'), 'FAIL');
  assert.match(lineOf(out, 'autodesk.config'), /AUTODESK_SERVICE_ACCOUNT_KEY_ID not set: the worker refuses to start/);
  assert.equal(statusOf(out, 'autodesk.token.two-legged'), 'PASS');
  assert.equal(statusOf(out, 'autodesk.token.service'), 'SKIP');
  assertNoneShown(out, Object.values(env));
});

test('autodesk: a private key that is not PEM fails the config without showing it', async () => {
  const env = { ...autodeskEnv(), AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: plant('not-a-pem') };
  const { code, out } = await run(['autodesk'], { env, handler: autodeskHandler() });
  assert.equal(code, EXIT.fail);
  assert.match(lineOf(out, 'autodesk.config'), /AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY is not a private key in PEM form/);
  assertNoneShown(out, Object.values(env));
});

test('autodesk: an unknown AUTODESK_VIEWER_TOKEN_CHOICE fails the config (the API would not start)', async () => {
  const env = { ...autodeskEnv(), AUTODESK_VIEWER_TOKEN_CHOICE: 'one_file_please' };
  const { out } = await run(['autodesk'], { env, handler: autodeskHandler() });
  assert.match(lineOf(out, 'autodesk.config'), /AUTODESK_VIEWER_TOKEN_CHOICE is not one of/);
});

test('autodesk: a one-file viewer choice also checks that token, for the version found', async () => {
  const env = { ...autodeskEnv(), AUTODESK_VIEWER_TOKEN_CHOICE: 'service_account_one_file' };
  const { code, out } = await run(['autodesk'], { env, handler: autodeskHandler() });
  assert.equal(code, EXIT.ok, out);
  assert.equal(statusOf(out, 'autodesk.token.viewer'), 'PASS');
});

test('autodesk: a network error fails as unreachable', async () => {
  const env = autodeskEnv();
  const handler = () => new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  const { code, out } = await run(['autodesk'], { env, handler });
  assert.equal(code, EXIT.fail);
  assert.match(lineOf(out, 'autodesk.token.two-legged'), /unreachable: Autodesk could not be reached/);
});

test('autodesk: a list with no end stops at the step cap and the run stays within the source cap', async () => {
  const { code, out, calls } = await run(['autodesk'], {
    env: autodeskEnv(),
    handler: autodeskHandler({ projectsPaged: true }),
  });
  assert.equal(code, EXIT.ok, out);
  assert.match(lineOf(out, 'autodesk.projects'), /projects at least 5,.*cap of 6 calls/);
  const gets = calls.filter((c) => c.method === 'GET');
  // The list step sends at most its share; the walk then finds the model.
  assert.ok(gets.filter((c) => /^\/project\/v1\/hubs(\/[^/]+\/projects)?$/.test(c.url.pathname)).length <= AUTODESK_STEP_CALLS.list);
  assert.ok(calls.length <= CALL_CAPS.autodesk);
});

test('autodesk: AUTODESK_OSS_BUCKETS unset is a SKIP line; set, each bucket is read once, counts only', async () => {
  const unset = await run(['autodesk'], { env: autodeskEnv(), handler: autodeskHandler() });
  assert.equal(statusOf(unset.out, 'autodesk.oss'), 'SKIP');
  assert.match(lineOf(unset.out, 'autodesk.oss'), /AUTODESK_OSS_BUCKETS is not set/);
  const buckets = [plant('nexus-models'), plant('nexus-drawings')];
  const env = { ...autodeskEnv(), AUTODESK_OSS_BUCKETS: buckets.join(', ') };
  const { code, out, calls } = await run(['autodesk'], { env, handler: autodeskHandler() });
  assert.equal(code, EXIT.ok, out);
  assert.equal(statusOf(out, 'autodesk.oss'), 'PASS');
  assert.match(lineOf(out, 'autodesk.oss'), /bucket 1: at least 2 objects, bucket 2: at least 2 objects/);
  assert.equal(calls.filter((c) => c.url.pathname.startsWith('/oss/')).length, 2);
  assert.ok(calls.length <= CALL_CAPS.autodesk);
  assertNoneShown(out, [...buckets, ...Object.values(env)]);
});

test('autodesk: with buckets set, the order token is asked for (the order scopes, two-legged) and no order is sent', async () => {
  const orderScopes = [...TRANSLATE_JOB_SCOPES].sort().join(' ');
  const unset = await run(['autodesk'], { env: autodeskEnv(), handler: autodeskHandler() });
  assert.equal(statusOf(unset.out, 'autodesk.oss.order_token'), 'SKIP');
  const tokens = [];
  const env = { ...autodeskEnv(), AUTODESK_OSS_BUCKETS: 'nexus-models' };
  const { code, out, calls } = await run(['autodesk'], { env, handler: autodeskHandler({ tokens }) });
  assert.equal(code, EXIT.ok, out);
  assert.equal(statusOf(out, 'autodesk.oss.order_token'), 'PASS');
  assert.ok(lineOf(out, 'autodesk.oss.order_token').includes(orderScopes));
  const exchanges = calls.filter((c) => c.url.pathname === '/authentication/v2/token');
  const asked = exchanges.map((c) => new URLSearchParams(String(c.init?.body)));
  const order = asked.filter((b) => b.get('scope') === orderScopes);
  assert.equal(order.length, 1);
  assert.equal(order[0].get('grant_type'), 'client_credentials');
  // A token only: every POST is a token exchange, so no order was sent.
  assert.deepEqual(
    calls.filter((c) => c.method === 'POST' && c.url.pathname !== '/authentication/v2/token'),
    [],
  );
  assert.ok(calls.length <= CALL_CAPS.autodesk);
  assertNoneShown(out, [...tokens, ...Object.values(env)]);
  const write = TRANSLATE_JOB_SCOPES.find((s) => s !== 'data:read');
  const lacking = await run(['autodesk'], { env, handler: autodeskHandler({ scopesOf: (asked) => asked.filter((s) => s !== write) }) });
  assert.equal(statusOf(lacking.out, 'autodesk.oss.order_token'), 'FAIL');
  assert.ok(lineOf(lacking.out, 'autodesk.oss.order_token').includes(`lacks the scope ${write}`));
});

test('autodesk: more buckets than the step cap are not read; a bad entry or a 403 fails', async () => {
  const many = Array.from({ length: 5 }, (_, i) => `nexus-bucket-${i}-${randomBytes(4).toString('hex')}`);
  const capped = await run(['autodesk'], { env: { ...autodeskEnv(), AUTODESK_OSS_BUCKETS: many.join(',') }, handler: autodeskHandler() });
  assert.equal(capped.calls.filter((c) => c.url.pathname.startsWith('/oss/')).length, AUTODESK_STEP_CALLS.buckets);
  assert.match(lineOf(capped.out, 'autodesk.oss'), /2 more not read/);
  const bad = await run(['autodesk'], { env: { ...autodeskEnv(), AUTODESK_OSS_BUCKETS: 'good-bucket,Bad Bucket!' }, handler: autodeskHandler() });
  assert.equal(statusOf(bad.out, 'autodesk.oss'), 'FAIL');
  assert.match(lineOf(bad.out, 'autodesk.oss'), /entry 2 is not a bucket key/);
  const denied = await run(['autodesk'], { env: { ...autodeskEnv(), AUTODESK_OSS_BUCKETS: 'nexus-models' }, handler: autodeskHandler({ bucketStatus: 403 }) });
  assert.equal(denied.code, EXIT.fail);
  assert.match(lineOf(denied.out, 'autodesk.oss'), /bucket 1: HTTP 403, not allowed/);
});

test('autodesk: nothing configured is SKIP under all and FAIL when named', async () => {
  const all = await run(['all'], {});
  assert.equal(statusOf(all.out, 'autodesk.config'), 'SKIP');
  const named = await run(['autodesk'], {});
  assert.equal(named.code, EXIT.fail);
  assert.equal(statusOf(named.out, 'autodesk.config'), 'FAIL');
  assert.equal(named.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// DATOMS
// ---------------------------------------------------------------------------------------------------------------

function datomsEnv() {
  return {
    DATOMS_TOKEN: plant('datoms-token'),
    DATOMS_ORG_ID: String(randomInt(100_000, 999_999)),
    DATOMS_MAX_SHARE_CEILING: '0.1',
    APP_ENV: 'local',
    // The file's live switch is never read: the check turns live mode on itself.
    DATOMS_LIVE: 'false',
  };
}

function datomsHandler({ status = {}, networkError = false } = {}) {
  return (url, init) => {
    if (networkError) return new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    assert.equal(url.hostname, 'api.datoms.io');
    const rel = url.pathname.replace(/^\/v4\/orgs\/\d+/, '');
    const rl = { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '59' };
    const refuse = (key) =>
      status[key] ? json({ error: { code: status[key] === 401 ? 'INVALID_TOKEN' : 'FORBIDDEN' } }, status[key], status[key] === 429 ? { 'retry-after': '30' } : {}) : undefined;
    if (rel === '/assets' && init.method === 'GET') {
      return refuse('assets') ?? json({ success: true, data: [{ id: 101, name: 'DG 1' }], pagination: { total: 22, page: 1, limit: 50, total_pages: 1 } }, 200, rl);
    }
    if (rel === '/assets/telemetry/latest/query' && init.method === 'POST') {
      assert.deepEqual(JSON.parse(String(init.body)), { asset_ids: ['101'] });
      return refuse('bulk') ?? json({ success: true, data: [{ asset_id: '101', success: true, data: { time: new Date().toISOString(), parameters: { a: 1 } } }] });
    }
    if (rel === '/sites') return refuse('sites') ?? json({ success: true, data: [{ id: 1 }], pagination: { total: 1, page: 1, limit: 50, total_pages: 1 } });
    if (rel === '/events') return refuse('events') ?? json({ success: true, data: [], pagination: { total: 0, page: 1, limit: 1000, total_pages: 1 } });
    return undefined;
  };
}

test('datoms: a key that works passes the four permission checks with four calls, never data/latest', async () => {
  const env = datomsEnv();
  const { code, out, calls } = await run(['datoms', '--yes'], { env, handler: datomsHandler() });
  assert.equal(code, EXIT.ok, out);
  for (const id of ['datoms.config', 'datoms.assets', 'datoms.bulk', 'datoms.sites', 'datoms.events']) {
    assert.equal(statusOf(out, id), 'PASS', `${id}: ${out}`);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every((c) => !c.url.pathname.endsWith('/data/latest')));
  assert.match(lineOf(out, 'datoms.assets'), /22 assets in the organisation/);
  assert.match(out, /key kind: not detectable/);
  assert.match(out, /WARN {2}if this is the contract \(prod\) key/);
  assert.match(out, /datoms calls: 4 of at most 4/);
  assertNoneShown(out, [env.DATOMS_TOKEN, env.DATOMS_ORG_ID]);
});

test('datoms: without --yes the typed confirmation decides; anything else sends nothing', async () => {
  const asked = [];
  const no = await run(['datoms'], {
    env: datomsEnv(),
    handler: datomsHandler(),
    confirm: async (question, word) => (asked.push([question, word]), false),
  });
  assert.equal(no.code, EXIT.ok);
  assert.equal(no.calls.length, 0);
  assert.equal(statusOf(no.out, 'datoms.assets'), 'SKIP');
  assert.equal(asked[0][1], 'DATOMS');
  const yes = await run(['datoms'], { env: datomsEnv(), handler: datomsHandler(), confirm: async () => true });
  assert.equal(yes.calls.length, 4);
});

test('datoms: a wrong key (401) fails with the status and the code, not the key', async () => {
  const env = datomsEnv();
  const handler = datomsHandler({ status: { assets: 401, bulk: 401, sites: 401, events: 401 } });
  const { code, out } = await run(['datoms', '--yes'], { env, handler });
  assert.equal(code, EXIT.fail);
  assert.match(lineOf(out, 'datoms.assets'), /HTTP 401 INVALID_TOKEN: the key is refused/);
  // No asset id, so the bulk call is not sent.
  assert.equal(statusOf(out, 'datoms.bulk'), 'SKIP');
  assertNoneShown(out, [env.DATOMS_TOKEN, env.DATOMS_ORG_ID]);
});

test('datoms: a missing permission (403 on one endpoint) fails only that check', async () => {
  const { code, out } = await run(['datoms', '--yes'], { env: datomsEnv(), handler: datomsHandler({ status: { events: 403 } }) });
  assert.equal(code, EXIT.fail);
  assert.equal(statusOf(out, 'datoms.sites'), 'PASS');
  assert.match(lineOf(out, 'datoms.events'), /HTTP 403 FORBIDDEN: the key lacks the Customer Events permission/);
});

test('datoms: a 429 stops the run; nothing more is sent', async () => {
  const { out, calls } = await run(['datoms', '--yes'], { env: datomsEnv(), handler: datomsHandler({ status: { assets: 429 } }) });
  assert.match(lineOf(out, 'datoms.assets'), /HTTP 429: rate limited, Retry-After 30 s/);
  assert.equal(calls.length, 1);
  assert.equal(statusOf(out, 'datoms.sites'), 'SKIP');
});

test('datoms: a missing variable fails the config by name', async () => {
  const env = datomsEnv();
  delete env.DATOMS_TOKEN;
  const { code, out, calls } = await run(['datoms', '--yes'], { env, handler: datomsHandler() });
  assert.equal(code, EXIT.fail);
  assert.match(lineOf(out, 'datoms.config'), /DATOMS_TOKEN is not set/);
  assert.equal(calls.length, 0);
});

test('datoms: a network error fails with the code only', async () => {
  const { code, out } = await run(['datoms', '--yes'], { env: datomsEnv(), handler: datomsHandler({ networkError: true }) });
  assert.equal(code, EXIT.fail);
  assert.match(lineOf(out, 'datoms.assets'), /no answer: GET \/assets failed: TypeError \(ENOTFOUND\)/);
});

test('datoms: the key kind comes from APP_ENV only', () => {
  assert.equal(keyKindOf('prod').kind, 'prod');
  assert.equal(keyKindOf('local').kind, 'unknown');
  assert.equal(keyKindOf(undefined).kind, 'unknown');
});

// ---------------------------------------------------------------------------------------------------------------
// ArcGIS
// ---------------------------------------------------------------------------------------------------------------

// The key's name by a constant: apps/web/test/no-secrets.test.ts flags `ARCGIS_API_KEY: <a word>` in any file.
const ARCGIS_KEY = 'ARCGIS_API_KEY';
const arcgisKey = () => `AAPT${randomBytes(48).toString('base64url')}`;

test('arcgis: the basemap is read from the web app, and a valid key gets its style with one call', async () => {
  assert.equal(basemapOf(await readText(ARCGIS_SETTINGS_FILE)), 'arcgis/navigation');
  const key = arcgisKey();
  const { code, out, calls } = await run(['arcgis'], {
    env: { ARCGIS_API_KEY: key },
    handler: (url, init) => {
      assert.equal(url.hostname, 'basemapstyles-api.arcgis.com');
      assert.equal(url.pathname, '/arcgis/rest/services/styles/v2/styles/arcgis/navigation');
      assert.equal(init.headers.referer, 'http://localhost:5173/');
      return json({ version: 8, sources: { esri: {} }, layers: [] });
    },
  });
  assert.equal(code, EXIT.ok, out);
  assert.equal(statusOf(out, 'arcgis.basemap'), 'PASS');
  assert.equal(calls.length, 1);
  assertNoneShown(out, [key]);
});

test('arcgis: an invalid key (498 in a 200 answer, or HTTP 403) fails', async () => {
  const invalid = await run(['arcgis'], { env: { [ARCGIS_KEY]: arcgisKey() }, handler: () => json({ error: { code: 498, message: 'Invalid token.' } }) });
  assert.equal(invalid.code, EXIT.fail);
  assert.match(lineOf(invalid.out, 'arcgis.basemap'), /code 498\): the key is invalid or expired/);
  const forbidden = await run(['arcgis'], { env: { [ARCGIS_KEY]: arcgisKey() }, handler: () => json({}, 403) });
  assert.match(lineOf(forbidden.out, 'arcgis.basemap'), /lacks the Basemaps privilege, or its referrers/);
});

test('arcgis: a missing key, a key in a bad format and a network error', async () => {
  const missing = await run(['arcgis']);
  assert.equal(missing.code, EXIT.fail);
  assert.match(lineOf(missing.out, 'arcgis.config'), /ARCGIS_API_KEY is not set/);
  const bad = await run(['arcgis'], { env: { ARCGIS_API_KEY: 'has a space in it, not a key' } });
  assert.equal(statusOf(bad.out, 'arcgis.config'), 'FAIL');
  assert.equal(bad.calls.length, 0);
  const down = await run(['arcgis'], { env: { [ARCGIS_KEY]: arcgisKey() }, handler: () => new TypeError('fetch failed') });
  assert.match(lineOf(down.out, 'arcgis.basemap'), /no answer from ArcGIS/);
});

test('arcgis: a settings file without the basemap is a SKIP with the reason, after the format check', async () => {
  const lines = [];
  const code = await runKeyChecks(['arcgis'], {
    env: { [ARCGIS_KEY]: arcgisKey() },
    fetch: () => assert.fail('no request'),
    write: (l) => lines.push(l),
    confirm: async () => false,
    readText: async () => 'export const SOMETHING_ELSE = 1;',
    checks,
  });
  assert.equal(code, EXIT.ok);
  assert.match(lines.join('\n'), /SKIP {2}arcgis\.basemap +the 2D basemap of the web app was not found/);
});

// ---------------------------------------------------------------------------------------------------------------
// Entra
// ---------------------------------------------------------------------------------------------------------------

function entraEnv() {
  const tenant = randomUUID();
  return {
    ENTRA_TENANT_ID: tenant,
    ENTRA_API_CLIENT_ID: randomUUID(),
    ENTRA_WEB_CLIENT_ID: randomUUID(),
    ENTRA_API_AUDIENCE: `api://${plant('nexus-api')}`,
    VITE_ENTRA_TENANT_ID: tenant,
  };
}

const entraHandler = (tenant, { discoveryStatus = 200 } = {}) => (url) => {
  assert.equal(url.hostname, 'login.microsoftonline.com');
  if (url.pathname.endsWith('/.well-known/openid-configuration')) {
    if (discoveryStatus !== 200) return json({ error: 'invalid_tenant' }, discoveryStatus);
    return json({ issuer: issuerOf(tenant), jwks_uri: jwksUrlOf(tenant) });
  }
  if (url.pathname.endsWith('/discovery/v2.0/keys')) return json({ keys: [{ kty: 'RSA', kid: 'k1', n: 'abc', e: 'AQAB' }] });
  return undefined;
};

test('entra: real-looking ids, discovery and the key set pass with two calls', async () => {
  const env = entraEnv();
  const { code, out, calls } = await run(['entra'], { env, handler: entraHandler(env.ENTRA_TENANT_ID) });
  assert.equal(code, EXIT.ok, out);
  for (const id of ['entra.config', 'entra.discovery', 'entra.jwks']) assert.equal(statusOf(out, id), 'PASS', out);
  assert.equal(calls.length, 2);
  assertNoneShown(out, Object.values(env));
});

test('entra: placeholder, equal or malformed ids and a wrong web twin fail the config by name', async () => {
  const env = {
    ...entraEnv(),
    ENTRA_API_CLIENT_ID: PLACEHOLDER_IDS[1],
    ENTRA_WEB_CLIENT_ID: 'not-a-guid',
    ENTRA_API_AUDIENCE: 'nexus-api',
    VITE_ENTRA_TENANT_ID: randomUUID(),
  };
  const { code, out } = await run(['entra'], { env, handler: entraHandler(env.ENTRA_TENANT_ID) });
  assert.equal(code, EXIT.fail);
  const line = lineOf(out, 'entra.config');
  assert.match(line, /ENTRA_API_CLIENT_ID is a placeholder id/);
  assert.match(line, /ENTRA_WEB_CLIENT_ID is not a GUID/);
  assert.match(line, /ENTRA_API_AUDIENCE must start with api:\/\//);
  assert.match(line, /VITE_ENTRA_TENANT_ID differs from ENTRA_TENANT_ID/);
});

test('entra: an unknown tenant (400) and a network error fail', async () => {
  const env = entraEnv();
  const unknown = await run(['entra'], { env, handler: entraHandler(env.ENTRA_TENANT_ID, { discoveryStatus: 400 }) });
  assert.match(lineOf(unknown.out, 'entra.discovery'), /HTTP 400: the tenant was not found/);
  assert.equal(statusOf(unknown.out, 'entra.jwks'), 'SKIP');
  const down = await run(['entra'], { env, handler: () => new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }) });
  assert.match(lineOf(down.out, 'entra.discovery'), /no answer from Entra: TypeError, ETIMEDOUT/);
});

test('entra: the placeholder ids are the ones of the API (DEV_ENTRA_DEFAULTS)', async () => {
  const source = await readText('apps/api/src/config/env.ts');
  const block = /export const DEV_ENTRA_DEFAULTS = \{([^}]*)\}/.exec(source)?.[1] ?? '';
  const ids = [...block.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]);
  assert.equal(ids.length, 3);
  for (const id of ids) assert.ok(PLACEHOLDER_IDS.includes(id), 'scripts/keys/entra.mjs PLACEHOLDER_IDS is out of date');
});

// ---------------------------------------------------------------------------------------------------------------
// The command, the transport and the redaction
// ---------------------------------------------------------------------------------------------------------------

test('misuse exits 2 without repeating the word; --help exits 0', async () => {
  const word = plant('pasted-by-mistake');
  const bad = await run(['autodesk', word]);
  assert.equal(bad.code, EXIT.misuse);
  assert.ok(!bad.out.includes(word));
  assert.match(bad.out, /usage: pnpm keys:check/);
  const help = await run(['--help']);
  assert.equal(help.code, EXIT.ok);
});

test('all, with nothing configured: every source is SKIP, no request, exit 0', async () => {
  const { code, out, calls } = await run([]);
  assert.equal(code, EXIT.ok, out);
  assert.equal(calls.length, 0);
  for (const id of ['autodesk.config', 'datoms.config', 'arcgis.config', 'entra.config']) assert.equal(statusOf(out, id), 'SKIP');
});

test('the transport refuses past its cap and never calls fetch for the refused request', async () => {
  let sent = 0;
  const counter = new CallCounter(2);
  const send = guardedFetch({ fetch: async () => (sent++, json({})), counter, methods: ['GET'], redactor: new Redactor() });
  await send('https://example.invalid/a');
  await send('https://example.invalid/b');
  await assert.rejects(send('https://example.invalid/c'), CallCapReached);
  assert.equal(sent, 2);
  assert.ok(counter.hit);
  // A step cap below the source cap.
  const stepped = new CallCounter(10).step(1);
  const send2 = guardedFetch({ fetch: async () => json({}), counter: stepped, methods: ['GET'], redactor: new Redactor() });
  await send2('https://example.invalid/a');
  await assert.rejects(send2('https://example.invalid/b'), CallCapReached);
});

test('the transport refuses a method, a host or a path it does not use', async () => {
  const counter = new CallCounter(5);
  const send = guardedFetch({
    fetch: async () => assert.fail('nothing may be sent'),
    counter,
    methods: ['GET'],
    hosts: ['login.microsoftonline.com'],
    redactor: new Redactor(),
    refusePath: (u) => u.pathname.endsWith('/data/latest'),
  });
  await assert.rejects(send('https://login.microsoftonline.com/x', { method: 'DELETE' }), /only reads/);
  await assert.rejects(send('https://elsewhere.invalid/x'), /host/);
  await assert.rejects(send('https://login.microsoftonline.com/assets/1/data/latest'), /path/);
  assert.equal(counter.count, 0);
});

test('N1: the transport sends https on the default port only, and autodesk and datoms name their one host', async () => {
  const counter = new CallCounter(10);
  const send = guardedFetch({ fetch: async () => assert.fail('nothing may be sent'), counter, methods: ['GET'], redactor: new Redactor() });
  for (const bad of [
    `http://${AD}/project/v1/hubs`,
    `https://${AD}:8443/project/v1/hubs`,
    `https://${AD}:443x/`,
    `https://user:pw@${AD}/`,
    `ftp://${AD}/`,
    'file:///etc/passwd',
  ]) {
    await assert.rejects(send(bad), RequestRefused, bad);
  }
  assert.equal(counter.count, 0);
  assert.ok(counter.refused);
  // `:443` is the default port: the URL drops it, so it is the same address.
  const ok = guardedFetch({ fetch: async () => json({}), counter: new CallCounter(1), methods: ['GET'], redactor: new Redactor() });
  assert.equal((await ok(`https://${AD}:443/x`)).status, 200);

  // Autodesk: a hub list that answered from another host would still only reach the connector host (AUTODESK_API_HOST).
  const autodesk = await run(['autodesk'], { env: autodeskEnv(), handler: autodeskHandler() });
  assert.ok(autodesk.calls.length > 0);
  for (const call of autodesk.calls) assert.equal(call.url.hostname, `${AD}`);
  // DATOMS: every call went to the DATOMS host.
  const datoms = await run(['datoms', '--yes'], { env: datomsEnv(), handler: datomsHandler() });
  assert.ok(datoms.calls.length > 0);
  for (const call of datoms.calls) assert.equal(call.url.hostname, 'api.datoms.io');
});

test('N2: the transport refuses a Request object and anything that is not an address', async () => {
  const counter = new CallCounter(10);
  const send = guardedFetch({ fetch: async () => assert.fail('nothing may be sent'), counter, methods: ['GET'], redactor: new Redactor() });
  for (const bad of [
    new Request(`https://${AD}/project/v1/hubs`, { method: 'DELETE' }),
    { url: `https://${AD}/project/v1/hubs` },
    42,
    undefined,
    'not an address',
  ]) {
    await assert.rejects(send(bad), RequestRefused);
  }
  assert.equal(counter.count, 0);
  // A URL object is an address.
  const ok = guardedFetch({ fetch: async () => json({}), counter: new CallCounter(1), methods: ['GET'], redactor: new Redactor() });
  assert.equal((await ok(new URL(`https://${AD}/x`))).status, 200);
});

test('N3: data/latest is refused in any case and with a trailing slash', async () => {
  for (const path of ['/v4/assets/1/data/latest', '/v4/assets/1/DATA/Latest', '/v4/assets/1/data/latest/', '/V4/ASSETS/1/DATA/LATEST/']) {
    assert.equal(refusesLatest(new URL(`https://api.datoms.io${path}`)), true, path);
  }
  for (const path of ['/v4/assets/1/data/latest-x', '/v4/assets/data/bulk', '/v4/assets/1/data/latest/x']) {
    assert.equal(refusesLatest(new URL(`https://api.datoms.io${path}`)), false, path);
  }
  const counter = new CallCounter(5);
  const send = guardedFetch({
    fetch: async () => assert.fail('nothing may be sent'),
    counter,
    methods: ['GET'],
    hosts: ['api.datoms.io'],
    redactor: new Redactor(),
    refusePath: refusesLatest,
  });
  await assert.rejects(send('https://api.datoms.io/v4/assets/1/Data/Latest/'), /path/);
  assert.equal(counter.count, 0);
});

test('N4: a short value that is not a secret stays visible; a secret of any length is redacted', () => {
  const r = new Redactor();
  r.add('42', { secret: false });
  r.add('a'.repeat(MIN_PLAIN_LENGTH - 1), { secret: false });
  r.add('org-123456', { secret: false });
  r.add('pw1');
  r.add('short-secret-value');
  assert.equal(r.scrub('org 42, aaaaa, org-123456'), 'org 42, aaaaa, [redacted]');
  assert.equal(r.scrub('pw1 short-secret-value'), '[redacted] [redacted]');
  // Through readEnv: the secret name is redacted even when short, the short id is not.
  const r2 = new Redactor();
  readEnv({ ID: '7', S: 'abc' }, { names: ['ID', 'S'], secretNames: ['S'], valueNames: ['ID', 'S'] }, r2);
  assert.equal(r2.scrub('id 7 key abc'), 'id 7 key [redacted]');
});

test('no value is printed, even when every answer echoes what was sent', async () => {
  const env = {
    ...autodeskEnv(),
    ...datomsEnv(),
    [ARCGIS_KEY]: arcgisKey(),
    ...entraEnv(),
  };
  const sent = [];
  // A hostile or buggy service: every answer is an error whose body repeats the URL and every header it got.
  const handler = (url, init) => {
    const echo = { url: String(url), headers: init.headers, body: String(init.body ?? '') };
    sent.push(JSON.stringify(echo));
    return json({ error: { code: 'ECHO', message: JSON.stringify(echo) }, echo }, 400);
  };
  const { code, out } = await run(['all', '--yes'], { env, handler });
  assert.equal(code, EXIT.fail);
  assertNoneShown(out, Object.values(env).filter((v) => v.length >= 8));
  // Nor any credential that went out in a header.
  assert.ok(!/Bearer\s+\S{8}|Basic\s+\S{8}/.test(out));
  assert.ok(sent.length > 0);
});

test('the env view of a check reads secrets by name but never prints them', () => {
  const secret = plant('secret');
  const view = readEnv({ A: 'shown', S: secret }, { names: ['A', 'S'], secretNames: ['S'], valueNames: ['S'] }, new Redactor());
  assert.equal(view.S, secret);
  assert.ok(!JSON.stringify(view).includes(secret));
  assert.ok(!Object.values(view).includes(secret));
});

test('the redactor removes a PEM key in either form, and the parts of a Basic credential', () => {
  const r = new Redactor();
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  r.add(pem.replace(/\n/g, '\\n'));
  const line = pem.split('\n')[3];
  assert.ok(!r.scrub(`x ${line} y`).includes(line));
  const id = plant('id');
  const secret = plant('pw');
  r.addAuthorization(`Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`);
  assert.equal(r.scrub(`${id} ${secret}`), '[redacted] [redacted]');
});

// ---------------------------------------------------------------------------------------------------------------
// The laptop demo's key check (pnpm demo:start --real, P2-25-PREP Q836, review N2)
// ---------------------------------------------------------------------------------------------------------------

test('demo:start --real runs the real Autodesk key check on the .env.demo keys and prints no key, secret or token', async () => {
  const env = autodeskEnv();
  // As .env.demo holds them: the PEM in double quotes, its line breaks kept.
  const file = Object.entries(env)
    .map(([name, value]) => `${name}="${value}"`)
    .join('\n');
  const config = loadDemoConfig({ env: {}, demoFileText: file, real: true });
  const tokens = [];
  const handler = autodeskHandler({ tokens });
  const calls = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push(url);
    assert.equal(url.hostname, AD, 'only the Autodesk API host');
    const answer = await handler(url, init);
    if (!answer) throw new Error(`unexpected request in a test: ${url.pathname}`);
    return answer;
  };
  const lines = [];
  await demoKeysCheck(config, { fetch, log: (line) => lines.push(line) });
  const out = lines.join('\n');
  assert.ok(tokens.length > 0 && calls.length > 0, 'the check exchanged tokens and read through the fake');
  assert.match(out, /autodesk calls: \d+ of at most 24/);
  assert.doesNotMatch(out, /^\s+FAIL\s/m);
  assert.match(out, /summary: \d+ PASS, 0 FAIL/);
  const pemLines = env.AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY.split('\n').filter(
    (l) => l.length >= 16 && !l.startsWith('-----'),
  );
  assertNoneShown(out, [...Object.values(env), ...pemLines, ...tokens]);
});
