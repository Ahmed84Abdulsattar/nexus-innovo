import type { BenchStorey } from './cut';

/**
 * What the bench page needs from a viewer. Route A (the Autodesk viewer) and route B (That Open Fragments) each
 * implement it, so the page, its controls and the measurement are the same code for both.
 */

export type RouteId = 'a' | 'b';

/**
 * The moments every viewer reports, as `performance.mark`s named `bench:<name>`. The first three are the
 * measured ones. `floors-ready` is extra: the viewer knows which elements are on which storey.
 */
export type BenchMark =
  'geometry-first-visible' | 'model-loaded' | 'floor-cut-done' | 'floors-ready';

export interface ModelEntry {
  id: string;
  /** Route B: the Fragments file and the floor list exist. */
  hasFragments: boolean;
  /** Route A: a URN is known for this model. */
  hasUrn: boolean;
  /** Changes with every conversion. Put in the address of a model file, so the file can be cached for good. */
  version: string;
}

export interface PropertyGroup {
  title: string;
  rows: [name: string, value: string][];
}

export interface PickedElement {
  /** The element's id in the viewer (a Fragments local id, or an Autodesk dbId). */
  id: number;
  title: string;
  groups: PropertyGroup[];
}

export interface OrbitStats {
  seconds: number;
  frames: number;
  fps: number;
  /** The 95th percentile of the time between two frames, in milliseconds. */
  p95FrameMs: number;
  worstFrameMs: number;
}

export interface ViewerHost {
  container: HTMLElement;
  modelId: string;
  /** The conversion's version, for the address of the model files. Empty when the bench did not convert it. */
  version: string;
  /**
   * Records a moment. `detail` says which signal of the viewer it came from. `at` is a `performance.now()` time
   * for a moment that was only recognised later (a model is "loaded" once nothing has changed for some frames).
   */
  mark(name: BenchMark, detail?: string, at?: number): void;
  /** How long the lift takes. Zero skips the animation. */
  animationMs: number;
  log(message: string): void;
}

export interface BenchViewer {
  readonly route: RouteId;
  /** The viewer library and its version, for the results. */
  readonly engine: string;
  /** Resolves when the whole model is loaded and drawn. Marks the first two moments on the way. */
  load(): Promise<void>;
  storeys(): readonly BenchStorey[];
  /** Resolves when the cut is on screen. */
  cutAtFloor(index: number): Promise<void>;
  showAll(): Promise<void>;
  /** `x` and `y` are relative to the viewer's container. */
  pick(x: number, y: number): Promise<PickedElement | null>;
  /** Turns the camera once around the model in `ms` milliseconds and counts the frames. */
  orbit(ms: number): Promise<OrbitStats>;
}

export async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as T;
}

/** Waits for `count` animation frames: after two, what was drawn before the call is on screen. */
export function frames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left <= 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(count);
  });
}

/** Runs `onFrame` on every animation frame for `ms` milliseconds and measures the frames. */
export function measureFrames(
  ms: number,
  onFrame: (progress: number) => void,
): Promise<OrbitStats> {
  return new Promise((resolve) => {
    const gaps: number[] = [];
    const start = performance.now();
    let last = start;
    const step = (now: number) => {
      if (now > last) gaps.push(now - last);
      last = now;
      const elapsed = now - start;
      if (elapsed >= ms) {
        const sorted = [...gaps].sort((a, b) => a - b);
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
        resolve({
          seconds: elapsed / 1000,
          frames: gaps.length,
          fps: gaps.length / (elapsed / 1000),
          p95FrameMs: p95,
          worstFrameMs: sorted[sorted.length - 1] ?? 0,
        });
        return;
      }
      onFrame(elapsed / ms);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/** An ease-out curve for the lift. */
export function easeOut(t: number): number {
  return 1 - (1 - t) ** 3;
}

/** A value shown to a person: text as it is, numbers without noise, nothing invented for a missing value. */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number')
    return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}
