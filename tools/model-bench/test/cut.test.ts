import { describe, expect, it } from 'vitest';
import { benchFloorIndex, planCut, type BenchStorey } from '../web/src/cut.js';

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
