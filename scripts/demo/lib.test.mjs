// pnpm demo:test (node --test). The safety rules of the laptop demo (P2-24): the database name guard, the
// environment refusals, the allow-list of .env.demo, the ports, and the environment each child gets.
// Nothing is started, no port is bound and no database is touched.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertDemoDatabase,
  baseEnv,
  childEnvs,
  databaseNameRefusal,
  databaseUrl,
  DEFAULT_PORTS,
  DemoRefusal,
  demoUrls,
  DEMO_FILE_NAMES,
  environmentRefusals,
  loadDemoConfig,
  parseDemoFile,
  processSpecs,
  reservedPortReason,
} from './lib.mjs';

/** A config from nothing but the given environment and demo file. */
const configOf = (env = {}, demoFileText = '') => loadDemoConfig({ env, demoFileText });
const refusalsOf = (fn) => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof DemoRefusal, `expected a DemoRefusal, got ${error}`);
    return error.lines;
  }
  assert.fail('expected a refusal');
};

// ---- The database name guard ----

test('the guard refuses the development and the preview database, in any case', () => {
  for (const name of ['nexus', 'nexus_preview', 'NEXUS', 'Nexus_Preview']) {
    const reason = databaseNameRefusal(name);
    assert.ok(reason, name);
    assert.match(reason, /never touches nexus or nexus_preview/);
  }
});

test('the guard accepts nexus_demo and nexus_demo_<suffix> only', () => {
  for (const name of ['nexus_demo', 'nexus_demo_ci', 'nexus_demo_2', 'nexus_demo_laptop01']) {
    assert.equal(databaseNameRefusal(name), undefined, name);
    assert.equal(assertDemoDatabase(name), name);
  }
  for (const name of [
    '',
    undefined,
    'postgres',
    'template1',
    'nexus_demo2',
    'nexus_demo_',
    'nexus_demo_CI',
    'nexus_demo-ci',
    'nexus_demo_a"; DROP DATABASE nexus; --',
    'nexus_test_abc',
    'xnexus_demo',
    `nexus_demo_${'a'.repeat(33)}`,
  ]) {
    assert.ok(databaseNameRefusal(name), String(name));
    assert.throws(() => assertDemoDatabase(name), DemoRefusal);
  }
});

test('no address is made for a protected database', () => {
  const config = configOf();
  for (const name of ['nexus', 'nexus_preview']) {
    assert.throws(() => databaseUrl(config, 'nexus', name), DemoRefusal);
  }
});

test('DEMO_DB_NAME naming a protected database stops the scripts before anything runs', () => {
  for (const name of ['nexus', 'nexus_preview']) {
    const lines = refusalsOf(() => configOf({ DEMO_DB_NAME: name }));
    assert.ok(lines.some((l) => l.startsWith('DEMO_DB_NAME:')));
  }
  assert.equal(configOf({ DEMO_DB_NAME: 'nexus_demo_ci' }).database, 'nexus_demo_ci');
  assert.equal(configOf().database, 'nexus_demo');
});

// ---- The environment refusals ----

test('an empty environment, or one with only local settings, may start', () => {
  assert.deepEqual(environmentRefusals({}), []);
  assert.deepEqual(
    environmentRefusals({
      APP_ENV: 'local',
      DATOMS_LIVE: 'false',
      DATOMS_TOKEN: '',
      AUTODESK_CLIENT_ID: '  ',
      ARCGIS_API_KEY: 'a-browser-key',
      DATABASE_URL: 'postgres://nexus_api_local@localhost:5432/nexus',
      PATH: '/usr/bin',
      // Names of other tools are none of the demo's business.
      GITHUB_TOKEN: 'x',
      NPM_TOKEN: 'x',
    }),
    [],
  );
});

test('APP_ENV other than local is refused, and so is a production NODE_ENV', () => {
  for (const value of ['dev', 'prod', 'demo', 'test']) {
    assert.deepEqual(
      environmentRefusals({ APP_ENV: value }).map((l) => l.split(':')[0]),
      ['APP_ENV'],
    );
  }
  assert.deepEqual(environmentRefusals({ NODE_ENV: 'production' }).map((l) => l.split(':')[0]), ['NODE_ENV']);
});

test('every real secret or live switch is refused, by name, never by value', () => {
  const secret = 'S3cr3t-value-that-must-never-be-printed';
  const cases = {
    DATOMS_TOKEN: secret,
    DATOMS_API_KEY: secret,
    DATOMS_LIVE: 'true',
    AUTODESK_CLIENT_ID: secret,
    AUTODESK_CLIENT_SECRET: secret,
    AUTODESK_SERVICE_ACCOUNT_ID: secret,
    AUTODESK_SERVICE_ACCOUNT_KEY_ID: secret,
    AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: secret,
    autodesk_client_secret: secret,
    ENTRA_CLIENT_SECRET: secret,
    ENTRA_API_CLIENT_SECRET: secret,
    AZURE_CLIENT_SECRET: secret,
    AZURE_CLIENT_CERTIFICATE_PATH: secret,
    AZURE_FEDERATED_TOKEN_FILE: secret,
    APPLICATIONINSIGHTS_CONNECTION_STRING: secret,
    WEB_PUBSUB_ENDPOINT: 'https://example.invalid',
    WEB_PUBSUB_CONNECTION_STRING: secret,
    DATABASE_AUTH: 'entra',
    DATABASE_URL: `postgres://nexus_api:${secret}@localhost:5432/nexus`,
    DATABASE_ADMIN_URL: 'postgres://admin@prod.postgres.database.azure.com:5432/nexus',
    WORKER_DATABASE_URL: 'not a url',
    NEXUS_SIGNING_KEY: secret,
    VITE_DEV_ARCGIS_API_KEY: secret,
  };
  for (const [name, value] of Object.entries(cases)) {
    const lines = environmentRefusals({ [name]: value });
    assert.equal(lines.length, 1, `${name} must be refused once, got ${JSON.stringify(lines)}`);
    assert.ok(lines[0].startsWith(`${name}:`), lines[0]);
    assert.ok(!lines[0].includes(secret), `${name}: the message must not hold the value`);
  }
  // All at once: one line each.
  assert.equal(environmentRefusals(cases).length, Object.keys(cases).length);
});

test('a refusal from the environment stops loadDemoConfig with every reason at once', () => {
  const lines = refusalsOf(() =>
    configOf({ APP_ENV: 'prod', DATOMS_TOKEN: 'x', AUTODESK_CLIENT_SECRET: 'y', DEMO_API_PORT: '3000' }),
  );
  assert.deepEqual(lines.map((l) => l.split(':')[0]).sort(), [
    'APP_ENV',
    'AUTODESK_CLIENT_SECRET',
    'DATOMS_TOKEN',
    'DEMO_API_PORT',
  ]);
});

// ---- .env.demo ----

test('.env.demo takes only the demo settings', () => {
  const text = 'DEMO_API_PORT=3720\nDEMO_WEB_PORT=5720\nARCGIS_API_KEY=browser-key\n# a comment\n';
  assert.deepEqual(parseDemoFile(text).refused, []);
  const config = configOf({}, text);
  assert.deepEqual(config.ports, { api: 3720, web: 5720 });
  assert.equal(config.arcgisApiKey, 'browser-key');
  assert.ok(DEMO_FILE_NAMES.every((n) => /^(DEMO_|ARCGIS_API_KEY$)/.test(n)));
});

test('a secret or any other name in .env.demo is refused, by name only', () => {
  for (const name of ['DATOMS_TOKEN', 'AUTODESK_CLIENT_SECRET', 'APP_ENV', 'DATABASE_URL', 'SOMETHING_ELSE']) {
    const lines = refusalsOf(() => configOf({}, `${name}=hidden-value-123\n`));
    assert.ok(lines.some((l) => l.startsWith(`${name} (in .env.demo)`)), name);
    assert.ok(lines.every((l) => !l.includes('hidden-value-123')));
  }
});

test('the terminal wins over .env.demo for the same name', () => {
  assert.equal(configOf({ DEMO_API_PORT: '3730' }, 'DEMO_API_PORT=3720\n').ports.api, 3730);
});

// ---- Ports ----

test('the default ports are free of every reserved port', () => {
  assert.deepEqual(DEFAULT_PORTS, { api: 3710, web: 5710 });
  for (const port of Object.values(DEFAULT_PORTS)) assert.equal(reservedPortReason(port), undefined);
});

test('the reserved ports are refused for the API and the web app', () => {
  for (const port of ['3000', '4010', '5173', '5432', '5671', '5672', '5673', '55439']) {
    for (const name of ['DEMO_API_PORT', 'DEMO_WEB_PORT']) {
      const lines = refusalsOf(() => configOf({ [name]: port }));
      assert.ok(lines.some((l) => l.startsWith(`${name}:`)), `${name}=${port}`);
    }
  }
  for (const port of ['80', '70000', 'abc', '3710.5']) {
    assert.ok(refusalsOf(() => configOf({ DEMO_API_PORT: port })).length > 0, port);
  }
  assert.ok(refusalsOf(() => configOf({ DEMO_API_PORT: '3720', DEMO_WEB_PORT: '3720' })).length > 0);
});

test('the database must be on this machine', () => {
  assert.ok(refusalsOf(() => configOf({ DEMO_PG_HOST: 'db.example.com' })).some((l) => l.startsWith('DEMO_PG_HOST')));
  assert.equal(configOf({ DEMO_PG_HOST: '127.0.0.1' }).pg.host, '127.0.0.1');
  assert.ok(refusalsOf(() => configOf({ DEMO_PG_ADMIN_USER: 'x; drop' })).length > 0);
});

// ---- The children ----

test('every demo address points at the demo database and holds no password', () => {
  const urls = demoUrls(configOf({ DEMO_PG_ADMIN_USER: 'postgres' }));
  assert.equal(urls.admin, 'postgres://postgres@localhost:5432/nexus_demo');
  assert.equal(urls.api, 'postgres://nexus_api_local@localhost:5432/nexus_demo');
  assert.equal(urls.worker, 'postgres://nexus_worker_local@localhost:5432/nexus_demo');
  assert.equal(urls.maintenance, 'postgres://postgres@localhost:5432/postgres');
  for (const url of Object.values(urls)) assert.equal(new URL(url).password, '');
});

test('a child gets only what the scripts chose: no secret of the terminal reaches it', () => {
  const terminal = {
    PATH: '/usr/bin',
    Path: 'C:\\Windows',
    SystemRoot: 'C:\\Windows',
    DATOMS_TOKEN: 'leak',
    AUTODESK_CLIENT_SECRET: 'leak',
    ENTRA_CLIENT_SECRET: 'leak',
    DATABASE_URL: 'postgres://someone@localhost/nexus',
    SOME_OTHER_TOOL_TOKEN: 'leak',
  };
  assert.deepEqual(Object.keys(baseEnv(terminal)).sort(), ['PATH', 'Path', 'SystemRoot']);
  const envs = childEnvs(configOf({}, 'ARCGIS_API_KEY=browser-key\n'), terminal);
  for (const [name, env] of Object.entries(envs)) {
    for (const value of Object.values(env)) assert.notEqual(value, 'leak', name);
    for (const key of Object.keys(env)) {
      assert.ok(!/^(AUTODESK_|ENTRA_|AZURE_)/.test(key), `${name} got ${key}`);
      if (key.startsWith('DATOMS_')) assert.ok(name === 'worker' && key !== 'DATOMS_TOKEN', `${name} got ${key}`);
    }
  }
  assert.equal(envs.worker.DATOMS_LIVE, 'false');
  assert.equal(envs.worker.APP_ENV, 'local');
  assert.equal(envs.api.APP_ENV, 'local');
  assert.equal(envs.api.AUTH_MODE, 'dev');
  assert.equal(envs.api.PORT, '3710');
  assert.equal(envs.api.CORS_ALLOWED_ORIGINS, 'http://localhost:5710');
  assert.equal(envs.api.DATABASE_URL, 'postgres://nexus_api_local@localhost:5432/nexus_demo');
  assert.equal(envs.api.ARCGIS_API_KEY, 'browser-key');
  assert.equal(envs.worker.ARCGIS_API_KEY, undefined);
  assert.equal(envs.web.ARCGIS_API_KEY, undefined);
  assert.equal(envs.web.VITE_API_BASE_URL, 'http://localhost:3710');
  assert.equal(envs.web.VITE_AUTH_MODE, 'dev');
  assert.equal(envs.web.VITE_USE_MOCKS, 'false');
  // Blocks the old map key name of a developer's .env, which Vite would otherwise read itself.
  assert.equal(envs.web.VITE_DEV_ARCGIS_API_KEY, '');
  for (const env of Object.values(envs)) {
    for (const [key, value] of Object.entries(env)) {
      if (/URL$/.test(key) && value.startsWith('postgres')) {
        assert.equal(new URL(value).password, '');
        assert.equal(new URL(value).pathname, '/nexus_demo');
      }
    }
  }
});

test('each process carries the run title stop looks for, and only demo ports', () => {
  const specs = processSpecs(configOf(), 'abcd1234');
  assert.deepEqual(
    specs.map((s) => [s.name, s.title, s.port]),
    [
      ['api', 'nexus-demo-abcd1234-api', 3710],
      ['worker', 'nexus-demo-abcd1234-worker', undefined],
      ['web', 'nexus-demo-abcd1234-web', 5710],
    ],
  );
  for (const spec of specs) assert.equal(spec.args[0], `--title=${spec.title}`);
  // The apps run without --env-file: no .env file is read by the API or the worker.
  for (const spec of specs) assert.ok(!spec.args.some((a) => a.includes('env-file')));
});
