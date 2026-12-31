import type { LonLat } from './types.js';

/**
 * THE SPIKE'S MAP ARITHMETIC (P2-41a-PREP), pure and unit-tested: the distance between two WGS 84 points, the check
 * S10(a) (our corners against the viewer's `lmvToLonLat`), and the Web Mercator tiles of the satellite check S10(b).
 */

const EARTH_RADIUS_M = 6_371_008.8;
const DEG = Math.PI / 180;

/** The great-circle distance in metres (haversine, mean radius). Good to millimetres over a building. */
export function distanceM([lon1, lat1]: LonLat, [lon2, lat2]: LonLat): number {
  const dLat = (lat2 - lat1) * DEG;
  const dLon = (lon2 - lon1) * DEG;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** S10(a): "every corner within a metre" (`shape-transform.ts`). */
export const S10A_TOLERANCE_M = 1;

/**
 * The four plan corners of a model box in the order `placeAutodeskBox` writes them (counter-clockwise from the
 * minimum): (min x, min y), (max x, min y), (max x, max y), (min x, max y), all at the box's lowest z.
 */
export function boxPlanCorners(box: {
  min: [number, number, number];
  max: [number, number, number];
}): [number, number, number][] {
  const [x0, y0, z0] = box.min;
  const [x1, y1] = box.max;
  return [
    [x0, y0, z0],
    [x1, y0, z0],
    [x1, y1, z0],
    [x0, y1, z0],
  ];
}

/** What the viewer is given for a model point: the point less its global offset (S10(a)). */
export function lessOffset(
  point: [number, number, number],
  offset: [number, number, number] | undefined,
): [number, number, number] {
  const [ox, oy, oz] = offset ?? [0, 0, 0];
  return [point[0] - ox, point[1] - oy, point[2] - oz];
}

export interface CornerComparison {
  corners: { ours: LonLat; viewer: LonLat | null; distanceM: number | null }[];
  maxDistanceM: number | null;
  pass: boolean | null;
}

/** S10(a): our four corners against the viewer's, pair by pair. Null when the viewer gave none. */
export function compareCorners(ours: LonLat[], viewer: (LonLat | null)[]): CornerComparison {
  const corners = ours.map((point, i) => {
    const theirs = viewer[i] ?? null;
    const valid = theirs !== null && theirs.every(Number.isFinite);
    return {
      ours: point,
      viewer: valid ? theirs : null,
      distanceM: valid ? distanceM(point, theirs) : null,
    };
  });
  const distances = corners.map((corner) => corner.distanceM);
  if (corners.length === 0 || distances.some((d) => d === null)) {
    return { corners, maxDistanceM: null, pass: null };
  }
  const maxDistanceM = Math.max(...(distances as number[]));
  return { corners, maxDistanceM, pass: maxDistanceM <= S10A_TOLERANCE_M };
}

// ---------------------------------------------------------------------------------------------------------------
// S10(b): Web Mercator tiles (256 px), as ArcGIS's World Imagery serves them (`{z}/{y}/{x}`).
// ---------------------------------------------------------------------------------------------------------------

export const TILE_PX = 256;
/** World Imagery has tiles to about level 19 nearly everywhere, 20 to 23 in some places. */
export const MAX_ZOOM = 19;

/** A point in world pixels at zoom `z` (x to the east, y to the south). */
export function worldPixel([lon, lat]: LonLat, z: number): [number, number] {
  const size = TILE_PX * 2 ** z;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const sin = Math.sin(clampedLat * DEG);
  const x = ((lon + 180) / 360) * size;
  const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size;
  return [x, y];
}

/** The highest zoom (at most `MAX_ZOOM`) at which the points fit in `width` by `height` pixels with `padding`. */
export function fitZoom(points: LonLat[], width: number, height: number, padding = 40): number {
  for (let z = MAX_ZOOM; z > 0; z--) {
    const px = points.map((point) => worldPixel(point, z));
    const xs = px.map(([x]) => x);
    const ys = px.map(([, y]) => y);
    if (
      Math.max(...xs) - Math.min(...xs) <= width - 2 * padding &&
      Math.max(...ys) - Math.min(...ys) <= height - 2 * padding
    ) {
      return z;
    }
  }
  return 1;
}

export interface MapView {
  z: number;
  /** The world pixel at the top left of the view. */
  originX: number;
  originY: number;
  width: number;
  height: number;
}

/** A view of `width` by `height` pixels centred on the points, at the zoom that fits them. */
export function viewFor(points: LonLat[], width: number, height: number): MapView {
  const z = fitZoom(points, width, height);
  const px = points.map((point) => worldPixel(point, z));
  const cx = (Math.min(...px.map(([x]) => x)) + Math.max(...px.map(([x]) => x))) / 2;
  const cy = (Math.min(...px.map(([, y]) => y)) + Math.max(...px.map(([, y]) => y))) / 2;
  return { z, originX: cx - width / 2, originY: cy - height / 2, width, height };
}

/** The tiles that cover a view, with where each goes, in view pixels. */
export function tilesFor(
  view: MapView,
): { z: number; x: number; y: number; left: number; top: number }[] {
  const count = 2 ** view.z;
  const firstX = Math.floor(view.originX / TILE_PX);
  const firstY = Math.floor(view.originY / TILE_PX);
  const lastX = Math.floor((view.originX + view.width - 1) / TILE_PX);
  const lastY = Math.floor((view.originY + view.height - 1) / TILE_PX);
  const tiles = [];
  for (let y = firstY; y <= lastY; y++) {
    if (y < 0 || y >= count) continue;
    for (let x = firstX; x <= lastX; x++) {
      const wrapped = ((x % count) + count) % count;
      tiles.push({
        z: view.z,
        x: wrapped,
        y,
        left: x * TILE_PX - view.originX,
        top: y * TILE_PX - view.originY,
      });
    }
  }
  return tiles;
}

/** A point of the view, in view pixels. */
export function toView(point: LonLat, view: MapView): [number, number] {
  const [x, y] = worldPixel(point, view.z);
  return [x - view.originX, y - view.originY];
}

/** Metres per view pixel at a latitude: for the scale bar, so a person can judge "a few metres". */
export function metresPerPixel(lat: number, z: number): number {
  return (Math.cos(lat * DEG) * 2 * Math.PI * 6_378_137) / (TILE_PX * 2 ** z);
}

/**
 * THE ONE HOST OF THE SATELLITE CHECK: ArcGIS's World Imagery tiles. Public tiles, no key. The spike proxy allows
 * this host and no other ArcGIS one (`proxy.ts`).
 */
export const WORLD_IMAGERY_HOST = 'server.arcgisonline.com';
export const worldImageryTile = (z: number, y: number, x: number): string =>
  `https://${WORLD_IMAGERY_HOST}/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
export const WORLD_IMAGERY_ATTRIBUTION =
  'Esri, Maxar, Earthstar Geographics, and the GIS User Community';
