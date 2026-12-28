import type { BuildingShape, LevelSlice, LevelSliceMissingReason } from '@nexus/shared';

/**
 * The building shape and the floor slices of the buildings answer.
 *
 * THE SEAM FOR P2-48a. The contract makes `shape` on a building and `slice` and `sliceMissing` on a level
 * required, so this task (P2-09) must send them, but working them out is P2-48a: the slice rule (a pure function
 * in `@nexus/shared`), `display` and `missing[]`, from the shape columns of `core.building` that the worker fills
 * in P2-48b. Until then no stored shape column is read (Q530), and every building answers:
 * - the shape as `not_read_yet`: no outline, no heights, `display: none`, `sourceVersionId` and `updatedAt` null;
 * - `groundLevelElevationM` and `drawOffsetM` by the contract's own rule, because the stored levels give them
 *   today: the smallest level elevation at or above 0, and (no base is known) minus that, or 0 when there is none;
 * - no slice on any level, and `sliceMissing` null: the slice was not worked out, so no reason is claimed. The
 *   contract says "null exactly when there is a slice"; both null means "not worked out yet" until P2-48a.
 * P2-48a replaces the two functions below; their callers and the answer's form stay. It must be merged before
 * anything writes a shape: this code would answer `not_read_yet` for a building whose shape is stored.
 */
export function shapeNotWorkedOut(levelElevations: readonly (number | null)[]): BuildingShape {
  const ground = groundLevelElevationOf(levelElevations);
  return {
    footprint: null,
    footprintSource: null,
    footprintKind: null,
    footprintMissingReason: 'not_read_yet',
    sourceVersionId: null,
    baseElevationM: null,
    heightM: null,
    groundLevelElevationM: ground,
    // No base elevation is known: the ground level stands on the ground. Never -0.
    drawOffsetM: ground === null || ground === 0 ? 0 : -ground,
    display: 'none',
    // Each value by its exact condition in the contract: no outline, no base, no height and no slice, and
    // `level_elevation` when a live level has no elevation.
    missing: [
      'footprint',
      'base_elevation',
      'height',
      ...(levelElevations.includes(null) ? (['level_elevation'] as const) : []),
    ],
    updatedAt: null,
  };
}

/**
 * The smallest elevation at or above 0 among the levels that have one, in whole centimetres: the level that
 * stands on the ground. By elevation, not by order. Null when no level is at or above 0.
 */
export function groundLevelElevationOf(levelElevations: readonly (number | null)[]): number | null {
  let ground: number | null = null;
  for (const elevation of levelElevations) {
    if (elevation === null || elevation < 0) continue;
    if (ground === null || elevation < ground) ground = elevation;
  }
  return ground === null ? null : Math.round(ground * 100) / 100;
}

export interface LevelSliceAnswer {
  slice: LevelSlice | null;
  sliceMissing: LevelSliceMissingReason | null;
}

/** See {@link shapeNotWorkedOut}: no slice, and no reason, until P2-48a works the slices out. */
export function sliceNotWorkedOut(): LevelSliceAnswer {
  return { slice: null, sliceMissing: null };
}
