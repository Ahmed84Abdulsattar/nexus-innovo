// node --test infra/scripts/    (no Azure: the CLI is replaced by a small stand-in)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  assertImage,
  createRelease,
  databaseServerProblems,
  databaseSignInProblems,
  databaseUrlIsSafe,
  KNOWN_SETTINGS,
  LOGIN_NAME,
  settingProblems,
} from './release.mjs';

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

const serverName = (environment) => `psql-nexus-${environment}`;
const hostOf = (environment) => `${serverName(environment)}.postgres.database.azure.com`;
const HOST = hostOf('dev');
const login = (environment, name) => `id-nexus-${environment}-${name}`;
const roleUrl = (environment, name) =>
  `postgresql://${login(environment, name)}@${hostOf(environment)}:5432/nexus?sslmode=verify-full`;
/** The dev URL of an identity: most cases are about dev. */
const role = (name) => roleUrl('dev', name);
const vaultSecret = (name) => ({ name, keyVaultUrl: `${VAULT}/secrets/${name}` });
const ADMIN_LOGIN = 'nexusadmin';

/**
 * The state the templates write and readState reads. The default is what the parameter files say (RL-2):
 * Entra sign-in in dev and prod (Q103 (a)), so no container holds PGPASSWORD or a database-url-* secret and the
 * URLs are plain. dev.bicepparam also has postgresLocalLogins = true, so the dev job has
 * DATABASE_PASSWORD_ADMIN_LOGIN; prod has no password administrator. `auth = 'password'` is the way back.
 * `adminLogin` says whether the job names the password administrator (the template: entra with password logins on).
 */
const variables = (environment, auth = 'entra', { adminLogin = environment === 'dev' } = {}) => {
  const entra = auth === 'entra';
  const mode = entra ? [{ name: 'DATABASE_AUTH', value: 'entra' }] : [];
  const role = (name) => roleUrl(environment, name);
  // One container, no init container, volume, Dapr or ingress CORS policy (security review L2, L3).
  const plain = { containers: 1, initContainers: 0, volumes: 0, dapr: null, corsPolicy: null };
  return {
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
        entra
          ? { name: 'DATABASE_URL', value: role('api') }
          : { name: 'DATABASE_URL', secretRef: 'database-url-api' },
        ...mode,
      ],
      image: image('api', 0),
      ...plain,
      secrets: entra ? [] : [vaultSecret('database-url-api')],
      targetPort: 3000,
      fqdn: 'api.example',
      customDomains: null,
    },
    worker: {
      env: [
        { name: 'APP_ENV', value: environment },
        { name: 'NODE_ENV', value: 'production' },
        entra
          ? { name: 'WORKER_DATABASE_URL', value: role('worker') }
          : { name: 'WORKER_DATABASE_URL', secretRef: 'database-url-worker' },
        ...mode,
        ...(environment === 'prod' ? [{ name: 'DATOMS_TOKEN', secretRef: 'datoms-token' }] : []),
        { name: 'DATOMS_LIVE', value: environment === 'prod' ? 'true' : 'false' },
        { name: 'DATOMS_MAX_SHARE_CEILING', value: environment === 'prod' ? '1' : '0.1' },
      ],
      image: image('worker', 0),
      ...plain,
      secrets: [
        ...(entra ? [] : [vaultSecret('database-url-worker')]),
        ...(environment === 'prod' ? [vaultSecret('datoms-token')] : []),
      ],
      minReplicas: 1,
      maxReplicas: 1,
    },
    job: {
      name: 'migrate',
      env: [
        { name: 'APP_ENV', value: environment },
        { name: 'NODE_ENV', value: 'production' },
        ...(entra
          ? [
              { name: 'DATABASE_ADMIN_URL', value: role('migrate') },
              ...mode,
              { name: 'AZURE_CLIENT_ID', value: 'client-id' },
              { name: 'DATABASE_API_LOGIN', value: login(environment, 'api') },
              { name: 'DATABASE_WORKER_LOGIN', value: login(environment, 'worker') },
              ...(adminLogin ? [{ name: 'DATABASE_PASSWORD_ADMIN_LOGIN', value: ADMIN_LOGIN }] : []),
            ]
          : [
              {
                name: 'DATABASE_ADMIN_URL',
                value: `postgresql://${ADMIN_LOGIN}@${hostOf(environment)}:5432/nexus?sslmode=verify-full`,
              },
              { name: 'PGPASSWORD', secretRef: 'postgres-admin-password' },
            ]),
      ],
      image: image('migrate', 0),
      // readState counts these from the job template; a direct call of settingProblems needs them here.
      containers: 1,
      initContainers: 0,
      volumes: 0,
      secrets: entra ? [] : [vaultSecret('postgres-admin-password')],
    },
    // What Azure answers for the Static Web App of this environment.
    web: { host: 'web.example', customDomains: [] },
  };
};

/** Answers the az calls of release.mjs and keeps the changing ones, in order. */
function fake({
  environment = 'dev',
  auth,
  jobs = {},
  restarts = 0,
  me = 401,
  change,
  broken = [],
  adminLogin,
  allowPasswordMode = false,
  // What Azure says about the server. The default is what the parameter files give: dev takes passwords and has
  // the password administrator, prod is Entra-only and has none.
  passwordAuth = environment === 'dev' ? 'Enabled' : 'Disabled',
  servers = [
    {
      name: serverName(environment),
      passwordAuth,
      administratorLogin: passwordAuth === 'Enabled' ? ADMIN_LOGIN : null,
    },
  ],
} = {}) {
  const state = variables(environment, auth, adminLogin === undefined ? undefined : { adminLogin });
  change?.(state);
  const calls = [];
  const reads = [];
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
    if (is('flexible-server', 'list')) {
      reads.push('servers');
      return JSON.stringify(servers);
    }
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
        status: url.endsWith('/health/ready') ? 200 : url.endsWith('/v1/me') ? me : 404,
        allowOrigin: ORIGIN,
      }),
      sleep: async (ms) => void (clock += ms),
      log: (line) => {
        lines.push(line);
        const started = /^migrate job "(\w+)" started/.exec(line);
        if (started) calls.push((state.last = started[1]));
      },
      now: () => clock,
      allowPasswordMode,
    },
    environment,
  );
  return { release, calls, reads, lines };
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
      /DATABASE_ADMIN_URL must name a role/,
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
  // The password mode (the way back): its database URLs and PGPASSWORD are Key Vault secrets, which several
  // cases above are about. The same rules with Entra sign-in are in the Q103 test.
  for (const [change, message] of cases) {
    const { release, calls } = fake({ change, auth: 'password' });
    await assert.rejects(release.deploy(options), (error) => {
      assert.match(error.message, message);
      assert.ok(!error.message.includes('plain-key'), 'a problem names the setting, not its value');
      return true;
    });
    assert.deepEqual(calls, []);
  }
  // Every difference between the dev and the prod settings, by its message (RL-3). The URLs and logins of the
  // dev fixture name dev identities on the dev server; those are not rules of the settings check.
  const devAsProd = [
    'api: APP_ENV must be prod',
    'worker: APP_ENV must be prod',
    'job: APP_ENV must be prod',
    'worker: DATOMS_MAX_SHARE_CEILING must be 1 in prod',
    'worker: DATOMS_LIVE must be true in prod',
    'worker: DATOMS_TOKEN is missing',
  ];
  const sorted = (list) => [...list].sort();
  assert.deepEqual(
    sorted(settingProblems('prod', variables('dev'))),
    sorted([
      ...devAsProd,
      // Dev names its password administrator; prod has none.
      'job: DATABASE_PASSWORD_ADMIN_LOGIN must not be set in prod: its server has no password administrator (only during the way back, with ALLOW_DATABASE_PASSWORD_MODE=true)',
    ]),
  );
  const mustBeEntra = (app) =>
    `${app}: DATABASE_AUTH must be entra in prod (database-entra-auth.md; the way back needs ALLOW_DATABASE_PASSWORD_MODE=true)`;
  assert.deepEqual(
    sorted(settingProblems('prod', variables('dev', 'password'))),
    sorted([...devAsProd, mustBeEntra('api'), mustBeEntra('worker'), mustBeEntra('job')]),
  );
  // A state read by an older script, without the container counts, is refused too.
  const old = variables('dev', 'password');
  delete old.api.containers;
  assert.match(settingProblems('dev', old).join(), /api: it must have exactly one container/);
});

test('Q103: with DATABASE_AUTH=entra the database URLs are plain settings without a password', () => {
  const entra = () => variables('dev', 'entra');
  assert.deepEqual(settingProblems('dev', entra()), []);
  assert.deepEqual(settingProblems('prod', variables('prod')), []);

  const find = (list, name) => list.find((v) => v.name === name);
  const url = (s, value) => (find(s.api.env, 'DATABASE_URL').value = value);
  const plus = (s, parameter) => url(s, `${role('api')}&${parameter}`);
  const unsafe = /api: DATABASE_URL must name a role/;
  const cases = [
    [(s) => url(s, `postgresql://a:plain-key@${HOST}/nexus?sslmode=verify-full`), unsafe],
    [(s) => url(s, `postgresql://${HOST}/nexus?sslmode=verify-full`), unsafe],
    [(s) => url(s, 'postgresql://a@db.example/nexus?sslmode=verify-full'), unsafe],
    [(s) => url(s, `postgresql://a@${HOST}.example.net/nexus?sslmode=verify-full`), unsafe],
    [(s) => url(s, `postgresql://a@${HOST}/nexus`), unsafe],
    [(s) => url(s, `postgresql://a@${HOST}/nexus?sslmode=require`), unsafe],
    // Security review M1: no parameter outside the allow-list, and nothing twice.
    [(s) => plus(s, 'sslmode=verify-full'), unsafe],
    [(s) => plus(s, 'sslmode=disable'), unsafe],
    [(s) => plus(s, 'connectionString=postgres%3A%2F%2Fplain-key.example%2Fnexus'), unsafe],
    [(s) => plus(s, 'host=plain-key.example'), unsafe],
    [(s) => plus(s, 'sslrootcert=%2Ftmp%2Fplain-key.pem'), unsafe],
    [(s) => plus(s, 'sslcert=%2Ftmp%2Fplain-key.crt'), unsafe],
    [(s) => plus(s, 'sslkey=%2Ftmp%2Fplain-key.key'), unsafe],
    [(s) => plus(s, 'options=-c%20role%3Dplain-key'), unsafe],
    [(s) => (find(s.api.env, 'DATABASE_URL').secretRef = 'database-url-api'), unsafe],
    [
      (s) => (find(s.worker.env, 'WORKER_DATABASE_URL').value = 'postgresql://a@db.example/nexus'),
      /worker: WORKER_DATABASE_URL must name a role/,
    ],
    [
      (s) => (find(s.job.env, 'DATABASE_ADMIN_URL').value += '&connectionString=plain-key'),
      /job: DATABASE_ADMIN_URL must name a role/,
    ],
    [
      (s) => s.job.env.push({ name: 'PGPASSWORD', secretRef: 'postgres-admin-password' }),
      /job: PGPASSWORD must not be set/,
    ],
    [
      (s) => (find(s.api.env, 'DATABASE_AUTH').value = 'none'),
      /api: DATABASE_AUTH must be entra or not set/,
    ],
    // The job grants the memberships only to the logins the apps sign in with.
    [
      (s) => (s.job.env = s.job.env.filter((v) => v.name !== 'DATABASE_API_LOGIN')),
      /job: DATABASE_API_LOGIN must be the name of the api identity/,
    ],
    [
      (s) => (find(s.job.env, 'DATABASE_WORKER_LOGIN').value = 'plain-key"; GRANT x'),
      /job: DATABASE_WORKER_LOGIN must be the name of the worker identity/,
    ],
    [
      (s) => (find(s.job.env, 'DATABASE_API_LOGIN').value = 'id-nexus-dev-migrate'),
      /job: DATABASE_API_LOGIN must be the login in DATABASE_URL of the api/,
    ],
    [
      (s) => (find(s.job.env, 'DATABASE_WORKER_LOGIN').value = 'id-nexus-dev-api'),
      /job: DATABASE_WORKER_LOGIN must be the login in WORKER_DATABASE_URL of the worker/,
    ],
    // The administrator login that gets ADMIN OPTION can never be an app login.
    [
      (s) => (find(s.job.env, 'DATABASE_PASSWORD_ADMIN_LOGIN').value = 'id-nexus-dev-api'),
      /job: DATABASE_PASSWORD_ADMIN_LOGIN must be the name of the administrator login/,
    ],
    // The rules of the build-safety review hold with Entra sign-in too: one container, no volume, no Dapr,
    // no ingress CORS policy, and no secret with a value of its own (a database URL typed in by hand).
    [(s) => (s.api.containers = 2), /api: it must have exactly one container/],
    [(s) => (s.job.initContainers = 1), /job: it must have exactly one container/],
    [(s) => (s.job.volumes = 1), /job: it must have no volume/],
    [(s) => (s.worker.dapr = true), /worker: Dapr must be off/],
    [(s) => (s.api.corsPolicy = { allowedOrigins: ['*'] }), /api: the ingress must have no CORS policy/],
    [
      (s) => s.api.secrets.push({ name: 'database-url-api', keyVaultUrl: null }),
      /api: a secret holds a value of its own/,
    ],
    [
      (s) => s.job.secrets.push({ name: 'postgres-admin-password', keyVaultUrl: null }),
      /job: a secret holds a value of its own/,
    ],
    // M2: one mode for all three.
    [
      (s) => (s.worker.env = s.worker.env.filter((v) => v.name !== 'DATABASE_AUTH')),
      /must sign in to PostgreSQL the same way/,
    ],
  ];
  for (const [change, message] of cases) {
    const state = entra();
    change(state);
    const problems = settingProblems('dev', state);
    assert.ok(
      problems.some((p) => message.test(p)),
      `${message} not in: ${problems.join(' | ')}`,
    );
    assert.ok(!problems.join(' ').includes('plain-key'), 'a problem names the setting, not its value');
  }
  // With Entra the only secret left in prod is the DATOMS token, and it must still point to Key Vault.
  const token = variables('prod');
  assert.deepEqual(token.worker.secrets.map((secret) => secret.name), ['datoms-token']);
  assert.deepEqual([token.api.secrets, token.job.secrets], [[], []]);
  token.worker.secrets[0].keyVaultUrl = null;
  assert.match(
    settingProblems('prod', token).join(),
    /worker: the secret behind DATOMS_TOKEN must come from Key Vault/,
  );
  // Dev with password logins already off (database-entra-auth.md section 6): the job names no administrator.
  assert.deepEqual(settingProblems('dev', variables('dev', 'entra', { adminLogin: false })), []);
  // application_name and connect_timeout are the two extra parameters that are allowed.
  const allowed = entra();
  plus(allowed, 'application_name=nexus-api&connect_timeout=10');
  assert.deepEqual(settingProblems('dev', allowed), []);
});

test('M2: prod signs in with Entra and its server refuses passwords, unless the way back is allowed', async () => {
  const password = variables('prod', 'password');
  const mustBeEntra = (app) =>
    `${app}: DATABASE_AUTH must be entra in prod (database-entra-auth.md; the way back needs ALLOW_DATABASE_PASSWORD_MODE=true)`;
  assert.deepEqual(settingProblems('prod', password), [mustBeEntra('api'), mustBeEntra('worker'), mustBeEntra('job')]);
  assert.deepEqual(settingProblems('prod', password, { allowPasswordMode: true }), []);
  // The override lifts only the prod rule, never the other checks. Dev may use either mode.
  password.api.env.push({ name: 'NODE_OPTIONS', value: '--import x' });
  assert.deepEqual(settingProblems('prod', password, { allowPasswordMode: true }), ['api: NODE_OPTIONS must not be set']);
  assert.deepEqual(settingProblems('dev', variables('dev', 'password')), []);

  // check: Entra settings and password logins off.
  const good = fake({ environment: 'prod' });
  good.release.check();
  assert.deepEqual(good.reads, ['servers']);
  assert.deepEqual(good.calls, []);
  assert.ok(good.lines.includes('settings of prod: OK'));
  assert.ok(!good.lines.some((l) => l.includes('WARNING')));

  // Password logins still on in prod stops the release before anything changes.
  const open = fake({ environment: 'prod', passwordAuth: 'Enabled' });
  assert.throws(() => open.release.check(), /password logins are not off on psql-nexus-prod/);
  await assert.rejects(open.release.deploy(options), /password logins are not off/);
  assert.deepEqual(open.calls, []);

  // Password mode in prod without the override.
  const back = fake({ environment: 'prod', auth: 'password', passwordAuth: 'Enabled' });
  assert.throws(() => back.release.check(), /DATABASE_AUTH must be entra in prod/);

  // The way back: accepted, and said loudly.
  const allowed = fake({
    environment: 'prod',
    auth: 'password',
    passwordAuth: 'Enabled',
    allowPasswordMode: true,
  });
  allowed.release.check();
  const text = allowed.lines.join('\n');
  assert.match(text, /WARNING: ALLOW_DATABASE_PASSWORD_MODE=true/);
  assert.match(text, /The apps sign in with: password/);
  assert.match(text, /WARNING, accepted: postgres: password logins are not off/);
  assert.ok(allowed.lines.includes('settings of prod: OK'));

  // Dev is asked about its server too (S-1: who its password administrator is), and may take passwords.
  const dev = fake();
  dev.release.check();
  assert.deepEqual(dev.reads, ['servers']);
  assert.ok(dev.lines.includes('settings of dev: OK'));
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
  // The api writes it through the variable telemetryEnv; the worker does not get it (Q292).
  assert.match(apps.slice(0, start), /\n {4}telemetryEnv\r?\n/);
  assert.ok(!apps.slice(start).includes('telemetryEnv'));
  assert.deepEqual(sorted(written(apps.slice(start))), sorted(KNOWN_SETTINGS.worker));
  for (const list of [KNOWN_SETTINGS.api, KNOWN_SETTINGS.worker]) assert.ok(!list.includes('KEY_VAULT_URI'));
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

test('Q340: the admin bootstrap setting of the migrate job is optional and must be a group id', () => {
  const BAD_GROUP =
    'job: NEXUS_BOOTSTRAP_ADMIN_GROUP_ID must be a group object id in small letters (a plain setting)';
  const withGroup = (value) => {
    const state = variables('dev');
    state.job.env.push({ name: 'NEXUS_BOOTSTRAP_ADMIN_GROUP_ID', value });
    return settingProblems('dev', state);
  };
  assert.deepEqual(settingProblems('dev', variables('dev')), []);
  assert.deepEqual(withGroup('1b2c3d4e-0000-4000-8000-123456789abc'), []);
  for (const bad of ['Nexus-Admins', '', '1B2C3D4E-0000-4000-8000-123456789ABC']) {
    assert.deepEqual(withGroup(bad), [BAD_GROUP]);
  }
  // L4: the same in the two states the parameter files give, dev and prod with Entra sign-in.
  const GROUP = '1b2c3d4e-0000-4000-8000-123456789abc';
  for (const environment of ['dev', 'prod']) {
    const state = variables(environment);
    assert.equal(state.job.env.find((v) => v.name === 'DATABASE_AUTH').value, 'entra');
    state.job.env.push({ name: 'NEXUS_BOOTSTRAP_ADMIN_GROUP_ID', value: GROUP });
    assert.deepEqual(settingProblems(environment, state), []);
    state.job.env.at(-1).value = 'Nexus-Admins';
    assert.deepEqual(settingProblems(environment, state), [BAD_GROUP]);
  }
  // And a whole release of prod goes through with it set.
  const withIt = fake({
    environment: 'prod',
    change: (s) => s.job.env.push({ name: 'NEXUS_BOOTSTRAP_ADMIN_GROUP_ID', value: GROUP }),
  });
  withIt.release.check();
  assert.ok(withIt.lines.includes('settings of prod: OK'));
  // L4: it is an id, never a secret. A Key Vault reference is refused, even one that points at the vault.
  const asSecret = variables('prod');
  asSecret.job.env.push({ name: 'NEXUS_BOOTSTRAP_ADMIN_GROUP_ID', secretRef: 'bootstrap-admin-group' });
  asSecret.job.secrets.push(vaultSecret('bootstrap-admin-group'));
  assert.deepEqual(settingProblems('prod', asSecret), [BAD_GROUP]);
});

test('Q341: the tenant id and the two client ids of the api must be three different ids', () => {
  const state = variables('prod');
  state.api.env.find((v) => v.name === 'ENTRA_WEB_CLIENT_ID').value = 'API';
  assert.deepEqual(settingProblems('prod', state), [
    'api: ENTRA_TENANT_ID, ENTRA_API_CLIENT_ID and ENTRA_WEB_CLIENT_ID must be three different ids',
  ]);
});

const ADMIN_NAME_RULE =
  'job: DATABASE_PASSWORD_ADMIN_LOGIN must be the name of the administrator login (a plain setting, only with DATABASE_AUTH=entra, not an app login)';
const ADMIN_NOT_IN_PROD =
  'job: DATABASE_PASSWORD_ADMIN_LOGIN must not be set in prod: its server has no password administrator (only during the way back, with ALLOW_DATABASE_PASSWORD_MODE=true)';
const find = (list, name) => list.find((v) => v.name === name);

test('RL-1, L4: the login settings of the migrate job, case by case', () => {
  // In the password mode the job grants nothing, so none of the three settings may be there.
  for (const [name, value, message] of [
    ['DATABASE_API_LOGIN', 'id-nexus-dev-api', 'job: DATABASE_API_LOGIN is only for DATABASE_AUTH=entra'],
    ['DATABASE_WORKER_LOGIN', 'id-nexus-dev-worker', 'job: DATABASE_WORKER_LOGIN is only for DATABASE_AUTH=entra'],
    ['DATABASE_PASSWORD_ADMIN_LOGIN', ADMIN_LOGIN, ADMIN_NAME_RULE],
  ]) {
    const state = variables('dev', 'password');
    state.job.env.push({ name, value });
    assert.deepEqual(settingProblems('dev', state), [message], name);
    assert.deepEqual(databaseSignInProblems('dev', state), [message], name);
  }

  const entra = (change) => {
    const state = variables('dev');
    change(state);
    return settingProblems('dev', state);
  };
  const admin = (s) => find(s.job.env, 'DATABASE_PASSWORD_ADMIN_LOGIN');
  // DATABASE_PASSWORD_ADMIN_LOGIN: a Key Vault reference (even a real one), a bad name, an app login.
  assert.deepEqual(
    entra((s) => {
      delete admin(s).value;
      admin(s).secretRef = 'admin-login';
      s.job.secrets.push(vaultSecret('admin-login'));
    }),
    [ADMIN_NAME_RULE],
  );
  for (const bad of ['plain-key"; GRANT x', 'two words', '-dash', '_underscore', '', 'x'.repeat(64)]) {
    const problems = entra((s) => (admin(s).value = bad));
    assert.deepEqual(problems, [ADMIN_NAME_RULE], JSON.stringify(bad));
    assert.ok(!problems.join(' ').includes('plain-key'));
  }
  for (const app of ['id-nexus-dev-worker', 'ID-nexus-dev-API', 'nexus_api_login', 'nexus_worker_login', 'nexus_api_local']) {
    assert.deepEqual(entra((s) => (admin(s).value = app)), [ADMIN_NAME_RULE], app);
  }

  // A login setting as a Key Vault reference: it is a name, and the check must be able to read it.
  for (const [setting, app] of [
    ['DATABASE_API_LOGIN', 'api'],
    ['DATABASE_WORKER_LOGIN', 'worker'],
  ]) {
    const problems = entra((s) => {
      delete find(s.job.env, setting).value;
      find(s.job.env, setting).secretRef = 'a-login';
      s.job.secrets.push(vaultSecret('a-login'));
    });
    assert.ok(
      problems.includes(`job: ${setting} must be the name of the ${app} identity (a plain setting) with DATABASE_AUTH=entra`),
      problems.join(' | '),
    );
  }

  // The "two different logins" message itself: the job names the api login twice.
  assert.deepEqual(
    entra((s) => (find(s.job.env, 'DATABASE_WORKER_LOGIN').value = 'id-nexus-dev-api')),
    [
      'job: DATABASE_WORKER_LOGIN must be the login in WORKER_DATABASE_URL of the worker',
      'job: DATABASE_API_LOGIN and DATABASE_WORKER_LOGIN must name two different logins',
    ],
  );

  // Prod never names a password administrator, except during the way back.
  const prod = variables('prod', 'entra', { adminLogin: true });
  assert.deepEqual(settingProblems('prod', prod), [ADMIN_NOT_IN_PROD]);
  assert.deepEqual(settingProblems('prod', prod, { allowPasswordMode: true }), []);
});

test('S-1: DATABASE_PASSWORD_ADMIN_LOGIN must be the administrator login Azure reports, with password logins on', () => {
  const server = (overrides = {}) => [
    { name: 'psql-nexus-dev', passwordAuth: 'Enabled', administratorLogin: ADMIN_LOGIN, ...overrides },
  ];
  const NOT_THE_ADMIN =
    'job: DATABASE_PASSWORD_ADMIN_LOGIN must be the administrator login of psql-nexus-dev, with password logins on (the template sets it; never set it by hand)';
  const NOT_FOUND =
    'job: DATABASE_PASSWORD_ADMIN_LOGIN cannot be checked: the server of DATABASE_ADMIN_URL was not found in the resource group';
  const dev = variables('dev');
  const none = { hard: [], passwordLogins: [] };

  assert.deepEqual(databaseServerProblems('dev', dev, server()), none);
  // Another login of the server, however well it is named.
  const other = variables('dev');
  find(other.job.env, 'DATABASE_PASSWORD_ADMIN_LOGIN').value = 'someone_else';
  assert.deepEqual(settingProblems('dev', other), [], 'the name alone passes the settings check');
  assert.deepEqual(databaseServerProblems('dev', other, server()).hard, [NOT_THE_ADMIN]);
  // The server takes no password, has no administrator login, or the field is missing (an older API answer).
  for (const state of [
    { passwordAuth: 'Disabled' },
    { administratorLogin: null },
    { administratorLogin: '' },
    { passwordAuth: undefined },
    { administratorLogin: 'NEXUSADMIN' },
  ]) {
    assert.deepEqual(databaseServerProblems('dev', dev, server(state)).hard, [NOT_THE_ADMIN], JSON.stringify(state));
  }
  // No server, no answer, or only another server: the setting cannot be checked, so it is refused.
  for (const servers of [[], null, undefined, server({ name: 'psql-nexus-other' }), server({ name: 'psql-nexus' })]) {
    assert.deepEqual(databaseServerProblems('dev', dev, servers).hard, [NOT_FOUND]);
  }
  // A server with a uniqueSuffix is found by the host of DATABASE_ADMIN_URL, among several.
  const suffixed = variables('dev');
  find(suffixed.job.env, 'DATABASE_ADMIN_URL').value = role('migrate').replace('psql-nexus-dev.', 'psql-nexus-devx1.');
  const two = [...server({ administratorLogin: 'wrong' }), ...server({ name: 'psql-nexus-devx1' })];
  assert.deepEqual(databaseServerProblems('dev', suffixed, two).hard, []);
  // Without the setting, dev is not held to anything about its server.
  const without = variables('dev', 'entra', { adminLogin: false });
  for (const servers of [[], server({ passwordAuth: 'Disabled', administratorLogin: null }), server()]) {
    assert.deepEqual(databaseServerProblems('dev', without, servers), none);
  }
});

test('S-1, RL-1: what check() says about the server, in dev and in prod', async () => {
  const stopped = (release) => {
    try {
      release.check();
    } catch (error) {
      return error.message.split('\n- ').slice(1);
    }
    return [];
  };
  const PROD_OPEN =
    'postgres: password logins are not off on psql-nexus-prod (set postgresLocalLogins = false, database-entra-auth.md section 6)';

  // Dev: the setting names somebody else than the administrator Azure reports.
  const wrong = fake({ servers: [{ name: 'psql-nexus-dev', passwordAuth: 'Enabled', administratorLogin: 'other' }] });
  assert.deepEqual(stopped(wrong.release), [
    'job: DATABASE_PASSWORD_ADMIN_LOGIN must be the administrator login of psql-nexus-dev, with password logins on (the template sets it; never set it by hand)',
  ]);
  await assert.rejects(wrong.release.deploy(options), /must be the administrator login of psql-nexus-dev/);
  assert.deepEqual(wrong.calls, []);
  // Dev after password logins were turned off, before the template run that takes the setting away.
  const stale = fake({ passwordAuth: 'Disabled' });
  assert.match(stopped(stale.release).join(), /must be the administrator login of psql-nexus-dev, with password logins on/);
  // Dev with password logins off and no setting: fine.
  const closed = fake({ passwordAuth: 'Disabled', adminLogin: false });
  assert.deepEqual(stopped(closed.release), []);

  // Prod: no server found.
  const none = fake({ environment: 'prod', servers: [] });
  assert.deepEqual(stopped(none.release), ['postgres: no PostgreSQL server was found in the resource group']);
  // The way back does not lift that one.
  const noneAllowed = fake({ environment: 'prod', servers: [], allowPasswordMode: true });
  assert.deepEqual(stopped(noneAllowed.release), ['postgres: no PostgreSQL server was found in the resource group']);
  // Prod: the answer has no authConfig (passwordAuth is null): not known to be off, so refused.
  const blind = fake({ environment: 'prod', servers: [{ name: 'psql-nexus-prod', passwordAuth: null }] });
  assert.deepEqual(stopped(blind.release), [PROD_OPEN]);

  // The way back, step 1: Entra sign-in still on, password logins on, the template names the administrator.
  const step1 = { environment: 'prod', passwordAuth: 'Enabled', adminLogin: true };
  assert.deepEqual(stopped(fake(step1).release).sort(), [ADMIN_NOT_IN_PROD, PROD_OPEN].sort());
  const allowed = fake({ ...step1, allowPasswordMode: true });
  assert.deepEqual(stopped(allowed.release), []);
  const text = allowed.lines.join('\n');
  assert.match(text, /WARNING: ALLOW_DATABASE_PASSWORD_MODE=true/);
  assert.match(text, /The apps sign in with: entra/);
  assert.ok(allowed.lines.includes(`WARNING, accepted: ${PROD_OPEN}`));
  assert.match(text, /WARNING, accepted: the migrate job gives the password administrator ADMIN OPTION/);
  assert.ok(allowed.lines.includes('settings of prod: OK'));
  // Even then the name must be the administrator Azure reports.
  const forged = fake({
    ...step1,
    allowPasswordMode: true,
    servers: [{ name: 'psql-nexus-prod', passwordAuth: 'Enabled', administratorLogin: 'other' }],
  });
  assert.deepEqual(stopped(forged.release), [
    'job: DATABASE_PASSWORD_ADMIN_LOGIN must be the administrator login of psql-nexus-prod, with password logins on (the template sets it; never set it by hand)',
  ]);
});

test('T-5: databaseUrlIsSafe and parseEntraUrl of @nexus/db agree on one list of URLs', () => {
  // <password> in the file stands for a made-up password (the note in the file says why).
  const cases = JSON.parse(
    readFileSync(new URL('../../db/test/entra-url-cases.json', import.meta.url), 'utf8').replaceAll(
      '<password>',
      'made-up-value',
    ),
  );
  assert.ok(cases.bad.some((c) => /:made-up-value@/.test(c.url)), 'the case of a password in the URL is there');
  assert.ok(cases.good.length >= 4 && cases.bad.length >= 20);
  for (const { name, url } of cases.good) assert.equal(databaseUrlIsSafe(url), true, `good: ${name}`);
  for (const { name, url } of cases.bad) assert.equal(databaseUrlIsSafe(url), false, `bad: ${name}`);
  for (const nothing of [undefined, null, '', 42]) assert.equal(databaseUrlIsSafe(nothing), false);
  // And through the settings check: every bad URL is refused as the URL of the api, and never repeated.
  for (const { name, url } of cases.bad) {
    const state = variables('dev');
    find(state.api.env, 'DATABASE_URL').value = url;
    const problems = settingProblems('dev', state);
    assert.ok(
      problems.some((p) => p.startsWith('api: DATABASE_URL must name a role at <server>.postgres.database.azure.com')),
      `bad: ${name}`,
    );
    assert.ok(!problems.join(' ').includes('made-up-value'), name);
  }
});

test('MT-1: one rule for a login name, in the three places that hold it', () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
  const source = /^export const LOGIN_NAME = \/(.+)\/;$/m.exec(read('../../db/src/admin/role-bootstrap.ts'))?.[1];
  const shell = /^LOGIN_NAME='(.+)'$/m.exec(read('./db-entra-principals.sh'))?.[1];
  assert.equal(source, '^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$');
  assert.equal(LOGIN_NAME.source, source, 'release.mjs');
  assert.equal(shell, source, 'db-entra-principals.sh');
  for (const good of ['id-nexus-dev-api', 'nexusadmin', 'a', 'A1_b-2', 'x'.repeat(63)]) assert.ok(LOGIN_NAME.test(good), good);
  for (const bad of ['', '-a', '_a', 'a b', 'a.b', 'a"b', 'x'.repeat(64), 'a\n']) assert.ok(!LOGIN_NAME.test(bad), bad);
});
