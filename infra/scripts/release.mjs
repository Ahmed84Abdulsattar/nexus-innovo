// Releases the api and worker images to one environment (S0-03). Used by .github/workflows/release.yml
// and, in an emergency, by hand from Azure Cloud Shell (docs/runbooks/release.md).
//
//   node infra/scripts/release.mjs check   <dev|prod>   read only: are the deployed settings safe?
//   node infra/scripts/release.mjs current <dev|prod>   read only: which images run now?
//   node infra/scripts/release.mjs deploy  <dev|prod>   the release
//
// deploy reads: API_IMAGE, WORKER_IMAGE, MIGRATE_IMAGE (full names with a digest), RELEASE_ID (becomes the
// revision name), CONFIRM_DATABASE (docs/12 section 6, normally empty), SKIP_MIGRATIONS=true (way back only).
//
// Order (runbook.md section 8): check the settings -> stop the old worker -> migrate -> seed -> new worker ->
// new api -> smoke test. The old api answers until the new one is ready. Any failure stops the release.
// No secret is read or printed: Key Vault values reach the apps by reference only.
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
  };
}

/** An image pinned by digest, in a Nexus registry: nothing else is ever released. */
export function assertImage(app, image) {
  const pattern = new RegExp(`^crnexus[a-z0-9]+\\.azurecr\\.io/nexus-${app}@sha256:[0-9a-f]{64}$`);
  if (!pattern.test(image ?? '')) {
    throw new ReleaseError(`the ${app} image must be a Nexus registry name with a sha256 digest`);
  }
  return image;
}

const entry = (variables, name) => variables.find((v) => v.name === name);

/**
 * The settings docs/12 section 6 wants asserted at deploy time. Returns the problems, empty when all is well.
 * Dev must never poll the full DATOMS fleet (ADR 0005): cloud dev runs on recorded answers, with at most a tenth
 * of the quota.
 */
export function settingProblems(environment, { api, worker, job }) {
  const problems = [];
  const expect = (ok, text) => {
    if (!ok) problems.push(text);
  };
  const value = (variables, name) => entry(variables, name)?.value;

  for (const [app, variables] of Object.entries({ api: api.env, worker: worker.env, job: job.env })) {
    expect(value(variables, 'APP_ENV') === environment, `${app}: APP_ENV must be ${environment}`);
    expect(entry(variables, 'AUTH_MODE') === undefined, `${app}: AUTH_MODE must not be set`);
  }

  const origins = (value(api.env, 'CORS_ALLOWED_ORIGINS') ?? '').split(',');
  expect(
    origins.every((o) => /^https:\/\/[a-z0-9.-]+$/.test(o) && !o.includes('localhost')),
    'api: CORS_ALLOWED_ORIGINS must hold exact https origins',
  );
  expect(value(api.env, 'TRUST_PROXY') === '1', 'api: TRUST_PROXY must be 1');
  expect(
    Boolean(entry(api.env, 'DATABASE_URL')?.secretRef),
    'api: DATABASE_URL must be a Key Vault reference',
  );
  expect(
    api.targetPort === API_PORT,
    `api: the ingress port must be ${API_PORT}. It still runs the placeholder image: do the first deploy with Bicep (azure-environment.md 4.1)`,
  );

  expect(
    Boolean(entry(worker.env, 'WORKER_DATABASE_URL')?.secretRef),
    'worker: WORKER_DATABASE_URL must be a Key Vault reference',
  );
  expect(
    worker.minReplicas === 1 && worker.maxReplicas === 1,
    'worker: it must have exactly 1 replica',
  );
  const ceiling = Number(value(worker.env, 'DATOMS_MAX_SHARE_CEILING') ?? NaN);
  const live = value(worker.env, 'DATOMS_LIVE');
  if (environment === 'prod') {
    expect(ceiling === 1, 'worker: DATOMS_MAX_SHARE_CEILING must be 1 in prod');
    expect(live === 'true', 'worker: DATOMS_LIVE must be true in prod');
  } else {
    expect(
      ceiling > 0 && ceiling <= 0.1,
      'worker: DATOMS_MAX_SHARE_CEILING must be 0.1 or less in dev (ADR 0005)',
    );
    expect(live === 'false', 'worker: DATOMS_LIVE must be false in dev (ADR 0005, Q77)');
    expect(
      entry(worker.env, 'DATOMS_EVENTS_NONPROD') === undefined,
      'worker: DATOMS_EVENTS_NONPROD must not be set in dev (ADR 0015)',
    );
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
      '{env: properties.template.containers[0].env, image: properties.template.containers[0].image, minReplicas: properties.template.scale.minReplicas, maxReplicas: properties.template.scale.maxReplicas, targetPort: properties.configuration.ingress.targetPort, fqdn: properties.configuration.ingress.fqdn, customDomains: properties.configuration.ingress.customDomains[].name, latest: properties.latestRevisionName, ready: properties.latestReadyRevisionName}',
    ]);
  const readJob = () =>
    json(['containerapp', 'job', 'show', ...app(n.job), '--query', 'properties.template']);

  function readState() {
    const job = readJob();
    return { api: readApp(n.api), worker: readApp(n.worker), job: job.containers[0] };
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

  async function stopWorker() {
    const revisions = json([
      'containerapp',
      'revision',
      'list',
      ...app(n.worker),
      '--query',
      '[?properties.active].name',
    ]);
    for (const revision of revisions) {
      az(['containerapp', 'revision', 'deactivate', ...app(n.worker), '--revision', revision, '--output', 'none']);
      await waitFor(`${revision} to stop`, STOP_TIMEOUT_MS, () => {
        const replicas = json([
          'containerapp',
          'replica',
          'list',
          ...app(n.worker),
          '--revision',
          revision,
          '--query',
          'length(@)',
        ]);
        return replicas === 0;
      });
    }
    log(`old worker stopped (${revisions.join(', ') || 'none was running'})`);
    return revisions;
  }

  function startWorkerAgain(revisions) {
    for (const revision of revisions) {
      az(['containerapp', 'revision', 'activate', ...app(n.worker), '--revision', revision, '--output', 'none']);
    }
    log(`old worker started again (${revisions.join(', ')})`);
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
    const replicas = json([
      'containerapp',
      'replica',
      'list',
      ...app(n.worker),
      '--revision',
      revision,
      '--query',
      '[].{ready: properties.containers[0].ready, restarts: properties.containers[0].restartCount}',
    ]);
    if (replicas.length !== 1 || !replicas[0].ready || replicas[0].restarts > 0) {
      throw new ReleaseError('the new worker does not stay up: read its logs (release.md section 5)');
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

  async function deploy(options) {
    const images = {
      api: assertImage('api', options.apiImage),
      worker: assertImage('worker', options.workerImage),
      migrate: assertImage('migrate', options.migrateImage),
    };
    if (!/^[a-z0-9-]{1,20}$/.test(options.releaseId ?? '')) {
      throw new ReleaseError('RELEASE_ID must be 1 to 20 lower-case letters, digits or "-"');
    }
    const confirm = options.confirmDatabase ?? '';
    if (confirm !== '' && !/^[A-Za-z0-9_-]{1,63}$/.test(confirm)) {
      throw new ReleaseError('CONFIRM_DATABASE must be the plain name of the database');
    }
    const state = check();
    if (options.apiOrigin) assertApiOrigin(options.apiOrigin, state);
    log('images that run before this release (the way back, release.md section 4):');
    current();

    if (options.skipMigrations) {
      log('migrations skipped: this is a way back, the database keeps its newer schema');
    } else {
      // An old worker would go on writing in the old shape during and after the migration (runbook.md 8).
      const old = await stopWorker();
      let status;
      try {
        az(['containerapp', 'job', 'update', ...app(n.job), '--image', images.migrate, '--output', 'none']);
        status = await runJob(['migrate', ...(confirm ? [`--confirm-database=${confirm}`] : [])]);
      } catch (error) {
        // Nobody knows how far it got, so the old worker stays off.
        throw new ReleaseError(
          `the migration did not finish: ${error.message}. The worker is STOPPED. Look at the job first (release.md section 5).`,
        );
      }
      if (status !== 'Succeeded') {
        // All pending migrations are one transaction: a failed run changed nothing, so the old worker fits.
        startWorkerAgain(old);
        throw new ReleaseError('the migration failed: the old api and the old worker keep running');
      }
      if ((await runJob(['seed'])) !== 'Succeeded') {
        throw new ReleaseError(
          'the migration is done but the seed failed. The worker is STOPPED, because the old one does not fit the new schema (release.md section 5).',
        );
      }
    }

    const worker = await updateApp(n.worker, images.worker, options.releaseId);
    await assertWorkerStaysUp(worker);
    await updateApp(n.api, images.api, options.releaseId);
    await smoke();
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
