// pnpm demo:check [--real]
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
//
// --real (P2-25-PREP, Q835): the same 12 checks on the real-content demo (nexus_demo_real): counts above 0, no
// fictional or synthetic name ("Sample project", "Synthetic"), the model source's last run ok or partial. A check
// whose part needs the Autodesk keys says SKIP, with the reason, when they are not in .env.demo; a SKIP is not a
// failure. Rooms say SKIP when there are none: no room reader exists yet (Q506).
import {
  apiOrigin,
  demoSwitches,
  DemoRefusal,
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

/** A check that cannot run in this setup (real mode without the keys, no room reader yet). Not a failure. */
function skip(name, reason) {
  results.push({ name, ok: true, skipped: true, reason });
  console.log(`SKIP  ${name}: ${reason}`);
}

/** Names the real-content demo must never show: the fictional sample projects and the synthetic content. */
const MADE_UP_NAME = /^(Sample project\b|Synthetic\b)/;
const madeUp = (names) => names.filter((n) => typeof n === 'string' && MADE_UP_NAME.test(n));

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
  const { real } = demoSwitches();
  const config = loadDemoConfig({ real, requireKeys: false });
  const state = readState();
  if (state?.mode !== undefined && state.mode !== config.mode) {
    throw new DemoRefusal([
      `the running demo is the ${state.mode} one; run pnpm demo:check${state.mode === 'real' ? ' --real' : ''}`,
    ]);
  }
  const noKeys = real && !config.secrets.autodesk;
  const keysMissing = 'the Autodesk keys are not in .env.demo yet (docs/runbooks/laptop-demo.md section 16)';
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
  const madeUpProjects = real ? madeUp(items.map((p) => p.name)) : [];
  record(
    'portfolio',
    projects.status === 200 && items.length > 0 && madeUpProjects.length === 0,
    projects.status !== 200
      ? statusText(projects)
      : madeUpProjects.length > 0
        ? `${madeUpProjects.length} fictional projects in the real-content demo (was it made by demo:reset --real?)`
        : `${items.length} projects`,
  );
  if (noKeys) {
    for (const name of ['project', 'site layout: buildings and levels', 'site layout: models', 'site layout: zones']) {
      skip(name, keysMissing);
    }
    skip('integration health: model source', keysMissing);
    return datomsCheck(api, token, state);
  }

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
    record(
      'project with a site layout',
      false,
      real
        ? 'no project lists the site_layout module: no project is linked to Forma yet; does each demo project\'s code equal its Forma job number (Q490)? See Admin, Integration health'
        : 'no project lists the site_layout module (was the content seeded?)',
    );
  } else {
    const one = await call(`${api}/v1/projects/${layoutProject.id}`, { token });
    record('project', one.status === 200, one.status === 200 ? undefined : statusText(one));
    const buildings = await call(`${api}/v1/projects/${layoutProject.id}/buildings`, { token });
    const list = buildings.json?.items ?? [];
    const levels = list.reduce((n, b) => n + (b.levels?.length ?? 0), 0);
    const outlines = list.filter((b) => b.shape?.footprint).length;
    const madeUpPlaces = real ? madeUp(list.flatMap((b) => [b.name, ...(b.levels ?? []).map((l) => l.name)])) : [];
    record(
      'site layout: buildings and levels',
      buildings.status === 200 && list.length > 0 && levels > 0 && madeUpPlaces.length === 0,
      buildings.status !== 200
        ? statusText(buildings)
        : madeUpPlaces.length > 0
          ? `${madeUpPlaces.length} synthetic names in the real-content demo`
          : `${list.length} buildings, ${levels} levels, ${outlines} outlines`,
    );
    const models = await call(`${api}/v1/projects/${layoutProject.id}/models`, { token });
    const modelItems = models.json?.items ?? [];
    const madeUpModels = real ? madeUp(modelItems.map((m) => m.name)) : [];
    record(
      'site layout: models',
      models.status === 200 && modelItems.length > 0 && madeUpModels.length === 0,
      models.status !== 200
        ? statusText(models)
        : madeUpModels.length > 0
          ? `${madeUpModels.length} synthetic models in the real-content demo`
          : `${modelItems.length} models with a current version`,
    );
    const zones = await call(`${api}/v1/projects/${layoutProject.id}/zones`, { token });
    const zoneItems = zones.json?.items ?? [];
    if (real && zones.status === 200 && zoneItems.length === 0) {
      skip('site layout: zones', 'no rooms: the worker has no room reader for Autodesk yet (Q506)');
    } else {
      const madeUpZones = real ? madeUp(zoneItems.map((z) => z.name)) : [];
      record(
        'site layout: zones',
        zones.status === 200 && zoneItems.length > 0 && madeUpZones.length === 0,
        zones.status !== 200
          ? statusText(zones)
          : madeUpZones.length > 0
            ? `${madeUpZones.length} synthetic rooms in the real-content demo`
            : `${zoneItems.length} zones`,
      );
    }
  }

  const bim = await call(`${api}/v1/admin/integrations/health?sourceSystem=autodesk_forma`, { token });
  const bimRun = bim.json?.jobs?.find((j) => j.job === 'bim_source_sync')?.lastRun;
  // Real content: a partial run (a page Autodesk did not answer, a walk left for later) still linked what it shows.
  const bimOk = bimRun?.status === 'ok' || (real && bimRun?.status === 'partial');
  record(
    'integration health: model source',
    bim.status === 200 && bimOk,
    bim.status !== 200
      ? statusText(bim)
      : bimRun
        ? `last run ${bimRun.status}, ${bimRun.details?.calls ?? 0} calls, ${bimRun.details?.notShownCount ?? 0} things not shown`
        : real
          ? 'no run yet (it runs when the worker starts; is the kill switch off? Q717)'
          : 'no run yet',
  );
  return datomsCheck(api, token, state);
}

/** DATOMS's catalogue run, on the fixtures or live (--live-datoms). */
async function datomsCheck(api, token, state) {
  const live = state?.liveDatoms === true;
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
    `integration health: DATOMS ${live ? 'live' : 'fixtures'}`,
    datoms.status === 200 && datomsRun !== undefined && datomsRun !== null && datomsRun.status !== 'failed',
    datoms.status !== 200 ? statusText(datoms) : datomsRun ? `catalogue run ${datomsRun.status}` : 'the worker has not run yet',
  );
}

main()
  .then(() => {
    const failed = results.filter((r) => !r.ok).length;
    const skipped = results.filter((r) => r.skipped).length;
    const skippedText = skipped > 0 ? ` (${skipped} skipped)` : '';
    console.log(
      failed === 0
        ? `\nAll ${results.length} checks passed${skippedText}.`
        : `\n${failed} of ${results.length} checks failed${skippedText}.`,
    );
    process.exit(failed === 0 && results.length > 0 ? 0 : 1);
  })
  .catch((error) => exitWithRefusal(error, 'check'));
