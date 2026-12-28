import type { BuildingShape, LevelSlice, LevelSliceMissingReason } from '@nexus/shared';

/**
 * The building shape and the floor slices of the buildings answer.
 *
 * THE SEAM FOR P2-48a. The contract makes `shape` on a building and `slice` and `sliceMissing` on a level
 * required, so this task (P2-09) must send them, but working them out is P2-48a: the slice rule (a pure function
 * in `@nexus/shared`), `groundLevelElevationM`, `drawOffsetM`, `display` and `missing[]`, from the shape columns of
 * `core.building` that the worker fills in P2-48b. Until then every building answers the contract's own "not known
 * yet" state, and no stored shape column is read:
 * - the shape is `not_read_yet`: no outline, no heights, `display: none`, `sourceVersionId` and `updatedAt` null;
 * - no level has a slice, and `sliceMissing` is null: the slice was not worked out, so no reason is claimed (Q530).
 * P2-48a replaces the two functions below; their callers and the answer's form stay.
 */
export function shapeNotWorkedOut(levelElevations: readonly (number | null)[]): BuildingShape {
  return {
    footprint: null,
    footprintSource: null,
    footprintKind: null,
    footprintMissingReason: 'not_read_yet',
    sourceVersionId: null,
    baseElevationM: null,
    heightM: null,
    groundLevelElevationM: null,
    drawOffsetM: 0,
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

export interface LevelSliceAnswer {
  slice: LevelSlice | null;
  sliceMissing: LevelSliceMissingReason | null;
}

/** See {@link shapeNotWorkedOut}: no slice, and no reason, until P2-48a works the slices out. */
export function sliceNotWorkedOut(): LevelSliceAnswer {
  return { slice: null, sliceMissing: null };
}
