import type {
  BuildingShapeDisplay,
  BuildingShapeMissing,
  LevelSlice,
  LevelSliceMissingReason,
} from './spatial.js';

/**
 * The slice rule of the building shapes (P2-48a; openapi-phase2.yaml `BuildingShape`, `LevelSlice` and
 * `Level.sliceMissing`; `docs/sprints/P2.md` P2-48, "Acceptance, the slice rule").
 *
 * One pure function, used by the API only. It works from stored values and nothing else: it knows no source, no
 * viewer and no file format, so it holds whatever fills `core.building` and `core.level`. It invents nothing
 * (hard rule 1): where a value is not known, a floor has no slice and a reason says why.
 *
 * It is total: every input gives one answer. It counts in whole centimetres and divides by 100 once at the end,
 * so every number it returns is exactly `cents / 100` and a `multipleOf: 0.01` check never fails on a rounding
 * error.
 */

/** One live level, in the order of the answer (`sortOrder`, then id). Metres; null = not known. */
export interface ShapeLevelInput {
  elevationM: number | null;
  /** The floor's own height. Used for the last level only. */
  heightM: number | null;
}

/** What is stored about the building. Metres; null = not known. */
export interface ShapeBuildingInput {
  /** There is an outline to draw. */
  hasFootprint: boolean;
  /** The reason there is no outline is that the model has no georeference. */
  noGeoreference: boolean;
  /** Metres above the ground of the building's zero. No source gives it today. */
  baseElevationM: number | null;
  /** The building's physical height: a size, not an elevation. */
  heightM: number | null;
}

export interface LevelSliceAnswer {
  slice: LevelSlice | null;
  /** Null exactly when there is a slice. */
  sliceMissing: LevelSliceMissingReason | null;
}

export interface WorkedOutBuildingShape {
  /** The smallest level elevation at or above 0. Null when there is none. */
  groundLevelElevationM: number | null;
  /** What the map adds to a height in the building's frame to get metres above the ground. Never -0. */
  drawOffsetM: number;
  display: BuildingShapeDisplay;
  /** In the order of the contract's list, each value at most once. */
  missing: BuildingShapeMissing[];
  /** One answer per level, in the order given. */
  levels: LevelSliceAnswer[];
}

/** Metres as whole centimetres. */
const cents = (metres: number): number => Math.round(metres * 100);
/** Whole centimetres as metres: exactly `cents / 100`, and never -0. */
const metresOf = (centimetres: number): number => (centimetres === 0 ? 0 : centimetres / 100);

/**
 * Works out the slices of a building's levels, its ground level, its draw offset, what can be drawn and what is
 * not known.
 *
 * - **Order.** "The next level" and "the last level" go by the order given. "Ground level" goes by elevation.
 * - **The ground level** is the smallest elevation at or above 0 among the levels that have one.
 * - **The draw offset** is the base elevation when it is known. Otherwise it is minus the ground level, or 0 when
 *   there is none: the ground level then stands on the ground.
 * - **A level's slice,** the first reason that applies:
 *   1. no elevation: `elevation`;
 *   2. the base is not known, and the level is below the ground level or there is no ground level:
 *      `below_ground_unknown_base`;
 *   3. not the last level: the next level has no elevation, `next_level_unknown`; it is not higher,
 *      `same_elevation`; otherwise the slice runs from this elevation to the next one;
 *   4. the last level: its own height closes it; or else the building's top, the ground level plus the building's
 *      height, when both are known and that top is above the level; otherwise `height`.
 * - A slice that ends above the building's top is given as worked out: nothing is cut.
 */
export function workOutBuildingShape(
  levels: readonly ShapeLevelInput[],
  building: ShapeBuildingInput,
): WorkedOutBuildingShape {
  const elevations = levels.map((level) =>
    level.elevationM === null ? null : cents(level.elevationM),
  );
  const base = building.baseElevationM === null ? null : cents(building.baseElevationM);
  const buildingHeight = building.heightM === null ? null : cents(building.heightM);

  let ground: number | null = null;
  for (const elevation of elevations) {
    if (elevation === null || elevation < 0) continue;
    if (ground === null || elevation < ground) ground = elevation;
  }
  // The building's top, in the frame of the level elevations. Known only with a ground level and a height.
  const buildingTop = ground === null || buildingHeight === null ? null : ground + buildingHeight;

  const last = levels.length - 1;
  const answers = levels.map((level, index): LevelSliceAnswer => {
    const bottom = elevations[index] ?? null;
    if (bottom === null) return { slice: null, sliceMissing: 'elevation' };
    if (base === null && (ground === null || bottom < ground)) {
      return { slice: null, sliceMissing: 'below_ground_unknown_base' };
    }
    let top: number;
    if (index < last) {
      const next = elevations[index + 1] ?? null;
      if (next === null) return { slice: null, sliceMissing: 'next_level_unknown' };
      if (next <= bottom) return { slice: null, sliceMissing: 'same_elevation' };
      top = next;
    } else {
      const own = level.heightM === null ? null : cents(level.heightM);
      if (own !== null && own > 0) top = bottom + own;
      else if (buildingTop !== null && buildingTop > bottom) top = buildingTop;
      else return { slice: null, sliceMissing: 'height' };
    }
    return { slice: { bottomM: metresOf(bottom), topM: metresOf(top) }, sliceMissing: null };
  });

  const anySlice = answers.some((answer) => answer.slice !== null);
  const lastAnswer = answers[last];
  const lastNeedsHeight = lastAnswer !== undefined && lastAnswer.sliceMissing === 'height';

  const display: BuildingShapeDisplay = !building.hasFootprint
    ? 'none'
    : anySlice
      ? 'slices'
      : buildingHeight !== null
        ? 'block'
        : 'outline';

  // Each value by its exact condition in the contract, in the contract's order.
  const missing: BuildingShapeMissing[] = [];
  if (!building.hasFootprint) missing.push('footprint');
  if (!building.hasFootprint && building.noGeoreference) missing.push('georeference');
  if (base === null) missing.push('base_elevation');
  if (buildingHeight === null && (lastNeedsHeight || !anySlice)) missing.push('height');
  if (elevations.includes(null)) missing.push('level_elevation');
  // `height` is the reason of a last level only when that level has an elevation.
  if (lastNeedsHeight) missing.push('top_level_height');

  return {
    groundLevelElevationM: ground === null ? null : metresOf(ground),
    drawOffsetM: metresOf(base ?? (ground === null ? 0 : -ground)),
    display,
    missing,
    levels: answers,
  };
}
