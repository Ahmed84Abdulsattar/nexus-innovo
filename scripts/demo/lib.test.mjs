// pnpm demo:test (node --test). The safety rules of the laptop demo (P2-24): the database name guard, the
// environment refusals, the allow-list of .env.demo, the ports, the environment each child gets, the three-way
// process check (ours, not ours, unknown), the state file's shape and the lock.
// Nothing is started, no port is bound and no database is touched; the state and lock files are made in a
// temporary folder. process.test.mjs starts real processes.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AUTODESK_ACCOUNT_NAMES,
  AUTODESK_OSS_NAMES,
  DATOMS_RUN_JOBS,
  LIVE_SCAN_CLIENT,
  LIVE_SIGN_SQL,
  liveDatomsGate,
  demoKeysCheck,
  readDatabaseMark,
  resetMarkRefusal,
  confirmLiveDatoms,
  databaseMarkRefusal,
  databaseModeRefusal,
  demoSwitches,
  livePollingDatabases,
  acquireLock,
  assertDemoDatabase,
  assertNothingRecordedRuns,
  classifyProcesses,
  commandLineOf,
  baseEnv,
  childEnvs,
  databaseNameRefusal,
  databaseUrl,
  DEFAULT_PORTS,
  DemoRefusal,
  demoUrls,
  DEMO_FILE_NAMES,
  environmentRefusals,
  hasPasswordOrRemoteHost,
  isLockScript,
  loadDemoConfig,
  parseDemoFile,
  processOwnership,
  processSpecs,
  readState,
  reservedPortReason,
  secondsFromEnv,
  stateFileProblems,
  stopProcess,
  stopRecorded,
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
      ARCGIS_API_KEY: 'bkey',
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
  const text = 'DEMO_API_PORT=3720\nDEMO_WEB_PORT=5720\nARCGIS_API_KEY=bkey\n# a comment\n';
  assert.deepEqual(parseDemoFile(text).refused, []);
  const config = configOf({}, text);
  assert.deepEqual(config.ports, { api: 3720, web: 5720 });
  assert.equal(config.arcgisApiKey, 'bkey');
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
  for (const port of ['3000', '3300', '4010', '5173', '5273', '5432', '5671', '5672', '5673', '55439']) {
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
  assert.equal(configOf({ DEMO_PG_HOST: 'LOCALHOST' }).pg.host, 'localhost');
  assert.ok(refusalsOf(() => configOf({ DEMO_PG_HOST: '127.0.0.2' })).some((l) => l.startsWith('DEMO_PG_HOST')));
});

test('a database address in the terminal: the edge cases of hasPasswordOrRemoteHost', () => {
  const remote = 'names a database that is not on this machine';
  const notAddress = 'is not a database address';
  const cases = [
    // Another loopback address is still not one of the names the dev sign-in accepts (docs/08 section 7).
    ['postgres://nexus@127.0.0.2:5432/nexus_demo', remote],
    // A Unix socket folder is on this machine.
    ['postgres:///nexus_demo?host=/tmp', undefined],
    ['postgres:///nexus_demo?user=nexus&host=%2Fvar%2Frun%2Fpostgresql', undefined],
    // A login with an empty host is not a URL Node can read: refused, never guessed.
    ['postgres://nexus@/nexus_demo?host=/tmp', notAddress],
    // ?host= is read too, and every host must be local.
    ['postgres://nexus@localhost/nexus_demo?host=db.example.com', remote],
    ['postgres://nexus@localhost/nexus_demo?host=localhost,db.example.com', remote],
    ['postgres://nexus@[::1]:5432/nexus_demo', undefined],
    ['postgres://nexus@LOCALHOST:5432/nexus_demo', undefined],
    ['postgresql://nexus@127.0.0.1/nexus_demo', undefined],
    ['postgres://nexus@localhost/nexus_demo?password=x', 'holds a password'],
    ['postgres://nexus:x@localhost/nexus_demo', 'holds a password'],
    // A libpq key=value string is not parsed: it may hold anything, so it is refused.
    ['host=localhost dbname=nexus', notAddress],
    ['host=localhost dbname=nexus_demo user=nexus', notAddress],
    ['https://localhost/nexus_demo', notAddress],
    // hostaddr and service name the database in a way the demo cannot check.
    ['postgres://nexus@localhost/nexus_demo?hostaddr=10.0.0.5', 'names a database by hostaddr, which the demo cannot check'],
    ['postgres://nexus@localhost/nexus_demo?HostAddr=127.0.0.1', 'names a database by hostaddr, which the demo cannot check'],
    ['postgres:///nexus_demo?service=prod', 'names a database by service, which the demo cannot check'],
    // A broken %-escape (URIError) is not an address.
    ['postgres://nexus@localhost/nexus_demo?host=%E0%A4%A', notAddress],
    ['postgres://nexus@localhost/nexus_demo?host=%25zz', notAddress],
  ];
  for (const [value, expected] of cases) assert.equal(hasPasswordOrRemoteHost(value), expected, value);
  assert.deepEqual(environmentRefusals({ DATABASE_URL: 'postgres://nexus@LOCALHOST/nexus_demo' }), []);
  assert.equal(environmentRefusals({ DATABASE_URL: 'host=localhost dbname=nexus' }).length, 1);
});

test('the wait times fall back to their default when they are not a finite number above 0', () => {
  for (const value of [undefined, '', '  ', 'abc', 'Infinity', '-Infinity', 'NaN', '0', '-5', '1e999']) {
    assert.equal(secondsFromEnv(value, 180), 180, String(value));
  }
  assert.equal(secondsFromEnv('30', 180), 30);
  assert.equal(secondsFromEnv('2.5', 120), 2.5);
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
  const envs = childEnvs(configOf({}, 'ARCGIS_API_KEY=bkey\n'), terminal);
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
  assert.equal(envs.api.ARCGIS_API_KEY, 'bkey');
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

// ---- The processes: ours, not ours, unknown ----

const entry = { name: 'api', pid: 4242, title: 'nexus-demo-0a1b2c3d-api' };
const alive = () => true;
const dead = () => false;

test('commandLineOf answers null when the query fails, times out or cannot start, and the text otherwise', () => {
  const calls = [];
  const run = (result) => (command, args, options) => (calls.push({ command, args, options }), result);
  for (const platform of ['win32', 'linux']) {
    assert.equal(commandLineOf(4242, { platform, run: run({ status: 1, stdout: '' }) }), null, `${platform} exit 1`);
    assert.equal(commandLineOf(4242, { platform, run: run({ status: null, signal: 'SIGTERM', stdout: '' }) }), null);
    assert.equal(commandLineOf(4242, { platform, run: run({ error: new Error('ETIMEDOUT'), status: null }) }), null);
    assert.equal(commandLineOf(4242, { platform, run: run({ status: 0, stdout: ' node --title=x \n' }) }), 'node --title=x');
    assert.equal(commandLineOf(4242, { platform, run: run({ status: 0, stdout: '' }) }), '');
  }
  assert.ok(calls.every((c) => c.options.timeout === 10_000), 'every query has a 10 s timeout');
  assert.equal(calls.find((c) => c.command === 'powershell.exe').args.at(-1).includes('Get-CimInstance Win32_Process'), true);
  assert.equal(commandLineOf(0, { run: () => assert.fail('no query for pid 0') }), null);
});

test('processOwnership: ours, another program, unknown and gone', () => {
  const read = (line) => () => line;
  assert.equal(processOwnership(entry, { alive, readCommandLine: read('node --title=nexus-demo-0a1b2c3d-api x') }), 'ours');
  assert.equal(processOwnership(entry, { alive, readCommandLine: read('C:\\Windows\\notepad.exe') }), 'other');
  assert.equal(processOwnership(entry, { alive, readCommandLine: read('') }), 'other');
  assert.equal(processOwnership(entry, { alive, readCommandLine: read('nexus-demo-ffffffff-api') }), 'other');
  assert.equal(processOwnership(entry, { alive, readCommandLine: read(null) }), 'unknown');
  assert.equal(processOwnership(entry, { alive: dead, readCommandLine: () => assert.fail('not read') }), 'gone');
  // Alive at first, gone by the time the query failed: gone, not unknown.
  let first = true;
  const aliveOnce = () => (first ? ((first = false), true) : false);
  assert.equal(processOwnership(entry, { alive: aliveOnce, readCommandLine: read(null) }), 'gone');
});

test('start and reset refuse while a recorded process is ours or unknown, and go on when all are gone or another program', () => {
  const state = { runId: '0a1b2c3d', processes: [entry] };
  const deps = (line) => ({ alive, readCommandLine: () => line });
  const ours = refusalsOf(() => assertNothingRecordedRuns(state, deps('x nexus-demo-0a1b2c3d-api')));
  assert.match(ours[0], /already running/);
  const unknown = refusalsOf(() => assertNothingRecordedRuns(state, deps(null)));
  assert.match(unknown[0], /could not verify pid 4242/);
  assert.doesNotThrow(() => assertNothingRecordedRuns(state, deps('notepad.exe')));
  assert.doesNotThrow(() => assertNothingRecordedRuns(state, { alive: dead }));
  assert.doesNotThrow(() => assertNothingRecordedRuns(undefined));
  const sorted = classifyProcesses(
    { processes: [entry, { ...entry, pid: 7 }, { ...entry, pid: 8 }] },
    { alive: (pid) => pid !== 8, readCommandLine: (pid) => (pid === 7 ? null : 'x nexus-demo-0a1b2c3d-api') },
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(sorted).map(([k, v]) => [k, v.map((e) => e.pid)])),
    { ours: [4242], other: [], unknown: [7], gone: [8] },
  );
});

test('stop: stops ours, leaves another program alone, and keeps the state with exit 1 on an unknown pid', async () => {
  const processes = [
    { name: 'api', pid: 11, title: 'nexus-demo-0a1b2c3d-api' },
    { name: 'worker', pid: 12, title: 'nexus-demo-0a1b2c3d-worker' },
    { name: 'web', pid: 13, title: 'nexus-demo-0a1b2c3d-web' },
  ];
  const stopped = [];
  const stop = async (e) => (stopped.push(e.pid), true);
  const of = (map) => (e) => map[e.pid];

  const allOurs = await stopRecorded({ processes }, { ownership: () => 'ours', stop });
  assert.deepEqual(stopped.splice(0), [13, 12, 11], 'last started first');
  assert.deepEqual([allOurs.exitCode, allOurs.keepState], [0, false]);

  const mixed = await stopRecorded({ processes }, { ownership: of({ 11: 'ours', 12: 'other', 13: 'gone' }), stop });
  assert.deepEqual(stopped.splice(0), [11]);
  assert.deepEqual([mixed.exitCode, mixed.keepState], [0, false]);
  assert.ok(mixed.lines.some((l) => l.includes('pid 12 now belongs to another program; left alone')));

  const unknown = await stopRecorded({ processes }, { ownership: of({ 11: 'ours', 12: 'unknown', 13: 'ours' }), stop });
  assert.deepEqual(stopped.splice(0), [13, 11], 'the unknown pid is never stopped');
  assert.deepEqual([unknown.exitCode, unknown.keepState], [1, true]);
  assert.ok(unknown.lines.some((l) => l.includes('could not verify pid 12')));

  const stuck = await stopRecorded({ processes: [processes[0]] }, { ownership: () => 'ours', stop: async () => false });
  assert.deepEqual([stuck.exitCode, stuck.keepState], [1, true]);

  // A child that outlived its stopped parent: named, exit 1; the state goes (the parent is gone).
  const orphan = await stopRecorded(
    { processes: [processes[2]] },
    { ownership: () => 'ours', stop: async () => ({ stopped: true, survivors: [77, 78] }) },
  );
  assert.deepEqual([orphan.exitCode, orphan.keepState], [1, false]);
  assert.match(orphan.lines[0], /child processes 77, 78 still run/);
});

test('Windows stopProcess waits for the listed children too, and reports the ones that survive', async () => {
  const killed = [];
  const run = (command, args) => {
    if (command === 'powershell.exe') return { status: 0, stdout: '21\r\n22\r\n' };
    killed.push(Number(args[1]));
    return { status: 0 };
  };
  let looks = 0;
  // The parent and child 21 go at once; child 22 only after a few looks.
  const slow = (pid) => (pid === 22 ? (looks += 1) < 4 : false);
  assert.deepEqual(await stopProcess({ pid: 20 }, { run, alive: slow, platform: 'win32' }), {
    stopped: true,
    survivors: [],
  });
  assert.deepEqual(killed, [20, 21, 22], 'each by its own pid');
  assert.ok(looks >= 4, 'it waited for child 22');
  // Child 22 never goes: reported, after the wait.
  const stuck = await stopProcess({ pid: 20 }, { run, alive: (pid) => pid === 22, platform: 'win32' });
  assert.deepEqual(stuck, { stopped: true, survivors: [22] });
});

// ---- The state file and the lock ----

const scratch = () => mkdtempSync(join(tmpdir(), 'nexus-demo-test-'));

test('a state file is accepted only in the shape start writes', () => {
  const good = {
    runId: '0a1b2c3d',
    ports: { api: 3710, web: 5710 },
    processes: [
      { name: 'api', pid: 11, title: 'nexus-demo-0a1b2c3d-api' },
      { name: 'web', pid: 13, title: 'nexus-demo-0a1b2c3d-web' },
    ],
  };
  assert.deepEqual(stateFileProblems(good), []);
  assert.deepEqual(stateFileProblems({ ...good, processes: [] }), []);
  const bad = (change) => stateFileProblems({ ...good, ...change });
  const withEntry = (e) => bad({ processes: [{ ...good.processes[0], ...e }] });
  assert.ok(bad({ runId: 'xyz' }).length > 0);
  assert.ok(bad({ processes: undefined }).length > 0);
  assert.ok(bad({ ports: { api: 'x', web: 1 } }).length > 0);
  assert.ok(withEntry({ title: 'nexus-demo-ffffffff-api' }).some((p) => p.includes('runId')));
  assert.ok(withEntry({ title: 'nexus-demo-0a1b2c3d-worker' }).some((p) => p.includes('its name')));
  assert.ok(withEntry({ title: 'nexus-demo-0a1b2c3d-api; rm' }).length > 0);
  assert.ok(withEntry({ title: 'explorer' }).length > 0);
  assert.ok(withEntry({ name: 'db', title: 'nexus-demo-0a1b2c3d-db' }).length > 0);
  for (const pid of [0, -1, 1.5, '11', null, Number.MAX_SAFE_INTEGER + 2]) {
    assert.ok(withEntry({ pid }).some((p) => p.includes('pid')), String(pid));
  }
  assert.ok(stateFileProblems(null).length > 0);
  assert.ok(stateFileProblems([]).length > 0);
});

test('readState refuses a state file it did not write, and leaves the file where it is', () => {
  const dir = scratch();
  try {
    const file = join(dir, 'state.json');
    assert.equal(readState(file), undefined);
    for (const text of ['not json', '{"runId":"0a1b2c3d","processes":[{"name":"api","pid":4,"title":"cmd.exe"}]}']) {
      writeFileSync(file, text);
      const lines = refusalsOf(() => readState(file));
      assert.match(lines[0], /not a state file demo:start wrote/);
      assert.equal(readFileSync(file, 'utf8'), text, 'nothing touched');
    }
    writeFileSync(file, JSON.stringify({ runId: '0a1b2c3d', processes: [{ name: 'api', pid: 4, title: 'nexus-demo-0a1b2c3d-api' }] }));
    assert.equal(readState(file).processes[0].pid, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the lock: taken once, refused while its holder runs, taken over when its holder is gone, removed on release', () => {
  const dir = scratch();
  try {
    const file = join(dir, 'lock');
    const release = acquireLock('start', { file });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    // This process holds it and runs as start.mjs: a second start or reset is refused.
    const asStart = () => 'node scripts/demo/start.mjs';
    assert.match(refusalsOf(() => acquireLock('reset', { file, readCommandLine: asStart }))[0], /another demo:start runs/);
    release();
    assert.equal(existsSync(file), false);

    // A stale lock (its holder is gone) is taken over.
    writeFileSync(file, JSON.stringify({ pid: 999999, script: 'reset' }));
    const again = acquireLock('start', { file, alive: (pid) => pid !== 999999 });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    again();

    // A lock whose pid was reused by another program is stale: taken over.
    writeFileSync(file, JSON.stringify({ pid: 4242, script: 'start' }));
    const reused = acquireLock('start', { file, alive: () => true, readCommandLine: () => 'C:\\Windows\\notepad.exe' });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    reused();

    // A lock whose live pid cannot be verified is refused, and left as it is.
    writeFileSync(file, JSON.stringify({ pid: 4242, script: 'start' }));
    assert.match(
      refusalsOf(() => acquireLock('start', { file, alive: () => true, readCommandLine: () => null }))[0],
      /pid 4242, which is alive but could not be verified/,
    );
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 4242);
    rmSync(file);

    // A lock that names no pid is refused, not taken over.
    writeFileSync(file, 'garbage');
    assert.match(refusalsOf(() => acquireLock('start', { file }))[0], /delete \.demo\/lock/);
    assert.equal(readFileSync(file, 'utf8'), 'garbage');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the lock scripts are recognised by their command line, with either slash, quoted or not', () => {
  for (const line of [
    'node scripts/demo/start.mjs',
    'node scripts/demo/reset.mjs --yes',
    '"C:\\Program Files\\nodejs\\node.exe" C:\\nexus\\scripts\\demo\\start.mjs --skip-build',
    "node '/home/x/nexus/scripts/demo/reset.mjs'",
    'node start.mjs',
  ]) {
    assert.equal(isLockScript(line), true, line);
  }
  for (const line of ['', 'C:\\Windows\\notepad.exe', 'node scripts/demo/stop.mjs', 'node restart.mjs', 'node start.mjsx']) {
    assert.equal(isLockScript(line), false, line);
  }
});

test('a stale lock is taken over by one script only, and a lock taken over in between is put back', () => {
  const dir = scratch();
  try {
    const file = join(dir, 'lock');
    const stale = JSON.stringify({ pid: 999999, script: 'reset', at: 'then' });
    const fresh = JSON.stringify({ pid: 4242, script: 'start', at: 'now' });
    const deps = { file, alive: (pid) => pid !== 999999, readCommandLine: () => 'node scripts/demo/start.mjs' };

    // Another script took the stale lock over between this script's read and its rename: its lock is put back
    // and this script refuses.
    writeFileSync(file, stale);
    const lines = refusalsOf(() => acquireLock('start', { ...deps, beforeTakeover: () => writeFileSync(file, fresh) }));
    assert.match(lines[0], /at the same time/);
    assert.equal(readFileSync(file, 'utf8'), fresh, 'the other script keeps its lock');
    assert.deepEqual(readdirSync(dir), ['lock'], 'nothing is left aside');

    // Two scripts found it stale; the other one renamed it first. This one finds it gone, then the other's lock:
    // refused (its holder runs as start.mjs).
    writeFileSync(file, stale);
    const second = refusalsOf(() =>
      acquireLock('start', {
        ...deps,
        beforeTakeover: () => {
          rmSync(file);
          writeFileSync(file, fresh);
        },
      }),
    );
    assert.match(second[0], /at the same time|another demo:start runs/);
    assert.equal(readFileSync(file, 'utf8'), fresh);

    // The other script renamed it away and has not written its own yet: the rename here finds nothing, and this
    // script takes the lock with 'wx' (the other one's 'wx' then fails, and it sees this script's lock).
    writeFileSync(file, stale);
    const gone = acquireLock('start', { ...deps, beforeTakeover: () => rmSync(file) });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    gone();

    // With no race, the stale lock goes and this script holds a new one.
    writeFileSync(file, stale);
    const release = acquireLock('start', deps);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    assert.deepEqual(readdirSync(dir), ['lock']);
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- The real-content mode and live DATOMS (P2-25-PREP, Q830 to Q835) ----

const KEY = 'S3cr3t-autodesk-value-never-printed';
const PEM = '-----BEGIN PRIVATE KEY-----\nS3cr3tPemLine\n-----END PRIVATE KEY-----';
const accountFile = () =>
  [
    'AUTODESK_CLIENT_ID=client-id-value',
    `AUTODESK_CLIENT_SECRET=${KEY}`,
    'AUTODESK_SERVICE_ACCOUNT_ID=account-id-value',
    'AUTODESK_SERVICE_ACCOUNT_KEY_ID=key-id-value',
    `AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY="${PEM.replaceAll('\n', '\n')}"`,
  ].join('\n');
const realOf = (file, env = {}, more = {}) => loadDemoConfig({ env, demoFileText: file, real: true, ...more });

test('the switches are read from the command line', () => {
  assert.deepEqual(demoSwitches(['--skip-build']), { real: false, liveDatoms: false });
  assert.deepEqual(demoSwitches(['--real', '--live-datoms']), { real: true, liveDatoms: true });
});

test('--real: the Autodesk account comes from .env.demo only, into its own database', () => {
  const config = realOf(accountFile());
  assert.equal(config.mode, 'real');
  assert.equal(config.database, 'nexus_demo_real');
  assert.deepEqual(Object.keys(config.secrets.autodesk).sort(), [...AUTODESK_ACCOUNT_NAMES].sort());
  assert.equal(config.secrets.autodesk.AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY, PEM, 'a multi-line key in double quotes');
  // The secrets are not enumerable: printing the config shows none.
  for (const text of [JSON.stringify(config), inspect(config, { depth: 5 })]) {
    assert.ok(!text.includes(KEY) && !text.includes('S3cr3tPemLine'), 'no secret in the printed config');
  }
  // The same names in the terminal are refused, with --real too, and never with their value.
  const lines = refusalsOf(() => realOf(accountFile(), { AUTODESK_CLIENT_SECRET: KEY }));
  assert.ok(lines.some((l) => l.startsWith('AUTODESK_CLIENT_SECRET:')));
  assert.ok(lines.every((l) => !l.includes(KEY)));
});

test('without --real the Autodesk names are refused in .env.demo too; --real without keys refuses cleanly', () => {
  const plain = refusalsOf(() => configOf({}, accountFile()));
  assert.equal(plain.length, AUTODESK_ACCOUNT_NAMES.length);
  assert.ok(plain.every((l) => /read only by pnpm demo:start --real/.test(l) && !l.includes(KEY)));
  const none = refusalsOf(() => realOf(''));
  assert.equal(none.length, 1);
  assert.match(none[0], /--real needs the Autodesk service account in \.env\.demo; not set there: AUTODESK_CLIENT_ID/);
  // demo:reset --real and demo:check --real may run with no keys; half an account is refused whatever the command.
  assert.equal(realOf('', {}, { requireKeys: false }).secrets.autodesk, undefined);
  const half = refusalsOf(() => realOf(`AUTODESK_CLIENT_ID=x\nAUTODESK_CLIENT_SECRET=${KEY}`, {}, { requireKeys: false }));
  assert.match(half[0], /not complete; not set there: AUTODESK_SERVICE_ACCOUNT_ID/);
  assert.ok(refusalsOf(() => realOf(`${accountFile()}\nAUTODESK_SHAPE_READER_ENABLED=yes`)).length === 1);
  assert.equal(realOf(`${accountFile()}\nAUTODESK_SHAPE_READER_ENABLED=true`).shapeReaderEnabled, true);
});

test('synthetic and real content never share a database: by name, and by the database mark', () => {
  assert.match(databaseModeRefusal('nexus_demo', true), /not a real-content database/);
  assert.match(databaseModeRefusal('nexus_demo_ci', true), /not a real-content database/);
  assert.equal(databaseModeRefusal('nexus_demo_real', true), undefined);
  assert.equal(databaseModeRefusal('nexus_demo_real_2', true), undefined);
  assert.match(databaseModeRefusal('nexus_demo_real', false), /real-content database/);
  assert.equal(databaseModeRefusal('nexus_demo', false), undefined);
  assert.ok(refusalsOf(() => configOf({ DEMO_DB_NAME: 'nexus_demo_real' })).some((l) => l.startsWith('DEMO_DB_NAME')));
  assert.ok(refusalsOf(() => realOf(accountFile(), { DEMO_DB_NAME: 'nexus_demo' })).some((l) => l.startsWith('DEMO_DB_NAME')));
  // The guard still comes first: never nexus or nexus_preview.
  assert.match(refusalsOf(() => realOf(accountFile(), { DEMO_DB_NAME: 'nexus' }))[0], /development database/);

  const real = { mode: 'real', database: 'nexus_demo_real' };
  const synthetic = { mode: 'synthetic', database: 'nexus_demo' };
  assert.equal(databaseMarkRefusal(real, 'nexus-demo:real'), undefined);
  assert.match(databaseMarkRefusal(real, 'nexus-demo:synthetic'), /made for synthetic content, not real content/);
  assert.match(databaseMarkRefusal(real, null), /unknown content/);
  assert.equal(databaseMarkRefusal(synthetic, null), undefined, 'a database made before the marks is synthetic');
  assert.match(databaseMarkRefusal(synthetic, 'nexus-demo:real'), /made for real content/);
});

test('--real: the worker and the API get the account; the web app and the steps get none of it', () => {
  const envs = childEnvs(realOf(`${accountFile()}\nAUTODESK_VIEWER_TOKEN_CHOICE=service_account_viewables`), {});
  for (const name of AUTODESK_ACCOUNT_NAMES) {
    assert.ok(envs.worker[name] && envs.api[name], name);
    for (const step of ['web', 'db', 'seed', 'build']) assert.equal(envs[step][name], undefined, `${step} ${name}`);
  }
  assert.equal(envs.worker.AUTODESK_SHAPE_READER_ENABLED, 'false');
  assert.equal(envs.api.AUTODESK_VIEWER_TOKEN_CHOICE, 'service_account_viewables');
  assert.equal(envs.worker.DATOMS_LIVE, 'false', 'DATOMS stays on the fixtures without --live-datoms');
  assert.match(envs.worker.WORKER_DATABASE_URL, /\/nexus_demo_real$/);
  // The synthetic mode gives none of them.
  const plain = childEnvs(configOf(), {});
  for (const name of AUTODESK_ACCOUNT_NAMES) assert.equal(plain.worker[name] ?? plain.api[name], undefined);
});

const liveFile = (more = '') =>
  `DATOMS_LIVE=true\nDATOMS_TOKEN=${KEY}\nDATOMS_ORG_ID=20283\nDEMO_DATOMS_KEY_KIND=contract\n${more}`;

test('--live-datoms: the switch, the key and the organisation from .env.demo only, and which key it is', () => {
  const config = loadDemoConfig({ env: {}, demoFileText: liveFile(), real: true, requireKeys: false, liveDatoms: true });
  assert.equal(config.liveDatoms, true);
  assert.equal(config.datomsKeyKind, 'contract');
  const envs = childEnvs(config, {});
  assert.equal(envs.worker.DATOMS_LIVE, 'true');
  assert.equal(envs.worker.DATOMS_TOKEN, KEY);
  assert.equal(envs.worker.DATOMS_ORG_ID, '20283');
  assert.equal(envs.worker.DATOMS_MAX_SHARE_CEILING, '0.1', 'live or not, a tenth of the shared quota at most');
  assert.equal(envs.api.DATOMS_TOKEN, undefined);
  assert.ok(!JSON.stringify(config).includes(KEY));

  // Without the switch, the same file is refused; in the terminal, the names are refused even with it.
  assert.equal(refusalsOf(() => configOf({}, liveFile())).length, 4);
  const terminal = refusalsOf(() =>
    loadDemoConfig({ env: { DATOMS_LIVE: 'true' }, demoFileText: liveFile(), real: true, requireKeys: false, liveDatoms: true }),
  );
  assert.ok(terminal.some((l) => l.startsWith('DATOMS_LIVE:')));
  // Each part is needed.
  const missing = refusalsOf(() =>
    loadDemoConfig({ env: {}, demoFileText: 'DATOMS_LIVE=false', real: true, requireKeys: false, liveDatoms: true }),
  );
  assert.ok(missing.some((l) => /DATOMS_LIVE=true/.test(l)));
  assert.ok(missing.some((l) => /DATOMS_TOKEN/.test(l)));
  assert.ok(missing.some((l) => /DATOMS_ORG_ID/.test(l)));
  assert.ok(missing.some((l) => /DEMO_DATOMS_KEY_KIND/.test(l)));
  assert.ok(missing.every((l) => !l.includes(KEY)));
});

test('--live-datoms refuses while another local database polls live, or cannot be checked', async () => {
  const config = { database: 'nexus_demo_real' };
  const listDatabases = async () => ['nexus', 'nexus_preview', 'other', 'postgres'];
  const asked = [];
  const query = async (name, sqlText) => {
    asked.push(name);
    if (name === 'other') throw Object.assign(new Error('permission denied for database other'), { code: '42501' });
    if (name === 'postgres') throw new Error('timeout expired');
    return name === 'nexus_preview' && sqlText === LIVE_SIGN_SQL ? 1 : 0;
  };
  const others = await livePollingDatabases(config, { listDatabases, query });
  assert.deepEqual(others, [
    { name: 'nexus_preview', why: 'polled DATOMS live in the last 15 minutes' },
    { name: 'other', why: 'could not be checked (error 42501)' },
    { name: 'postgres', why: 'could not be checked (error unknown)' },
  ]);
  await assert.rejects(confirmLiveDatoms({ ...config, datomsKeyKind: 'test' }, { others, ask: async () => '' }), (e) => {
    assert.ok(e instanceof DemoRefusal);
    assert.match(e.lines[0], /nexus_preview polled DATOMS live.*one polling environment per DATOMS key/);
    return true;
  });
});

test('--live-datoms needs a typed confirmation every time, and says which key kind it uses', async () => {
  const config = { database: 'nexus_demo_real', datomsKeyKind: 'test' };
  const logged = [];
  const log = (line) => logged.push(line);
  await assert.rejects(confirmLiveDatoms(config, { others: [], isTTY: false, log }), /a terminal to confirm in/);
  await assert.rejects(confirmLiveDatoms(config, { others: [], ask: async () => 'yes', log }), /not confirmed/);
  let question;
  await confirmLiveDatoms(config, { others: [], ask: async (q) => ((question = q), 'live nexus_demo_real'), log });
  assert.equal(question, 'live nexus_demo_real');
  assert.ok(logged.some((l) => l.includes('the provisional test key (DEMO_DATOMS_KEY_KIND=test)')));
  assert.ok(logged.some((l) => l.includes('Q359')));
});

test('a state file may say its mode, synthetic or real', () => {
  const base = { runId: '0a1b2c3d', processes: [] };
  assert.deepEqual(stateFileProblems({ ...base, mode: 'real' }), []);
  assert.deepEqual(stateFileProblems({ ...base, mode: 'synthetic' }), []);
  assert.ok(stateFileProblems({ ...base, mode: 'live' }).length > 0);
});

test('a lock file held open by another program (EPERM, EBUSY, EACCES) is a clear refusal, not a crash', () => {
  const dir = scratch();
  try {
    const file = join(dir, 'lock');
    const failWith = (code) => () => {
      throw Object.assign(new Error(`${code}: operation not permitted`), { code });
    };
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      // On the open of a new lock.
      assert.deepEqual(refusalsOf(() => acquireLock('start', { file, open: failWith(code) })), [
        `.demo/lock is in use by another program (${code}); try again in a moment, or check that .demo is writable by you`,
      ]);
      // On the rename of a stale one.
      writeFileSync(file, JSON.stringify({ pid: 999999, script: 'reset', at: 'then' }));
      const lines = refusalsOf(() => acquireLock('start', { file, alive: () => false, rename: failWith(code) }));
      assert.deepEqual(lines, [`.demo/lock is in use by another program (${code}); try again in a moment, or check that .demo is writable by you`]);
      rmSync(file, { force: true });
    }
    // Any other error is not hidden.
    assert.throws(() => acquireLock('start', { file, open: failWith('ENOSPC') }), /ENOSPC/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- P2-25-PREP review fixes: M1, M2, L1, L2 and the reset mark ----

test('M2: --live-datoms without --real is refused before anything else', () => {
  const lines = refusalsOf(() => loadDemoConfig({ env: {}, demoFileText: liveFile(), liveDatoms: true }));
  assert.deepEqual(lines, [
    '--live-datoms needs --real: live DATOMS goes into the real-content database only (Q833); use pnpm demo:start --real --live-datoms',
  ]);
  assert.ok(lines.every((l) => !l.includes(KEY)));
});

test('M1: only a DATOMS run that says mode live counts, not the api_call rows of a worker on fixtures', () => {
  assert.deepEqual(DATOMS_RUN_JOBS, ['live_poll', 'catalogue_sync', 'asset_state', 'events_sync']);
  for (const job of DATOMS_RUN_JOBS) assert.ok(LIVE_SIGN_SQL.includes(`'${job}'`), job);
  assert.match(LIVE_SIGN_SQL, /details->>'mode' = 'live'/);
  assert.match(LIVE_SIGN_SQL, /started_at > now\(\) - make_interval\(mins => 15\)/);
  assert.doesNotMatch(LIVE_SIGN_SQL, /api_call/);
});

test('L1: the live-scan sessions are read-only and short', () => {
  assert.equal(LIVE_SCAN_CLIENT.connectionTimeoutMillis, 5000);
  assert.equal(
    LIVE_SCAN_CLIENT.options,
    '-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=2000',
  );
});

test('--live-datoms order: the scan first; a database that polls live refuses before the confirmation is asked', async () => {
  const config = { database: 'nexus_demo_real', datomsKeyKind: 'contract' };
  const order = [];
  const log = () => {};
  await assert.rejects(
    liveDatomsGate(config, {
      scan: async () => (order.push('scan'), [{ name: 'nexus', why: 'polled DATOMS live in the last 15 minutes' }]),
      ask: async () => (order.push('ask'), 'live nexus_demo_real'),
      log,
    }),
    /database nexus polled DATOMS live/,
  );
  assert.deepEqual(order, ['scan'], 'nothing is asked when the scan refuses');
  order.length = 0;
  await liveDatomsGate(config, {
    scan: async () => (order.push('scan'), []),
    ask: async () => (order.push('ask'), 'live nexus_demo_real'),
    log,
  });
  assert.deepEqual(order, ['scan', 'ask']);
  // A database that could not be checked refuses too, before the question.
  order.length = 0;
  await assert.rejects(
    liveDatomsGate(config, {
      scan: async () => (order.push('scan'), [{ name: 'other', why: 'could not be checked (error 57014)' }]),
      ask: async () => (order.push('ask'), 'live nexus_demo_real'),
      log,
    }),
    /database other could not be checked \(error 57014\)/,
  );
  assert.deepEqual(order, ['scan']);
});

test('L2: the real-content names pass the name guard, up to a 32-character suffix', () => {
  for (const name of ['nexus_demo_real', 'nexus_demo_real_2', `nexus_demo_real_${'a'.repeat(32)}`]) {
    assert.equal(databaseNameRefusal(name), undefined, name);
    assert.equal(realOf(accountFile(), { DEMO_DB_NAME: name }).database, name);
    // Without --real the name passes the guard but not the mode: one refusal, the mode's.
    const lines = refusalsOf(() => configOf({ DEMO_DB_NAME: name }));
    assert.deepEqual(lines, [`DEMO_DB_NAME: "${name}" is the real-content database; without --real the demo uses nexus_demo`]);
  }
  assert.match(databaseNameRefusal(`nexus_demo_real_${'a'.repeat(33)}`), /not a demo database name/);
  assert.match(databaseNameRefusal('nexus_demo_real_X'), /not a demo database name/);
});

test('demo:reset drops a database with no mark or its own mark, never one marked for the other mode', () => {
  const real = { mode: 'real', database: 'nexus_demo_real' };
  const synthetic = { mode: 'synthetic', database: 'nexus_demo' };
  assert.equal(resetMarkRefusal(real, undefined), undefined, 'no database yet');
  assert.equal(resetMarkRefusal(real, null), undefined, 'a crash between CREATE and COMMENT: the reset fixes it');
  assert.equal(resetMarkRefusal(real, 'nexus-demo:real'), undefined);
  assert.equal(
    resetMarkRefusal(real, 'nexus-demo:synthetic'),
    'DEMO_DB_NAME: the database nexus_demo_real is marked nexus-demo:synthetic, not nexus-demo:real; demo:reset --real does not drop it',
  );
  assert.match(resetMarkRefusal(synthetic, 'nexus-demo:real'), /demo:reset does not drop it/);
  assert.match(resetMarkRefusal(real, 'something else'), /is marked something else/);
  assert.equal(typeof readDatabaseMark, 'function');
});

test('demo:check --real and demo:reset --real tolerate the live DATOMS lines without reading them', () => {
  const file = `${accountFile()}\n${liveFile()}`;
  const config = loadDemoConfig({ env: {}, demoFileText: file, real: true, requireKeys: false });
  assert.equal(config.secrets.datoms, undefined, 'no DATOMS secret is loaded');
  assert.equal(config.liveDatoms, false);
  assert.equal(childEnvs(config, {}).worker.DATOMS_LIVE, 'false');
  assert.equal(childEnvs(config, {}).worker.DATOMS_TOKEN, undefined);
  assert.ok(!inspect(config, { depth: 5 }).includes(KEY));
  // Without keys too (the lines of the live switch alone).
  assert.equal(loadDemoConfig({ env: {}, demoFileText: liveFile(), real: true, requireKeys: false }).secrets.datoms, undefined);
  // demo:start --real (keys required) still refuses them without --live-datoms, and the synthetic mode always does.
  assert.equal(refusalsOf(() => realOf(file)).length, 4);
  assert.equal(refusalsOf(() => loadDemoConfig({ env: {}, demoFileText: liveFile(), requireKeys: false })).length, 4);
  // The terminal is never tolerated.
  assert.ok(
    refusalsOf(() => loadDemoConfig({ env: { DATOMS_TOKEN: KEY }, demoFileText: '', real: true, requireKeys: false })).some(
      (l) => l.startsWith('DATOMS_TOKEN:') && !l.includes(KEY),
    ),
  );
  // parseDemoFile: a tolerated name is neither a value nor a refusal; another unknown name still is.
  const parsed = parseDemoFile('DATOMS_TOKEN=x\nOTHER=y', { tolerate: ['DATOMS_TOKEN'] });
  assert.deepEqual(Object.keys(parsed.values), ['OTHER']);
  assert.equal(parsed.refused.length, 1);
});

test('demo:start --real runs pnpm keys:check autodesk on the keys of .env.demo first, and stops on a FAIL (Q836)', async () => {
  const file = `${accountFile()}\nAUTODESK_VIEWER_TOKEN_CHOICE=service_account_viewables\nAUTODESK_OSS_BUCKETS=nexus-models\nAUTODESK_OSS_REGION=EMEA\n${liveFile()}`;
  const config = loadDemoConfig({ env: {}, demoFileText: file, real: true, liveDatoms: true });
  const logged = [];
  let seen;
  const run = async (deps) => {
    seen = deps;
    deps.write('  PASS  autodesk.config');
    return 0;
  };
  await demoKeysCheck(config, { run, log: (l) => logged.push(l) });
  assert.deepEqual(Object.keys(seen.env).sort(), [
    ...[...AUTODESK_ACCOUNT_NAMES, 'AUTODESK_OSS_BUCKETS', 'AUTODESK_OSS_REGION', 'AUTODESK_VIEWER_TOKEN_CHOICE'].sort(),
  ]);
  assert.equal(seen.env.DATOMS_TOKEN, undefined, 'never the DATOMS key');
  assert.equal(await seen.confirm(), false, 'no live DATOMS call is confirmed');
  assert.ok(logged.some((l) => l.includes('PASS  autodesk.config')));
  assert.ok(logged.every((l) => !l.includes(KEY)));

  await assert.rejects(demoKeysCheck(config, { run: async () => 1, log: () => {} }), (e) => {
    assert.match(e.lines[0], /did not pass pnpm keys:check autodesk/);
    return true;
  });
  await assert.rejects(
    demoKeysCheck(config, {
      run: async () => {
        throw Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' });
      },
      log: () => {},
    }),
    /could not run \(ERR_MODULE_NOT_FOUND\); start without --skip-build/,
  );
  // A code that is not a plain code (it could carry text from outside) is not printed.
  await assert.rejects(
    demoKeysCheck(config, {
      run: async () => {
        throw Object.assign(new Error('x'), { code: `${KEY} with spaces` });
      },
      log: () => {},
    }),
    (e) => {
      assert.match(e.lines[0], /could not run \(error\)/);
      assert.ok(!e.lines[0].includes(KEY));
      return true;
    },
  );
  // The key check the start imports is where it says.
  for (const path of ['../keys/lib.mjs', '../keys/autodesk.mjs']) assert.ok(existsSync(new URL(path, import.meta.url)), path);
});

test('demo:start: the key check, then the live-DATOMS gate, after the build and before the database (review L2)', () => {
  const start = readFileSync(new URL('./start.mjs', import.meta.url), 'utf8');
  const at = (text) => {
    const i = start.indexOf(text);
    assert.ok(i >= 0, text);
    return i;
  };
  const order = [
    'buildPackages(envs)',
    'await demoKeysCheck(config)',
    'await liveDatomsGate(config)',
    'await ensureDatabase(config)',
  ].map(at);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('--real: the OSS bucket and region names go to the worker when set, never to the API or the web app (P2-OSS)', () => {
  assert.deepEqual(AUTODESK_OSS_NAMES, ['AUTODESK_OSS_BUCKETS', 'AUTODESK_OSS_REGION']);
  const envs = childEnvs(realOf(`${accountFile()}\nAUTODESK_OSS_BUCKETS=nexus-models\nAUTODESK_OSS_REGION=EMEA`), {});
  assert.equal(envs.worker.AUTODESK_OSS_BUCKETS, 'nexus-models');
  assert.equal(envs.worker.AUTODESK_OSS_REGION, 'EMEA');
  for (const step of ['api', 'web', 'db', 'seed', 'build']) {
    for (const name of AUTODESK_OSS_NAMES) assert.equal(envs[step][name], undefined, `${step} ${name}`);
  }
  // Not set: not passed (the worker's own default, US).
  const none = childEnvs(realOf(accountFile()), {});
  for (const name of AUTODESK_OSS_NAMES) assert.equal(none.worker[name], undefined, name);
  // A region that is not a plain name is refused; without --real both names are refused like every Autodesk name.
  assert.match(refusalsOf(() => realOf(`${accountFile()}\nAUTODESK_OSS_REGION=us east`))[0], /AUTODESK_OSS_REGION/);
  assert.equal(refusalsOf(() => configOf({}, 'AUTODESK_OSS_BUCKETS=x\nAUTODESK_OSS_REGION=US')).length, 2);
});
