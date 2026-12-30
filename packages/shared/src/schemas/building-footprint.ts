import { FOOTPRINT_RING_MAX_POINTS, ZONE_BOUNDARY_MAX_POINTS } from './spatial.js';
import {
  cleanPolygonGeometry,
  storedTextLength,
  type CleanZoneBoundary,
  type ZoneBoundaryRefusal,
  type ZonePosition,
  type ZoneRing,
} from './zone-boundary.js';

/**
 * The check of a building's outline before the worker stores it (P2-48b; `05` section 7.2a, "Geometry, checked by
 * the worker"). Pure: no database, no clock.
 *
 * The same geometry checks as a zone's boundary (`cleanPolygonGeometry`): a `Polygon` or `MultiPolygon` in WGS 84
 * with only `type` and `coordinates`, 7 decimals, the ring direction of RFC 7946, at most 20 polygons and 10 holes
 * in a polygon. Refused, never repaired: a ring that is not closed, crosses itself or has no area, a hole outside its
 * outer ring, holes or polygons that overlap. The worker stores such an outline as no outline, `geometry_invalid`.
 *
 * An outline is simplified, NEVER REFUSED FOR ITS LENGTH, to:
 * - at most `FOOTPRINT_MAX_POINTS` (500) positions IN ALL, over every ring of the outline ("at most 500 points" of
 *   `05` section 7.2a, which the read side's budget assumes; review M2, Q680). So no ring is over the contract's
 *   bound either (`FOOTPRINT_RING_MAX_POINTS`, also 500);
 * - stored text within `FOOTPRINT_TEXT_TARGET` bytes, under the 64 KB of `building_footprint_chk`: a backstop, since
 *   500 positions are far less.
 * The simplification (Visvalingam-Whyatt: the corner that adds the least area goes first) never moves a corner,
 * never makes a side cross another, and never sweeps over a corner of another ring. Each ring keeps the sign of its
 * area (N6), and the result is checked again in full; one that fails either is refused (`cannot_simplify`), never
 * stored half-checked. So is an outline of more than 125 rings: each ring keeps at least 4 positions, so 500 cannot
 * be reached.
 *
 * An outline of more than `FOOTPRINT_INPUT_MAX_POINTS` (2,000, the bound of a zone) positions is not read at all
 * (`too_many_points`): the checks compare pairs of sides, so this bounds the time one outline takes (review M1; a
 * test holds the worst input the limits allow under a second). A building's plan outline is far smaller.
 */

/** Most positions an outline may have as the source gives it, over all rings: the bound of a zone's boundary. */
export const FOOTPRINT_INPUT_MAX_POINTS = ZONE_BOUNDARY_MAX_POINTS;
/** Most positions a stored outline has, over all its rings (`05` section 7.2a; Q680). */
export const FOOTPRINT_MAX_POINTS = 500;
/**
 * The stored text an outline is simplified to fit, in bytes: under the 65,536 of `building_footprint_chk`, for a
 * margin on how PostgreSQL writes a number (`1e-7` is `0.0000001` there).
 */
export const FOOTPRINT_TEXT_TARGET = 60_000;
/** Rounds of simplification before the outline is refused. Each round asks about 10 % less. */
const SIZE_ROUNDS = 12;
/** The fewest positions a closed ring can keep. */
const RING_MIN_POINTS = 4;

/** Why an outline is not stored. Fixed words: they go into a log line, never into a value. */
export type FootprintRefusal = ZoneBoundaryRefusal | 'cannot_simplify';

export type BuildingFootprintResult =
  | {
      ok: true;
      footprint: CleanZoneBoundary;
      /** Positions stored, over all rings. */
      points: number;
      /** Positions before the simplification, when there was one (the worker logs it). */
      simplifiedFrom?: number;
    }
  | { ok: false; reason: FootprintRefusal };

const pointsOf = (geometry: CleanZoneBoundary): number =>
  ringsOf(geometry).reduce((sum, ring) => sum + ring.length, 0);

function ringsOf(geometry: CleanZoneBoundary): ZoneRing[] {
  return geometry.type === 'Polygon' ? geometry.coordinates : geometry.coordinates.flat();
}

const fits = (geometry: CleanZoneBoundary): boolean =>
  pointsOf(geometry) <= FOOTPRINT_MAX_POINTS &&
  ringsOf(geometry).every((ring) => ring.length <= FOOTPRINT_RING_MAX_POINTS) &&
  storedTextLength(geometry) <= FOOTPRINT_TEXT_TARGET;

/** Twice the signed area of a closed ring: positive when it runs counter-clockwise. */
function signedArea2(ring: ZoneRing): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i] as ZonePosition;
    const [x2, y2] = ring[i + 1] as ZonePosition;
    sum += x1 * y2 - x2 * y1;
  }
  return sum;
}

/** Every ring of the simplified outline runs the way it did (N6): a ring that turned over is not the same ring. */
const keepsDirection = (before: CleanZoneBoundary, after: CleanZoneBoundary): boolean => {
  const a = ringsOf(before);
  const b = ringsOf(after);
  return (
    a.length === b.length &&
    a.every((ring, i) => Math.sign(signedArea2(ring)) === Math.sign(signedArea2(b[i] as ZoneRing)))
  );
};

/** The outline to store, or why there is none. `value` is what the reader gave: anything. */
export function cleanBuildingFootprint(value: unknown): BuildingFootprintResult {
  const first = cleanPolygonGeometry(value, {
    maxPoints: FOOTPRINT_INPUT_MAX_POINTS,
    maxBytes: Number.POSITIVE_INFINITY,
  });
  if (!first.ok) return first;
  const original = first.boundary;
  const before = pointsOf(original);
  if (fits(original)) return { ok: true, footprint: original, points: before };
  // Each ring keeps at least 4 positions: over 125 rings, 500 in all cannot be reached.
  if (ringsOf(original).length * RING_MIN_POINTS > FOOTPRINT_MAX_POINTS) {
    return { ok: false, reason: 'cannot_simplify' };
  }

  // 500 in all; then, should the text still be too large, about 10 % fewer each round.
  let total = Math.min(before, FOOTPRINT_MAX_POINTS);
  if (before <= FOOTPRINT_MAX_POINTS) {
    total = Math.floor(before * Math.min(0.9, FOOTPRINT_TEXT_TARGET / storedTextLength(original)));
  }
  let pointsBefore = before;
  for (let round = 0; round < SIZE_ROUNDS; round++) {
    const { geometry: simplified, changed } = simplifyGeometry(original, total);
    const points = pointsOf(simplified);
    if (fits(simplified)) {
      if (!keepsDirection(original, simplified)) return { ok: false, reason: 'cannot_simplify' };
      const again = cleanPolygonGeometry(simplified, {
        maxPoints: FOOTPRINT_MAX_POINTS,
        maxBytes: FOOTPRINT_TEXT_TARGET,
      });
      if (!again.ok) return { ok: false, reason: 'cannot_simplify' };
      return { ok: true, footprint: again.boundary, points, simplifiedFrom: before };
    }
    // Nothing more could go, or no fewer than the round before (review L2): every corner left is needed to keep the
    // outline sound, and asking again would only spend time.
    if (!changed || (round > 0 && points >= pointsBefore)) break;
    pointsBefore = points;
    const ask = Math.floor(
      Math.min(points, total) *
        Math.min(0.9, FOOTPRINT_TEXT_TARGET / Math.max(1, storedTextLength(simplified))),
    );
    total = Math.max(ringsOf(original).length * RING_MIN_POINTS, ask);
  }
  return { ok: false, reason: 'cannot_simplify' };
}

// ---- The simplification -----------------------------------------------------------------------------------------

const cross = (o: ZonePosition, a: ZonePosition, b: ZonePosition): number =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
const within = (a: number, b: number, c: number): boolean =>
  Math.min(a, b) <= c && c <= Math.max(a, b);

/** Do the segments p1-p2 and p3-p4 meet, at a point or along a stretch? */
function segmentsMeet(
  p1: ZonePosition,
  p2: ZonePosition,
  p3: ZonePosition,
  p4: ZonePosition,
): boolean {
  const d1 = cross(p3, p4, p1);
  const d2 = cross(p3, p4, p2);
  const d3 = cross(p1, p2, p3);
  const d4 = cross(p1, p2, p4);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  const on = (a: ZonePosition, b: ZonePosition, c: ZonePosition): boolean =>
    within(a[0], b[0], c[0]) && within(a[1], b[1], c[1]);
  return (
    (d1 === 0 && on(p3, p4, p1)) ||
    (d2 === 0 && on(p3, p4, p2)) ||
    (d3 === 0 && on(p1, p2, p3)) ||
    (d4 === 0 && on(p1, p2, p4))
  );
}

/** Is the point inside the triangle a-b-c or on its sides? */
function inTriangle(p: ZonePosition, a: ZonePosition, b: ZonePosition, c: ZonePosition): boolean {
  const d1 = cross(a, b, p);
  const d2 = cross(b, c, p);
  const d3 = cross(c, a, p);
  const negative = d1 < 0 || d2 < 0 || d3 < 0;
  const positive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(negative && positive);
}

/**
 * The geometry with each ring simplified to its share of `total` positions: every ring keeps at least 4, and the
 * rest of `total` is shared by what each ring has above 4, so the shares never add up to more than `total`
 * (the caller makes sure 4 a ring fits). Rings are done one after another; each is guarded against the rings in
 * their state at that moment, so every pair is compared once in its final form. `changed`: a position was taken away.
 */
function simplifyGeometry(
  geometry: CleanZoneBoundary,
  total: number,
): { geometry: CleanZoneBoundary; changed: boolean } {
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const all = polygons.flat();
  const spare = all.reduce((sum, ring) => sum + (ring.length - RING_MIN_POINTS), 0);
  const room = Math.max(0, total - all.length * RING_MIN_POINTS);
  const share = (ring: ZoneRing): number =>
    Math.min(
      FOOTPRINT_RING_MAX_POINTS,
      ring.length,
      RING_MIN_POINTS +
        (spare === 0 ? 0 : Math.floor(((ring.length - RING_MIN_POINTS) * room) / spare)),
    );
  const current = all.map((ring) => ring);
  let changed = false;
  for (let i = 0; i < current.length; i++) {
    const ring = current[i] as ZoneRing;
    const keep = share(ring);
    if (ring.length <= keep) continue;
    const others = current.filter((_, j) => j !== i);
    const simplified = simplifyRing(ring, keep, others);
    if (simplified.length < ring.length) changed = true;
    current[i] = simplified;
  }
  if (!changed) return { geometry, changed };
  let index = 0;
  const rebuilt = polygons.map((polygon) => polygon.map(() => current[index++] as ZoneRing));
  return {
    geometry:
      geometry.type === 'Polygon'
        ? { type: 'Polygon', coordinates: rebuilt[0] as ZoneRing[] }
        : { type: 'MultiPolygon', coordinates: rebuilt },
    changed,
  };
}

/**
 * One closed ring with at most `keep` positions (the closing one included). The corner whose triangle with its two
 * neighbours has the least area goes first, unless taking it away would make the new side meet another side, or
 * sweep over a corner of another ring: then it stays. Corners are never moved.
 */
function simplifyRing(ring: ZoneRing, keep: number, others: readonly ZoneRing[]): ZoneRing {
  const corners = ring.slice(0, -1);
  const m = corners.length;
  const target = Math.max(3, keep - 1);
  if (m <= target) return ring;
  const prev = new Int32Array(m);
  const next = new Int32Array(m);
  const alive = new Uint8Array(m).fill(1);
  const blocked = new Uint8Array(m);
  const area = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    prev[i] = (i - 1 + m) % m;
    next[i] = (i + 1) % m;
  }
  const at = (i: number): ZonePosition => corners[i] as ZonePosition;
  const areaOf = (i: number): number => Math.abs(cross(at(prev[i]!), at(i), at(next[i]!)));
  for (let i = 0; i < m; i++) area[i] = areaOf(i);

  /** Would the side a-b, in place of a-i-b, meet a side of the ring or of another ring, or cover a corner? */
  const blockedBy = (a: number, i: number, b: number): boolean => {
    const pa = at(a);
    const pb = at(b);
    const pi = at(i);
    // The sides of this ring that touch neither a nor b.
    for (let s = next[b]!; s !== prev[a]!; s = next[s]!) {
      if (segmentsMeet(pa, pb, at(s), at(next[s]!))) return true;
    }
    // A ring of three corners has no such side; folding back onto a neighbour is refused by the last check.
    // The box of the triangle a-i-b holds the new side and the area it sweeps. A side of another ring wholly
    // outside it is skipped (only for speed: the result is checked again in full).
    const w = Math.min(pa[0], pb[0], pi[0]);
    const e = Math.max(pa[0], pb[0], pi[0]);
    const so = Math.min(pa[1], pb[1], pi[1]);
    const n = Math.max(pa[1], pb[1], pi[1]);
    for (const other of others) {
      for (let k = 0; k < other.length - 1; k++) {
        const c = other[k] as ZonePosition;
        const d = other[k + 1] as ZonePosition;
        if (
          (c[0] < w && d[0] < w) ||
          (c[0] > e && d[0] > e) ||
          (c[1] < so && d[1] < so) ||
          (c[1] > n && d[1] > n)
        ) {
          continue;
        }
        if (segmentsMeet(pa, pb, c, d)) return true;
        if (inTriangle(c, pa, pi, pb)) return true;
      }
    }
    return false;
  };

  let count = m;
  while (count > target) {
    let best = -1;
    let least = Number.POSITIVE_INFINITY;
    for (let i = 0; i < m; i++) {
      if (alive[i] === 1 && blocked[i] === 0 && (area[i] as number) < least) {
        best = i;
        least = area[i] as number;
      }
    }
    if (best < 0) break;
    const a = prev[best]!;
    const b = next[best]!;
    if (blockedBy(a, best, b)) {
      blocked[best] = 1;
      continue;
    }
    alive[best] = 0;
    next[a] = b;
    prev[b] = a;
    count -= 1;
    area[a] = areaOf(a);
    area[b] = areaOf(b);
    blocked[a] = 0;
    blocked[b] = 0;
  }
  const start = alive.indexOf(1);
  const out: ZoneRing = [];
  let i = start;
  do {
    out.push(at(i));
    i = next[i]!;
  } while (i !== start);
  out.push(at(start));
  return out;
}

// ---- Where the outline is ---------------------------------------------------------------------------------------

const EARTH_RADIUS_M = 6_371_008.8;
const RAD = Math.PI / 180;

/** Metres between two points on the sphere. Good to well under a metre at these distances. */
export function sphereDistanceM(
  a: readonly [number, number],
  b: readonly [number, number],
): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The centroid of an outline: the middle of its area, holes taken out, over all its polygons. Worked out in a plane
 * around the first position (longitude scaled by the cosine of the latitude), which is exact enough for the size of
 * a building or a site.
 */
export function footprintCentroid(geometry: CleanZoneBoundary): [number, number] {
  const rings = ringsOf(geometry);
  const origin = (rings[0] as ZoneRing)[0] as ZonePosition;
  const scale = Math.cos(origin[1] * RAD);
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i++) {
      const p = ring[i] as ZonePosition;
      const q = ring[i + 1] as ZonePosition;
      const x1 = (p[0] - origin[0]) * scale;
      const y1 = p[1] - origin[1];
      const x2 = (q[0] - origin[0]) * scale;
      const y2 = q[1] - origin[1];
      const f = x1 * y2 - x2 * y1;
      // Outer rings run counter-clockwise (positive), holes clockwise (negative): the holes come out by themselves.
      area += f;
      cx += (x1 + x2) * f;
      cy += (y1 + y2) * f;
    }
  }
  if (area === 0) return [origin[0], origin[1]];
  return [origin[0] + cx / (3 * area) / scale, origin[1] + cy / (3 * area)];
}

/** Where a point is against a closed ring, by the even-odd rule. A point on a side counts as inside. */
function insideRing(point: readonly [number, number], ring: ZoneRing): boolean {
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i] as ZonePosition;
    const b = ring[i + 1] as ZonePosition;
    if (
      cross(a, b, point as ZonePosition) === 0 &&
      within(a[0], b[0], point[0]) &&
      within(a[1], b[1], point[1])
    ) {
      return true;
    }
    if (a[1] > point[1] !== b[1] > point[1]) {
      const x = a[0] + ((point[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (x > point[0]) inside = !inside;
    }
  }
  return inside;
}

/** Metres from a point to a segment, in a plane around the point. */
function segmentDistanceM(
  point: readonly [number, number],
  a: ZonePosition,
  b: ZonePosition,
): number {
  const scale = Math.cos(point[1] * RAD) * RAD * EARTH_RADIUS_M;
  const ky = RAD * EARTH_RADIUS_M;
  const ax = (a[0] - point[0]) * scale;
  const ay = (a[1] - point[1]) * ky;
  const bx = (b[0] - point[0]) * scale;
  const by = (b[1] - point[1]) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const length2 = dx * dx + dy * dy;
  const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** The project's place, as the distance check takes it. */
export interface ProjectPlace {
  /** The project's boundary, already checked (`cleanPolygonGeometry`). Wins over the point. */
  boundary?: CleanZoneBoundary;
  point?: { longitude: number; latitude: number };
}

/**
 * Metres from a point (an outline's centroid) to the project: 0 inside its boundary, else to the nearest side of
 * the boundary; with no boundary, to its point. Null: the project has neither, so it is not checked
 * (`05` section 7.2a, "Too far from the project").
 */
export function distanceFromProjectM(
  point: readonly [number, number],
  project: ProjectPlace,
): number | null {
  if (project.boundary) {
    const polygons =
      project.boundary.type === 'Polygon'
        ? [project.boundary.coordinates]
        : project.boundary.coordinates;
    let nearest = Number.POSITIVE_INFINITY;
    for (const polygon of polygons) {
      const outer = polygon[0] as ZoneRing;
      const inHole = polygon
        .slice(1)
        .some((hole) => insideRing(point, hole) && !onRing(point, hole));
      if (insideRing(point, outer) && !inHole) return 0;
      for (const ring of polygon) {
        for (let i = 0; i < ring.length - 1; i++) {
          nearest = Math.min(
            nearest,
            segmentDistanceM(point, ring[i] as ZonePosition, ring[i + 1] as ZonePosition),
          );
        }
      }
    }
    return nearest;
  }
  if (project.point) {
    return sphereDistanceM(point, [project.point.longitude, project.point.latitude]);
  }
  return null;
}

function onRing(point: readonly [number, number], ring: ZoneRing): boolean {
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i] as ZonePosition;
    const b = ring[i + 1] as ZonePosition;
    if (
      cross(a, b, point as ZonePosition) === 0 &&
      within(a[0], b[0], point[0]) &&
      within(a[1], b[1], point[1])
    ) {
      return true;
    }
  }
  return false;
}
