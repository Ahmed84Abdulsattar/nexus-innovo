import { describe, expect, it } from 'vitest';
import {
  cleanBuildingFootprint,
  cleanPolygonGeometry,
  cleanZoneBoundary,
  FOOTPRINT_INPUT_MAX_POINTS,
  ZONE_BOUNDARY_MAX_BYTES,
  ZONE_BOUNDARY_MAX_POINTS,
} from '../src/index.js';

/**
 * P2-48b review M1: the geometry checks of a zone and of a building outline are bounded in time, and the
 * bounding-box pre-filter that makes them so changes no result.
 */

const r7 = (n: number): number => Math.round(n * 1e7) / 1e7;

/** A seeded random number in [0, 1) (mulberry32): the same cases on every run. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A closed ring of `points` positions on a circle, counter-clockwise (or clockwise). */
function circle(
  center: [number, number],
  radius: number,
  points: number,
  clockwise = false,
): number[][] {
  const corners = Array.from({ length: points - 1 }, (_, i) => {
    const t = ((clockwise ? -1 : 1) * 2 * Math.PI * i) / (points - 1);
    return [r7(center[0] + radius * Math.cos(t)), r7(center[1] + radius * Math.sin(t))];
  });
  return [...corners, corners[0] as number[]];
}

/** Positions over all rings of a Polygon or MultiPolygon. */
const positionsOf = (value: unknown): number => {
  const g = value as { type: string; coordinates: number[][][] | number[][][][] };
  const rings =
    g.type === 'Polygon'
      ? (g.coordinates as number[][][])
      : (g.coordinates as number[][][][]).flat();
  return rings.reduce((sum, ring) => sum + ring.length, 0);
};

const LIMITS = { maxPoints: ZONE_BOUNDARY_MAX_POINTS, maxBytes: ZONE_BOUNDARY_MAX_BYTES };

describe('the bounding-box pre-filter changes no result', () => {
  it('on random geometry that touches, overlaps, nests and lies within the tolerance', () => {
    const next = random(48_207);
    const G = 1e-4; // one grid step: about 10 m
    const int = (n: number): number => Math.floor(next() * n);
    /** A grid value, now and then moved by one or two steps of the 7th decimal (inside the tolerance). */
    const at = (base: number, steps: number): number => {
      const jitter = next() < 0.15 ? (int(5) - 2) * 1e-7 : 0;
      return r7(base + steps * G + jitter);
    };
    const rect = (x: number, y: number, w: number, h: number): number[][] => {
      const ring = [
        [at(55, x), at(25, y)],
        [at(55, x + w), at(25, y)],
        [at(55, x + w), at(25, y + h)],
        [at(55, x), at(25, y + h)],
      ];
      return [...ring, ring[0] as number[]];
    };
    /** A star-shaped ring around a grid point: may touch itself, have no area, or be fine. */
    const star = (x: number, y: number): number[][] => {
      const n = 3 + int(6);
      const corners = Array.from({ length: n }, (_, i) => {
        const t = (2 * Math.PI * (i + next() * 0.8)) / n;
        const r = 1 + int(5);
        return [at(55, x + Math.round(r * Math.cos(t))), at(25, y + Math.round(r * Math.sin(t)))];
      });
      return [...corners, corners[0] as number[]];
    };
    /** Corners in any order: crosses itself more often than not. */
    const scribble = (x: number, y: number): number[][] => {
      const corners = Array.from({ length: 4 + int(3) }, () => [
        at(55, x + int(7)),
        at(25, y + int(7)),
      ]);
      return [...corners, corners[0] as number[]];
    };
    const polygon = (spread: number): number[][][] => {
      const x = int(spread);
      const y = int(spread);
      const w = 2 + int(8);
      const h = 2 + int(8);
      const kind = next();
      if (kind < 0.15) return [scribble(x, y)];
      if (kind >= 0.65) {
        // A star, now and then with a hole that may or may not be inside it.
        return next() < 0.2
          ? [star(x + 4, y + 4), [...rect(x + 3, y + 3, 2, 2)].reverse()]
          : [star(x + 4, y + 4)];
      }
      // A rectangle with up to 2 holes, mostly inside it (some touch its sides, some each other).
      const holes = Array.from({ length: int(3) }, () => {
        const hw = 1 + int(Math.max(1, w - 2));
        const hh = 1 + int(Math.max(1, h - 2));
        return [...rect(x + int(w - hw + 1), y + int(h - hh + 1), hw, hh)].reverse();
      });
      return [rect(x, y, w, h), ...holes];
    };

    const seen = new Map<string, number>();
    for (let n = 0; n < 4000; n++) {
      const spread = next() < 0.3 ? 60 : 12; // far apart (the filter skips), or crowded (it does not)
      const value =
        next() < 0.25
          ? { type: 'Polygon', coordinates: polygon(spread) }
          : {
              type: 'MultiPolygon',
              coordinates: Array.from({ length: 2 + int(5) }, () => polygon(spread)),
            };
      const filtered = cleanPolygonGeometry(value, LIMITS);
      const unfiltered = cleanPolygonGeometry(value, { ...LIMITS, boxFilter: false });
      expect(filtered).toEqual(unfiltered);
      const key = filtered.ok ? 'ok' : filtered.reason;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    // The cases reach every outcome the filter takes part in.
    for (const outcome of [
      'ok',
      'polygons_overlap',
      'holes_overlap',
      'hole_outside',
      'ring_crosses_itself',
    ]) {
      expect(seen.get(outcome) ?? 0, outcome).toBeGreaterThan(20);
    }
  });

  it('cleanZoneBoundary is the filtered check', () => {
    const value = {
      type: 'MultiPolygon',
      coordinates: [[circle([55.1, 25.1], 0.001, 40)], [circle([55.1022, 25.1], 0.001, 40)]],
    };
    expect(cleanZoneBoundary(value)).toEqual(cleanPolygonGeometry(value, LIMITS));
    expect(cleanZoneBoundary(value).ok).toBe(true);
  });
});

/**
 * The worst inputs the limits allow: 2,000 positions (`ZONE_BOUNDARY_MAX_POINTS`, and `FOOTPRINT_INPUT_MAX_POINTS`
 * for an outline) laid out so that the boxes of rings and polygons meet and the pre-filter skips as little as it can.
 * Each must take less than a second on CI, so a source's geometry never holds the worker's event loop for long.
 */
describe('the time of the worst inputs the limits allow', () => {
  const C: [number, number] = [55.2, 25.0];
  const cases: [string, unknown][] = [
    ['one ring of 2,000 positions', { type: 'Polygon', coordinates: [circle(C, 0.003, 2000)] }],
    [
      '20 nested rings, each in the hole of the one around it (every box meets every other)',
      {
        type: 'MultiPolygon',
        coordinates: Array.from({ length: 20 }, (_, k) => {
          const radius = 0.01 * (1 - k * 0.045);
          return [circle(C, radius, 50), circle(C, radius - 0.0002, 50, true)];
        }),
      },
    ],
    [
      'one polygon: an outer ring of 1,000 and 10 holes of 100',
      {
        type: 'Polygon',
        coordinates: [
          circle(C, 0.01, 1000),
          ...Array.from({ length: 10 }, (_, k) =>
            circle(
              [C[0] - 0.005 + (k % 5) * 0.0025, C[1] - 0.002 + Math.floor(k / 5) * 0.004],
              0.001,
              100,
              true,
            ),
          ),
        ],
      },
    ],
    [
      'a ring of 500 + 500 around a round polygon of 1,000',
      {
        type: 'MultiPolygon',
        coordinates: [
          [circle(C, 0.01, 500), circle(C, 0.009, 500, true)],
          [circle(C, 0.0085, 1000)],
        ],
      },
    ],
  ];

  // Warm the code up first, so the measure is the check and not the compiler.
  cleanZoneBoundary({ type: 'Polygon', coordinates: [circle(C, 0.003, 200)] });
  cleanBuildingFootprint({ type: 'Polygon', coordinates: [circle(C, 0.003, 600)] });

  it.each(cases)('the zone check of %s: valid, under 1 s', (_what, value) => {
    // Exactly the bound: the worst the limits allow.
    expect(positionsOf(value)).toBe(ZONE_BOUNDARY_MAX_POINTS);
    const started = performance.now();
    const result = cleanZoneBoundary(value);
    const took = performance.now() - started;
    expect(result.ok).toBe(true);
    expect(took).toBeLessThan(1000);
  });

  /**
   * The outline check of each: stored at 500 or fewer, under 1 s. The nested rings are 0.00025 degrees apart: at
   * 12 positions a ring (500 over 40 rings) a ring would sweep over its neighbour, so that one is refused, also in time.
   */
  const outlineOutcome = ['stored', 'cannot_simplify', 'stored', 'stored'];
  it.each(cases.map(([what, value], i) => [what, outlineOutcome[i] as string, value] as const))(
    'the outline check of %s: %s, under 1 s',
    (_what, outcome, value) => {
      expect(FOOTPRINT_INPUT_MAX_POINTS).toBe(2000);
      const started = performance.now();
      const result = cleanBuildingFootprint(value);
      const took = performance.now() - started;
      if (outcome === 'stored') {
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.points).toBeLessThanOrEqual(500);
      } else {
        expect(result).toEqual({ ok: false, reason: outcome });
      }
      expect(took).toBeLessThan(1000);
    },
  );
});
