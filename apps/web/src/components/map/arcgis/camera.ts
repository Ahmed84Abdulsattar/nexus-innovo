/** Pure camera helpers: the UAE fit padding and the e2e reports. No @arcgis import, so unit-tested. */

/** The UAE itself (no margin), in WGS84 degrees. Every mode opens on this extent. */
export const UAE_FIT_EXTENT = { xmin: 51.4, ymin: 22.5, xmax: 56.6, ymax: 26.3 } as const;

export interface ViewPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Container widths below this get the phone padding (matches Tailwind `sm`). */
export const NARROW_MAX_WIDTH = 640;

/**
 * Padding that keeps the fitted UAE clear of the overlays: the mode switch (top-left, about 56 px
 * tall) and the widget column (top-right, 44 px buttons plus margins). A phone is narrow, so the
 * switch sits over the map and needs top space; a wide view has room beside it.
 */
export function fitPadding(width: number): ViewPadding {
  return width < NARROW_MAX_WIDTH
    ? { top: 72, right: 64, bottom: 24, left: 12 }
    : { top: 24, right: 80, bottom: 24, left: 24 };
}

/** `lng,lat` with 4 decimals: the value of `data-camera-center`. */
export function formatCenter(lng: number, lat: number): string {
  return `${lng.toFixed(4)},${lat.toFixed(4)}`;
}

/** The part of a drawn graphic the pin count needs. */
export interface DrawnFeature {
  isAggregate?: boolean | undefined;
  attributes?: { cluster_count?: unknown } | null | undefined;
}

/** Pins drawn: a cluster counts as the number of pins it holds, any other feature as one. */
export function countPins(features: readonly DrawnFeature[]): number {
  let total = 0;
  for (const f of features) {
    if (f.isAggregate) {
      const n = Number(f.attributes?.cluster_count);
      total += Number.isFinite(n) && n > 0 ? n : 1;
    } else {
      total += 1;
    }
  }
  return total;
}

export interface MapReport {
  /** `lng,lat`, or undefined before the first camera report. */
  center?: string | undefined;
  /** Features drawn after the layer views stopped updating, or undefined before that. */
  pins?: number | undefined;
  /** Where each marker is on screen (`formatPinPoints`), dev builds only. */
  points?: string | undefined;
  /** Where each drawn cluster of two or more is on screen (`formatClusterPoints`), dev only. */
  clusters?: string | undefined;
}

/** A point in WGS84 degrees. */
export interface LngLat {
  lng: number;
  lat: number;
}

/** A view size in CSS pixels. */
export interface ViewSize {
  width: number;
  height: number;
}

const EARTH_RADIUS = 6378137;

/**
 * ArcGIS map scale per Web Mercator metre per pixel (96 dpi x 39.37 inches per metre). The fit
 * works in scales, never zoom numbers: a zoom number means a different scale on each basemap
 * (Esri's vector basemaps use 512 px tiles, so their level n is level n + 1 of the 256 px imagery).
 */
export const SCALE_PER_RESOLUTION = 96 * 39.37;

/** Web Mercator metres of a WGS84 point. */
export function toMercator({ lng, lat }: LngLat): { x: number; y: number } {
  const x = (EARTH_RADIUS * lng * Math.PI) / 180;
  const y = EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  return { x, y };
}

function fromMercator(x: number, y: number): LngLat {
  return {
    lng: (x / EARTH_RADIUS) * (180 / Math.PI),
    lat: (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * (180 / Math.PI),
  };
}

/**
 * Scale of zoom 0 on the standard web map (256 px Web Mercator tiles). A zoom number from a page
 * (`MapFocus.zoom`, `UAE_VIEW.zoom`) means this standard zoom on every basemap; the adapter turns
 * it into a scale, never handing the number to the view (whose zoom follows its basemap's levels).
 */
export const ZOOM0_SCALE = 591657527.591555;

/** The map scale of a standard web-map zoom. */
export const scaleForZoom = (zoom: number) => ZOOM0_SCALE / 2 ** zoom;

/** The standard web-map zoom of a map scale (fractional between levels). */
export const zoomForScale = (scale: number) => Math.log2(ZOOM0_SCALE / scale);

/** Web Mercator metres per pixel at a map scale. */
export const resolutionOf = (scale: number) => scale / SCALE_PER_RESOLUTION;

/**
 * Room around fitted pins, in pixels, inside the view padding: half a 32 px badge on every side,
 * plus the name label above a pin and part of a label to the sides.
 */
export const PIN_FIT_MARGIN: ViewPadding = { top: 40, right: 48, bottom: 24, left: 48 };

/** A camera as a centre and a map scale (1 : scale). */
export interface Camera {
  lng: number;
  lat: number;
  scale: number;
}

/**
 * The closest basemap level that is not closer than `scale`: the smallest LOD scale at or above it
 * (so whatever fits at `scale` still fits), or `scale` itself with no levels. A scale beyond the
 * furthest level gives that level.
 */
export function snapScaleOut(scale: number, lodScales: readonly number[]): number {
  if (lodScales.length === 0) return scale;
  const fitting = lodScales.filter((s) => s >= scale * (1 - 1e-9));
  return fitting.length > 0 ? Math.min(...fitting) : Math.max(...lodScales);
}

/** The next basemap level further out than `scale` (double the scale with no levels). */
export function nextScaleOut(scale: number, lodScales: readonly number[]): number {
  const further = lodScales.filter((s) => s > scale * (1 + 1e-6));
  return further.length > 0 ? Math.min(...further) : scale * 2;
}

/**
 * The 2D camera that shows every point: the closest scale at which their bounding box fits the
 * view minus the padding and the pin margin, centred in that box, then moved out to a level of the
 * view's basemap (`lodScales`, so the drawing is sharp and the snap never zooms in past the fit).
 * Never closer than `minScale` (one pin, or pins on one spot, keep their streets). Undefined when
 * there are no points or the view has no size yet.
 */
export function fitCamera(
  points: readonly LngLat[],
  size: ViewSize,
  padding: ViewPadding,
  options: { minScale: number; lodScales?: readonly number[]; margin?: ViewPadding },
): Camera | undefined {
  if (points.length === 0 || size.width <= 0 || size.height <= 0) return undefined;
  const margin = options.margin ?? PIN_FIT_MARGIN;
  const lodScales = options.lodScales ?? [];
  const xy = points.map(toMercator);
  const xs = xy.map((p) => p.x);
  const ys = xy.map((p) => p.y);
  const xmin = Math.min(...xs);
  const xmax = Math.max(...xs);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys);
  const availW = size.width - padding.left - padding.right - margin.left - margin.right;
  const availH = size.height - padding.top - padding.bottom - margin.top - margin.bottom;
  const needed =
    availW > 0 && availH > 0
      ? Math.max((xmax - xmin) / availW, (ymax - ymin) / availH) * SCALE_PER_RESOLUTION
      : Infinity;
  const raw = Math.max(options.minScale, needed);
  const scale = Number.isFinite(raw)
    ? snapScaleOut(raw, lodScales)
    : lodScales.length > 0
      ? Math.max(...lodScales)
      : options.minScale;
  // The view centre is the middle of the padded area; the pins' box goes in the middle of the
  // padded area minus the margin. Shift by the difference so an uneven margin still centres them.
  const res = resolutionOf(scale);
  const dx = ((margin.left - margin.right) / 2) * res;
  const dy = ((margin.top - margin.bottom) / 2) * res;
  const centre = fromMercator((xmin + xmax) / 2 - dx, (ymin + ymax) / 2 + dy);
  return { ...centre, scale };
}

/**
 * Whether every screen point is inside the view minus the padding, `inset` pixels clear of its
 * edges. The check after a fit: what the view really drew, whatever its basemap.
 */
export function pointsInside(
  points: readonly { x: number; y: number }[],
  size: ViewSize,
  padding: ViewPadding,
  inset: number,
): boolean {
  return points.every(
    (p) =>
      p.x >= padding.left + inset &&
      p.y >= padding.top + inset &&
      p.x <= size.width - padding.right - inset &&
      p.y <= size.height - padding.bottom - inset,
  );
}

/** The largest scale change a camera move animates (two levels); a longer one jumps. */
export const MAX_ANIMATED_SCALE_RATIO = 4;

/**
 * Whether a camera move animates. The first move of a view jumps, and so does any move across more
 * than two levels: an animated flight from the country to a street left the clustered 2D layer
 * undrawn until the next pan (S4-05 fix, seen at 1440 px).
 */
export function shouldAnimate(
  first: boolean,
  fromScale: number | undefined,
  toScale: number,
): boolean {
  if (first || fromScale === undefined || !Number.isFinite(fromScale) || fromScale <= 0) {
    return false;
  }
  const ratio = toScale > fromScale ? toScale / fromScale : fromScale / toScale;
  return ratio <= MAX_ANIMATED_SCALE_RATIO * (1 + 1e-6);
}

/**
 * The scale after selecting an asset: the current one, kept between `closest` and `furthest`
 * (a site-level range), or `closest` when there is no current scale.
 */
export function selectScale(
  current: number | undefined,
  closest: number,
  furthest: number,
): number {
  if (current === undefined || !Number.isFinite(current) || current <= 0) return closest;
  return Math.min(Math.max(current, closest), furthest);
}

/** Where one marker is drawn, for the e2e hooks: pixels from the map's top-left corner. */
export interface PinPoint {
  id: string;
  x: number;
  y: number;
  selected: boolean;
  /**
   * Drawn as its own symbol, not inside a cluster (from the features the layer view draws). Only
   * known once the layer view has drawn; a marker in a cluster has no pixels of its own to check.
   */
  single?: boolean | undefined;
}

/** Where one drawn cluster bubble is, for the e2e hooks, and how many markers it holds. */
export interface ClusterPoint {
  x: number;
  y: number;
  count: number;
}

/**
 * The value of `data-cluster-points`: JSON with whole pixels. A bubble is drawn between the
 * cluster min and max sizes, so an e2e treats it as the max size when it looks for overlaps.
 */
export function formatClusterPoints(points: readonly ClusterPoint[]): string {
  return JSON.stringify(
    points.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y), count: p.count })),
  );
}

/** The value of `data-pin-points`: JSON with whole pixels (and `single` when it is known). */
export function formatPinPoints(points: readonly PinPoint[]): string {
  return JSON.stringify(
    points.map((p) => ({
      id: p.id,
      x: Math.round(p.x),
      y: Math.round(p.y),
      selected: p.selected,
      ...(p.single === undefined ? {} : { single: p.single }),
    })),
  );
}
