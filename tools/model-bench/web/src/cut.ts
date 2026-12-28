/**
 * THE FLOOR CUT, AS BOTH ROUTES DO IT. One rule, so the two viewers show the same thing and do the same work.
 *
 * Picking a floor:
 * - everything on the storeys above it lifts away and fades, then is hidden;
 * - a horizontal cut removes what is left above the cut height (the tops of this floor's walls), so the floor is
 *   seen from above.
 *
 * The cut height is 60 % of the way up to the next storey, and at least one metre above the floor. Under it are the
 * furniture and most of each door; over it are the slab and the ceiling of the storey above.
 */

export interface BenchStorey {
  expressId: number;
  name: string | null;
  elevationM: number | null;
  placementZM: number | null;
  /** `null` when the source of the floor list does not say (Autodesk's level data has no element counts). */
  elementCount: number | null;
}

export interface CutPlan {
  /** The height of the cut, in metres, in the IFC file's own coordinates. */
  cutZM: number;
  /** The height of the picked floor, in metres. */
  floorZM: number;
  /** Indexes (in the storey list) of the storeys that lift away. */
  storeysAbove: number[];
}

/** Used for the top storey when the model's top is not known. */
const DEFAULT_STOREY_HEIGHT_M = 3;
const CUT_FRACTION = 0.6;
const MIN_CUT_ABOVE_FLOOR_M = 1;

/** Where a storey is: its placement, or its `Elevation` when the file gives no placement. */
export function storeyZ(storey: BenchStorey): number | null {
  return storey.placementZM ?? storey.elevationM;
}

/** `null` when the picked storey has no height in the file: nothing is guessed, the floor cannot be cut. */
export function planCut(
  storeys: readonly BenchStorey[],
  index: number,
  modelTopZM: number | null,
): CutPlan | null {
  const picked = storeys[index];
  const floorZM = picked ? storeyZ(picked) : null;
  if (floorZM === null) return null;

  const storeysAbove: number[] = [];
  let nextZM: number | null = null;
  storeys.forEach((storey, i) => {
    const z = storeyZ(storey);
    if (i === index || z === null || z <= floorZM) return;
    storeysAbove.push(i);
    if (nextZM === null || z < nextZM) nextZM = z;
  });

  let height = DEFAULT_STOREY_HEIGHT_M;
  if (nextZM !== null) height = nextZM - floorZM;
  else if (modelTopZM !== null && modelTopZM > floorZM) height = modelTopZM - floorZM;

  const above = Math.min(Math.max(CUT_FRACTION * height, MIN_CUT_ABOVE_FLOOR_M), height);
  return { cutZM: floorZM + above, floorZM, storeysAbove };
}

/**
 * The floor a measurement run cuts: of the storeys that have a storey above them, the one with the most elements
 * (the lowest of them when two have as many). So the run cuts a real floor, not a foundation level.
 * -1 when no storey has a height.
 */
export function benchFloorIndex(storeys: readonly BenchStorey[]): number {
  let best = -1;
  let bestCount = -1;
  storeys.forEach((storey, i) => {
    const z = storeyZ(storey);
    if (z === null) return;
    if (!storeys.some((other) => (storeyZ(other) ?? -Infinity) > z)) return;
    const count = storey.elementCount ?? 0;
    if (count > bestCount) {
      best = i;
      bestCount = count;
    }
  });
  return best >= 0 ? best : storeys.findIndex((storey) => storeyZ(storey) !== null);
}

/** How far a storey's floor may be outside the heights its own elements span before the offset is called wrong. */
export const OFFSET_TOLERANCE_M = 1;

/**
 * THE CHECK OF THE HEIGHT OFFSET. A viewer moves the model (near the origin, or by its own global offset), so a
 * height of the file becomes a height of the scene by adding one number. If that number is wrong, every cut is
 * at the wrong height and nothing else would show it. So it is checked against geometry: the floor of the
 * lowest storey that has elements, put into scene heights, must lie within what those elements span, give or
 * take `OFFSET_TOLERANCE_M` (a slab under the floor line, footings, pipes hung under the level).
 */
export function offsetMatchesStorey(
  sceneFloorY: number,
  boxMinY: number,
  boxMaxY: number,
): boolean {
  return sceneFloorY >= boxMinY - OFFSET_TOLERANCE_M && sceneFloorY <= boxMaxY + OFFSET_TOLERANCE_M;
}

/**
 * Whether a floor cut MUST have lifted something. When the file puts elements on a storey above the picked one
 * and the viewer found none to lift, the storeys were not matched (a name that differs, a tree that is shaped
 * another way) and the cut would show the wrong picture: that is an error, not a quiet "0 lifted". A storey
 * whose count is not known (`null`) counts as having elements. Only storeys the file says are empty may lift
 * nothing.
 */
export function liftExpected(
  storeys: readonly BenchStorey[],
  storeysAbove: readonly number[],
): boolean {
  return storeysAbove.some((index) => storeys[index]?.elementCount !== 0);
}
