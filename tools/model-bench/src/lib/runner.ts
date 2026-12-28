import { chromium, type Browser, type BrowserContext, type CDPSession } from '@playwright/test';
import { startThrottlingProxy, type NetworkProfile, type ThrottlingProxy } from './proxy.js';

/**
 * THE MEASUREMENT RUNNER. It opens the bench page in Chromium (Playwright, with the DevTools protocol for what
 * a page cannot see about itself) and measures one load the same way for both routes.
 *
 * One run:
 * 1. open `?model=…&route=…` and wait until the viewer says the model is loaded;
 * 2. read the page's marks (`geometry-first-visible`, `model-loaded`), the bytes that crossed the network so far
 *    and the JavaScript heap (the page and its workers, after a garbage collection);
 * 3. cut the bench floor and take the time until the cut is on screen;
 * 4. show all again, then turn the camera once around the model in five seconds and count the frames.
 *
 * Cold: every run gets a new browser context, so nothing is cached anywhere (HTTP cache, the Autodesk viewer's
 * own storage). Warm: one context; a first load fills the caches and is not counted, then the runs follow.
 */

export type RouteId = 'a' | 'b';
export type CacheState = 'cold' | 'warm';

export interface DeviceProfile {
  id: string;
  label: string;
  /** How many times slower the page's main thread runs (DevTools CPU throttling). 1 is no slowdown. */
  cpuSlowdown: number;
  /** Absent: the network of the machine as it is. */
  network?: NetworkProfile;
  viewport: { width: number; height: number };
}

export const PROFILES: Readonly<Record<string, DeviceProfile>> = {
  laptop: {
    id: 'laptop',
    label: 'Laptop (no throttle)',
    cpuSlowdown: 1,
    viewport: { width: 1366, height: 768 },
  },
  'mid-phone': {
    id: 'mid-phone',
    label: 'Mid phone (CPU 4× slower, 9 Mbps down, 150 ms RTT)',
    cpuSlowdown: 4,
    network: { downloadBps: 9_000_000, uploadBps: 3_000_000, rttMs: 150 },
    // A mid-range Android phone held upright. The page's own layout puts the viewer in the middle.
    viewport: { width: 412, height: 915 },
  },
};

export interface RunMetrics {
  /** Milliseconds from the start of the navigation. */
  firstVisibleMs: number | null;
  modelLoadedMs: number | null;
  floorsReadyMs: number | null;
  /** From the click on a floor to the cut on screen, with the lift animation in it. */
  floorCutMs: number | null;
  /** The same without the fixed time of the lift animation: what the viewer itself needed. */
  floorCutWorkMs: number | null;
  /** Bytes over the network until the model was loaded, as sent (compressed). */
  bytesTotal: number;
  bytesModel: number;
  bytesViewer: number;
  bytesOther: number;
  requests: number;
  /** JavaScript heap in use after the load, garbage collected: the page, and the page's workers. */
  heapPageBytes: number | null;
  heapWorkersBytes: number | null;
  orbitFps: number | null;
  orbitP95FrameMs: number | null;
  /** Which signals the viewer's marks came from. */
  detail: Record<string, string>;
}

export interface RunRecord extends RunMetrics {
  modelId: string;
  route: RouteId;
  profile: string;
  cache: CacheState;
  run: number;
  engine: string | null;
  error: string | null;
}

export interface BenchCase {
  modelId: string;
  route: RouteId;
  /** Route A on a URN that is not in the bench's list. */
  urn?: string;
}

export interface RunnerOptions {
  baseUrl: string;
  runs: number;
  animationMs: number;
  orbitMs: number;
  headed: boolean;
  /** Force software WebGL (SwiftShader): for CI, where there is no GPU. */
  software: boolean;
  loadTimeoutMs: number;
  onProgress?: (message: string) => void;
}

export interface BrowserInfo {
  chromium: string;
  /** The WebGL renderer the page got: says whether frames were drawn by a GPU or in software. */
  webglRenderer: string;
  headed: boolean;
}

/** Which kind of bytes a request carried. */
export function classifyRequest(url: string, baseUrl: string): 'model' | 'viewer' | 'other' {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'other';
  }
  if (url.startsWith(baseUrl)) {
    if (parsed.pathname.startsWith('/models/')) return 'model';
    if (parsed.pathname.startsWith('/api/')) return 'other';
    return 'viewer';
  }
  if (parsed.hostname.endsWith('autodesk.com') || parsed.hostname.endsWith('.amazonaws.com')) {
    // Autodesk's viewer script, its styles, fonts and workers are viewer code; everything else it serves is model.
    return /\/viewers\//.test(parsed.pathname) ? 'viewer' : 'model';
  }
  return 'other';
}

class NetworkMeter {
  total = 0;
  model = 0;
  viewer = 0;
  other = 0;
  requests = 0;
  readonly #urls = new Map<string, string>();

  constructor(
    session: CDPSession,
    readonly baseUrl: string,
  ) {
    session.on('Network.requestWillBeSent', (event) => {
      this.#urls.set(event.requestId, event.request.url);
    });
    session.on('Network.loadingFinished', (event) => {
      this.#add(this.#urls.get(event.requestId) ?? '', event.encodedDataLength);
      this.requests += 1;
    });
    session.on('Network.webSocketCreated', (event) => {
      this.#urls.set(event.requestId, event.url);
    });
    // The Autodesk viewer receives SVF2 geometry over a WebSocket: those frames are model bytes too.
    session.on('Network.webSocketFrameReceived', (event) => {
      const payload = event.response.payloadData;
      // Opcode 2 is a binary frame, which the protocol hands over as base64.
      const bytes =
        event.response.opcode === 2 ? Math.floor((payload.length * 3) / 4) : payload.length;
      this.#add(this.#urls.get(event.requestId) ?? '', bytes);
    });
  }

  #add(url: string, bytes: number): void {
    this.total += bytes;
    this[classifyRequest(url.replace(/^wss:/, 'https:'), this.baseUrl)] += bytes;
  }
}

interface PageBench {
  error: string | null;
  ready: boolean;
  engine: string | null;
  benchFloor: number;
  marks: Record<string, { ms: number; detail: string } | undefined>;
  cutFloor(index: number): Promise<number>;
  showAll(): Promise<void>;
  orbit(ms: number): Promise<{ fps: number; p95FrameMs: number }>;
}

declare const window: { __bench: PageBench };

async function measureOne(
  context: BrowserContext,
  benchCase: BenchCase,
  profile: DeviceProfile,
  options: RunnerOptions,
): Promise<{ metrics: RunMetrics; engine: string | null; error: string | null }> {
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  const meter = new NetworkMeter(session, options.baseUrl);
  const workerHeaps = await WorkerHeaps.attach(session);
  if (profile.cpuSlowdown > 1) {
    await session.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuSlowdown });
  }

  const metrics: RunMetrics = {
    firstVisibleMs: null,
    modelLoadedMs: null,
    floorsReadyMs: null,
    floorCutMs: null,
    floorCutWorkMs: null,
    bytesTotal: 0,
    bytesModel: 0,
    bytesViewer: 0,
    bytesOther: 0,
    requests: 0,
    heapPageBytes: null,
    heapWorkersBytes: null,
    orbitFps: null,
    orbitP95FrameMs: null,
    detail: {},
  };
  let engine: string | null = null;
  let error: string | null = null;
  const pageErrors: string[] = [];
  page.on('pageerror', (failure) => pageErrors.push(failure.message));

  try {
    const query = new URLSearchParams({
      model: benchCase.modelId,
      route: benchCase.route,
      anim: String(options.animationMs),
    });
    if (benchCase.urn) query.set('urn', benchCase.urn);
    await page.goto(`${options.baseUrl}/?${query.toString()}`, { waitUntil: 'commit' });
    await page.waitForFunction(
      // On a slow network the page's script may not have run yet: no `__bench` is "not ready", not "failed".
      () =>
        Boolean(window.__bench) && (window.__bench.ready === true || window.__bench.error !== null),
      null,
      {
        timeout: options.loadTimeoutMs,
        polling: 100,
      },
    );
    const state = await page.evaluate(() => ({
      error: window.__bench.error,
      engine: window.__bench.engine,
      marks: window.__bench.marks,
      benchFloor: window.__bench.benchFloor,
    }));
    engine = state.engine;
    if (state.error) throw new Error(state.error);

    metrics.firstVisibleMs = state.marks['geometry-first-visible']?.ms ?? null;
    metrics.modelLoadedMs = state.marks['model-loaded']?.ms ?? null;
    metrics.floorsReadyMs = state.marks['floors-ready']?.ms ?? null;
    for (const [name, mark] of Object.entries(state.marks))
      if (mark) metrics.detail[name] = mark.detail;

    // What crossed the network to get the model on screen.
    metrics.bytesTotal = meter.total;
    metrics.bytesModel = meter.model;
    metrics.bytesViewer = meter.viewer;
    metrics.bytesOther = meter.other;
    metrics.requests = meter.requests;

    await readHeap(session, workerHeaps, metrics);

    if (state.benchFloor >= 0) {
      const cutMs = await page.evaluate(
        (index) => window.__bench.cutFloor(index),
        state.benchFloor,
      );
      metrics.floorCutMs = cutMs;
      metrics.floorCutWorkMs = Math.max(0, cutMs - options.animationMs);
      const cutMark = await page.evaluate(() => window.__bench.marks['floor-cut-done']);
      if (!cutMark) throw new Error('The floor cut finished without its mark.');
      metrics.detail['floor-cut-done'] = cutMark.detail;
      await page.evaluate(() => window.__bench.showAll());
    }

    const orbit = await page.evaluate((ms) => window.__bench.orbit(ms), options.orbitMs);
    metrics.orbitFps = orbit.fps;
    metrics.orbitP95FrameMs = orbit.p95FrameMs;
  } catch (failure) {
    error =
      failure instanceof Error ? (failure.message.split('\n')[0] ?? 'failed') : String(failure);
    if (pageErrors.length > 0) error += ` (page: ${pageErrors[0]})`;
  } finally {
    await page.close().catch(() => undefined);
  }
  return { metrics, engine, error };
}

/**
 * The page's dedicated workers, reached through the DevTools protocol. Both viewers keep most of a model in
 * workers, so the page's heap alone would say little. Each worker is a DevTools target of its own: the page's
 * session attaches to them as they start and passes messages to them.
 */
class WorkerHeaps {
  readonly #sessions = new Set<string>();
  readonly #waiting = new Map<string, (result: Record<string, unknown> | null) => void>();
  #nextId = 1;

  private constructor(readonly session: CDPSession) {}

  static async attach(session: CDPSession): Promise<WorkerHeaps> {
    const heaps = new WorkerHeaps(session);
    session.on('Target.attachedToTarget', (event) => {
      if (event.targetInfo.type === 'worker') heaps.#sessions.add(event.sessionId);
    });
    session.on('Target.detachedFromTarget', (event) => {
      heaps.#sessions.delete(event.sessionId);
    });
    session.on('Target.receivedMessageFromTarget', (event) => {
      try {
        const message = JSON.parse(event.message) as {
          id?: number;
          result?: Record<string, unknown>;
        };
        const key = `${event.sessionId}:${message.id}`;
        heaps.#waiting.get(key)?.(message.result ?? null);
        heaps.#waiting.delete(key);
      } catch {
        // Not an answer to one of our calls.
      }
    });
    try {
      await session.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: false,
      });
    } catch {
      // A browser without this call: the workers' heap stays "not measured".
    }
    return heaps;
  }

  #call(sessionId: string, method: string): Promise<Record<string, unknown> | null> {
    const id = this.#nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(`${sessionId}:${id}`);
        resolve(null);
      }, 5000);
      this.#waiting.set(`${sessionId}:${id}`, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      this.session
        .send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method }) })
        .catch(() => undefined);
    });
  }

  /** The sum of the workers' used heap after a collection in each; `null` when no worker answered. */
  async usedBytes(): Promise<number | null> {
    let total = 0;
    let answered = false;
    for (const sessionId of [...this.#sessions]) {
      await this.#call(sessionId, 'HeapProfiler.collectGarbage');
      const usage = await this.#call(sessionId, 'Runtime.getHeapUsage');
      const used = usage?.['usedSize'];
      if (typeof used === 'number') {
        total += used;
        answered = true;
      }
    }
    return answered ? total : null;
  }
}

/** The heap of the page and of its workers, each after a forced garbage collection. */
async function readHeap(
  session: CDPSession,
  workers: WorkerHeaps,
  metrics: RunMetrics,
): Promise<void> {
  try {
    await session.send('HeapProfiler.collectGarbage');
    const usage = await session.send('Runtime.getHeapUsage');
    metrics.heapPageBytes = usage.usedSize;
  } catch {
    metrics.heapPageBytes = null;
  }
  metrics.heapWorkersBytes = await workers.usedBytes();
}

export interface ProfileSession {
  browser: Browser;
  proxy: ThrottlingProxy | null;
  info: BrowserInfo;
  close(): Promise<void>;
}

export async function openProfile(
  profile: DeviceProfile,
  options: RunnerOptions,
): Promise<ProfileSession> {
  const proxy = profile.network ? await startThrottlingProxy(profile.network) : null;
  const args = [
    // Accurate heap numbers, and a GPU even where Chromium's list would switch it off.
    '--enable-precise-memory-info',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
  ];
  if (options.software) args.push('--use-angle=swiftshader');
  if (proxy) {
    // `<-loopback>`: the bench's own server on localhost goes through the proxy as well.
    args.push(`--proxy-server=${proxy.url}`, '--proxy-bypass-list=<-loopback>');
  }
  const browser = await chromium.launch({ headless: !options.headed, args });

  const context = await browser.newContext();
  const page = await context.newPage();
  // A string, so this Node package needs no browser types: the page runs it.
  const webglRenderer = await page.evaluate<string>(`(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return 'no WebGL 2';
    const extension = gl.getExtension('WEBGL_debug_renderer_info');
    return String(extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  })()`);
  await context.close();

  return {
    browser,
    proxy,
    info: { chromium: browser.version(), webglRenderer, headed: options.headed },
    close: async () => {
      await browser.close();
      await proxy?.close();
    },
  };
}

/** All runs of one case on one profile: the cold runs, then the warm runs. */
export async function runCase(
  session: ProfileSession,
  benchCase: BenchCase,
  profile: DeviceProfile,
  options: RunnerOptions,
): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  const contextOptions = { viewport: profile.viewport, deviceScaleFactor: 1 };
  const record = (
    cache: CacheState,
    run: number,
    result: Awaited<ReturnType<typeof measureOne>>,
  ) => {
    records.push({
      modelId: benchCase.modelId,
      route: benchCase.route,
      profile: profile.id,
      cache,
      run,
      engine: result.engine,
      error: result.error,
      ...result.metrics,
    });
    const loaded = result.metrics.modelLoadedMs;
    options.onProgress?.(
      `  ${benchCase.modelId} · route ${benchCase.route.toUpperCase()} · ${profile.id} · ${cache} ${run}: ` +
        (result.error ?? `loaded in ${loaded === null ? '—' : Math.round(loaded)} ms`),
    );
  };

  for (let run = 1; run <= options.runs; run++) {
    const context = await session.browser.newContext(contextOptions);
    try {
      record('cold', run, await measureOne(context, benchCase, profile, options));
    } finally {
      await context.close();
    }
    // A case that cannot load at all will not load on the next try either.
    if (records[records.length - 1]?.error && run === 1) return records;
  }

  const context = await session.browser.newContext(contextOptions);
  try {
    const primed = await measureOne(context, benchCase, profile, options);
    if (primed.error) {
      record('warm', 1, primed);
      return records;
    }
    for (let run = 1; run <= options.runs; run++) {
      record('warm', run, await measureOne(context, benchCase, profile, options));
    }
  } finally {
    await context.close();
  }
  return records;
}
