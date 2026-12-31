/* eslint-disable @typescript-eslint/no-explicit-any -- the Autodesk viewer is a script without types */
import {
  elevationFactor,
  matchLevels,
  pathClass,
  refreshMargin,
  type ViewerFloor,
} from '../../../src/spike/shared/checks.js';
import {
  boxPlanCorners,
  compareCorners,
  lessOffset,
  metresPerPixel,
  tilesFor,
  toView,
  viewFor,
  worldImageryTile,
} from '../../../src/spike/shared/geo.js';
import type {
  LonLat,
  PageConfig,
  PageLevel,
  PageStage,
  SpikePageResult,
} from '../../../src/spike/shared/types.js';

/**
 * THE SPIKE PAGE (P2-41a-PREP). One model, one viewer version, the checks a person makes with their eyes:
 *
 * 1. Floor isolation by OUR level list (Nexus's, from AECModelData.json) through `Autodesk.AEC.LevelsExtension`,
 *    matched by guid as the frontend will; each floor's height against its elevation (S7), and a person's look.
 * 2. The flip to each sheet or plan view of the model.
 * 3. S10(a): each corner of metadata.json's box, less the viewer's global offset, through the public
 *    `Autodesk.Geolocation` `lmvToLonLat`, against our `placeAutodeskBox` outline: within a metre.
 * 4. S10(b): our outline on ArcGIS's World Imagery tiles (no SDK, the tiles only), and a person's verdict.
 * 5. What the page saw: every host (resource timing), every WebSocket, the requests of one opening, the viewer's
 *    token calls (its own refresh margin), the time to the first picture.
 *
 * The viewer script is loaded from Autodesk's CDN at run time, at the version the run names (`7.*` pinned, `8.*`
 * preview): nothing of it is in this repository. The results go to the bench server, which writes them to
 * `out/spike/` on this machine.
 */

type Av = any;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const started = performance.now();
const since = (): number => Math.round(performance.now() - started);
const errors: string[] = [];
const sockets = new Set<string>();

// The instrumentation comes first, before any script of Autodesk's runs.
window.addEventListener('error', (event) => errors.push(String(event.message).slice(0, 300)));
window.addEventListener('unhandledrejection', (event) =>
  errors.push(String((event.reason as Error)?.message ?? event.reason).slice(0, 300)),
);
{
  const Native = window.WebSocket;
  const Wrapped = function (this: unknown, url: string | URL, protocols?: string | string[]) {
    try {
      const u = new URL(String(url));
      sockets.add(`${u.protocol}//${u.host}${u.pathname.split('/').slice(0, 3).join('/')}`);
    } catch {
      sockets.add('(not an address)');
    }
    return new Native(url, protocols);
  } as unknown as typeof WebSocket;
  Object.assign(Wrapped, Native);
  (Wrapped as any).prototype = Native.prototype;
  window.WebSocket = Wrapped;
}
performance.setResourceTimingBufferSize?.(20_000);

async function getJson<T>(address: string): Promise<T> {
  const response = await fetch(address, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`${address.split('?')[0]} answered ${response.status}`);
  return (await response.json()) as T;
}

function status(text: string): void {
  $('status').textContent = text;
}

function button(text: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'btn';
  b.type = 'button';
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function loadScript(base: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = `${base}/style.min.css`;
    document.head.append(style);
    const script = document.createElement('script');
    script.src = `${base}/viewer3D.min.js`;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('The Autodesk viewer script could not be loaded.'));
    document.head.append(script);
  });
}

const within = <T>(work: Promise<T>, ms: number, what: string): Promise<T> =>
  Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms)),
  ]);

/** The run's nonce, from the page's own address: the token route answers only with it. */
const RUN_NONCE = new URLSearchParams(location.search).get('run') ?? '';
/** The result so far, and whether it was saved: a page that stops early still saves what it has. */
let current: SpikePageResult | null = null;
let saved = false;
/** The step the page is at: recorded as `stoppedAt` when it stops. */
let stage: PageStage = 'script';

function postResult(result: SpikePageResult): Promise<Response> {
  saved = true;
  return fetch('/api/spike/results', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(result),
  });
}

async function main(): Promise<void> {
  const config = await getJson<PageConfig>('/api/spike/config');
  const result: SpikePageResult = {
    label: config.label,
    viewerKey: config.viewerKey,
    viewerRequested: config.viewerVersion,
    viewerLoaded: null,
    format: config.format,
    stoppedAt: null,
    tokenChoice: config.tokenChoice,
    savedAt: '',
    userAgent: navigator.userAgent,
    timings: {},
    token: { calls: [], refreshMarginS: null },
    model: {},
    levels: { extensionLoaded: false, floors: [], rows: [] },
    sheets: { rows: [] },
    s10a: { hasGeolocationData: null, boxFrom: null, corners: [], maxDistanceM: null },
    s10b: { verdict: null, note: '' },
    network: { hosts: [], webSockets: [], openingRequests: {} },
    rooms: { categoryWithGeometry: null, objects: null },
    errors,
  };
  current = result;
  $('viewer-version').textContent = `viewer ${config.viewerVersion} (${config.viewerKey})`;

  const base = `https://developer.api.autodesk.com/modelderivative/v2/viewers/${config.viewerVersion}`;
  // A version that does not exist (or no network) ends this viewer's run at once: the minimal result is saved.
  await within(loadScript(base), 60_000, 'The Autodesk viewer script did not load within 60 s.');
  result.timings.scriptMs = since();
  const Autodesk: Av = (window as any).Autodesk;
  const THREE: Av = (window as any).THREE;
  const AV: Av = Autodesk.Viewing;
  result.viewerLoaded =
    typeof (window as any).LMV_VIEWER_VERSION === 'string'
      ? (window as any).LMV_VIEWER_VERSION
      : null;
  $('viewer-version').textContent =
    `viewer ${result.viewerLoaded ?? '?'} (${config.viewerKey}, asked ${config.viewerVersion})`;

  const svf2 = config.format === 'svf2';
  const emea = config.region.toUpperCase() !== 'US';
  stage = 'viewer';
  await new Promise<void>((resolve) =>
    AV.Initializer(
      {
        env: svf2 ? 'AutodeskProduction2' : 'AutodeskProduction',
        api: (svf2 ? 'streamingV2' : 'derivativeV2') + (emea ? '_EU' : ''),
        getAccessToken: (done: (token: string, seconds: number) => void) => {
          const address = `/api/spike/token?run=${encodeURIComponent(RUN_NONCE)}&choice=${encodeURIComponent(config.tokenChoice)}`;
          getJson<{ access_token: string; expires_in: number }>(address)
            .then((token) => {
              result.token.calls.push({ atMs: since(), expiresInS: token.expires_in });
              result.token.refreshMarginS = refreshMargin(result.token.calls);
              done(token.access_token, token.expires_in);
            })
            .catch((error: unknown) => errors.push(`token: ${(error as Error).message}`));
        },
      },
      () => resolve(),
    ),
  );

  const viewer: Av = new AV.GuiViewer3D($('view'));
  viewer.start();
  const once = (event: string, ms = 300_000): Promise<Av> =>
    within(
      new Promise((resolve) => {
        const handler = (payload: Av) => {
          viewer.removeEventListener(event, handler);
          resolve(payload);
        };
        viewer.addEventListener(event, handler);
      }),
      ms,
      `${event} did not come`,
    );

  stage = 'document';
  status('Opening the model…');
  const doc: Av = await within(
    new Promise((resolve, reject) =>
      AV.Document.load(`urn:${config.urn}`, resolve, (code: unknown) =>
        reject(new Error(`Document.load failed: ${String(code)}`)),
      ),
    ),
    120_000,
    'the document did not load',
  );
  const root = doc.getRoot();
  const default3d = root.getDefaultGeometry();
  const firstPixelEvent: string | undefined = AV.RENDER_FIRST_PIXEL;
  const firstPixel = firstPixelEvent
    ? once(firstPixelEvent).then(() => (result.timings.firstPixelMs = since()))
    : null;
  const geometry = once(AV.GEOMETRY_LOADED_EVENT);
  let model: Av = await viewer.loadDocumentNode(doc, default3d);
  await geometry;
  result.timings.geometryLoadedMs = since();
  await firstPixel?.catch(() => undefined);
  result.timings.firstPixelMs ??= result.timings.geometryLoadedMs;
  // The requests of ONE OPENING: everything the page asked for up to the full geometry (Q527).
  result.network.openingRequests = countClasses(
    performance.getEntriesByType('resource') as PerformanceResourceTiming[],
  );
  $('times').textContent =
    `first picture ${(result.timings.firstPixelMs / 1000).toFixed(1)} s · geometry ${(result.timings.geometryLoadedMs / 1000).toFixed(1)} s`;

  const offset = model.getGlobalOffset?.() as { x: number; y: number; z: number } | undefined;
  const globalOffset: [number, number, number] = offset
    ? [offset.x, offset.y, offset.z]
    : [0, 0, 0];
  const up = model.getUpVector?.();
  result.model = {
    ...(typeof model.getUnitScale === 'function' ? { unitScale: model.getUnitScale() } : {}),
    ...(typeof model.getDisplayUnit === 'function'
      ? { displayUnit: String(model.getDisplayUnit()) }
      : {}),
    ...(Array.isArray(up) ? { upVector: up as [number, number, number] } : {}),
    globalOffset,
    metadata: pick(model.getData?.()?.metadata, [
      'georeference',
      'custom values',
      'distance unit',
      'world up vector',
    ]),
  };

  // --- 1. Floors -----------------------------------------------------------------------------------------------
  stage = 'levels';
  status('Loading the levels extension…');
  let levels: Av = null;
  try {
    levels = await viewer.loadExtension('Autodesk.AEC.LevelsExtension', { doNotCreateUI: false });
    result.levels.extensionLoaded = true;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !(levels.floorSelector?.floorData?.length > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    result.timings.levelsReadyMs = since();
    const floors: ViewerFloor[] = (levels.floorSelector?.floorData ?? []).map((f: Av) => ({
      ...(typeof f.name === 'string' ? { name: f.name } : {}),
      ...(typeof f.guid === 'string' ? { guid: f.guid } : {}),
      ...(typeof f.zMin === 'number' ? { zMin: f.zMin } : {}),
      ...(typeof f.zMax === 'number' ? { zMax: f.zMax } : {}),
    }));
    result.levels.floors = floors;
    result.levels.rows = matchLevels(config.levels, floors, globalOffset[2], config.metresPerUnit);
  } catch (error) {
    result.levels.error = (error as Error).message;
  }
  renderLevels(result.levels.rows, levels, config);
  $('all-floors').addEventListener('click', () =>
    levels?.floorSelector?.selectFloor?.(undefined, true),
  );
  const factor = elevationFactor(result.levels.rows, config.levels, globalOffset[2]);
  if (factor !== null) errors.push(`note: floors / elevations factor ${factor.toFixed(4)} (Q503)`);
  stage = 'checks';

  // --- 2. Sheets and plan views ---------------------------------------------------------------------------------
  result.sheets.rows = config.sheets.map((s) => ({
    guid: s.guid,
    name: s.name,
    levelGuids: s.levelGuids,
    opened: false,
  }));
  const sheetsBox = $('sheets');
  for (const row of result.sheets.rows) {
    const line = document.createElement('div');
    line.className = 'row';
    const name = document.createElement('span');
    name.textContent = `${row.name}${row.levelGuids.length ? ` · ${row.levelGuids.length} level(s)` : ''}`;
    line.append(
      name,
      button('Open', () => {
        const node = root.findByGuid(row.guid);
        if (!node) {
          row.error = 'not in the document';
          return;
        }
        const t = performance.now();
        const loaded = once(AV.GEOMETRY_LOADED_EVENT, 120_000);
        viewer.unloadModel(model);
        viewer
          .loadDocumentNode(doc, node)
          .then((m: Av) => loaded.then(() => m))
          .then((m: Av) => {
            model = m;
            row.opened = true;
            row.ms = Math.round(performance.now() - t);
            status(`${row.name} opened in ${(row.ms / 1000).toFixed(1)} s`);
          })
          .catch((error: Error) => (row.error = error.message));
      }),
      verdictButtons((ok) => (row.looksRight = ok)),
    );
    sheetsBox.append(line);
  }
  if (result.sheets.rows.length === 0) sheetsBox.textContent = 'The model has no 2D viewable.';
  $('back-3d').addEventListener('click', () => {
    const loaded = once(AV.GEOMETRY_LOADED_EVENT, 120_000);
    viewer.unloadModel(model);
    viewer.loadDocumentNode(doc, default3d).then((m: Av) => loaded.then(() => (model = m)));
  });

  // --- 3. S10(a) -------------------------------------------------------------------------------------------------
  try {
    const geo: Av = await viewer.loadExtension('Autodesk.Geolocation');
    result.s10a.hasGeolocationData =
      typeof geo.hasGeolocationData === 'function' ? Boolean(geo.hasGeolocationData()) : null;
    if (!config.box || !config.ring) {
      result.s10a.error = 'the measure has no box or no outline';
    } else {
      result.s10a.boxFrom = 'measure';
      const viewerCorners = boxPlanCorners(config.box).map((corner) => {
        const [x, y, z] = lessOffset(corner, globalOffset);
        const answer = geo.lmvToLonLat(new THREE.Vector3(x, y, z));
        return answer && Number.isFinite(answer.x) && Number.isFinite(answer.y)
          ? ([answer.x, answer.y] as LonLat)
          : null;
      });
      const compared = compareCorners(config.ring.slice(0, 4) as LonLat[], viewerCorners);
      result.s10a.corners = compared.corners;
      result.s10a.maxDistanceM = compared.maxDistanceM;
    }
  } catch (error) {
    result.s10a.error = (error as Error).message;
  }
  $('s10a').textContent =
    result.s10a.maxDistanceM === null
      ? `No comparison: ${result.s10a.error ?? 'the viewer gave no corner'} (hasGeolocationData ${String(result.s10a.hasGeolocationData)}).`
      : `Largest corner distance ${result.s10a.maxDistanceM.toFixed(3)} m: ${result.s10a.maxDistanceM <= 1 ? 'PASS' : 'FAIL'}.`;

  // --- 4. S10(b) -------------------------------------------------------------------------------------------------
  drawMap(config);
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-s10b]')) {
    b.addEventListener('click', () => {
      result.s10b.verdict = b.dataset.s10b as SpikePageResult['s10b']['verdict'];
      for (const other of document.querySelectorAll('[data-s10b]'))
        other.classList.toggle('chosen', other === b);
    });
  }

  // --- 5. Rooms (Q506) -------------------------------------------------------------------------------------------
  try {
    const found = await new Promise<{ name: string; ids: number[] } | null>((resolve) => {
      const names = ['Revit Rooms', 'Rooms', 'Revit Areas', 'Revit Spaces'];
      const next = (i: number): void => {
        const name = names[i];
        if (name === undefined) return resolve(null);
        model.search(
          name,
          (ids: number[]) => (ids.length > 0 ? resolve({ name, ids }) : next(i + 1)),
          () => next(i + 1),
          ['Category'],
          { searchHidden: true },
        );
      };
      next(0);
    });
    if (found) {
      const tree = model.getInstanceTree?.();
      let withGeometry = 0;
      for (const id of found.ids) {
        let fragments = 0;
        tree?.enumNodeFragments(id, () => (fragments += 1), true);
        if (fragments > 0) withGeometry += 1;
      }
      result.rooms = {
        categoryWithGeometry: withGeometry > 0 ? found.name : null,
        objects: withGeometry,
      };
    }
  } catch {
    // Not found: stays null.
  }

  status('Ready: isolate the floors, open the sheets, judge the map, then save.');
  const save = $<HTMLButtonElement>('save');
  save.disabled = false;
  save.addEventListener('click', () => {
    result.s10b.note = $<HTMLTextAreaElement>('s10b-note').value.trim().slice(0, 500);
    result.savedAt = new Date().toISOString();
    result.network.hosts = hostsOf(
      performance.getEntriesByType('resource') as PerformanceResourceTiming[],
    );
    result.network.webSockets = [...sockets].sort();
    postResult(result)
      .then((r) => status(r.ok ? `Saved at ${result.savedAt}.` : `Not saved: ${r.status}`))
      .catch((error: Error) => status(`Not saved: ${error.message}`));
  });
  (window as any).__spikeResult = result;
}

function verdictButtons(set: (ok: boolean) => void): HTMLElement {
  const box = document.createElement('div');
  box.className = 'verdict';
  const yes = button('✔', () => {
    set(true);
    yes.classList.add('chosen');
    no.classList.remove('chosen');
  });
  const no = button('✘', () => {
    set(false);
    no.classList.add('chosen');
    yes.classList.remove('chosen');
  });
  yes.title = 'Looks right';
  no.title = 'Looks wrong';
  box.append(yes, no);
  return box;
}

function renderLevels(rows: PageLevel[], levels: Av, config: PageConfig): void {
  const box = $('levels');
  if (rows.length === 0) {
    box.textContent =
      config.levels.length === 0
        ? 'The measure has no level list.'
        : 'The extension gave no floor.';
    return;
  }
  for (const row of rows) {
    const line = document.createElement('div');
    line.className = 'row';
    const name = document.createElement('span');
    const delta = row.deltaM === undefined ? '' : ` · Δ ${row.deltaM.toFixed(3)} m`;
    name.textContent = `${row.name} (${row.matchedBy})${delta}`;
    name.className = row.matchedBy === 'guid' ? 'ok' : 'bad';
    line.append(
      name,
      button('Isolate', () => {
        const floors: Av[] = levels?.floorSelector?.floorData ?? [];
        const index = floors.findIndex((f: Av) =>
          row.matchedBy === 'guid' ? f.guid === row.guid : f.name === row.floorName,
        );
        if (index < 0) return;
        const t = performance.now();
        levels.floorSelector.selectFloor(index, true);
        requestAnimationFrame(() =>
          requestAnimationFrame(() => (row.isolateMs = Math.round(performance.now() - t))),
        );
      }),
      verdictButtons((ok) => (row.isolationLooksRight = ok)),
    );
    box.append(line);
  }
}

function drawMap(config: PageConfig): void {
  const map = $('map');
  $('map-attribution').textContent = `Imagery: ${config.basemap.attribution}`;
  const ring = (config.ring ?? []) as LonLat[];
  if (ring.length < 3) {
    map.textContent = 'No outline to show (the measure placed none).';
    return;
  }
  const view = viewFor(ring, map.clientWidth || 380, map.clientHeight || 300);
  for (const tile of tilesFor(view)) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = worldImageryTile(tile.z, tile.y, tile.x);
    img.style.left = `${tile.left}px`;
    img.style.top = `${tile.top}px`;
    map.append(img);
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', String(view.width));
  svg.setAttribute('height', String(view.height));
  const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
  polygon.setAttribute('points', ring.map((p) => toView(p, view).join(',')).join(' '));
  polygon.setAttribute('fill', 'rgba(158,243,238,0.15)');
  polygon.setAttribute('stroke', '#9ef3ee');
  polygon.setAttribute('stroke-width', '2');
  svg.append(polygon);
  map.append(svg);
  const lat = ring[0]?.[1] ?? 0;
  $('map-scale').textContent =
    `Zoom ${view.z}: ${metresPerPixel(lat, view.z).toFixed(2)} m per pixel.`;
}

function hostsOf(
  entries: readonly PerformanceResourceTiming[],
): SpikePageResult['network']['hosts'] {
  const byHost = new Map<string, { kinds: Set<string>; count: number }>();
  for (const entry of entries) {
    let host: string;
    try {
      host = new URL(entry.name).host;
    } catch {
      continue;
    }
    const one = byHost.get(host) ?? { kinds: new Set<string>(), count: 0 };
    one.kinds.add(entry.initiatorType);
    one.count += 1;
    byHost.set(host, one);
  }
  return [...byHost.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([host, v]) => ({ host, kinds: [...v.kinds].sort(), count: v.count }));
}

function countClasses(entries: readonly PerformanceResourceTiming[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of entries) {
    if (entry.name.startsWith(location.origin)) continue;
    const cls = pathClass(entry.name);
    out[cls] = (out[cls] ?? 0) + 1;
  }
  return out;
}

function pick(value: unknown, keys: readonly string[]): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) if (key in value) out[key] = (value as Record<string, unknown>)[key];
  return out;
}

main().catch((error: unknown) => {
  errors.push((error as Error)?.message ?? String(error));
  status(`Stopped: ${(error as Error)?.message ?? String(error)}`);
  // Save what there is (viewerLoaded stays null when the script never loaded), so spike:page moves on.
  if (current && !saved) {
    current.stoppedAt = stage;
    current.savedAt = new Date().toISOString();
    current.network.hosts = hostsOf(
      performance.getEntriesByType('resource') as PerformanceResourceTiming[],
    );
    current.network.webSockets = [...sockets].sort();
    postResult(current)
      .then((r) => status(`Stopped, and saved what there was: ${r.status}.`))
      .catch(() => undefined);
  }
});
