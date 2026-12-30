import { describe, expect, it } from 'vitest';
import {
  cleanBuildingFootprint,
  cleanZoneBoundary,
  FOOTPRINT_INPUT_MAX_POINTS,
  ZONE_BOUNDARY_MAX_POINTS,
} from '../src/index.js';
import { circle } from './polygon-helpers.js';

/**
 * P2-48b review M1: the geometry checks of a zone and of a building outline are bounded in time, on the worst inputs
 * the limits allow. That the pre-filter making them so changes no result is polygon-check.test.ts.
 *
 * A timing file (P2-TIMING): `pnpm turbo run test:timing --concurrency=1` runs it alone, one worker, after the
 * parallel tests (docs/14 "Timing tests in the unit suites"). The package's `test` leaves it out; `pnpm test` runs both.
 */

/** Positions over all rings of a Polygon or MultiPolygon. */
const positionsOf = (value: unknown): number => {
  const g = value as { type: string; coordinates: number[][][] | number[][][][] };
  const rings =
    g.type === 'Polygon'
      ? (g.coordinates as number[][][])
      : (g.coordinates as number[][][][]).flat();
  return rings.reduce((sum, ring) => sum + ring.length, 0);
};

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

  /**
   * The product bound is 1 s (P2-48b review M1). A shared CI runner can be slow for one run (one took 1155 ms on a
   * bound of 1000), so each case is run RUNS times: the fastest run must be under the bound (the check itself is
   * that fast), and the median under twice it (the runner was not slow every time). See docs/14, "Timing tests".
   */
  const RUNS = 5;
  const BOUND_MS = 1000;
  const TIMED_TEST_TIMEOUT_MS = 30_000;
  function timed<T>(check: () => T): {
    result: T;
    minMs: number;
    medianMs: number;
    tookMs: number[];
  } {
    const took: number[] = [];
    let result: T | undefined;
    for (let run = 0; run < RUNS; run += 1) {
      const started = performance.now();
      result = check();
      took.push(performance.now() - started);
    }
    took.sort((a, b) => a - b);
    return {
      result: result as T,
      minMs: took[0]!,
      medianMs: took[Math.floor(RUNS / 2)]!,
      tookMs: took,
    };
  }
  const expectInTime = (time: { minMs: number; medianMs: number; tookMs: number[] }): void => {
    // Every run's time in the message, so a failure shows whether one run or all were slow.
    const runs = `runs (ms, sorted): ${time.tookMs.map((ms) => ms.toFixed(1)).join(', ')}`;
    expect(time.minMs, runs).toBeLessThan(BOUND_MS);
    expect(time.medianMs, runs).toBeLessThan(2 * BOUND_MS);
  };

  it.each(cases)(
    'the zone check of %s: valid, under 1 s',
    (_what, value) => {
      // Exactly the bound: the worst the limits allow.
      expect(positionsOf(value)).toBe(ZONE_BOUNDARY_MAX_POINTS);
      const time = timed(() => cleanZoneBoundary(value));
      expect(time.result.ok).toBe(true);
      expectInTime(time);
    },
    TIMED_TEST_TIMEOUT_MS,
  );

  /**
   * The outline check of each: stored at 500 or fewer, under 1 s. The nested rings are 0.00025 degrees apart: at
   * 12 positions a ring (500 over 40 rings) a ring would sweep over its neighbour, so that one is refused, also in time.
   */
  const outlineOutcome = ['stored', 'cannot_simplify', 'stored', 'stored'];
  it.each(cases.map(([what, value], i) => [what, outlineOutcome[i] as string, value] as const))(
    'the outline check of %s: %s, under 1 s',
    (_what, outcome, value) => {
      expect(FOOTPRINT_INPUT_MAX_POINTS).toBe(2000);
      const time = timed(() => cleanBuildingFootprint(value));
      const result = time.result;
      if (outcome === 'stored') {
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.points).toBeLessThanOrEqual(500);
      } else {
        expect(result).toEqual({ ok: false, reason: outcome });
      }
      expectInTime(time);
    },
    TIMED_TEST_TIMEOUT_MS,
  );
});
