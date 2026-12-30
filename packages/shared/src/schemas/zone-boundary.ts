import {
  FOOTPRINT_MAX_HOLES,
  FOOTPRINT_MAX_POLYGONS,
  ZONE_BOUNDARY_MAX_POINTS,
  ZONE_BOUNDARY_TYPES,
} from './spatial.js';

/**
 * The check of a zone's boundary before it is stored (P2-51; P2-31 review N4, Q539).
 *
 * `core.zone.boundary` holds only clean RFC 7946 geometry: a `Polygon` or a `MultiPolygon` in WGS 84, with closed
 * rings in the RFC's direction (the outer ring counter-clockwise, a hole clockwise) and nothing else in it. What is
 * not that is stored as NO boundary, with a fixed reason for the log; it is never repaired by guessing.
 *
 * Four things are put right, because they change nothing of the shape:
 * - the direction of a ring (a ring drawn the other way round is the same ring);
 * - a height (a third number of a position) is dropped;
 * - a number is cut to 7 decimals (about a centimetre);
 * - a position that repeats the one before it after that cut is dropped (a curved wall drawn in millimetres).
 *
 * Everything else is refused: another geometry type, another member (`crs`, `bbox`: the first would say the numbers
 * are not WGS 84), a ring that is not closed, has fewer than 4 positions, has no area or crosses itself, a hole
 * that is not inside its outer ring, holes that overlap or lie one inside another, polygons that overlap, a number
 * outside the ranges of longitude and latitude, and a boundary over the limits.
 *
 * Pure: no database, no clock. The worker calls it; the database then checks the shape and the size
 * (`zone_boundary_chk`, migration 0034).
 */

export type ZonePosition = [longitude: number, latitude: number];
export type ZoneRing = ZonePosition[];
export type CleanZoneBoundary =
  | { type: 'Polygon'; coordinates: ZoneRing[] }
  | { type: 'MultiPolygon'; coordinates: ZoneRing[][] };

/** Why a boundary was not stored. Fixed words: they go into a log line and a run's details, never a value. */
export const ZONE_BOUNDARY_REFUSALS = [
  'not_an_object',
  'not_a_polygon',
  'other_member',
  'bad_coordinates',
  'bad_position',
  'out_of_range',
  'ring_too_short',
  'ring_not_closed',
  'ring_no_area',
  'ring_crosses_itself',
  'hole_outside',
  'holes_overlap',
  'polygons_overlap',
  'too_many_points',
  'too_many_parts',
  'too_large',
] as const;
export type ZoneBoundaryRefusal = (typeof ZONE_BOUNDARY_REFUSALS)[number];

export type ZoneBoundaryResult =
  { ok: true; boundary: CleanZoneBoundary } | { ok: false; reason: ZoneBoundaryRefusal };

/** The most bytes a stored boundary may have as JSON text (`zone_boundary_chk`). */
export const ZONE_BOUNDARY_MAX_BYTES = 65_536;
/** Decimals kept of a longitude or latitude: 7 is about a centimetre. */
export const ZONE_BOUNDARY_DECIMALS = 7;

class Refused extends Error {
  constructor(readonly reason: ZoneBoundaryRefusal) {
    super(reason);
  }
}

const SCALE = 10 ** ZONE_BOUNDARY_DECIMALS;
const round = (n: number): number => {
  const r = Math.round(n * SCALE) / SCALE;
  return r === 0 ? 0 : r; // never -0
};

function positionOf(value: unknown): ZonePosition {
  if (!Array.isArray(value) || (value.length !== 2 && value.length !== 3))
    throw new Refused('bad_position');
  const [longitude, latitude, height] = value as unknown[];
  if (typeof longitude !== 'number' || typeof latitude !== 'number')
    throw new Refused('bad_position');
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) throw new Refused('bad_position');
  // A height is dropped, but it must be a number: anything else is not a position.
  if (value.length === 3 && (typeof height !== 'number' || !Number.isFinite(height))) {
    throw new Refused('bad_position');
  }
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) {
    throw new Refused('out_of_range');
  }
  return [round(longitude), round(latitude)];
}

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

/**
 * Does a closed ring touch or cross itself? Two sides that are not neighbours must not meet at all; neighbours meet
 * at their shared corner only (a side that folds back onto the one before it has no area and is refused too).
 * Every pair of sides is compared: fine for a room (a few dozen corners) and bounded by `ZONE_BOUNDARY_MAX_POINTS`.
 */
function crossesItself(ring: ZoneRing): boolean {
  const sides = ring.length - 1;
  for (let i = 0; i < sides; i++) {
    const a1 = ring[i] as ZonePosition;
    const a2 = ring[i + 1] as ZonePosition;
    if (a1[0] === a2[0] && a1[1] === a2[1]) return true; // the same corner twice in a row
    for (let j = i + 1; j < sides; j++) {
      const b1 = ring[j] as ZonePosition;
      const b2 = ring[j + 1] as ZonePosition;
      const neighbours = j === i + 1 || (i === 0 && j === sides - 1);
      if (!neighbours) {
        if (segmentsMeet(a1, a2, b1, b2)) return true;
        continue;
      }
      // Neighbours share one corner. They overlap when they lie on one line and run back over each other.
      const [shared, endA, endB] = j === i + 1 ? [a2, a1, b2] : [a1, a2, b1];
      if (cross(shared, endA, endB) === 0) {
        const dot =
          (endA[0] - shared[0]) * (endB[0] - shared[0]) +
          (endA[1] - shared[1]) * (endB[1] - shared[1]);
        if (dot > 0) return true;
      }
    }
  }
  return false;
}

/** The points counted so far, and the most the geometry may have. */
interface PointCount {
  points: number;
  readonly max: number;
}

function ringOf(value: unknown, outer: boolean, count: PointCount): ZoneRing {
  if (!Array.isArray(value)) throw new Refused('bad_coordinates');
  count.points += value.length;
  // Counted before the positions are read, so a huge ring costs nothing.
  if (count.points > count.max) throw new Refused('too_many_points');
  if (value.length < 4) throw new Refused('ring_too_short');
  // After the cut to 7 decimals, points less than about a centimetre apart (a curved wall) can be the same
  // position twice in a row. The second one adds nothing to the shape and is dropped.
  const ring: ZoneRing = [];
  for (const position of value.map(positionOf)) {
    const before = ring[ring.length - 1];
    if (before === undefined || before[0] !== position[0] || before[1] !== position[1]) {
      ring.push(position);
    }
  }
  if (ring.length < 4) throw new Refused('ring_too_short');
  const first = ring[0] as ZonePosition;
  const last = ring[ring.length - 1] as ZonePosition;
  if (first[0] !== last[0] || first[1] !== last[1]) throw new Refused('ring_not_closed');
  const area = signedArea2(ring);
  if (area === 0) throw new Refused('ring_no_area');
  if (crossesItself(ring)) throw new Refused('ring_crosses_itself');
  // RFC 7946 section 3.1.6: the outer ring counter-clockwise, a hole clockwise.
  return area > 0 === outer ? ring : ring.reverse();
}

/**
 * How near a point must be to a side to count as lying ON it, in degrees. Positions are cut to 7 decimals, so a
 * corner that sits on an oblique side of another ring can be off its line by up to that step (about a centimetre);
 * and the middle of a side, worked out in floating point, is never exactly on it. The larger of the rounding step
 * and a billionth of the side's length.
 */
const ON_TOLERANCE_DEG = 1e-7;
const ON_TOLERANCE_RELATIVE = 1e-9;

/**
 * The length of the side a-b, in degrees. A plain square root: `Math.hypot` is several times slower. The two may
 * differ by about 1 ulp of the length (P2-48b review), which is negligible against the tolerance below.
 */
const lengthOf = (a: ZonePosition, b: ZonePosition): number => {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return Math.sqrt(dx * dx + dy * dy);
};

/** Which side of the line a-b the point is on: 1 left, -1 right, 0 within the tolerance of the line. */
function sideOf(a: ZonePosition, b: ZonePosition, point: ZonePosition): -1 | 0 | 1 {
  const length = lengthOf(a, b);
  // cross = length x the distance from the line.
  const limit = Math.max(ON_TOLERANCE_DEG, ON_TOLERANCE_RELATIVE * length) * length;
  const d = cross(a, b, point);
  return d > limit ? 1 : d < -limit ? -1 : 0;
}

/** Is the point on the side a-b, within the tolerance? */
function onSide(a: ZonePosition, b: ZonePosition, point: ZonePosition): boolean {
  if (sideOf(a, b, point) !== 0) return false;
  const length = lengthOf(a, b);
  const limit = Math.max(ON_TOLERANCE_DEG, ON_TOLERANCE_RELATIVE * length) * length;
  // How far along the side the point is, times the length: from 0 to length squared.
  const along = (point[0] - a[0]) * (b[0] - a[0]) + (point[1] - a[1]) * (b[1] - a[1]);
  return along >= -limit && along <= length * length + limit;
}

/** Do two sides cross at one point inside both? Touching at a corner or along a stretch is not a crossing. */
function sidesCross(
  p1: ZonePosition,
  p2: ZonePosition,
  p3: ZonePosition,
  p4: ZonePosition,
): boolean {
  // A corner within the tolerance of the other side lies ON it: that is touching, not crossing.
  return sideOf(p3, p4, p1) * sideOf(p3, p4, p2) < 0 && sideOf(p1, p2, p3) * sideOf(p1, p2, p4) < 0;
}

// ---- The bounding-box pre-filter (P2-48b review M1) ----------------------------------------------------------------
//
// It only skips work whose answer is already known; it never changes a result (a test compares every check with and
// without it on random geometry). Why each skip is sound:
// - a CROSSING (`sidesCross`) needs each side's ends strictly on both sides of the other's line, beyond the
//   tolerance, so the two sides really meet at a point that lies in both their boxes;
// - a point ON a side (`onSide`) is within the tolerance t = max(ON_TOLERANCE_DEG, ON_TOLERANCE_RELATIVE x length)
//   of the side's line and at most t beyond its ends, so within t x sqrt(2) of the side's box in each coordinate.
//   The length is at most |dx| + |dy|, so a margin of 2 x max(ON_TOLERANCE_DEG, ON_TOLERANCE_RELATIVE x (|dx| + |dy|))
//   covers it;
// - a point INSIDE a ring (`placeOf`, even-odd) lies within the ring's box: outside it, no side straddles the
//   point's latitude, or every crossing is on the same side of it.
// So rings (or polygons) whose boxes, widened by that margin, do not meet cannot cross, share an area, or have a
// point of one inside or on the other.

/** A box: west, south, east, north. */
type Box = readonly [number, number, number, number];

const boxes = new WeakMap<ZoneRing, Box>();

/** The box of a ring, worked out once per ring (rings are not changed after they are read). */
function boxOf(ring: ZoneRing): Box {
  let box = boxes.get(ring);
  if (box === undefined) {
    let w = Number.POSITIVE_INFINITY;
    let s = Number.POSITIVE_INFINITY;
    let e = Number.NEGATIVE_INFINITY;
    let n = Number.NEGATIVE_INFINITY;
    for (const [x, y] of ring) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
    box = [w, s, e, n];
    boxes.set(ring, box);
  }
  return box;
}

function boxOfRings(rings: readonly ZoneRing[]): Box {
  let [w, s, e, n] = boxOf(rings[0] as ZoneRing);
  for (const ring of rings.slice(1)) {
    const [w2, s2, e2, n2] = boxOf(ring);
    w = Math.min(w, w2);
    s = Math.min(s, s2);
    e = Math.max(e, e2);
    n = Math.max(n, n2);
  }
  return [w, s, e, n];
}

/** The margin for the sides inside boxes `a` and `b`: no side is longer than the sum of their widths and heights. */
const marginOf = (a: Box, b: Box): number =>
  2 *
  Math.max(
    ON_TOLERANCE_DEG,
    ON_TOLERANCE_RELATIVE * (a[2] - a[0] + a[3] - a[1] + b[2] - b[0] + b[3] - b[1]),
  );

/** Do the boxes meet, once widened by `margin`? */
const boxesMeet = (a: Box, b: Box, margin: number): boolean =>
  a[0] - margin <= b[2] && b[0] - margin <= a[2] && a[1] - margin <= b[3] && b[1] - margin <= a[3];

/** Off for the equivalence test only (`PolygonGeometryLimits.boxFilter`). Set for the length of one check. */
let boxFilter = true;

/** Do the two sides' boxes meet, widened by the margin of their own lengths? */
function sideBoxesMeet(
  p1: ZonePosition,
  p2: ZonePosition,
  p3: ZonePosition,
  p4: ZonePosition,
): boolean {
  const margin =
    2 *
    Math.max(
      ON_TOLERANCE_DEG,
      ON_TOLERANCE_RELATIVE *
        (Math.abs(p2[0] - p1[0]) +
          Math.abs(p2[1] - p1[1]) +
          Math.abs(p4[0] - p3[0]) +
          Math.abs(p4[1] - p3[1])),
    );
  return (
    Math.min(p1[0], p2[0]) - margin <= Math.max(p3[0], p4[0]) &&
    Math.min(p3[0], p4[0]) - margin <= Math.max(p1[0], p2[0]) &&
    Math.min(p1[1], p2[1]) - margin <= Math.max(p3[1], p4[1]) &&
    Math.min(p3[1], p4[1]) - margin <= Math.max(p1[1], p2[1])
  );
}

/** Can the point be ON the side a-b? Outside the side's box widened by the margin of its length, it cannot. */
function nearSide(a: ZonePosition, b: ZonePosition, point: ZonePosition): boolean {
  const margin =
    2 *
    Math.max(
      ON_TOLERANCE_DEG,
      ON_TOLERANCE_RELATIVE * (Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1])),
    );
  return (
    point[0] >= Math.min(a[0], b[0]) - margin &&
    point[0] <= Math.max(a[0], b[0]) + margin &&
    point[1] >= Math.min(a[1], b[1]) - margin &&
    point[1] <= Math.max(a[1], b[1]) + margin
  );
}

function ringsCross(a: ZoneRing, b: ZoneRing): boolean {
  if (boxFilter && !boxesMeet(boxOf(a), boxOf(b), marginOf(boxOf(a), boxOf(b)))) return false;
  for (let i = 0; i < a.length - 1; i++) {
    for (let j = 0; j < b.length - 1; j++) {
      if (
        boxFilter &&
        !sideBoxesMeet(
          a[i] as ZonePosition,
          a[i + 1] as ZonePosition,
          b[j] as ZonePosition,
          b[j + 1] as ZonePosition,
        )
      ) {
        continue;
      }
      if (
        sidesCross(
          a[i] as ZonePosition,
          a[i + 1] as ZonePosition,
          b[j] as ZonePosition,
          b[j + 1] as ZonePosition,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Where a point is against a closed ring. `on`: within the tolerance of one of its sides. */
function placeOf(point: ZonePosition, ring: ZoneRing): 'inside' | 'on' | 'outside' {
  let inside = false;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i] as ZonePosition;
    const b = ring[i + 1] as ZonePosition;
    if ((!boxFilter || nearSide(a, b, point)) && onSide(a, b, point)) return 'on';
    if (a[1] > point[1] !== b[1] > point[1]) {
      const x = a[0] + ((point[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (x > point[0]) inside = !inside;
    }
  }
  return inside ? 'inside' : 'outside';
}

/** Is the ring `inner` inside the ring `outer`? It may touch it; it may not cross it or lie outside it. */
function ringInside(inner: ZoneRing, outer: ZoneRing): boolean {
  if (ringsCross(inner, outer)) return false;
  let touchesOnly = true;
  for (const point of inner.slice(0, -1)) {
    const place = placeOf(point, outer);
    if (place === 'outside') return false;
    if (place === 'inside') touchesOnly = false;
  }
  // Every corner on the outer ring: the two rings are the same outline, so the hole leaves nothing.
  return !touchesOnly;
}

/** The corners of a ring and the middle of each of its sides. */
function samplesOf(ring: ZoneRing): ZonePosition[] {
  const samples: ZonePosition[] = [];
  for (let i = 0; i < ring.length - 1; i++) {
    const a = ring[i] as ZonePosition;
    const b = ring[i + 1] as ZonePosition;
    samples.push(a, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
  }
  return samples;
}

/** Every corner of each ring lies on the other: the two rings draw the same outline. */
function sameOutline(a: ZoneRing, b: ZoneRing): boolean {
  return (
    a.slice(0, -1).every((point) => placeOf(point, b) === 'on') &&
    b.slice(0, -1).every((point) => placeOf(point, a) === 'on')
  );
}

/**
 * Do the areas inside two rings meet? Touching along a side or at a corner is not meeting. Found by: two sides that
 * cross; the same outline twice; or a corner or the middle of a side of one that is inside the other (which is also
 * how a ring inside the other is found).
 */
function ringsShareArea(a: ZoneRing, b: ZoneRing): boolean {
  if (boxFilter && !boxesMeet(boxOf(a), boxOf(b), marginOf(boxOf(a), boxOf(b)))) return false;
  if (ringsCross(a, b) || sameOutline(a, b)) return true;
  return (
    samplesOf(a).some((point) => placeOf(point, b) === 'inside') ||
    samplesOf(b).some((point) => placeOf(point, a) === 'inside')
  );
}

/** Is the point inside the polygon's area: inside its outer ring and outside (not on) every hole? */
function inSolid(point: ZonePosition, polygon: ZoneRing[]): boolean {
  return (
    placeOf(point, polygon[0] as ZoneRing) === 'inside' &&
    polygon.slice(1).every((hole) => placeOf(point, hole) === 'outside')
  );
}

/**
 * Do two polygons share an area? Touching along a side or at a corner is not an overlap, and a polygon that lies
 * in a hole of the other is apart from it. Found by:
 * - a side of ANY ring of one (outer or hole) that crosses a side of any ring of the other. Near a crossing of two
 *   rings, the two areas always meet: a part in an L-shaped hole that cuts across the solid corner is found so;
 * - the same outline twice;
 * - a corner or the middle of a side of ANY ring of one that is inside the area of the other. A point on a hole is
 *   on the edge of its polygon's area, so the area is right next to it.
 */
function polygonsOverlap(a: ZoneRing[], b: ZoneRing[]): boolean {
  if (boxFilter) {
    const boxA = boxOfRings(a);
    const boxB = boxOfRings(b);
    if (!boxesMeet(boxA, boxB, marginOf(boxA, boxB))) return false;
  }
  if (sameOutline(a[0] as ZoneRing, b[0] as ZoneRing)) return true;
  for (const ringA of a) {
    for (const ringB of b) if (ringsCross(ringA, ringB)) return true;
  }
  const reaches = (from: ZoneRing[], into: ZoneRing[]): boolean =>
    from.some((ring) => samplesOf(ring).some((point) => inSolid(point, into)));
  return reaches(a, b) || reaches(b, a);
}

function polygonOf(value: unknown, count: PointCount): ZoneRing[] {
  if (!Array.isArray(value) || value.length === 0) throw new Refused('bad_coordinates');
  if (value.length > FOOTPRINT_MAX_HOLES + 1) throw new Refused('too_many_parts');
  const rings = value.map((ring, index) => ringOf(ring, index === 0, count));
  const outer = rings[0] as ZoneRing;
  const holes = rings.slice(1);
  for (const hole of holes) {
    if (!ringInside(hole, outer)) throw new Refused('hole_outside');
  }
  // Two holes may touch; they may not overlap, and one may not lie inside another (RFC 7946 leaves that area
  // unsaid, so it is refused, not guessed).
  for (let i = 0; i < holes.length; i++) {
    for (let j = i + 1; j < holes.length; j++) {
      if (ringsShareArea(holes[i] as ZoneRing, holes[j] as ZoneRing))
        throw new Refused('holes_overlap');
    }
  }
  return rings;
}

/** The limits of one check: the most positions (over all rings, as given) and the most bytes as stored text. */
export interface PolygonGeometryLimits {
  maxPoints: number;
  maxBytes: number;
  /**
   * The bounding-box pre-filter, on unless false. ONLY the test that proves it changes no result turns it off.
   */
  boxFilter?: boolean;
}

/**
 * The boundary to store, or the reason there is none. `value` is what a source gave: anything.
 * The numbers must already be WGS 84 longitude and latitude: this does not convert coordinates.
 */
export function cleanZoneBoundary(value: unknown): ZoneBoundaryResult {
  return cleanPolygonGeometry(value, {
    maxPoints: ZONE_BOUNDARY_MAX_POINTS,
    maxBytes: ZONE_BOUNDARY_MAX_BYTES,
  });
}

/**
 * THE GEOMETRY CHECKS, shared by a zone's boundary (`cleanZoneBoundary`) and a building's outline
 * (`cleanBuildingFootprint`, P2-48b): the rules above, with the limits of the caller. Pure.
 */
export function cleanPolygonGeometry(
  value: unknown,
  limits: PolygonGeometryLimits,
): ZoneBoundaryResult {
  const filterBefore = boxFilter;
  boxFilter = limits.boxFilter !== false;
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Refused('not_an_object');
    }
    const { type, coordinates, ...rest } = value as Record<string, unknown>;
    if (!(ZONE_BOUNDARY_TYPES as readonly unknown[]).includes(type))
      throw new Refused('not_a_polygon');
    if (Object.keys(rest).length > 0) throw new Refused('other_member');
    const count: PointCount = { points: 0, max: limits.maxPoints };
    let boundary: CleanZoneBoundary;
    if (type === 'Polygon') {
      boundary = { type: 'Polygon', coordinates: polygonOf(coordinates, count) };
    } else {
      if (!Array.isArray(coordinates) || coordinates.length === 0)
        throw new Refused('bad_coordinates');
      if (coordinates.length > FOOTPRINT_MAX_POLYGONS) throw new Refused('too_many_parts');
      boundary = {
        type: 'MultiPolygon',
        coordinates: coordinates.map((polygon) => polygonOf(polygon, count)),
      };
      const polygons = boundary.coordinates;
      for (let i = 0; i < polygons.length; i++) {
        for (let j = i + 1; j < polygons.length; j++) {
          if (polygonsOverlap(polygons[i] as ZoneRing[], polygons[j] as ZoneRing[])) {
            throw new Refused('polygons_overlap');
          }
        }
      }
    }
    if (storedTextLength(boundary) > limits.maxBytes) throw new Refused('too_large');
    return { ok: true, boundary };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  } finally {
    boxFilter = filterBefore;
  }
}

/**
 * The length of a geometry as PostgreSQL writes jsonb as text (a space after each comma and colon), which is what
 * the CHECKs of the database measure (`zone_boundary_chk`, `building_footprint_chk`). Numbers and the two member
 * names only, so every character is one byte.
 */
export function storedTextLength(geometry: CleanZoneBoundary): number {
  return JSON.stringify(geometry).replace(/,/g, ', ').replace(/:/g, ': ').length;
}
