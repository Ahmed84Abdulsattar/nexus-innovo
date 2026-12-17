// node --test infra/scripts/    (no Azure: the CLI is replaced by a small stand-in)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertImage, createRelease, settingProblems } from './release.mjs';

const image = (app, digit) =>
  `crnexusdev.azurecr.io/nexus-${app}@sha256:${String(digit).repeat(64)}`;
const options = {
  apiImage: image('api', 1),
  workerImage: image('worker', 2),
  migrateImage: image('migrate', 3),
  releaseId: '42-1',
};
const ORIGIN = 'https://web.example';

const variables = (environment) => ({
  api: {
    env: [
      { name: 'APP_ENV', value: environment },
      { name: 'CORS_ALLOWED_ORIGINS', value: ORIGIN },
      { name: 'TRUST_PROXY', value: '1' },
      { name: 'DATABASE_URL', secretRef: 'database-url-api' },
    ],
    image: image('api', 0),
    targetPort: 3000,
    fqdn: 'api.example',
    customDomains: null,
  },
  worker: {
    env: [
      { name: 'APP_ENV', value: environment },
      { name: 'WORKER_DATABASE_URL', secretRef: 'database-url-worker' },
      { name: 'DATOMS_LIVE', value: environment === 'prod' ? 'true' : 'false' },
      { name: 'DATOMS_MAX_SHARE_CEILING', value: environment === 'prod' ? '1' : '0.1' },
    ],
    image: image('worker', 0),
    minReplicas: 1,
    maxReplicas: 1,
  },
  job: {
    name: 'migrate',
    env: [
      { name: 'APP_ENV', value: environment },
      { name: 'PGPASSWORD', secretRef: 'postgres-admin-password' },
    ],
    image: image('migrate', 0),
  },
});

/** Answers the az calls of release.mjs and keeps the changing ones, in order. */
function fake({ environment = 'dev', jobs = {}, restarts = 0, me = 401, change } = {}) {
  const state = variables(environment);
  change?.(state);
  const calls = [];
  let clock = 0;
  const az = (args) => {
    const name = args[args.indexOf('--name') + 1];
    const app = name.endsWith('api') ? state.api : state.worker;
    const command = args.filter((a) => !a.startsWith('-')).slice(1, 4);
    const is = (...words) => words.every((w, i) => command[i] === w);
    const flag = (f) => args[args.indexOf(f) + 1];
    if (is('job', 'show')) return JSON.stringify({ containers: [state.job], volumes: null });
    if (is('job', 'execution', 'show')) return jobs[state.last] ?? 'Succeeded\n';
    if (is('job', 'update')) return (calls.push('job image'), '');
    if (is('job', 'start')) {
      state.last = state.starting;
      return `run-${calls.length}\n`;
    }
    if (is('revision', 'list')) return JSON.stringify(['old-worker']);
    if (is('revision', 'deactivate')) return (calls.push('worker off'), '');
    if (is('revision', 'activate')) return (calls.push('old worker on'), '');
    if (is('replica', 'list')) {
      return flag('--query') === 'length(@)' ? '0' : JSON.stringify([{ ready: true, restarts }]);
    }
    if (is('update')) {
      calls.push(name.endsWith('api') ? 'new api' : 'new worker');
      app.image = flag('--image');
      app.latest = app.ready = `${name}--${flag('--revision-suffix')}`;
      return '';
    }
    if (is('show')) return JSON.stringify(app);
    throw new Error(`unexpected az call: ${args.join(' ')}`);
  };
  const release = createRelease(
    {
      az,
      request: async (url) => ({
        status: url.endsWith('/health/live') ? 200 : url.endsWith('/v1/me') ? me : 404,
        allowOrigin: ORIGIN,
      }),
      sleep: async (ms) => void (clock += ms),
      log: (line) => {
        const started = /^migrate job "(\w+)" started/.exec(line);
        if (started) calls.push((state.last = started[1]));
      },
      now: () => clock,
    },
    environment,
  );
  return { release, calls };
}

test('a normal release: worker off, migrate, seed, new worker, new api', async () => {
  for (const environment of ['dev', 'prod']) {
    const { release, calls } = fake({ environment });
    await release.deploy(options);
    const expected = ['worker off', 'job image', 'migrate', 'seed', 'new worker', 'new api'];
    assert.deepEqual(calls, expected);
  }
});

test('a failed migration stops the release and starts the old worker again', async () => {
  const { release, calls } = fake({ jobs: { migrate: 'Failed' } });
  await assert.rejects(release.deploy(options), /migration failed/);
  assert.deepEqual(calls, ['worker off', 'job image', 'migrate', 'old worker on']);
});

test('a migration that never ends, or a failed seed, leaves the worker off', async () => {
  const endless = fake({ jobs: { migrate: 'Running' } });
  await assert.rejects(endless.release.deploy(options), /worker is STOPPED/);
  assert.equal(endless.calls.at(-1), 'migrate');
  const seed = fake({ jobs: { seed: 'Failed' } });
  await assert.rejects(seed.release.deploy(options), /seed failed/);
  assert.equal(seed.calls.at(-1), 'seed');
});

test('a worker that restarts, or an api that answers wrongly, fails the release', async () => {
  const worker = fake({ restarts: 1 });
  await assert.rejects(worker.release.deploy(options), /does not stay up/);
  assert.equal(worker.calls.at(-1), 'new worker');
  await assert.rejects(fake({ me: 503 }).release.deploy(options), /\/v1\/me answered 503/);
});

test('the way back touches neither the database nor the running worker before its update', async () => {
  const { release, calls } = fake();
  await release.deploy({ ...options, skipMigrations: true });
  assert.deepEqual(calls, ['new worker', 'new api']);
});

test('unsafe settings stop the release before anything changes', async () => {
  const set = (list, name, value) => {
    list.splice(0, list.length, ...list.filter((v) => v.name !== name), { name, value });
  };
  const cases = [
    [(s) => set(s.worker.env, 'DATOMS_LIVE', 'true'), /DATOMS_LIVE must be false in dev/],
    [(s) => set(s.worker.env, 'DATOMS_MAX_SHARE_CEILING', '1'), /0\.1 or less in dev/],
    [(s) => set(s.worker.env, 'DATOMS_EVENTS_NONPROD', 'true'), /DATOMS_EVENTS_NONPROD/],
    [(s) => set(s.api.env, 'AUTH_MODE', 'dev'), /AUTH_MODE must not be set/],
    [(s) => set(s.api.env, 'APP_ENV', 'prod'), /APP_ENV must be dev/],
    [(s) => set(s.api.env, 'CORS_ALLOWED_ORIGINS', '*'), /exact https origins/],
    [(s) => set(s.api.env, 'DATABASE_URL', 'postgres://x'), /Key Vault reference/],
    [(s) => (s.worker.maxReplicas = 2), /exactly 1 replica/],
    [(s) => (s.api.targetPort = 80), /placeholder image/],
  ];
  for (const [change, message] of cases) {
    const { release, calls } = fake({ change });
    await assert.rejects(release.deploy(options), message);
    assert.deepEqual(calls, []);
  }
  assert.equal(settingProblems('prod', variables('dev')).length, 5);
});

test('bad input stops the release before anything changes', async () => {
  const cases = [
    { apiImage: 'crnexusdev.azurecr.io/nexus-api:latest' },
    { workerImage: image('api', 2) },
    { confirmDatabase: 'nexus; DROP' },
    { releaseId: 'Not Allowed' },
    { apiOrigin: 'https://other.example' },
  ];
  for (const change of cases) {
    const { release, calls } = fake();
    await assert.rejects(release.deploy({ ...options, ...change }));
    assert.deepEqual(calls, []);
  }
  assert.throws(() => assertImage('api', undefined));
});
