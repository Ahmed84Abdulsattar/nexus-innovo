import { describe, expect, it } from 'vitest';
import {
  benchFloorIndex,
  liftExpected,
  offsetMatchesStorey,
  planCut,
  type BenchStorey,
} from '../web/src/cut.js';

const storey = (name: string, z: number | null, elementCount: number | null = 10): BenchStorey => ({
  expressId: 1,
  name,
  elevationM: z,
  placementZM: z,
  elementCount,
});

const building = [
  storey('Foundation', -1.25, 14),
  storey('Level 1', 0, 93),
  storey('Level 2', 3.1, 93),
  storey('Roof', 6, 7),
];

describe('the floor cut, the same rule for both routes', () => {
  it('cuts at 60 % of the way to the next storey and lifts every storey above', () => {
    const plan = planCut(building, 1, 9);
    expect(plan?.floorZM).toBe(0);
    expect(plan?.cutZM).toBeCloseTo(1.86);
    expect(plan?.storeysAbove).toEqual([2, 3]);
  });

  it('cuts at least one metre above the floor, and never above the next storey', () => {
    expect(planCut([storey('a', 0), storey('b', 1.2)], 0, null)?.cutZM).toBe(1);
    expect(planCut([storey('a', 0), storey('b', 0.5)], 0, null)?.cutZM).toBe(0.5);
  });

  it('uses the top of the model for the top storey, or three metres when the top is not known', () => {
    expect(planCut(building, 3, 9)?.cutZM).toBeCloseTo(7.8);
    expect(planCut(building, 3, 9)?.storeysAbove).toEqual([]);
    expect(planCut(building, 3, null)?.cutZM).toBeCloseTo(7.8);
  });

  it('does not guess a height the file does not give', () => {
    expect(planCut([storey('a', null), storey('b', 3)], 0, 9)).toBeNull();
    expect(planCut(building, 99, 9)).toBeNull();
    // A storey without a height is not lifted either: the viewer cannot know it is above.
    expect(
      planCut([storey('a', 0), storey('b', null), storey('c', 3)], 0, 9)?.storeysAbove,
    ).toEqual([2]);
  });

  it('falls back to the Elevation attribute when a storey has no placement', () => {
    const noPlacement: BenchStorey = { ...storey('a', 0), placementZM: null, elevationM: 2 };
    expect(planCut([noPlacement, storey('b', 5)], 0, null)?.floorZM).toBe(2);
  });

  it('picks, for a measurement, the fullest storey that has a storey above it', () => {
    expect(benchFloorIndex(building)).toBe(1);
    expect(benchFloorIndex([storey('only', 0)])).toBe(0);
    expect(benchFloorIndex([storey('no height', null)])).toBe(-1);
    expect(benchFloorIndex([storey('a', 0, null), storey('b', 3, null)])).toBe(0);
  });
});

describe('what makes a viewer fail loudly instead of showing a wrong cut', () => {
  it('accepts a height offset that puts the lowest storey among its own elements', () => {
    // The floor at -3.26 m of the scene; its elements (footings, walls) span -3.5 to -0.4 m.
    expect(offsetMatchesStorey(-3.26, -3.5, -0.4)).toBe(true);
    // A slab under the floor line, or pipes hung a little under the level: within the tolerance.
    expect(offsetMatchesStorey(0, 0.3, 2.9)).toBe(true);
    expect(offsetMatchesStorey(3.0, 0, 2.2)).toBe(true);
  });

  it('refuses an offset with the wrong sign or the wrong unit', () => {
    // The offset was added instead of subtracted: the floor lands 6.5 m above its own walls.
    expect(offsetMatchesStorey(3.26, -3.5, -0.4)).toBe(false);
    // Millimetres taken for metres.
    expect(offsetMatchesStorey(3600, 3.4, 6.9)).toBe(false);
    expect(offsetMatchesStorey(-1.2, 0.1, 3)).toBe(false);
  });

  it('expects something to lift when the file has elements on a storey above', () => {
    expect(liftExpected(building, [2, 3])).toBe(true);
    // Storeys above that the file says are empty may lift nothing.
    const emptyTop = [storey('Level 1', 0, 9), storey('Level 2', 3.6, 0)];
    expect(liftExpected(emptyTop, [1])).toBe(false);
    // A count that is not known is not "empty".
    expect(liftExpected([storey('L1', 0, null), storey('L2', 3, null)], [1])).toBe(true);
    expect(liftExpected(building, [])).toBe(false);
  });
});
