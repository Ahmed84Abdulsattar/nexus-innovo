import { describe, expect, it } from 'vitest';
import {
  cleanPolygonGeometry,
  cleanZoneBoundary,
  ZONE_BOUNDARY_MAX_BYTES,
  ZONE_BOUNDARY_MAX_POINTS,
} from '../src/index.js';
import { circle, r7, random } from './polygon-helpers.js';

/**
 * P2-48b review M1: the bounding-box pre-filter that bounds the geometry checks of a zone and of a building outline in
 * time changes no result. The time itself is held by polygon-check.timing.test.ts (P2-TIMING), which runs alone.
 */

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

  /** Closes a ring. */
  const closed = (corners: number[][]): number[][] => [
    ...corners.map(([x, y]) => [r7(x as number), r7(y as number)]),
    [r7(corners[0]![0]!), r7(corners[0]![1]!)],
  ];
  const same = (value: unknown): void => {
    expect(cleanPolygonGeometry(value, LIMITS)).toEqual(
      cleanPolygonGeometry(value, { ...LIMITS, boxFilter: false }),
    );
  };

  // The margin of two small rings is 2 x ON_TOLERANCE_DEG = 2e-7 degrees.
  it.each([1e-7, 2e-7, 3e-7])(
    'oblique sides whose boxes are %s degrees apart (the margin less 1e-7, the margin, the margin plus 1e-7)',
    (gap) => {
      const G = 0.001;
      const [x, y] = [55.2, 25.0];
      // Two parallelograms whose facing sides are parallel and oblique; B's box starts `gap` east of A's.
      const a = closed([
        [x, y],
        [x + G, y],
        [x + 2 * G, y + G],
        [x + G, y + G],
      ]);
      const b = closed([
        [x + 2 * G + gap, y],
        [x + 3 * G + gap, y],
        [x + 4 * G + gap, y + G],
        [x + 3 * G + gap, y + G],
      ]);
      same({ type: 'MultiPolygon', coordinates: [[a], [b]] });
      // And B's corner on the line of A's oblique side, `gap` beyond its end.
      const c = closed([
        [x + 2 * G + gap, y + G + gap],
        [x + 3 * G, y + G + gap],
        [x + 3 * G, y + 2 * G],
      ]);
      same({ type: 'MultiPolygon', coordinates: [[a], [c]] });
      // A hole whose box is `gap` inside its outer ring's.
      const outer = closed([
        [x, y],
        [x + 4 * G, y],
        [x + 4 * G, y + 4 * G],
        [x, y + 4 * G],
      ]);
      const hole = closed([
        [x + gap, y + G],
        [x + gap, y + 2 * G],
        [x + G, y + 2 * G],
        [x + G, y + G],
      ]);
      same({ type: 'Polygon', coordinates: [outer, hole] });
    },
  );

  // A side of 120 degrees: the relative tolerance (1e-9 x the length) is larger than ON_TOLERANCE_DEG, so the
  // margin is about 2.4e-7.
  it.each([1e-7, 2e-7, 3e-7, 4e-7])(
    'a side over 100 degrees long, and a polygon whose box is %s degrees from its end',
    (gap) => {
      const long = closed([
        [-60, 0],
        [60, 1],
        [60, 2],
        [-60, 2],
      ]);
      const near = closed([
        [-60 - gap - 0.001, 0.5],
        [-60 - gap, 0.5],
        [-60 - gap, 0.6],
      ]);
      same({ type: 'MultiPolygon', coordinates: [[long], [near]] });
      // Just beyond the long side's far end, on its line.
      const beyond = closed([
        [60 + gap, 1],
        [60 + gap + 0.001, 1],
        [60 + gap + 0.001, 1.001],
      ]);
      same({ type: 'MultiPolygon', coordinates: [[long], [beyond]] });
    },
  );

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
