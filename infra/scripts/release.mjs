// Releases the api and worker images to one environment (S0-03). Used by .github/workflows/release.yml
// and, in an emergency, by hand from Azure Cloud Shell (docs/runbooks/release.md).
//
//   node infra/scripts/release.mjs check   <dev|prod>   read only: are the deployed settings safe?
//   node infra/scripts/release.mjs current <dev|prod>   read only: which images run now?
//   node infra/scripts/release.mjs deploy  <dev|prod>   the release
//
// deploy reads: API_IMAGE, WORKER_IMAGE, MIGRATE_IMAGE (full names with a digest), REGISTRY_NAME (the only
// registry that is accepted), RELEASE_ID (becomes the revision name), WEB_API_ORIGIN (the API address the web
// app was built with). Optional: CONFIRM_DATABASE (docs/12 section 6, normally empty), SKIP_MIGRATIONS=true
// (way back only).
//
// Order (runbook.md section 8): check the settings -> stop the old worker -> migrate -> seed -> new worker ->
// new api -> smoke test. The old api answers until the new one is ready. Any failure stops the release, and
// its message says whether a worker runs. No secret is read or printed: Key Vault values reach the apps by
// reference only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

/** S1-09b adds /health/ready with a database check: use it here as soon as it exists. */
const HEALTH_PATH = '/health/live';
const API_PORT = 3000;
/** The migrate job may run 30 minutes (infra/modules/migrateJob.bicep replicaTimeout). */
const JOB_TIMEOUT_MS = 35 * 60_000;
const READY_TIMEOUT_MS = 6 * 60_000;
const STOP_TIMEOUT_MS = 3 * 60_000;
/** How long a new worker must run without a restart before the release goes on. */
const SETTLE_MS = 45_000;

export class ReleaseError extends Error {}

export function names(environment) {
  if (environment !== 'dev' && environment !== 'prod') {
    throw new ReleaseError('the environment must be dev or prod');
  }
  const base = `nexus-${environment}`;
  return {
    group: `rg-${base}`,
    api: `ca-${base}-api`,
    worker: `ca-${base}-worker`,
    job: `caj-${base}-migrate`,
    web: `stapp-${base}`,
  };
}

export const APPS = ['api', 'worker', 'migrate'];

/** An image pinned by digest in exactly the given registry: nothing else is ever released. */
export function assertImage(app, image, registry) {
  if (!/^crnexus[a-z0-9]{1,40}$/.test(registry ?? '')) {
    throw new ReleaseError('the registry name is missing or is not a Nexus registry');
  }
  const start = `${registry}.azurecr.io/nexus-${app}@sha256:`;
  if (!image?.startsWith(start) || !/^[0-9a-f]{64}$/.test(image.slice(start.length))) {
    throw new ReleaseError(`the ${app} image must be ${start}<digest>`);
  }
  return image;
}

/**
 * Every setting the templates write. Anything else on an app was added by hand and stops the release: a name
 * such as NODE_OPTIONS, ENTRA_JWKS_URL or DATOMS_BASE_URL can switch off a protection without a trace in git.
 * release.test.mjs compares these lists with infra/modules/.
 */
const SHARED = ['NODE_ENV', 'APP_ENV'];
const SHARED_APPS = [
  ...['KEY_VAULT_URI', 'WEB_PUBSUB_ENDPOINT', 'WEB_PUBSUB_HUB', 'LIVE_MODE', 'LOG_LEVEL'],
  ...['APPLICATIONINSIGHTS_CONNECTION_STRING', 'AZURE_CLIENT_ID'],
];
export const KNOWN_SETTINGS = {
  api: [
    ...SHARED,
    ...SHARED_APPS,
    ...['ENTRA_TENANT_ID', 'ENTRA_API_CLIENT_ID', 'ENTRA_API_AUDIENCE', 'ENTRA_WEB_CLIENT_ID'],
    ...['DATABASE_URL', 'CORS_ALLOWED_ORIGINS', 'TRUST_PROXY', 'ARCGIS_API_KEY'],
  ],
  worker: [
    ...SHARED,
    ...SHARED_APPS,
    ...['WORKER_DATABASE_URL', 'DATOMS_LIVE', 'DATOMS_ORG_ID', 'DATOMS_MAX_SHARE_CEILING'],
    ...['DATOMS_TOKEN', 'DATOMS_MONTHLY_CREDIT_ALLOWANCE'],
  ],
  job: [...SHARED, 'DATABASE_ADMIN_URL', 'PGPASSWORD'],
};
/** These must come from Key Vault: a plain value is readable for everyone who can see the app. */
const FROM_VAULT = [
  ...['DATABASE_URL', 'WORKER_DATABASE_URL', 'ARCGIS_API_KEY', 'DATOMS_TOKEN', 'PGPASSWORD'],
];

const entry = (variables, name) => variables.find((v) => v.name === name);

/** Encrypted, checked against the server's name, and without a password in it. */
function adminUrlIsSafe(text) {
  try {
    const url = new URL(text);
    return url.password === '' && url.searchParams.get('sslmode') === 'verify-full';
  } catch {
    return false;
  }
}

/** A secret of an app or job is a pointer to Key Vault, never a value kept in the app itself. */
function isVaultReference(secret) {
  try {
    const url = new URL(secret?.keyVaultUrl ?? '');
    return url.protocol === 'https:' && url.hostname.endsWith('.vault.azure.net');
  } catch {
    return false;
  }
}

/**
 * The settings docs/12 section 6 wants asserted at deploy time. Returns the problems, empty when all is well.
 * A problem names the setting and never its value. Dev must never poll the full DATOMS fleet (ADR 0005): cloud
 * dev runs on recorded answers, with at most a tenth of the quota.
 */
export function settingProblems(environment, { api, worker, job, web }) {
  const problems = [];
  const expect = (ok, text) => {
    if (!ok) problems.push(text);
  };
  const value = (variables, name) => entry(variables, name)?.value;

  for (const [app, container] of Object.entries({ api, worker, job })) {
    const { env: variables, command, args } = container;
    // L3: the checks below read one container. A second one, or an init container, would run unchecked
    // with the identity of the app, so it is refused, whatever it is.
    expect(
      container.containers === 1 && container.initContainers === 0,
      `${app}: it must have exactly one container and no init container`,
    );
    expect(value(variables, 'APP_ENV') === environment, `${app}: APP_ENV must be ${environment}`);
    expect(value(variables, 'NODE_ENV') === 'production', `${app}: NODE_ENV must be production`);
    for (const { name, secretRef } of variables) {
      // AUTH_MODE and DATOMS_EVENTS_NONPROD are refused here too: no template writes them.
      expect(KNOWN_SETTINGS[app].includes(name), `${app}: ${name} must not be set`);
      if (FROM_VAULT.includes(name)) {
        expect(Boolean(secretRef), `${app}: ${name} must be a Key Vault reference`);
      }
      // Review L2: a secretRef only names a secret of the app. That secret must itself point to Key Vault,
      // or its value was typed in by hand and stays readable for everyone who can manage the app.
      if (secretRef) {
        const secret = (container.secrets ?? []).find((s) => s.name === secretRef);
        expect(isVaultReference(secret), `${app}: the secret behind ${name} must come from Key Vault`);
      }
    }
    expect(
      (container.secrets ?? []).every(isVaultReference),
      `${app}: a secret holds a value of its own instead of a Key Vault reference`,
    );
    // Review L3: a volume can bring files into the container, and Dapr adds a sidecar with its own ports.
    // No template uses either.
    expect(container.volumes === 0, `${app}: it must have no volume`);
    if (app !== 'job') {
      expect(container.dapr == null || container.dapr === false, `${app}: Dapr must be off`);
      // Review L2: a CORS policy of the ingress answers before the api does, with its own list of origins.
      expect(
        container.corsPolicy == null,
        `${app}: the ingress must have no CORS policy of its own`,
      );
    }
    const different = new Set(variables.map((v) => v.name)).size;
    expect(different === variables.length, `${app}: a setting is there twice`);
    expect(!command?.length && !args?.length, `${app}: it must start the command of its image`);
  }

  const origins = (value(api.env, 'CORS_ALLOWED_ORIGINS') ?? '').split(',');
  expect(
    origins.every((o) => /^https:\/\/[a-z0-9.-]+$/.test(o) && !o.includes('localhost')),
    'api: CORS_ALLOWED_ORIGINS must hold exact https origins',
  );
  // L3: only the web app of this environment may call its api from a browser. The dev web address in the
  // list of prod would let every page of dev read prod with the token of a signed-in user.
  const webOrigins = [web?.host, ...(web?.customDomains ?? [])]
    .filter((host) => typeof host === 'string' && host !== '')
    .map((host) => `https://${host}`);
  expect(webOrigins.length > 0, 'web: the address of the Static Web App cannot be read');
  expect(
    origins.every((o) => webOrigins.includes(o)),
    `api: CORS_ALLOWED_ORIGINS must hold only the web address of ${environment} (its Static Web App or a custom domain of it)`,
  );
  expect(value(api.env, 'TRUST_PROXY') === '1', 'api: TRUST_PROXY must be 1');
  expect(Boolean(entry(api.env, 'DATABASE_URL')), 'api: DATABASE_URL is missing');
  for (const name of ['TENANT_ID', 'API_CLIENT_ID', 'API_AUDIENCE', 'WEB_CLIENT_ID']) {
    expect(Boolean(value(api.env, `ENTRA_${name}`)), `api: ENTRA_${name} is empty`);
  }
  expect(
    api.targetPort === API_PORT,
    `api: the ingress port must be ${API_PORT}. It still runs the placeholder image: do the first deploy with Bicep (azure-environment.md 4.1)`,
  );

  expect(
    adminUrlIsSafe(value(job.env, 'DATABASE_ADMIN_URL')),
    'job: DATABASE_ADMIN_URL must use sslmode=verify-full and hold no password',
  );

  expect(
    Boolean(entry(worker.env, 'WORKER_DATABASE_URL')),
    'worker: WORKER_DATABASE_URL is missing',
  );
  expect(
    worker.minReplicas === 1 && worker.maxReplicas === 1,
    'worker: it must have exactly 1 replica',
  );
  const ceiling = Number(value(worker.env, 'DATOMS_MAX_SHARE_CEILING') ?? NaN);
  const live = value(worker.env, 'DATOMS_LIVE');
  const token = entry(worker.env, 'DATOMS_TOKEN');
  if (environment === 'prod') {
    expect(ceiling === 1, 'worker: DATOMS_MAX_SHARE_CEILING must be 1 in prod');
    expect(live === 'true', 'worker: DATOMS_LIVE must be true in prod');
    expect(token !== undefined, 'worker: DATOMS_TOKEN is missing');
  } else {
    expect(
      ceiling > 0 && ceiling <= 0.1,
      'worker: DATOMS_MAX_SHARE_CEILING must be 0.1 or less in dev (ADR 0005)',
    );
    expect(live === 'false', 'worker: DATOMS_LIVE must be false in dev (ADR 0005, Q77)');
    expect(token === undefined, 'worker: dev must have no DATOMS_TOKEN (ADR 0005)');
  }
  return problems;
}

/** The job's own container with other arguments. It names secrets (secretRef) and holds no value of one. */
export function jobTemplate(template, args) {
  const [container] = template.containers;
  return { containers: [{ ...container, args }] };
}

export function createRelease({ az, request, sleep, log, now = Date.now }, environment) {
  const n = names(environment);
  const app = (name) => ['--resource-group', n.group, '--name', name];
  const json = (args) => JSON.parse(az([...args, '--output', 'json']) || 'null');

  async function waitFor(what, timeoutMs, check) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const result = check();
      if (result) return result;
      if (now() >= deadline) throw new ReleaseError(`timed out waiting for ${what}`);
      await sleep(5_000);
    }
  }

  const readApp = (name) =>
    json([
      'containerapp',
      'show',
      ...app(name),
      '--query',
      '{containers: length(properties.template.containers), initContainers: length(properties.template.initContainers || `[]`), volumes: length(properties.template.volumes || `[]`), dapr: properties.configuration.dapr.enabled, corsPolicy: properties.configuration.ingress.corsPolicy, secrets: properties.configuration.secrets[].{name: name, keyVaultUrl: keyVaultUrl}, env: properties.template.containers[0].env, command: properties.template.containers[0].command, args: properties.template.containers[0].args, image: properties.template.containers[0].image, minReplicas: properties.template.scale.minReplicas, maxReplicas: properties.template.scale.maxReplicas, targetPort: properties.configuration.ingress.targetPort, fqdn: properties.configuration.ingress.fqdn, customDomains: properties.configuration.ingress.customDomains[].name, latest: properties.latestRevisionName, ready: properties.latestReadyRevisionName}',
    ]);
  const readJob = () =>
    json(['containerapp', 'job', 'show', ...app(n.job), '--query', 'properties.template']);

  /** The address of the web app of this environment, and the custom domains bound to it. */
  const readWeb = () =>
    json([
      ...['staticwebapp', 'show', ...app(n.web)],
      ...['--query', '{host: defaultHostname, customDomains: customDomains}'],
    ]);

  /** Names and Key Vault addresses only: Azure never returns the value of a secret here. */
  const readJobSecrets = () =>
    json([
      ...['containerapp', 'job', 'show', ...app(n.job)],
      ...['--query', 'properties.configuration.secrets[].{name: name, keyVaultUrl: keyVaultUrl}'],
    ]);

  function readState() {
    const job = readJob();
    return {
      api: readApp(n.api),
      worker: readApp(n.worker),
      job: {
        ...job.containers[0],
        containers: job.containers.length,
        initContainers: (job.initContainers ?? []).length,
        volumes: (job.volumes ?? []).length,
        secrets: readJobSecrets() ?? [],
      },
      web: readWeb(),
    };
  }

  function check() {
    const state = readState();
    const problems = settingProblems(environment, state);
    if (problems.length > 0) {
      throw new ReleaseError(`unsafe settings, nothing was changed:\n- ${problems.join('\n- ')}`);
    }
    log(`settings of ${environment}: OK`);
    return state;
  }

  function current() {
    const { api, worker, job } = readState();
    // The same names azure-environment.md 4.2 wants exported before a Bicep run.
    log(`NEXUS_API_IMAGE=${api.image}`);
    log(`NEXUS_WORKER_IMAGE=${worker.image}`);
    log(`NEXUS_MIGRATE_IMAGE=${job.image}`);
    return { api: api.image, worker: worker.image, migrate: job.image };
  }

  const activeWorkers = () =>
    json([
      ...['containerapp', 'revision', 'list', ...app(n.worker)],
      ...['--query', '[?properties.active].name'],
    ]);
  const workerReplicas = (revision, query) =>
    json([
      ...['containerapp', 'replica', 'list', ...app(n.worker), '--revision', revision],
      ...['--query', query],
    ]);
  const switchWorker = (action, revision) =>
    az([
      ...['containerapp', 'revision', action, ...app(n.worker), '--revision', revision],
      ...['--output', 'none'],
    ]);

  /** One line about the worker for the person who reads a stopped release. Never throws. */
  function workerState() {
    try {
      const running = activeWorkers().map(
        (revision) => `${revision} (${workerReplicas(revision, 'length(@)')} running)`,
      );
      return running.length > 0
        ? `WORKER: switched on: ${running.join(', ')}`
        : 'WORKER: STOPPED. No DATOMS value is read until a worker runs again';
    } catch {
      return 'WORKER: UNKNOWN, Azure did not answer. Look at it now';
    }
  }

  /** An Azure CLI error holds the whole command; its own text is already on stderr. */
  const reason = (error) =>
    error instanceof ReleaseError ? error.message : 'an Azure CLI or web call failed';
  const stopped = (message) =>
    new ReleaseError(`${message}\n${workerState()}\nWhat to do: release.md section 5`);

  /** Only for a release that stopped BEFORE its migrate job was started: the database is untouched. */
  function startWorkerAgain(revisions) {
    for (const revision of revisions) {
      try {
        switchWorker('activate', revision);
        log(`old worker ${revision}: switched on again`);
      } catch {
        log(`old worker ${revision}: could NOT be switched on again`);
      }
    }
  }

  async function stopWorker() {
    let old = [];
    try {
      old = activeWorkers();
      for (const revision of old) {
        switchWorker('deactivate', revision);
        const gone = () => workerReplicas(revision, 'length(@)') === 0;
        await waitFor(`${revision} to stop`, STOP_TIMEOUT_MS, gone);
      }
    } catch (error) {
      startWorkerAgain(old);
      throw stopped(`the old worker did not stop (${reason(error)}). No migration was started.`);
    }
    log(`old worker stopped (${old.join(', ') || 'none was running'})`);
    return old;
  }

  /** Starts one run of the migrate job and waits. Returns its final status. */
  async function runJob(args) {
    const folder = mkdtempSync(join(tmpdir(), 'nexus-job-'));
    try {
      // JSON is valid YAML; the file is what `job start --yaml` takes to change the arguments of one run.
      const file = join(folder, 'job.yaml');
      writeFileSync(file, JSON.stringify(jobTemplate(readJob(), args)));
      const execution = az([
        'containerapp',
        'job',
        'start',
        ...app(n.job),
        '--yaml',
        file,
        '--query',
        'name',
        '--output',
        'tsv',
      ]).trim();
      log(`migrate job "${args[0]}" started: ${execution}`);
      const status = await waitFor(`the migrate job ${execution}`, JOB_TIMEOUT_MS, () => {
        const s = az([
          'containerapp',
          'job',
          'execution',
          'show',
          ...app(n.job),
          '--job-execution-name',
          execution,
          '--query',
          'properties.status',
          '--output',
          'tsv',
        ]).trim();
        return ['Succeeded', 'Failed', 'Stopped', 'Degraded'].includes(s) ? s : undefined;
      });
      log(`migrate job "${args[0]}": ${status}`);
      return status;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  async function updateApp(name, image, releaseId) {
    const suffix = `r${releaseId}`;
    // A name of its own for every release: without it, releasing the same image again makes no new revision.
    az(['containerapp', 'update', ...app(name), '--image', image, '--revision-suffix', suffix, '--output', 'none']);
    const revision = `${name}--${suffix}`;
    await waitFor(`${revision} to be ready`, READY_TIMEOUT_MS, () => {
      const state = readApp(name);
      return state.latest === revision && state.ready === revision;
    });
    log(`${name}: ${revision} is ready`);
    return revision;
  }

  async function assertWorkerStaysUp(revision) {
    await sleep(SETTLE_MS);
    const replicas = workerReplicas(
      revision,
      '[].{ready: properties.containers[0].ready, restarts: properties.containers[0].restartCount}',
    );
    if (replicas.length !== 1 || !replicas[0].ready || replicas[0].restarts > 0) {
      throw new ReleaseError('the new worker does not stay up: read its log');
    }
    log('the new worker runs without a restart');
  }

  async function smoke() {
    const { fqdn, env: variables } = readApp(n.api);
    const base = `https://${fqdn}`;
    const origin = entry(variables, 'CORS_ALLOWED_ORIGINS').value.split(',')[0];
    const expectStatus = async (path, status, headers = {}) => {
      const answer = await request(base + path, headers);
      if (answer.status !== status) {
        throw new ReleaseError(`${path} answered ${answer.status}, expected ${status}`);
      }
      return answer;
    };
    await expectStatus(HEALTH_PATH, 200);
    const refused = await expectStatus('/v1/me', 401, { Origin: origin });
    if (refused.allowOrigin !== origin) {
      throw new ReleaseError('the api does not allow the web origin (CORS_ALLOWED_ORIGINS)');
    }
    if (environment === 'prod') {
      await expectStatus('/docs', 404);
      await expectStatus('/openapi.json', 404);
    }
    log('smoke test: OK');
  }

  /** The web app has the API origin built in, so it must be the address of this environment's api. */
  function assertApiOrigin(apiOrigin, state) {
    const hosts = [state.api.fqdn, ...(state.api.customDomains ?? [])];
    if (!hosts.some((host) => apiOrigin === `https://${host}`)) {
      throw new ReleaseError(
        'WEB_API_ORIGIN is not an address of the api of this environment (release.md section 2)',
      );
    }
  }

  /** Stops the old worker, migrates and seeds. Once the job has started, the old worker never comes back. */
  async function migrateDatabase(image, confirm) {
    // An old worker would go on writing in the old shape during and after the migration (runbook.md 8).
    const old = await stopWorker();
    try {
      az(['containerapp', 'job', 'update', ...app(n.job), '--image', image, '--output', 'none']);
    } catch (error) {
      startWorkerAgain(old);
      throw stopped(
        `the migrate job did not get its image (${reason(error)}). No migration was started.`,
      );
    }
    const finalStatus = async (args) => {
      try {
        return await runJob(args);
      } catch (error) {
        return `unknown (${reason(error)})`;
      }
    };
    const migrated = await finalStatus([
      'migrate',
      ...(confirm ? [`--confirm-database=${confirm}`] : []),
    ]);
    if (migrated !== 'Succeeded') {
      // migrate() commits the new tables before it writes the marker and the grants, so a failed job can
      // leave a changed database. The old worker could then write wrong values, so it stays off.
      throw stopped(
        `the migrate job ended as: ${migrated}. The database MAY ALREADY BE CHANGED, so the old worker stays stopped. Read the log of the job, repair the cause and release again.`,
      );
    }
    const seeded = await finalStatus(['seed']);
    if (seeded !== 'Succeeded') {
      throw stopped(
        `the database is migrated, but the seed ended as: ${seeded}. The old worker does not fit the new database, so it stays stopped.`,
      );
    }
  }

  async function deploy(options) {
    const image = (name, value) => assertImage(name, value, options.registry);
    const images = {
      api: image('api', options.apiImage),
      worker: image('worker', options.workerImage),
      migrate: image('migrate', options.migrateImage),
    };
    if (!/^[a-z0-9-]{1,20}$/.test(options.releaseId ?? '')) {
      throw new ReleaseError('RELEASE_ID must be 1 to 20 lower-case letters, digits or "-"');
    }
    const confirm = options.confirmDatabase ?? '';
    if (confirm !== '' && !/^[A-Za-z0-9_-]{1,63}$/.test(confirm)) {
      throw new ReleaseError('CONFIRM_DATABASE must be the plain name of the database');
    }
    if (!options.apiOrigin) throw new ReleaseError('WEB_API_ORIGIN is missing');
    const state = check();
    assertApiOrigin(options.apiOrigin, state);
    log('images that run before this release (the way back, release.md section 4):');
    current();

    if (options.skipMigrations) {
      log('migrations skipped: this is a way back, the database keeps its newer schema');
    } else {
      await migrateDatabase(images.migrate, confirm);
    }

    try {
      const worker = await updateApp(n.worker, images.worker, options.releaseId);
      await assertWorkerStaysUp(worker);
      await updateApp(n.api, images.api, options.releaseId);
      await smoke();
    } catch (error) {
      throw stopped(reason(error));
    }
    log(`release ${options.releaseId} is live in ${environment}`);
  }

  return { check, current, deploy };
}

/* The real world: the Azure CLI, HTTP and the clock. */
const real = {
  az: (args) =>
    execFileSync('az', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 2 ** 24 }),
  request: async (url, headers) => {
    const answer = await fetch(url, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    return {
      status: answer.status,
      allowOrigin: answer.headers.get('access-control-allow-origin') ?? undefined,
    };
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (message) => console.log(message),
};

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) {
  const [command, environment] = argv.slice(2);
  try {
    const release = createRelease(real, environment);
    if (command === 'check') release.check();
    else if (command === 'current') release.current();
    else if (command === 'deploy') {
      await release.deploy({
        registry: env.REGISTRY_NAME,
        apiImage: env.API_IMAGE,
        workerImage: env.WORKER_IMAGE,
        migrateImage: env.MIGRATE_IMAGE,
        releaseId: env.RELEASE_ID,
        confirmDatabase: env.CONFIRM_DATABASE,
        skipMigrations: env.SKIP_MIGRATIONS === 'true',
        apiOrigin: env.WEB_API_ORIGIN,
      });
    } else throw new ReleaseError('usage: release.mjs <check|current|deploy> <dev|prod>');
  } catch (error) {
    // An error of the Azure CLI has the whole command in its message; its own text is already on stderr.
    console.error(
      error instanceof ReleaseError ? `STOPPED: ${error.message}` : 'STOPPED: an Azure CLI call failed',
    );
    exit(1);
  }
}
