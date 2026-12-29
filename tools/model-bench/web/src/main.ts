import './style.css';
import { benchFloorIndex, storeyZ } from './cut';
import {
  fetchJson,
  type BenchMark,
  type BenchViewer,
  type ModelEntry,
  type OrbitStats,
  type PickedElement,
  type RouteId,
  type ViewerHost,
} from './viewer-api';

/**
 * THE BENCH PAGE. One page, two viewers, the same controls: the floor list, the floor cut, "Show all", and a click
 * for an element's properties.
 *
 * The address chooses what is shown: `?model=<id>&route=a|b`, and optionally `&anim=<ms>` (how long the lift
 * takes when a person clicks a floor; 0 turns it off), `&beat=1` (the runner's heartbeat, see style.css) and `&urn=<urn>` (route A on a URN that is not in the bench's own list, such as a real
 * Forma model). Changing the model or the route loads the page again, so every load starts from nothing.
 *
 * `window.__bench` is what the measurement runner drives. It does only what a person can do with the controls.
 */

interface BenchApi {
  route: RouteId | null;
  modelId: string | null;
  engine: string | null;
  /** Set when the page failed. The runner stops waiting. */
  error: string | null;
  /** True when `load()` has resolved. */
  ready: boolean;
  /** Each moment's time in milliseconds since the navigation started, and the signal it came from. */
  marks: Partial<Record<BenchMark, { ms: number; detail: string }>>;
  floors: number;
  /** The floor a measurement run cuts (the lowest with elements and a storey above). -1 when there is none. */
  benchFloor: number;
  /** The viewer's quality settings, for the results. */
  settings: Record<string, string>;
  /**
   * Every place and size the viewer area (`#view`) has had, with its `performance.now()` time: logged by a
   * ResizeObserver and, in a measured run, at every beat of the heartbeat, whenever it differs from the last
   * entry. The runner reads where the area is once and compares every later entry with that, so a move that
   * went back is caught too; a run in which it changed is left out of the medians (H1, re-check 2 N4).
   */
  viewRects: { at: number; left: number; top: number; width: number; height: number }[];
  /** The number of the storey with this name (case ignored), or of this number in the list. -1: no such storey. */
  findFloor(wanted: string): number;
  floorName(index: number): string | null;
  /**
   * Cuts a floor with a lift animation of `animationMs` (0: clip and hide at once). Answers when the click
   * happened, on the clock of the browser's frames, and how long the viewer says the cut took.
   */
  cutFloor(index: number, animationMs?: number): Promise<{ startEpochMs: number; ms: number }>;
  showAll(): Promise<void>;
  orbit(ms: number): Promise<OrbitStats>;
  pick(x: number, y: number): Promise<PickedElement | null>;
}

declare global {
  interface Window {
    __bench: BenchApi;
  }
}

const params = new URLSearchParams(location.search);
const routeParam = params.get('route');
const route: RouteId | null = routeParam === 'a' || routeParam === 'b' ? routeParam : null;
const modelId = params.get('model');
const animationMs = Math.max(0, Number(params.get('anim') ?? 600) || 0);
// A measurement run asks for the heartbeat (style.css): the browser then always has a next frame to give. It
// also fixes the layout (`.measured` in style.css): filling in the floor list must not move the viewer area.
if (params.has('beat')) {
  document.documentElement.classList.add('measured');
  const beat = document.createElement('div');
  beat.id = 'beat';
  document.body.append(beat);
  let on = false;
  setInterval(() => {
    on = !on;
    beat.style.opacity = on ? '0.7' : '0.3';
  }, 50);
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = $('status');
const timesEl = $('times');
const floorsEl = $('floors');
const propsEl = $('props');
const viewEl = $('view');

let viewer: BenchViewer | null = null;
let host: ViewerHost | null = null;
let busy = false;

const api: BenchApi = {
  route,
  modelId,
  engine: null,
  error: null,
  ready: false,
  marks: {},
  floors: 0,
  benchFloor: -1,
  settings: {},
  viewRects: [],
  findFloor: (wanted) => {
    const storeys = need().storeys();
    const text = wanted.trim();
    if (/^\d+$/.test(text)) return Number(text) < storeys.length ? Number(text) : -1;
    return storeys.findIndex((storey) => storey.name?.toLowerCase() === text.toLowerCase());
  },
  floorName: (index) => need().storeys()[index]?.name ?? null,
  cutFloor: async (index, ms) => {
    if (host && ms !== undefined) host.animationMs = ms;
    try {
      const start = performance.now();
      await cutFloor(index);
      return { startEpochMs: performance.timeOrigin + start, ms: performance.now() - start };
    } finally {
      if (host) host.animationMs = animationMs;
    }
  },
  showAll: () => showAll(),
  orbit: (ms) => need().orbit(ms),
  pick: async (x, y) => {
    const picked = await need().pick(x, y);
    renderProperties(picked);
    return picked;
  },
};
window.__bench = api;

function logViewRect(): void {
  const { left, top, width, height } = viewEl.getBoundingClientRect();
  const last = api.viewRects[api.viewRects.length - 1];
  if (
    last &&
    last.left === left &&
    last.top === top &&
    last.width === width &&
    last.height === height
  )
    return;
  api.viewRects.push({ at: performance.now(), left, top, width, height });
}
new ResizeObserver(logViewRect).observe(viewEl);
// A ResizeObserver does not see a move: in a measured run, the place is sampled at the heartbeat's pace too.
if (params.has('beat')) setInterval(logViewRect, 50);

function need(): BenchViewer {
  if (!viewer || !api.ready) throw new Error('The viewer is not ready.');
  return viewer;
}

function status(message: string, isError = false): void {
  statusEl.textContent = message;
  statusEl.classList.toggle('error', isError);
}

function mark(name: BenchMark, detail = '', at?: number): void {
  // The first two moments happen once in a load. A floor cut can happen many times: the last one is kept.
  if (name !== 'floor-cut-done' && api.marks[name]) return;
  const entry = performance.mark(
    `bench:${name}`,
    at === undefined ? { detail } : { detail, startTime: at },
  );
  api.marks[name] = { ms: entry.startTime, detail };
  const shown: string[] = [];
  const first = api.marks['geometry-first-visible'];
  const loaded = api.marks['model-loaded'];
  if (first) shown.push(`first geometry ${(first.ms / 1000).toFixed(2)} s`);
  if (loaded) shown.push(`loaded ${(loaded.ms / 1000).toFixed(2)} s`);
  timesEl.textContent = shown.join(' · ');
}

function pageUrl(change: { route?: RouteId; model?: string }): string {
  const next = new URLSearchParams(location.search);
  if (change.route) next.set('route', change.route);
  if (change.model) next.set('model', change.model);
  return `?${next.toString()}`;
}

async function setUpHeader(): Promise<ModelEntry | undefined> {
  const models = await fetchJson<ModelEntry[]>('/api/models');
  const select = $<HTMLSelectElement>('model');
  for (const model of models) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.id;
    option.selected = model.id === modelId;
    select.append(option);
  }
  if (!modelId) {
    const placeholder = document.createElement('option');
    placeholder.textContent = models.length > 0 ? 'Choose…' : 'No model yet: run "convert"';
    placeholder.selected = true;
    placeholder.disabled = true;
    select.prepend(placeholder);
  }
  select.addEventListener('change', () => {
    location.search = pageUrl({ model: select.value, route: route ?? 'b' });
  });

  const current = models.find((model) => model.id === modelId);
  const hasUrnParam = params.has('urn');
  for (const one of ['a', 'b'] as const) {
    const link = $<HTMLAnchorElement>(`route-${one}`);
    const available = one === 'a' ? current?.hasUrn || hasUrnParam : current?.hasFragments;
    link.href = pageUrl({ route: one });
    link.classList.toggle('on', route === one);
    link.classList.toggle('off', !modelId || !available);
  }
  return current;
}

function renderFloors(): void {
  const storeys = need().storeys();
  floorsEl.replaceChildren();
  // Top storey first, as a building is read.
  for (let index = storeys.length - 1; index >= 0; index--) {
    const storey = storeys[index];
    if (!storey) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'floor';
    button.dataset['index'] = String(index);
    button.disabled = storeyZ(storey) === null;
    const name = document.createElement('span');
    name.textContent = storey.name ?? '—';
    const meta = document.createElement('small');
    const elevation = storey.elevationM === null ? '—' : `${storey.elevationM.toFixed(2)} m`;
    meta.textContent = `${elevation} · ${storey.elementCount ?? '—'}`;
    button.append(name, meta);
    button.addEventListener('click', () => void guarded(() => cutFloor(index)));
    floorsEl.append(button);
  }
  if (storeys.length === 0) {
    const none = document.createElement('p');
    none.className = 'note';
    none.textContent = 'This model has no storeys.';
    floorsEl.append(none);
  }
}

function markActiveFloor(index: number | null): void {
  for (const button of floorsEl.querySelectorAll<HTMLButtonElement>('.floor')) {
    button.classList.toggle('on', button.dataset['index'] === String(index));
  }
}

async function cutFloor(index: number): Promise<void> {
  await need().cutAtFloor(index);
  markActiveFloor(index);
}

async function showAll(): Promise<void> {
  await need().showAll();
  markActiveFloor(null);
}

/** One action at a time: a second click while a cut is running is ignored. */
async function guarded(action: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    await action();
  } catch (error) {
    status(error instanceof Error ? error.message : String(error), true);
  } finally {
    busy = false;
  }
}

function renderProperties(picked: PickedElement | null): void {
  propsEl.replaceChildren();
  if (!picked) {
    const none = document.createElement('p');
    none.className = 'note';
    none.textContent = 'Nothing there. Click an element.';
    propsEl.append(none);
    return;
  }
  const title = document.createElement('h3');
  title.textContent = picked.title;
  propsEl.append(title);
  for (const group of picked.groups) {
    const heading = document.createElement('h4');
    heading.textContent = group.title;
    const list = document.createElement('dl');
    for (const [name, value] of group.rows) {
      const dt = document.createElement('dt');
      dt.textContent = name;
      const dd = document.createElement('dd');
      dd.textContent = value;
      list.append(dt, dd);
    }
    propsEl.append(heading, list);
  }
}

/** A click, not the end of a drag: the pointer went down and up in nearly the same place. */
function onClick(handler: (x: number, y: number) => void): void {
  let down: { x: number; y: number } | null = null;
  viewEl.addEventListener('pointerdown', (event) => {
    down = { x: event.clientX, y: event.clientY };
  });
  viewEl.addEventListener('pointerup', (event) => {
    if (!down) return;
    const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
    down = null;
    if (moved > 4) return;
    const rect = viewEl.getBoundingClientRect();
    handler(event.clientX - rect.left, event.clientY - rect.top);
  });
}

async function start(): Promise<void> {
  const current = await setUpHeader();
  if (!modelId || !route) return;
  if (!current && !(route === 'a' && params.has('urn'))) {
    throw new Error(`There is no model "${modelId}". Run "convert" for it first.`);
  }

  host = {
    container: viewEl,
    modelId,
    version: current?.version ?? '',
    mark,
    animationMs,
    log: (message) => console.info(`[bench] ${message}`),
  };
  status(route === 'a' ? 'Loading from Autodesk…' : 'Loading the Fragments file…');
  viewer =
    route === 'a'
      ? await (await import('./route-a')).createRouteA(host, params.get('urn'))
      : await (await import('./route-b')).createRouteB(host);
  api.engine = viewer.engine;
  await viewer.load();
  api.settings = viewer.settings();
  api.ready = true;
  api.floors = viewer.storeys().length;
  api.benchFloor = benchFloorIndex(viewer.storeys());
  renderFloors();
  $('all').addEventListener('click', () => void guarded(showAll));
  onClick((x, y) => void guarded(async () => renderProperties(await need().pick(x, y))));
  status(`${viewer.engine}`);
}

start().catch((error: unknown) => {
  api.error = error instanceof Error ? error.message : String(error);
  status(api.error, true);
  console.error(error);
});
