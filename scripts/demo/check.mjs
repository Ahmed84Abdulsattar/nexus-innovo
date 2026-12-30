// pnpm demo:check
// The self-check of a running demo (P2-24, docs/runbooks/laptop-demo.md). It asks the demo's own API and web app
// on this machine, and prints one line per check: PASS or FAIL and a short reason. It prints no token, no key and
// no address with a login, and never the body of an answer. Exit 0 when every check passed, 1 otherwise.
//
//   api live / api ready   GET /health/live and /health/ready
//   worker                 the worker process demo:start started is running, and has run on the DATOMS fixtures
//   web                    the web app serves its first page
//   sign-in                the dev sign-in gives a token (POST /v1/dev/token, user "admin")
//   portfolio              GET /v1/projects lists projects
//   project                GET /v1/projects/{id} of a project whose tab list has the site layout
//   site layout            its buildings (with levels), models and zones, as the worker synced them
//   integration health     the model source's last run is ok, and lists what it could not show; DATOMS's catalogue ran
import {
  apiOrigin,
  exitWithRefusal,
  isOurProcess,
  loadDemoConfig,
  readState,
  secondsFromEnv,
  sleep,
  webOrigin,
} from './lib.mjs';

const WAIT_MS = secondsFromEnv(process.env.DEMO_CHECK_WAIT_SECONDS, 120) * 1000;
const results = [];

function record(name, ok, reason) {
  results.push({ name, ok, reason });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${reason ? `: ${reason}` : ''}`);
}

/** One request. Returns `{ status, json }`; never throws, never prints the body. */
async function call(url, { token, method = 'GET', body, accept = 'application/json' } = {}) {
  try {
    const res = await fetch(url, {
      method,
      signal: AbortSignal.timeout(15_000),
      headers: {
        accept,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  } catch (error) {
    return { status: 0, json: undefined, text: '', error: error?.name ?? 'error' };
  }
}

const statusText = (r) => (r.status === 0 ? `no answer (${r.error})` : `HTTP ${r.status}`);

async function main() {
  const config = loadDemoConfig();
  const state = readState();
  const ports = state?.ports ?? config.ports;
  const api = apiOrigin({ ports });
  const web = webOrigin({ ports });

  const live = await call(`${api}/health/live`);
  record('api live', live.status === 200, live.status === 200 ? undefined : statusText(live));
  const ready = await call(`${api}/health/ready`);
  record('api ready (database)', ready.status === 200, ready.status === 200 ? undefined : statusText(ready));

  const worker = state?.processes?.find((p) => p.name === 'worker');
  record(
    'worker process',
    worker !== undefined && isOurProcess(worker),
    worker === undefined ? 'not started by pnpm demo:start' : isOurProcess(worker) ? undefined : 'not running',
  );

  // As a browser asks for it: the dev server answers the page only to a request that accepts HTML.
  const page = await call(`${web}/`, { accept: 'text/html' });
  record(
    'web app',
    page.status === 200 && /<div id="root"/.test(page.text),
    page.status === 200 ? undefined : statusText(page),
  );

  const signIn = await call(`${api}/v1/dev/token`, { method: 'POST', body: { user: 'admin' } });
  const token = signIn.status === 200 ? signIn.json?.accessToken : undefined;
  record('dev sign-in', typeof token === 'string' && token !== '', token ? undefined : statusText(signIn));
  if (!token) return;

  const projects = await call(`${api}/v1/projects?limit=100`, { token });
  const items = projects.json?.items ?? [];
  record(
    'portfolio',
    projects.status === 200 && items.length > 0,
    projects.status === 200 ? `${items.length} projects` : statusText(projects),
  );

  // A project whose tab list has the site layout: found from the answers, no project is named here.
  let layoutProject;
  for (const item of items) {
    const modules = await call(`${api}/v1/projects/${item.id}/modules`, { token });
    if (modules.json?.modules?.some((m) => m.key === 'site_layout')) {
      layoutProject = item;
      break;
    }
  }
  if (!layoutProject) {
    record('project with a site layout', false, 'no project lists the site_layout module (was the content seeded?)');
  } else {
    const one = await call(`${api}/v1/projects/${layoutProject.id}`, { token });
    record('project', one.status === 200, one.status === 200 ? undefined : statusText(one));
    const buildings = await call(`${api}/v1/projects/${layoutProject.id}/buildings`, { token });
    const list = buildings.json?.items ?? [];
    const levels = list.reduce((n, b) => n + (b.levels?.length ?? 0), 0);
    const outlines = list.filter((b) => b.shape?.footprint).length;
    record(
      'site layout: buildings and levels',
      buildings.status === 200 && list.length > 0 && levels > 0,
      buildings.status === 200 ? `${list.length} buildings, ${levels} levels, ${outlines} outlines` : statusText(buildings),
    );
    const models = await call(`${api}/v1/projects/${layoutProject.id}/models`, { token });
    const modelItems = models.json?.items ?? [];
    record(
      'site layout: models',
      models.status === 200 && modelItems.length > 0,
      models.status === 200 ? `${modelItems.length} models with a current version` : statusText(models),
    );
    const zones = await call(`${api}/v1/projects/${layoutProject.id}/zones`, { token });
    const zoneItems = zones.json?.items ?? [];
    record(
      'site layout: zones',
      zones.status === 200 && zoneItems.length > 0,
      zones.status === 200 ? `${zoneItems.length} zones` : statusText(zones),
    );
  }

  const bim = await call(`${api}/v1/admin/integrations/health?sourceSystem=autodesk_forma`, { token });
  const bimRun = bim.json?.jobs?.find((j) => j.job === 'bim_source_sync')?.lastRun;
  record(
    'integration health: model source',
    bim.status === 200 && bimRun?.status === 'ok',
    bim.status !== 200
      ? statusText(bim)
      : bimRun
        ? `last run ${bimRun.status}, ${bimRun.details?.notShownCount ?? 0} things not shown`
        : 'no run yet',
  );

  // The worker runs the DATOMS catalogue on the fixtures when it starts; give it a moment on a slow laptop.
  const deadline = Date.now() + WAIT_MS;
  let datomsRun;
  let datoms;
  for (;;) {
    datoms = await call(`${api}/v1/admin/integrations/health`, { token });
    datomsRun = datoms.json?.jobs?.find((j) => j.job === 'catalogue_sync')?.lastRun;
    if (datomsRun || datoms.status !== 200 || Date.now() > deadline) break;
    await sleep(3000);
  }
  record(
    'integration health: DATOMS fixtures',
    datoms.status === 200 && datomsRun !== undefined && datomsRun !== null && datomsRun.status !== 'failed',
    datoms.status !== 200 ? statusText(datoms) : datomsRun ? `catalogue run ${datomsRun.status}` : 'the worker has not run yet',
  );
}

main()
  .then(() => {
    const failed = results.filter((r) => !r.ok).length;
    console.log(failed === 0 ? `\nAll ${results.length} checks passed.` : `\n${failed} of ${results.length} checks failed.`);
    process.exit(failed === 0 && results.length > 0 ? 0 : 1);
  })
  .catch((error) => exitWithRefusal(error, 'check'));
