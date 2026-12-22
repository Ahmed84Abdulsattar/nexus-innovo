// node --test infra/scripts/    (no Azure: the CLI is replaced by a small stand-in)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertImage, createRelease, KNOWN_SETTINGS, settingProblems } from './release.mjs';

const image = (app, digit) =>
  `crnexusdev.azurecr.io/nexus-${app}@sha256:${String(digit).repeat(64)}`;
const options = {
  apiImage: image('api', 1),
  workerImage: image('worker', 2),
  migrateImage: image('migrate', 3),
  releaseId: '42-1',
  registry: 'crnexusdev',
  apiOrigin: 'https://api.example',
};
const ORIGIN = 'https://web.example';
const VAULT = 'https://kv-nexus-dev.vault.azure.net';

const variables = (environment) => ({
  api: {
    env: [
      { name: 'APP_ENV', value: environment },
      { name: 'CORS_ALLOWED_ORIGINS', value: ORIGIN },
      { name: 'TRUST_PROXY', value: '1' },
      { name: 'NODE_ENV', value: 'production' },
      { name: 'ENTRA_TENANT_ID', value: 'tenant' },
      { name: 'ENTRA_API_CLIENT_ID', value: 'api' },
      { name: 'ENTRA_API_AUDIENCE', value: 'api://nexus-api' },
      { name: 'ENTRA_WEB_CLIENT_ID', value: 'web' },
      { name: 'DATABASE_URL', secretRef: 'database-url-api' },
    ],
    image: image('api', 0),
    containers: 1,
    initContainers: 0,
    volumes: 0,
    dapr: null,
    corsPolicy: null,
    secrets: [{ name: 'database-url-api', keyVaultUrl: `${VAULT}/secrets/database-url-api` }],
    targetPort: 3000,
    fqdn: 'api.example',
    customDomains: null,
  },
  worker: {
    env: [
      { name: 'APP_ENV', value: environment },
      { name: 'NODE_ENV', value: 'production' },
      { name: 'WORKER_DATABASE_URL', secretRef: 'database-url-worker' },
      ...(environment === 'prod' ? [{ name: 'DATOMS_TOKEN', secretRef: 'datoms-token' }] : []),
      { name: 'DATOMS_LIVE', value: environment === 'prod' ? 'true' : 'false' },
      { name: 'DATOMS_MAX_SHARE_CEILING', value: environment === 'prod' ? '1' : '0.1' },
    ],
    image: image('worker', 0),
    containers: 1,
    initContainers: 0,
    volumes: 0,
    dapr: null,
    corsPolicy: null,
    secrets: [
      { name: 'database-url-worker', keyVaultUrl: `${VAULT}/secrets/database-url-worker` },
      ...(environment === 'prod' ? [{ name: 'datoms-token', keyVaultUrl: `${VAULT}/secrets/datoms-token` }] : []),
    ],
    minReplicas: 1,
    maxReplicas: 1,
  },
  job: {
    name: 'migrate',
    env: [
      { name: 'APP_ENV', value: environment },
      { name: 'NODE_ENV', value: 'production' },
      {
        name: 'DATABASE_ADMIN_URL',
        value: 'postgresql://nexusadmin@db.example:5432/nexus?sslmode=verify-full',
      },
      { name: 'PGPASSWORD', secretRef: 'postgres-admin-password' },
    ],
    image: image('migrate', 0),
    // readState counts these two from the job template; a direct call of settingProblems needs them here.
    containers: 1,
    initContainers: 0,
    volumes: 0,
    secrets: [{ name: 'postgres-admin-password', keyVaultUrl: `${VAULT}/secrets/postgres-admin-password` }],
  },
  // What Azure answers for the Static Web App of this environment.
  web: { host: 'web.example', customDomains: [] },
});

/** Answers the az calls of release.mjs and keeps the changing ones, in order. */
function fake({ environment = 'dev', jobs = {}, restarts = 0, me = 401, change, broken = [] } = {}) {
  const state = variables(environment);
  change?.(state);
  const calls = [];
  const lines = [];
  let active = ['old-worker'];
  let clock = 0;
  const az = (args) => {
    const name = args[args.indexOf('--name') + 1];
    const app = name.endsWith('api') ? state.api : state.worker;
    const command = args.filter((a) => !a.startsWith('-')).slice(1, 4);
    const is = (...words) => words.every((w, i) => command[i] === w);
    const flag = (f) => args[args.indexOf(f) + 1];
    const fails = broken.find((words) => is(...words.split(' ')));
    if (fails) throw new Error(`Command failed: az ${args.join(' ')}`);
    if (args[0] === 'staticwebapp') return JSON.stringify(state.web);
    if (is('job', 'show')) {
      if (flag('--query').startsWith('properties.configuration.secrets')) {
        return JSON.stringify(state.job.secrets);
      }
      const containers = [state.job, ...(state.jobSidecars ?? [])];
      const volumes = state.jobVolumes ?? null;
      return JSON.stringify({ containers, initContainers: state.jobInit ?? null, volumes });
    }
    if (is('job', 'execution', 'show')) return jobs[state.last] ?? 'Succeeded\n';
    if (is('job', 'update')) return (calls.push('job image'), '');
    if (is('job', 'start')) {
      state.last = state.starting;
      return `run-${calls.length}\n`;
    }
    if (is('revision', 'list')) return JSON.stringify(active);
    if (is('revision', 'deactivate')) return ((active = []), calls.push('worker off'), '');
    if (is('revision', 'activate')) return ((active = ['old-worker']), calls.push('old worker on'), '');
    if (is('replica', 'list')) {
      if (flag('--query') !== 'length(@)') return JSON.stringify([{ ready: true, restarts }]);
      return active.includes(flag('--revision')) ? '1' : '0';
    }
    if (is('update')) {
      calls.push(name.endsWith('api') ? 'new api' : 'new worker');
      if (app === state.worker) active = ['new-worker'];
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
        lines.push(line);
        const started = /^migrate job "(\w+)" started/.exec(line);
        if (started) calls.push((state.last = started[1]));
      },
      now: () => clock,
    },
    environment,
  );
  return { release, calls, lines };
}

test('a normal release: worker off, migrate, seed, new worker, new api', async () => {
  for (const environment of ['dev', 'prod']) {
    const { release, calls } = fake({ environment });
    await release.deploy(options);
    const expected = ['worker off', 'job image', 'migrate', 'seed', 'new worker', 'new api'];
    assert.deepEqual(calls, expected);
  }
});

const STOPPED = /WORKER: STOPPED/;

test('M4: whatever the migrate job ends as, only "Succeeded" goes on, and the old worker stays off', async () => {
  // "Failed" does not mean "unchanged": the new tables are committed before the marker and the grants.
  for (const status of ['Failed', 'Stopped', 'Degraded', 'Running']) {
    const { release, calls } = fake({ jobs: { migrate: status } });
    await assert.rejects(release.deploy(options), (error) => {
      assert.match(error.message, /MAY ALREADY BE CHANGED.*old worker stays stopped/);
      assert.match(error.message, STOPPED);
      assert.match(error.message, /What to do: release\.md section 5/);
      return true;
    });
    assert.deepEqual(calls, ['worker off', 'job image', 'migrate']);
  }
  // The call that starts the job fails: it may have started, so the worker stays off as well.
  const start = fake({ broken: ['job start'] });
  await assert.rejects(start.release.deploy(options), STOPPED);
  assert.deepEqual(start.calls, ['worker off', 'job image']);
});

test('M4: a failed seed leaves the worker off', async () => {
  const { release, calls } = fake({ jobs: { seed: 'Failed' } });
  await assert.rejects(release.deploy(options), (error) => {
    assert.match(error.message, /seed ended as: Failed/);
    assert.match(error.message, STOPPED);
    return true;
  });
  assert.equal(calls.at(-1), 'seed');
});

test('M4: before the migrate job starts, the old worker is switched on again, and its state is told', async () => {
  const image = fake({ broken: ['job update'] });
  await assert.rejects(image.release.deploy(options), /No migration was started[^]*old-worker \(1 running\)/);
  assert.deepEqual(image.calls, ['worker off', 'old worker on']);

  const stop = fake({ broken: ['revision deactivate'] });
  await assert.rejects(stop.release.deploy(options), /did not stop[^]*old-worker \(1 running\)/);
  assert.deepEqual(stop.calls, ['old worker on']);

  // Not even switching on works: no crash, and the truth about the worker.
  const both = fake({ broken: ['job update', 'revision activate'] });
  await assert.rejects(both.release.deploy(options), STOPPED);
  assert.ok(both.lines.some((line) => line.includes('could NOT be switched on again')));

  const blind = fake({ broken: ['revision list'] });
  await assert.rejects(blind.release.deploy(options), /WORKER: UNKNOWN/);
  // An error never repeats the command line.
  await assert.rejects(image.release.deploy(options), (e) => !e.message.includes('Command failed'));
});

test('a worker that restarts, or an api that answers wrongly, fails the release', async () => {
  const worker = fake({ restarts: 1 });
  await assert.rejects(worker.release.deploy(options), /does not stay up[^]*WORKER: switched on/);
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
    [(s) => set(s.worker.env, 'DATOMS_BASE_URL', 'https://x.example'), /DATOMS_BASE_URL must not/],
    [(s) => s.worker.env.push({ name: 'DATOMS_TOKEN', secretRef: 'x' }), /dev must have no DATOMS/],
    [(s) => set(s.worker.env, 'NODE_TLS_REJECT_UNAUTHORIZED', '0'), /NODE_TLS_REJECT/],
    [(s) => set(s.api.env, 'NODE_OPTIONS', '--import x'), /NODE_OPTIONS must not be set/],
    [(s) => set(s.api.env, 'ENTRA_JWKS_URL', 'https://x.example'), /ENTRA_JWKS_URL must not/],
    [(s) => set(s.api.env, 'ENTRA_TENANT_ID', ''), /ENTRA_TENANT_ID is empty/],
    [(s) => set(s.api.env, 'NODE_ENV', 'development'), /NODE_ENV must be production/],
    [(s) => set(s.api.env, 'ARCGIS_API_KEY', 'plain-key'), /ARCGIS_API_KEY must be a Key Vault/],
    [(s) => s.api.env.push({ name: 'APP_ENV', value: 'dev' }), /there twice/],
    [(s) => (s.api.command = ['sh']), /command of its image/],
    [(s) => (s.job.args = ['down']), /command of its image/],
    [(s) => set(s.job.env, 'PGPASSWORD', 'plain-key'), /PGPASSWORD must be a Key Vault/],
    [
      (s) => set(s.job.env, 'DATABASE_ADMIN_URL', 'postgresql://a:plain-key@db/nexus'),
      /DATABASE_ADMIN_URL must use/,
    ],
    [(s) => set(s.api.env, 'AUTH_MODE', 'dev'), /AUTH_MODE must not be set/],
    [(s) => set(s.api.env, 'APP_ENV', 'prod'), /APP_ENV must be dev/],
    [(s) => set(s.api.env, 'CORS_ALLOWED_ORIGINS', '*'), /exact https origins/],
    [(s) => set(s.api.env, 'DATABASE_URL', 'postgres://x'), /Key Vault reference/],
    [(s) => (s.worker.maxReplicas = 2), /exactly 1 replica/],
    [(s) => (s.api.targetPort = 80), /placeholder image/],
    // L3: a second container would run unchecked with the identity of the app.
    [(s) => (s.api.containers = 2), /api: it must have exactly one container/],
    [(s) => (s.worker.initContainers = 1), /worker: it must have exactly one container/],
    [(s) => (s.jobSidecars = [{ name: 'extra', image: 'docker.io/library/busybox' }]), /job: it must have/],
    [(s) => (s.jobInit = [{ name: 'first', image: 'docker.io/library/busybox' }]), /job: it must have/],
    // Review L2: the ingress must not answer CORS by itself, and a secret must point to Key Vault.
    [(s) => (s.api.corsPolicy = { allowedOrigins: ['*'] }), /api: the ingress must have no CORS policy/],
    [(s) => (s.api.secrets[0].keyVaultUrl = null), /api: the secret behind DATABASE_URL must come from Key Vault/],
    [(s) => (s.api.secrets = []), /api: the secret behind DATABASE_URL must come from Key Vault/],
    [(s) => (s.api.secrets[0].keyVaultUrl = 'https://kv.example/secrets/x'), /must come from Key Vault/],
    [(s) => s.worker.secrets.push({ name: 'by-hand', keyVaultUrl: null }), /worker: a secret holds a value/],
    [(s) => (s.job.secrets = null), /job: the secret behind PGPASSWORD must come from Key Vault/],
    // Review L3: no Dapr sidecar and no volume.
    [(s) => (s.api.dapr = true), /api: Dapr must be off/],
    [(s) => (s.worker.volumes = 1), /worker: it must have no volume/],
    [(s) => (s.jobVolumes = [{ name: 'files', storageType: 'AzureFile' }]), /job: it must have no volume/],
    // L3: only the web app of this environment, never another origin, however well it is written.
    [(s) => set(s.api.env, 'CORS_ALLOWED_ORIGINS', `${ORIGIN},https://web-dev.example`), /only the web address of dev/],
    [(s) => set(s.api.env, 'CORS_ALLOWED_ORIGINS', 'https://web.example.evil.example'), /only the web address/],
    [(s) => (s.web = null), /Static Web App cannot be read/],
    [(s) => (s.web = { host: '', customDomains: null }), /Static Web App cannot be read/],
  ];
  for (const [change, message] of cases) {
    const { release, calls } = fake({ change });
    await assert.rejects(release.deploy(options), (error) => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes('plain-key'), 'a problem names the setting, not its value');
      return true;
    });
    assert.deepEqual(calls, []);
  }
  assert.equal(settingProblems('prod', variables('dev')).length, 6);
  // A state read by an older script, without the container counts, is refused too.
  const old = variables('dev');
  delete old.api.containers;
  assert.match(settingProblems('dev', old).join(), /api: it must have exactly one container/);
});

test('L3: prod refuses the web address of dev, and accepts a custom domain of its own web app', async () => {
  const setCors = (value) => (s) => {
    s.api.env.find((v) => v.name === 'CORS_ALLOWED_ORIGINS').value = value;
  };
  const devWeb = 'https://stapp-dev.example';
  const mixed = fake({ environment: 'prod', change: setCors(`${ORIGIN},${devWeb}`) });
  await assert.rejects(mixed.release.deploy(options), /only the web address of prod/);
  assert.deepEqual(mixed.calls, []);

  const own = fake({
    environment: 'prod',
    change: (s) => {
      setCors(`${ORIGIN},https://nexus.example`)(s);
      s.web.customDomains = ['nexus.example'];
    },
  });
  await own.release.deploy(options);
  assert.equal(own.calls.at(-1), 'new api');
});

test('bad input stops the release before anything changes', async () => {
  const cases = [
    { apiImage: 'crnexusdev.azurecr.io/nexus-api:latest' },
    { workerImage: image('api', 2) },
    { confirmDatabase: 'nexus; DROP' },
    { releaseId: 'Not Allowed' },
    { apiOrigin: 'https://other.example' },
    { apiOrigin: undefined },
    { registry: undefined },
    { registry: 'crnexusde' },
    { registry: 'crnexusother' },
  ];
  for (const change of cases) {
    const { release, calls } = fake();
    await assert.rejects(release.deploy({ ...options, ...change }));
    assert.deepEqual(calls, []);
  }
  assert.throws(() => assertImage('api', undefined, 'crnexusdev'));
});

test('L3: the known settings are exactly the ones the templates write', () => {
  const read = (file) => readFileSync(new URL(`../modules/${file}`, import.meta.url), 'utf8');
  const written = (text) =>
    [...text.matchAll(/env(?:Value|FromVault)\(\s*'([A-Z0-9_]+)'/g)].map((m) => m[1]);
  const apps = read('containerApps.bicep');
  const start = apps.indexOf('var monthlyAllowanceEnv');
  const telemetry = 'APPLICATIONINSIGHTS_CONNECTION_STRING';
  const sorted = (list) => [...new Set(list)].sort();
  assert.ok(start > 0);
  assert.deepEqual(sorted([...written(apps.slice(0, start)), telemetry]), sorted(KNOWN_SETTINGS.api));
  assert.deepEqual(sorted([...written(apps.slice(start)), telemetry]), sorted(KNOWN_SETTINGS.worker));
  assert.deepEqual(sorted(written(read('migrateJob.bicep'))), sorted(KNOWN_SETTINGS.job));
});

test('L6: the migrate image holds exactly the seeds that dev and prod run', () => {
  const read = (file) => readFileSync(new URL(`../../db/${file}`, import.meta.url), 'utf8');
  const seeds = [...read('src/admin/seed.ts').matchAll(/file: '([\w.-]+)',\s*envs: \[([^\]]*)\]/g)];
  const cloud = seeds.filter(([, , envs]) => /'(dev|prod)'/.test(envs)).map(([, file]) => file);
  const copied = [...read('Dockerfile').matchAll(/\/repo\/db\/seeds\/(\S+)/g)].map((m) => m[1]);
  assert.ok(cloud.length > 0 && seeds.length > cloud.length);
  assert.deepEqual(copied.sort(), cloud.sort());
});
