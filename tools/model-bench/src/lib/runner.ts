import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from '@playwright/test';
import { withoutApsVariables } from './aps.js';
import { PixelWatch } from './pixels.js';
import {
  startThrottlingProxy,
  type HostBytes,
  type NetworkProfile,
  type ThrottlingProxy,
} from './proxy.js';

/**
 * THE MEASUREMENT RUNNER. It opens the bench page in Chromium (Playwright, with the DevTools protocol for what
 * a page cannot see about itself) and measures one load the same way for both routes.
 *
 * One run:
 * 1. open `?model=…&route=…` while the browser's frames of the viewer area are recorded;
 * 2. FIRST GEOMETRY and DRAWN are read from those frames (`pixels.ts`): the same code for both routes. The
 *    viewer's own marks (`geometry-first-visible`, `model-loaded`) are kept beside them;
 * 3. the bytes that crossed the link so far are read at the proxy, per host (`proxy.ts`); then the memory: the
 *    JavaScript heap and the buffers of the page and of its workers after a garbage collection, and the memory
 *    of the renderer and GPU processes;
 * 4. THE FLOOR CUT, without animation (clip and hide): from the click to the last frame that changed;
 * 5. optionally the same cut with the lift animation, as a second number;
 * 6. the camera turns once around the model in five seconds and the frames are counted.
 *
 * FAIRNESS RULES OF A SESSION (one profile):
 * - Every profile goes through the proxy, so both routes cross the same link and are counted at the same place.
 * - The CPU slowdown is set on the page AND on each of its workers: both viewers do most of their work there.
 *   Whether the browser really slowed a worker is checked with a busy loop before the runs (`checkCpuThrottle`).
 * - The routes take turns: run 1 is A then B, run 2 is B then A, and so on. A machine that warms up or gets busy
 *   during a session hurts both alike.
 * - Cold: every run gets a NEW BROWSER, so nothing is cached anywhere (HTTP cache, compiled code, the Autodesk
 *   viewer's storage, the GPU's shader cache). Warm: one browser, one context per route; a first load fills the
 *   caches and is not counted.
 * - The browser never gets the APS credentials: it is started with an environment without `APS_*`.
 */

export type RouteId = 'a' | 'b';
export type CacheState = 'cold' | 'warm';

export interface DeviceProfile {
  id: string;
  label: string;
  /** How many times slower the page's threads run (DevTools CPU throttling). 1 is no slowdown. */
  cpuSlowdown: number;
  /** The link every byte of the run crosses. */
  network: NetworkProfile;
  viewport: { width: number; height: number };
}

export const PROFILES: Readonly<Record<string, DeviceProfile>> = {
  laptop: {
    id: 'laptop',
    label: 'Laptop (CPU as it is, 50 Mbps down, 20 Mbps up, 25 ms RTT)',
    cpuSlowdown: 1,
    // An office or home connection. A local server with no link at all would flatter route B, whose files come
    // from this machine, against route A, whose files come from Autodesk.
    network: { downloadBps: 50_000_000, uploadBps: 20_000_000, rttMs: 25 },
    viewport: { width: 1366, height: 768 },
  },
  'mid-phone': {
    id: 'mid-phone',
    label: 'Mid phone (CPU 4× slower, 9 Mbps down, 3 Mbps up, 150 ms RTT)',
    cpuSlowdown: 4,
    network: { downloadBps: 9_000_000, uploadBps: 3_000_000, rttMs: 150 },
    // A mid-range Android phone held upright. The page's own layout puts the viewer in the middle.
    viewport: { width: 412, height: 915 },
  },
};

export interface RunMetrics {
  /** FROM THE SCREEN. Milliseconds from the start of the navigation to the first frame with the model in it. */
  pixelFirstMs: number | null;
  /** FROM THE SCREEN. …to the last frame that still changed. */
  pixelDrawnMs: number | null;
  /** The viewer's own signals, as a second opinion. Milliseconds from the start of the navigation. */
  firstVisibleMs: number | null;
  modelLoadedMs: number | null;
  floorsReadyMs: number | null;
  /** THE FLOOR CUT, no animation. From the click to the last frame that changed (from the screen). */
  floorCutMs: number | null;
  /** The same cut by the viewer's own signal. */
  floorCutViewerMs: number | null;
  /** The cut with the lift animation in it (the viewer's signal), and the same without the animation's time. */
  liftCutMs: number | null;
  liftCutWorkMs: number | null;
  /** Which floor was cut. */
  floorIndex: number | null;
  floorName: string | null;
  /** AT THE PROXY: bytes that crossed the link until the model was drawn, all hosts, TLS and framing included. */
  wireDownBytes: number | null;
  wireUpBytes: number | null;
  wireByHost: Record<string, HostBytes>;
  /** As the page saw it (DevTools), split by kind. A second opinion: it misses what workers load. */
  bytesTotal: number;
  bytesModel: number;
  bytesViewer: number;
  bytesOther: number;
  requests: number;
  /** After the load and a garbage collection. Heap: JavaScript objects. Buffers: ArrayBuffers (geometry lives there). */
  heapPageBytes: number | null;
  buffersPageBytes: number | null;
  embedderPageBytes: number | null;
  heapWorkersBytes: number | null;
  buffersWorkersBytes: number | null;
  /** Resident memory of the browser's renderer processes together, and of its GPU process. */
  rendererRssBytes: number | null;
  gpuRssBytes: number | null;
  orbitFps: number | null;
  orbitP95FrameMs: number | null;
  /**
   * Frames the recording took per second, from its first frame to its last (review L4). The browser makes a
   * frame only when the page changed, so a viewer that draws more frames gives the recorder more work: the
   * recording does not cost both routes the same, and this number says by how much they differ.
   */
  recordedFps: number | null;
  /**
   * Set when the viewer area (`#view`) changed size or place after the runner read where it is (review H1). The
   * pixel check then read the wrong part of the frames, so the run is left out of the medians and counted.
   */
  viewChanged: string | null;
  /**
   * Set when the viewer had to frame the camera again after the load (route A, re-check 2 of PR #25, L1): its
   * first pictures were another view than route B's. Left out of the medians and counted, like `viewChanged`.
   */
  reframed: string | null;
  /** Which signals the viewer's marks came from, the viewer's quality settings, and notes of the pixel check. */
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
  /** `https://localhost:<port>` of the bench server. */
  baseUrl: string;
  /** The bench server's key, so the browser trusts exactly that certificate. */
  spkiSha256: string;
  runs: number;
  /** The lift animation of the second cut. Zero: only the cut without animation is measured. */
  animationMs: number;
  orbitMs: number;
  headed: boolean;
  /** Force software WebGL (SwiftShader): for CI, where there is no GPU. */
  software: boolean;
  loadTimeoutMs: number;
  /** The storey to cut, by its name or its number in the floor list (0 is the lowest). The same on both routes. */
  floor?: string;
  /**
   * The extra round trip of the local origin (route B), standing in for Nexus in Azure UAE North
   * (`proxy.ts`, `DEFAULT_ORIGIN_RTT_MS` when not given). An estimate until it is measured from a site (Q550).
   */
  originRttMs?: number;
  /** False: the cold runs only (the smoke check's mid-phone run). Default true. */
  warm?: boolean;
  /**
   * For the smoke check only: called at the end of a run with every frame the browser showed, so a failed
   * check can keep them for a person to look at. A measurement run does not set it.
   */
  keepFrames?: (run: string, frames: readonly { at: number; png: Uint8Array }[]) => Promise<void>;
  onProgress?: (message: string) => void;
}

export interface ThrottleCheck {
  /** The slowdown that was asked for. */
  rate: number;
  /** How many times longer the same busy loop took with the slowdown on: on the page, and in a worker. */
  pageRatio: number | null;
  workerRatio: number | null;
  /** True when the worker really ran at least 60 % as slow as asked. */
  workerEffective: boolean;
  note: string;
}

export interface BrowserInfo {
  chromium: string;
  /** The WebGL renderer the page got: says whether frames were drawn by a GPU or in software. */
  webglRenderer: string;
  headed: boolean;
  /** Present for a profile with a CPU slowdown. */
  throttle?: ThrottleCheck;
  /** The extra round trip the local origin (route B) was given at the proxy, in milliseconds. */
  originRttMs?: number;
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
  settings: Record<string, string>;
  marks: Record<string, { ms: number; detail: string } | undefined>;
  findFloor(wanted: string): number;
  floorName(index: number): string | null;
  cutFloor(index: number, animationMs: number): Promise<{ startEpochMs: number; ms: number }>;
  showAll(): Promise<void>;
  orbit(ms: number): Promise<{ fps: number; p95FrameMs: number }>;
}

declare const window: { __bench: PageBench };

const emptyMetrics = (): RunMetrics => ({
  pixelFirstMs: null,
  pixelDrawnMs: null,
  firstVisibleMs: null,
  modelLoadedMs: null,
  floorsReadyMs: null,
  floorCutMs: null,
  floorCutViewerMs: null,
  liftCutMs: null,
  liftCutWorkMs: null,
  floorIndex: null,
  floorName: null,
  wireDownBytes: null,
  wireUpBytes: null,
  wireByHost: {},
  bytesTotal: 0,
  bytesModel: 0,
  bytesViewer: 0,
  bytesOther: 0,
  requests: 0,
  heapPageBytes: null,
  buffersPageBytes: null,
  embedderPageBytes: null,
  heapWorkersBytes: null,
  buffersWorkersBytes: null,
  rendererRssBytes: null,
  gpuRssBytes: null,
  orbitFps: null,
  orbitP95FrameMs: null,
  recordedFps: null,
  viewChanged: null,
  reframed: null,
  detail: {},
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The longest side of a recorded frame, in pixels. Small frames cost little to make and to read. */
const FRAME_MAX = 480;
/**
 * Every frame of the browser is recorded. Recording every second one would drop a picture that changed in a
 * single frame until the next frame came.
 */
const EVERY_NTH_FRAME = 1;

/**
 * Waits until the viewer area has not changed for `quietMs`, judged by the frames' own times (the browser's
 * clock, which is this machine's): the newest frame read is `quietMs` later than the last one that changed,
 * and than the start of the wait. A frame that arrives late with an old time proves nothing about now, so the
 * time a frame arrived is never used. Returns false when that did not happen in `maxMs`.
 *
 * When the newest frame is older than 0.4 s, though the page's heartbeat changes it 20 times a second, the
 * browser is holding recorded frames back. Seen in software drawing, when a viewer draws a heavy picture
 * without a pause: the frames (with their true times) came only when a screenshot was asked for. So `flush`
 * asks for one.
 */
async function settled(
  pixels: PixelWatch,
  quietMs: number,
  maxMs: number,
  flush: () => Promise<void>,
): Promise<boolean> {
  const started = Date.now();
  // A browser without the recording: nothing to read, so only the wait itself.
  if (pixels.frames === 0) {
    await sleep(quietMs);
    return true;
  }
  let flushedAt = 0;
  for (;;) {
    const quietSince = Math.max(pixels.lastChangeAt, started);
    if (pixels.newestAt - quietSince >= quietMs) return true;
    if (Date.now() - started > maxMs) return false;
    if (Date.now() - pixels.newestAt > 400 && Date.now() - flushedAt > 1000) {
      await flush();
      flushedAt = Date.now();
      pixels.flushes += 1;
    }
    await sleep(50);
  }
}

interface Session {
  browser: Browser;
  proxy: ThrottlingProxy;
}

async function measureOne(
  context: BrowserContext,
  where: Session,
  benchCase: BenchCase,
  profile: DeviceProfile,
  options: RunnerOptions,
): Promise<{ metrics: RunMetrics; engine: string | null; error: string | null }> {
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  const meter = new NetworkMeter(session, options.baseUrl);
  const workers = await PageWorkers.attach(session, profile.cpuSlowdown);
  if (profile.cpuSlowdown > 1) {
    await session.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuSlowdown });
  }

  const pixels = new PixelWatch();
  pixels.keepFrames = options.keepFrames !== undefined;
  session.on('Page.screencastFrame', (event) => {
    session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
    const shownAt = event.metadata.timestamp;
    if (typeof shownAt === 'number') pixels.push(shownAt * 1000, Buffer.from(event.data, 'base64'));
  });
  let recording = false;
  try {
    await session.send('Page.startScreencast', {
      format: 'png',
      maxWidth: FRAME_MAX,
      maxHeight: FRAME_MAX,
      everyNthFrame: EVERY_NTH_FRAME,
    });
    recording = true;
  } catch {
    // A browser without the screencast: the pixel numbers stay "not measured".
  }
  // Asks the browser for a screenshot, only to make it hand over the frames it holds (see `settled`). A small
  // clipped one did not do it; a whole one did.
  const flush = async () => {
    await session.send('Page.captureScreenshot', { format: 'png' }).catch(() => undefined);
  };
  const stopRecording = async () => {
    if (!recording) return;
    recording = false;
    await session.send('Page.stopScreencast').catch(() => undefined);
  };

  const metrics = emptyMetrics();
  let engine: string | null = null;
  let error: string | null = null;
  const pageErrors: string[] = [];
  page.on('pageerror', (failure) => pageErrors.push(failure.message));
  // On a slow device the model arrives in pieces with pauses between them: a longer quiet time.
  const quietMs = 1000 * Math.max(1, profile.cpuSlowdown / 2);

  try {
    // `beat`: two pixels of the page change all the time, so the browser always has a next frame to give.
    const query = new URLSearchParams({
      model: benchCase.modelId,
      route: benchCase.route,
      beat: '1',
    });
    if (benchCase.urn) query.set('urn', benchCase.urn);
    where.proxy.resetUsage();
    await page.goto(`${options.baseUrl}/?${query.toString()}`, { waitUntil: 'commit' });
    // On a slow network the page's script may not have run yet: no `__bench` is "not ready", not "failed".
    await page.waitForFunction(() => Boolean(window.__bench), null, {
      timeout: options.loadTimeoutMs,
      polling: 100,
    });
    // Where the viewer area is on the page, and when the navigation started on the clock the frames use.
    // `readAt` and `px` are kept: at the end of the run the area must still be where it was read (review H1).
    const place = await page.evaluate<{
      origin: number;
      left: number;
      top: number;
      width: number;
      height: number;
      readAt: number;
      px: { left: number; top: number; width: number; height: number };
    }>(`(() => {
      const rect = document.getElementById('view').getBoundingClientRect();
      return {
        origin: performance.timeOrigin,
        left: rect.left / innerWidth,
        top: rect.top / innerHeight,
        width: rect.width / innerWidth,
        height: rect.height / innerHeight,
        readAt: performance.now(),
        px: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      };
    })()`);
    pixels.setArea(place);

    await page.waitForFunction(
      () => window.__bench.ready === true || window.__bench.error !== null,
      null,
      { timeout: options.loadTimeoutMs, polling: 100 },
    );
    const state = await page.evaluate(() => ({
      error: window.__bench.error,
      engine: window.__bench.engine,
      marks: window.__bench.marks,
      benchFloor: window.__bench.benchFloor,
      settings: window.__bench.settings,
    }));
    engine = state.engine;
    if (state.error) throw new Error(state.error);

    metrics.firstVisibleMs = state.marks['geometry-first-visible']?.ms ?? null;
    metrics.modelLoadedMs = state.marks['model-loaded']?.ms ?? null;
    metrics.floorsReadyMs = state.marks['floors-ready']?.ms ?? null;
    for (const [name, mark] of Object.entries(state.marks))
      if (mark) metrics.detail[name] = mark.detail;
    metrics.detail['settings'] = Object.entries(state.settings)
      .map(([name, value]) => `${name}=${value}`)
      .join(', ');
    // How the viewer framed the model, and whether it had to frame it again after the load (review H2).
    if (state.settings['camera']) metrics.detail['camera'] = state.settings['camera'];
    const reframed = state.settings['cameraReframed'];
    if (reframed && reframed !== 'no')
      metrics.reframed = `the camera was framed again after the load: ${reframed}`;

    // The viewer says it is done. The screen decides: wait until the picture has stopped changing.
    const loadSettled = await settled(pixels, quietMs, 60_000, flush);
    if (recording) {
      const first = pixels.firstGeometry(place.origin);
      const drawn = first ? pixels.lastChange(first.at - 1) : null;
      metrics.pixelFirstMs = first ? first.at - place.origin : null;
      metrics.pixelDrawnMs = drawn === null ? null : drawn - place.origin;
      const notes = [`${pixels.frames} frames`];
      if (pixels.unreadable > 0) notes.push(`${pixels.unreadable} unreadable`);
      if (!first) notes.push('the model never covered 2 % of the viewer area');
      else if (!first.emptyBefore) notes.push('no empty viewer frame was seen before the model');
      if (!loadSettled) notes.push('the picture did not settle in 60 s');
      metrics.detail['pixels'] = notes.join('; ');
    }

    // What crossed the link to get the model on screen.
    const usage = where.proxy.usage();
    metrics.wireByHost = usage;
    metrics.wireDownBytes = Object.values(usage).reduce((sum, host) => sum + host.down, 0);
    metrics.wireUpBytes = Object.values(usage).reduce((sum, host) => sum + host.up, 0);
    metrics.bytesTotal = meter.total;
    metrics.bytesModel = meter.model;
    metrics.bytesViewer = meter.viewer;
    metrics.bytesOther = meter.other;
    metrics.requests = meter.requests;

    await readHeap(session, workers, metrics);
    await readProcessMemory(where.browser, metrics);
    if (workers.throttleFailures > 0) {
      metrics.detail['workers'] =
        `${workers.throttleFailures} of ${workers.seen} workers refused the CPU slowdown`;
    }

    const floor =
      options.floor === undefined
        ? state.benchFloor
        : await page.evaluate((wanted) => window.__bench.findFloor(wanted), options.floor);
    if (options.floor !== undefined && floor < 0) {
      throw new Error(`This route has no floor "${options.floor}" in its floor list.`);
    }
    if (floor >= 0) {
      metrics.floorIndex = floor;
      metrics.floorName = await page.evaluate((index) => window.__bench.floorName(index), floor);

      // The main cut number: clip and hide, no animation, read from the screen.
      const cut = await page.evaluate((index) => window.__bench.cutFloor(index, 0), floor);
      metrics.floorCutViewerMs = cut.ms;
      const cutSettled = await settled(pixels, quietMs, 30_000, flush);
      if (recording) {
        const last = pixels.lastChange(cut.startEpochMs);
        metrics.floorCutMs = last === null ? null : last - cut.startEpochMs;
        if (last === null) {
          metrics.detail['cut-pixels'] =
            `nothing changed on screen after the cut (${pixels.describe(cut.startEpochMs)})`;
        } else if (!cutSettled) {
          metrics.detail['cut-pixels'] =
            `the picture did not settle in 30 s, or the recording stopped (${pixels.describe(cut.startEpochMs)})`;
        }
        if (options.keepFrames) {
          metrics.detail['pixels-load'] = pixels.describe(place.origin);
          metrics.detail['pixels-cut'] = pixels.describe(cut.startEpochMs);
        }
      }
      if (pixels.flushes > 0) {
        metrics.detail['recording'] =
          `the browser held recorded frames back ${pixels.flushes} time(s) until a screenshot was asked for; their times are their own`;
      }
      const cutMark = await page.evaluate(() => window.__bench.marks['floor-cut-done']);
      if (!cutMark) throw new Error('The floor cut finished without its mark.');
      metrics.detail['floor-cut-done'] = cutMark.detail;
      await page.evaluate(() => window.__bench.showAll());

      // The second number: the same cut with the storeys above lifting away.
      if (options.animationMs > 0) {
        await settled(pixels, quietMs, 30_000, flush);
        const lift = await page.evaluate(([index, ms]) => window.__bench.cutFloor(index, ms), [
          floor,
          options.animationMs,
        ] as const);
        metrics.liftCutMs = lift.ms;
        metrics.liftCutWorkMs = Math.max(0, lift.ms - options.animationMs);
        const liftMark = await page.evaluate(() => window.__bench.marks['floor-cut-done']);
        if (liftMark) metrics.detail['lift-cut-done'] = liftMark.detail;
        await page.evaluate(() => window.__bench.showAll());
      }
    }

    // Did the viewer area keep the size and place the pixel check used? (review H1)
    metrics.viewChanged = await viewChangedSince(page, place.readAt, place.px);
    if (metrics.viewChanged) metrics.detail['view'] = metrics.viewChanged;

    // Recording frames costs the browser: it is off while the orbit's frames are counted.
    metrics.recordedFps = pixels.framesPerSecond();
    await stopRecording();
    const orbit = await page.evaluate((ms) => window.__bench.orbit(ms), options.orbitMs);
    metrics.orbitFps = orbit.fps;
    metrics.orbitP95FrameMs = orbit.p95FrameMs;
  } catch (failure) {
    error =
      failure instanceof Error ? (failure.message.split('\n')[0] ?? 'failed') : String(failure);
    if (pageErrors.length > 0) error += ` (page: ${pageErrors[0]})`;
  } finally {
    await stopRecording();
    await page.close().catch(() => undefined);
  }
  await options
    .keepFrames?.(`${benchCase.modelId}-${benchCase.route}-${profile.id}`, pixels.kept)
    .catch(() => undefined);
  return { metrics, engine, error };
}

/**
 * Why a run that did not fail is left out of the medians, or `null` when it counts: the viewer area moved after
 * it was read (H1), or the camera was framed again after the load (re-check 2, L1). The report and the smoke
 * check use this one rule.
 */
export function leftOutReason(run: Pick<RunMetrics, 'viewChanged' | 'reframed'>): string | null {
  return run.viewChanged || run.reframed || null;
}

/**
 * Whether the viewer area changed size or place since the runner read it at `readAt`. The page logs the area's
 * place and size whenever either changed (`__bench.viewRects`: a ResizeObserver, and a sample at every beat of
 * the heartbeat), and EVERY sample after the read is compared, so a move that went back before the end is
 * caught too (re-check 2, N4). The area as it is now is compared as well. A sentence for the result when it
 * changed; `null` when it did not.
 */
async function viewChangedSince(
  page: Page,
  readAt: number,
  read: { left: number; top: number; width: number; height: number },
): Promise<string | null> {
  return page.evaluate<string | null>(`(() => {
    const read = ${JSON.stringify(read)};
    const readAt = ${JSON.stringify(readAt)};
    const off = (a, b) => Math.abs(a - b) > 0.5;
    const changed = (one) =>
      off(one.left, read.left) || off(one.top, read.top) || off(one.width, read.width) || off(one.height, read.height);
    const changes = (window.__bench.viewRects || []).filter((one) => one.at >= readAt && changed(one));
    const now = document.getElementById('view').getBoundingClientRect();
    if (changes.length === 0 && !changed(now)) return null;
    const rect = (one) =>
      Math.round(one.width) + '×' + Math.round(one.height) + ' at ' + Math.round(one.left) + ',' + Math.round(one.top);
    const first = changes[0];
    return 'the viewer area changed after it was read: ' + rect(read) + ' became ' +
      (first ? rect(first) + ' ' + Math.round(first.at - readAt) + ' ms after the read' : rect(now)) +
      ' (' + changes.length + ' change(s) seen; now ' + rect(now) + ')';
  })()`);
}

/**
 * The page's dedicated workers, reached through the DevTools protocol. Both viewers keep most of a model in
 * workers and do most of their work there, so the page alone would say little. Each worker is a DevTools target
 * of its own: the page's session attaches to them as they start and passes messages to them.
 *
 * A worker is held at its start until it has been given the CPU slowdown of the profile, then let go: the
 * slowdown of the page does not reach a worker by itself.
 */
class PageWorkers {
  readonly #sessions = new Set<string>();
  readonly #waiting = new Map<
    string,
    (answer: { result?: Record<string, unknown>; error?: unknown } | null) => void
  >();
  #nextId = 1;
  seen = 0;
  throttleFailures = 0;
  /** What the browser answered when a worker refused the slowdown. */
  refusal = '';

  private constructor(
    readonly session: CDPSession,
    private rate: number,
  ) {}

  static async attach(session: CDPSession, rate: number): Promise<PageWorkers> {
    const workers = new PageWorkers(session, rate);
    session.on('Target.attachedToTarget', (event) => {
      void workers.#attached(event.sessionId, event.targetInfo.type, event.waitingForDebugger);
    });
    session.on('Target.detachedFromTarget', (event) => {
      workers.#sessions.delete(event.sessionId);
    });
    session.on('Target.receivedMessageFromTarget', (event) => {
      try {
        const message = JSON.parse(event.message) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: unknown;
        };
        const key = `${event.sessionId}:${message.id}`;
        workers.#waiting.get(key)?.(message);
        workers.#waiting.delete(key);
      } catch {
        // Not an answer to one of our calls.
      }
    });
    try {
      await session.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: false,
      });
    } catch {
      // A browser without this call: the workers stay "not measured" and are not slowed.
    }
    return workers;
  }

  async #attached(sessionId: string, type: string, waiting: boolean): Promise<void> {
    if (type === 'worker') {
      this.#sessions.add(sessionId);
      this.seen += 1;
      if (this.rate > 1 && !(await this.#throttle(sessionId, this.rate)))
        this.throttleFailures += 1;
    }
    // Whatever it is, it must not stay held.
    if (waiting) void this.#call(sessionId, 'Runtime.runIfWaitingForDebugger');
  }

  async #throttle(sessionId: string, rate: number): Promise<boolean> {
    const answer = await this.#call(sessionId, 'Emulation.setCPUThrottlingRate', { rate });
    if (answer !== null && answer.error === undefined) return true;
    const message = (answer?.error as { message?: unknown } | undefined)?.message;
    this.refusal =
      answer === null ? 'no answer' : typeof message === 'string' ? message : 'an error';
    return false;
  }

  /** Sets the slowdown on every worker that is running now, and on those that start later. */
  async setRate(rate: number): Promise<boolean> {
    this.rate = rate;
    let all = true;
    for (const sessionId of [...this.#sessions]) {
      if (!(await this.#throttle(sessionId, rate))) all = false;
    }
    return all;
  }

  #call(
    sessionId: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<{ result?: Record<string, unknown>; error?: unknown } | null> {
    const id = this.#nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(`${sessionId}:${id}`);
        resolve(null);
      }, 5000);
      this.#waiting.set(`${sessionId}:${id}`, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.session
        .send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        .catch(() => undefined);
    });
  }

  /** The workers' heap and buffers after a collection in each, summed; `null` when no worker answered. */
  async memory(): Promise<{ heap: number; buffers: number | null } | null> {
    let heap = 0;
    let buffers: number | null = null;
    let answered = false;
    for (const sessionId of [...this.#sessions]) {
      await this.#call(sessionId, 'HeapProfiler.collectGarbage');
      const usage = (await this.#call(sessionId, 'Runtime.getHeapUsage'))?.result;
      const used = usage?.['usedSize'];
      if (typeof used !== 'number') continue;
      heap += used;
      answered = true;
      const backing = usage?.['backingStorageSize'];
      if (typeof backing === 'number') buffers = (buffers ?? 0) + backing;
    }
    return answered ? { heap, buffers } : null;
  }
}

/** The heap and the buffers of the page and of its workers, each after a forced garbage collection. */
async function readHeap(
  session: CDPSession,
  workers: PageWorkers,
  metrics: RunMetrics,
): Promise<void> {
  try {
    await session.send('HeapProfiler.collectGarbage');
    const usage = (await session.send('Runtime.getHeapUsage')) as {
      usedSize: number;
      embedderHeapUsedSize?: number;
      backingStorageSize?: number;
    };
    metrics.heapPageBytes = usage.usedSize;
    metrics.buffersPageBytes = usage.backingStorageSize ?? null;
    metrics.embedderPageBytes = usage.embedderHeapUsedSize ?? null;
  } catch {
    metrics.heapPageBytes = null;
  }
  const memory = await workers.memory();
  metrics.heapWorkersBytes = memory?.heap ?? null;
  metrics.buffersWorkersBytes = memory?.buffers ?? null;
}

const run = promisify(execFile);

/** Resident memory of processes by id, in bytes, as the operating system reports it. Missing ids are left out. */
export async function residentBytes(pids: readonly number[]): Promise<Map<number, number>> {
  const found = new Map<number, number>();
  const wanted = pids.filter((pid) => Number.isInteger(pid) && pid > 0);
  if (wanted.length === 0) return found;
  try {
    if (process.platform === 'linux') {
      for (const pid of wanted) {
        const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
        const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
        if (match) found.set(pid, Number(match[1]) * 1024);
      }
    } else if (process.platform === 'win32') {
      const { stdout } = await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-Process -Id ${wanted.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.WorkingSet64)" }`,
        ],
        { windowsHide: true, timeout: 20_000 },
      );
      for (const line of stdout.split(/\r?\n/)) {
        const [pid, bytes] = line.trim().split(/\s+/).map(Number);
        if (pid && bytes) found.set(pid, bytes);
      }
    } else {
      const { stdout } = await run('ps', ['-o', 'pid=,rss=', '-p', wanted.join(',')], {
        timeout: 20_000,
      });
      for (const line of stdout.split('\n')) {
        const [pid, kilobytes] = line.trim().split(/\s+/).map(Number);
        if (pid && kilobytes) found.set(pid, kilobytes * 1024);
      }
    }
  } catch {
    // Not measured on this machine.
  }
  return found;
}

/** The memory of the browser's renderer processes (the page and its workers live there) and of its GPU process. */
async function readProcessMemory(browser: Browser, metrics: RunMetrics): Promise<void> {
  try {
    const session = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const memory = await residentBytes(processInfo.map((one) => one.id));
      const sum = (type: string): number | null => {
        const values = processInfo
          .filter((one) => one.type.toLowerCase() === type)
          .map((one) => memory.get(one.id))
          .filter((bytes): bytes is number => typeof bytes === 'number');
        return values.length > 0 ? values.reduce((total, bytes) => total + bytes, 0) : null;
      };
      metrics.rendererRssBytes = sum('renderer');
      metrics.gpuRssBytes = sum('gpu');
    } finally {
      await session.detach().catch(() => undefined);
    }
  } catch {
    // Not measured in this browser.
  }
}

/**
 * THE ONLY PLACE THAT STARTS A BROWSER. With a proxy: a browser for measurement runs. Without: a browser for a
 * check that needs no network shaping.
 */
export async function launch(
  options: Pick<RunnerOptions, 'spkiSha256' | 'headed' | 'software'>,
  proxy: ThrottlingProxy | null,
): Promise<Browser> {
  const args = [
    // Accurate heap numbers, and a GPU even where Chromium's list would switch it off.
    '--enable-precise-memory-info',
    '--ignore-gpu-blocklist',
    '--enable-unsafe-swiftshader',
    // Trust the bench server's own certificate, by its key, and no other.
    `--ignore-certificate-errors-spki-list=${options.spkiSha256}`,
  ];
  // `<-loopback>`: the bench's own server on localhost goes through the proxy as well.
  if (proxy) args.push(`--proxy-server=${proxy.url}`, '--proxy-bypass-list=<-loopback>');
  if (options.software) args.push('--use-angle=swiftshader');
  // The browser and everything it starts get an environment without the APS credentials.
  return chromium.launch({ headless: !options.headed, args, env: withoutApsVariables() });
}

const contextOptions = (profile: DeviceProfile) => ({
  viewport: profile.viewport,
  deviceScaleFactor: 1,
  // A second line of defence for the bench server's certificate, should a browser ignore the flag above.
  ignoreHTTPSErrors: true,
});

/**
 * THE BUSY-LOOP CHECK OF THE CPU SLOWDOWN. The same fixed amount of arithmetic is timed on the page and in a
 * worker, first at full speed, then with the slowdown set on both, and the two times are divided. A worker
 * that the browser did not slow shows a ratio near 1, and the numbers of that profile would flatter whichever
 * viewer works more in workers. The result is written into the results; nothing is assumed.
 */
export async function checkCpuThrottle(
  browser: Browser,
  baseUrl: string,
  rate: number,
): Promise<ThrottleCheck> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    const workers = await PageWorkers.attach(session, 1);
    // Any document of the bench's own origin will do: a worker needs an origin to start from.
    await page.goto(`${baseUrl}/api/models`);
    await page.evaluate(`(() => {
      const burn = 'function burn(n){const t=performance.now();let x=0;for(let i=0;i<n;i++)x+=Math.sqrt(i%1000);return performance.now()-t}';
      window.burn = new Function(burn + ';return burn')();
      const worker = new Worker(URL.createObjectURL(new Blob([burn + ';onmessage=(e)=>postMessage(burn(e.data))'])));
      window.burnInWorker = (n) => new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); worker.postMessage(n); });
    })()`);
    // Enough work for about a tenth of a second at full speed, found on this machine.
    const loops = await page.evaluate<number>(`(() => {
      let n = 1e6;
      while (window.burn(n) < 100 && n < 1e10) n *= 2;
      return n;
    })()`);
    const best = async (expression: string) => {
      let fastest = Infinity;
      for (let i = 0; i < 3; i++)
        fastest = Math.min(fastest, await page.evaluate<number>(expression));
      return fastest;
    };
    const pageFull = await best(`window.burn(${loops})`);
    const workerFull = await best(`window.burnInWorker(${loops})`);
    await session.send('Emulation.setCPUThrottlingRate', { rate });
    const accepted = await workers.setRate(rate);
    const pageSlow = await best(`window.burn(${loops})`);
    const workerSlow = await best(`window.burnInWorker(${loops})`);
    const pageRatio = pageSlow / pageFull;
    const workerRatio = workerSlow / workerFull;
    const workerEffective = workers.seen > 0 && workerRatio >= rate * 0.6;
    return {
      rate,
      pageRatio: Math.round(pageRatio * 100) / 100,
      workerRatio: Math.round(workerRatio * 100) / 100,
      workerEffective,
      note:
        workers.seen === 0
          ? 'the worker could not be reached through DevTools'
          : !accepted
            ? `the browser refused to slow the worker: "${workers.refusal}"`
            : workerEffective
              ? 'the worker is slowed as asked'
              : 'the worker accepted the command but did not run slower',
    };
  } catch (failure) {
    return {
      rate,
      pageRatio: null,
      workerRatio: null,
      workerEffective: false,
      note: `the check failed: ${failure instanceof Error ? (failure.message.split('\n')[0] ?? '') : String(failure)}`,
    };
  } finally {
    await context.close().catch(() => undefined);
  }
}

export interface ProfileResult {
  info: BrowserInfo;
  records: RunRecord[];
}

/**
 * All runs of one profile: for each model, the cold runs (a new browser each, the routes taking turns), then the
 * warm runs (one browser, a context per route, the routes taking turns).
 */
export async function runProfile(
  profile: DeviceProfile,
  cases: readonly BenchCase[],
  options: RunnerOptions,
): Promise<ProfileResult> {
  const proxy = await startThrottlingProxy(
    profile.network,
    options.originRttMs === undefined ? {} : { originRttMs: options.originRttMs },
  );
  const records: RunRecord[] = [];
  try {
    // What this machine's browser is, and whether its CPU slowdown reaches workers.
    const probe = await launch(options, proxy);
    let info: BrowserInfo;
    try {
      const context = await probe.newContext({ ignoreHTTPSErrors: true });
      const page = await context.newPage();
      // A string, so this Node package needs no browser types: the page runs it.
      const webglRenderer = await page.evaluate<string>(`(() => {
        const gl = document.createElement('canvas').getContext('webgl2');
        if (!gl) return 'no WebGL 2';
        const extension = gl.getExtension('WEBGL_debug_renderer_info');
        return String(extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
      })()`);
      await context.close();
      info = {
        chromium: probe.version(),
        webglRenderer,
        headed: options.headed,
        originRttMs: proxy.originRttMs,
      };
      if (profile.cpuSlowdown > 1) {
        info.throttle = await checkCpuThrottle(probe, options.baseUrl, profile.cpuSlowdown);
        options.onProgress?.(
          `  CPU slowdown ${profile.cpuSlowdown}×: page ${info.throttle.pageRatio ?? '—'}×, ` +
            `worker ${info.throttle.workerRatio ?? '—'}× (${info.throttle.note})`,
        );
      }
    } finally {
      await probe.close();
    }

    const record = (
      benchCase: BenchCase,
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
      const drawn = result.metrics.pixelDrawnMs ?? result.metrics.modelLoadedMs;
      options.onProgress?.(
        `  ${benchCase.modelId} · route ${benchCase.route.toUpperCase()} · ${profile.id} · ${cache} ${run}: ` +
          (result.error ?? `drawn in ${drawn === null ? '—' : Math.round(drawn)} ms`) +
          (leftOutReason(result.metrics) ? ` (LEFT OUT: ${leftOutReason(result.metrics)})` : ''),
      );
    };
    /** Run 1 in the given order, run 2 reversed, and so on. */
    const inTurn = <T>(items: readonly T[], run: number) =>
      run % 2 === 1 ? [...items] : [...items].reverse();

    for (const modelId of new Set(cases.map((one) => one.modelId))) {
      let live = cases.filter((one) => one.modelId === modelId);

      for (let run = 1; run <= options.runs; run++) {
        for (const benchCase of inTurn(live, run)) {
          const browser = await launch(options, proxy);
          try {
            const context = await browser.newContext(contextOptions(profile));
            record(
              benchCase,
              'cold',
              run,
              await measureOne(context, { browser, proxy }, benchCase, profile, options),
            );
          } finally {
            await browser.close();
          }
        }
        // A case that cannot load at all will not load on the next try either.
        if (run === 1) {
          const failed = new Set(
            records
              .filter((one) => one.modelId === modelId && one.error !== null)
              .map((one) => one.route),
          );
          live = live.filter((one) => !failed.has(one.route));
        }
      }

      if (live.length === 0 || options.warm === false) continue;
      const browser = await launch(options, proxy);
      try {
        const contexts = new Map<BenchCase, BrowserContext>();
        for (const benchCase of live) {
          const context = await browser.newContext(contextOptions(profile));
          const primed = await measureOne(context, { browser, proxy }, benchCase, profile, options);
          if (primed.error) record(benchCase, 'warm', 1, primed);
          else contexts.set(benchCase, context);
        }
        for (let run = 1; run <= options.runs; run++) {
          for (const benchCase of inTurn(live, run)) {
            const context = contexts.get(benchCase);
            if (!context) continue;
            record(
              benchCase,
              'warm',
              run,
              await measureOne(context, { browser, proxy }, benchCase, profile, options),
            );
          }
        }
      } finally {
        await browser.close();
      }
    }
    return { info, records };
  } finally {
    await proxy.close();
  }
}
