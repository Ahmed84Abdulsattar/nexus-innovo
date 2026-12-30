import { describe, expect, it } from 'vitest';
import {
  buildingFootprintSchema,
  cleanBuildingFootprint,
  cleanPolygonGeometry,
  cleanZoneBoundary,
  distanceFromProjectM,
  FOOTPRINT_INPUT_MAX_POINTS,
  FOOTPRINT_MAX_POINTS,
  FOOTPRINT_TEXT_TARGET,
  footprintCentroid,
  sphereDistanceM,
  storedTextLength,
  ZONE_BOUNDARY_MAX_BYTES,
  ZONE_BOUNDARY_MAX_POINTS,
  type CleanZoneBoundary,
} from '../src/index.js';

/**
 * The check of a building's outline before the worker stores it (P2-48b; 05 section 7.2a): the geometry checks of a
 * zone, and a long or large outline is simplified, never refused for its length.
 */

const CCW = [
  [55.1, 25.1],
  [55.101, 25.1],
  [55.101, 25.101],
  [55.1, 25.101],
  [55.1, 25.1],
];
const CW = [...CCW].reverse();

const r7 = (n: number): number => Math.round(n * 1e7) / 1e7;

/** A ring of `points` positions (the closing one included) on a circle, counter-clockwise. */
function circle(center: [number, number], radiusDeg: number, points: number): number[][] {
  const corners = Array.from({ length: points - 1 }, (_, i) => {
    const t = (2 * Math.PI * i) / (points - 1);
    return [r7(center[0] + radiusDeg * Math.cos(t)), r7(center[1] + radiusDeg * Math.sin(t))];
  });
  return [...corners, corners[0] as number[]];
}

const ringsOf = (g: CleanZoneBoundary): number[][][] =>
  g.type === 'Polygon' ? g.coordinates : g.coordinates.flat();

describe('cleanBuildingFootprint', () => {
  it('stores a clean outline in the ring direction of RFC 7946, whichever way it came', () => {
    for (const ring of [CCW, CW]) {
      const result = cleanBuildingFootprint({ type: 'Polygon', coordinates: [ring] });
      expect(result).toEqual({
        ok: true,
        footprint: { type: 'Polygon', coordinates: [CCW] },
        points: 5,
      });
    }
  });

  it.each([
    [
      'a ring that is not closed',
      { type: 'Polygon', coordinates: [CCW.slice(0, 4).concat([[55.1005, 25.1]])] },
      'ring_not_closed',
    ],
    [
      'a ring that crosses itself',
      {
        type: 'Polygon',
        coordinates: [
          [
            [55.1, 25.1],
            [55.103, 25.102],
            [55.103, 25.1],
            [55.1, 25.101],
            [55.1, 25.1],
          ],
        ],
      },
      'ring_crosses_itself',
    ],
    [
      'a ring with no area',
      {
        type: 'Polygon',
        coordinates: [
          [
            [55.1, 25.1],
            [55.101, 25.1],
            [55.102, 25.1],
            [55.1, 25.1],
          ],
        ],
      },
      'ring_no_area',
    ],
    [
      'a hole outside its outer ring',
      {
        type: 'Polygon',
        coordinates: [
          CCW,
          [
            [55.2, 25.2],
            [55.2, 25.201],
            [55.201, 25.201],
            [55.201, 25.2],
            [55.2, 25.2],
          ],
        ],
      },
      'hole_outside',
    ],
    [
      'overlapping polygons',
      {
        type: 'MultiPolygon',
        coordinates: [[CCW], [CCW.map(([x, y]) => [r7((x as number) + 0.0005), y as number])]],
      },
      'polygons_overlap',
    ],
    [
      'another member',
      { type: 'Polygon', coordinates: [CCW], crs: { type: 'name' } },
      'other_member',
    ],
    ['a point', { type: 'Point', coordinates: [55.1, 25.1] }, 'not_a_polygon'],
  ])('refuses %s', (_what, value, reason) => {
    expect(cleanBuildingFootprint(value)).toEqual({ ok: false, reason });
  });

  it('a 600-point outline is simplified to at most 500 and stored, not refused', () => {
    const ring = circle([55.1, 25.1], 0.0003, 600);
    const result = cleanBuildingFootprint({ type: 'Polygon', coordinates: [ring] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.simplifiedFrom).toBe(600);
    expect(result.points).toBeLessThanOrEqual(FOOTPRINT_MAX_POINTS);
    expect(result.points).toBeGreaterThan(400);
    // The result passes every check again and the contract's form; every position is one of the source's.
    expect(
      cleanPolygonGeometry(result.footprint, { maxPoints: 600, maxBytes: ZONE_BOUNDARY_MAX_BYTES })
        .ok,
    ).toBe(true);
    expect(buildingFootprintSchema.safeParse(result.footprint).success).toBe(true);
    const source = new Set(ring.map((p) => p.join(',')));
    expect(
      ringsOf(result.footprint)
        .flat()
        .every((p) => source.has(p.join(','))),
    ).toBe(true);
  });

  it('"at most 500 points" is for the whole outline: four rings of 499 come out at 500 or fewer in all (M2)', () => {
    const polygons = Array.from({ length: 4 }, (_, i) => [
      circle([55.1 + i * 0.01, 25.1], 0.003, 499),
    ]);
    const result = cleanBuildingFootprint({ type: 'MultiPolygon', coordinates: polygons });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.simplifiedFrom).toBe(1996);
    expect(result.points).toBeLessThanOrEqual(FOOTPRINT_MAX_POINTS);
    expect(result.points).toBeGreaterThan(400);
    const rings = ringsOf(result.footprint);
    expect(rings).toHaveLength(4);
    // Shared by size: equal rings keep equal shares.
    expect(new Set(rings.map((r) => r.length)).size).toBe(1);
    expect(storedTextLength(result.footprint)).toBeLessThanOrEqual(FOOTPRINT_TEXT_TARGET);
    expect(buildingFootprintSchema.safeParse(result.footprint).success).toBe(true);
  });

  it('an outline of more than 125 rings cannot keep 4 positions a ring within 500: cannot_simplify', () => {
    // 20 polygons, each a square with 6 square holes: 140 rings of 5 positions, 700 in all.
    const square = (x: number, y: number, size: number): number[][] => [
      [r7(x), r7(y)],
      [r7(x + size), r7(y)],
      [r7(x + size), r7(y + size)],
      [r7(x), r7(y + size)],
      [r7(x), r7(y)],
    ];
    const polygons = Array.from({ length: 20 }, (_, i) => [
      square(55.1 + i * 0.01, 25.1, 0.008),
      ...Array.from({ length: 6 }, (_, k) =>
        [...square(55.1 + i * 0.01 + 0.0005 + k * 0.0012, 25.1005, 0.001)].reverse(),
      ),
    ]);
    const value = { type: 'MultiPolygon', coordinates: polygons };
    expect(
      cleanPolygonGeometry(value, { maxPoints: 2000, maxBytes: Number.POSITIVE_INFINITY }).ok,
    ).toBe(true);
    expect(cleanBuildingFootprint(value)).toEqual({ ok: false, reason: 'cannot_simplify' });
  });

  it('keeps a hole inside its outer ring while it simplifies, and each ring its direction', () => {
    const outer = circle([55.1, 25.1], 0.002, 700);
    const hole = [...circle([55.1, 25.1], 0.0019, 300)].reverse();
    const result = cleanBuildingFootprint({ type: 'Polygon', coordinates: [outer, hole] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [o, h] = ringsOf(result.footprint);
    expect(o!.length + h!.length).toBeLessThanOrEqual(FOOTPRINT_MAX_POINTS);
    expect(h!.length).toBeLessThan(300);
    expect(cleanZoneBoundary(result.footprint).ok).toBe(true);
    // The outer ring still runs counter-clockwise and the hole clockwise.
    const area = (ring: number[][]): number =>
      ring.slice(0, -1).reduce((sum, [x1, y1], i) => {
        const [x2, y2] = ring[i + 1]!;
        return sum + x1! * y2! - x2! * y1!;
      }, 0);
    expect(area(o!)).toBeGreaterThan(0);
    expect(area(h!)).toBeLessThan(0);
  });

  it('does not read an outline of more positions than the bound, the bound of a zone (M1)', () => {
    expect(FOOTPRINT_INPUT_MAX_POINTS).toBe(ZONE_BOUNDARY_MAX_POINTS);
    const ring = circle([55.1, 25.1], 0.003, FOOTPRINT_INPUT_MAX_POINTS + 1);
    expect(cleanBuildingFootprint({ type: 'Polygon', coordinates: [ring] })).toEqual({
      ok: false,
      reason: 'too_many_points',
    });
  });

  it('the zone check keeps its own limits (P2-51)', () => {
    const ring = circle([55.1, 25.1], 0.003, ZONE_BOUNDARY_MAX_POINTS + 1);
    expect(cleanZoneBoundary({ type: 'Polygon', coordinates: [ring] })).toEqual({
      ok: false,
      reason: 'too_many_points',
    });
  });
});

describe('where an outline is', () => {
  it('the centroid is the middle of the area, holes taken out', () => {
    const [x, y] = footprintCentroid({ type: 'Polygon', coordinates: [CCW as [number, number][]] });
    expect(x).toBeCloseTo(55.1005, 9);
    expect(y).toBeCloseTo(25.1005, 9);
  });

  it('measures from the boundary when there is one (0 inside), else from the point, else not at all', () => {
    const boundary: CleanZoneBoundary = {
      type: 'Polygon',
      coordinates: [
        [
          [55.0, 25.0],
          [55.1, 25.0],
          [55.1, 25.1],
          [55.0, 25.1],
          [55.0, 25.0],
        ],
      ],
    };
    const inside: [number, number] = [55.05, 25.05];
    const east: [number, number] = [55.15, 25.05];
    expect(distanceFromProjectM(inside, { boundary, point: { longitude: 56, latitude: 26 } })).toBe(
      0,
    );
    // 0.05 degrees of longitude at 25.05 degrees north: about 5,040 m.
    expect(distanceFromProjectM(east, { boundary })).toBeGreaterThan(5000);
    expect(distanceFromProjectM(east, { boundary })).toBeLessThan(5100);
    expect(distanceFromProjectM(east, { point: { longitude: 55.15, latitude: 25.05 } })).toBe(0);
    expect(distanceFromProjectM(east, {})).toBeNull();
    expect(sphereDistanceM([55, 25], [55, 25.01])).toBeCloseTo(1112, 0);
  });
});
