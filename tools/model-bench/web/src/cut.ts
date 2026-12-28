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
