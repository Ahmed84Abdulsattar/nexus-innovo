import {
  BASE_ELEVATION_M_MAX,
  BASE_ELEVATION_M_MIN,
  BUILDING_HEIGHT_M_MAX,
  buildingFootprintSchema,
  FOOTPRINT_KINDS,
  FOOTPRINT_MISSING_REASONS,
  FOOTPRINT_SOURCES,
  workOutBuildingShape,
  type BuildingFootprint,
  type BuildingShape,
  type FootprintKind,
  type FootprintMissingReason,
  type FootprintSource,
  type LevelSliceAnswer,
  type ShapeLevelInput,
} from '@nexus/shared';

/**
 * The building shape and the floor slices of the buildings answer (P2-48a; `05` sections 7.2a and 8.5a).
 *
 * The shape is what is STORED on `core.building`, as the worker wrote it from a source (ADR 0026: nobody draws an
 * outline or types a height, and no route changes one), plus what the contract says the API works out from the
 * stored levels: the ground level, the draw offset, each level's slice, `display` and `missing[]`. The working out
 * is `workOutBuildingShape` of `@nexus/shared`, a pure function.
 *
 * Nothing is made up (hard rule 1). A building with no stored outline has none in the answer, with the reason:
 * the stored one, or `not_read_yet` when none is stored. There is never a box, a default height or a place taken
 * from a pin or a name.
 *
 * Source-neutral: this file reads columns, not a source. It is the same whether the outline came from the Autodesk
 * model or from another reader of the model file.
 */

/** The shape columns of one `core.building` row, as the driver gives them. */
export interface StoredBuildingShape {
  /** jsonb: a GeoJSON Polygon or MultiPolygon, or null. */
  footprint: unknown;
  footprint_source: string | null;
  footprint_kind: string | null;
  footprint_missing_reason: string | null;
  /** numeric as text. */
  base_elevation_m: string | null;
  height_m: string | null;
  shape_updated_at: Date | null;
  shape_source_version_id: string | null;
}

export interface BuildingShapeAnswer {
  shape: BuildingShape;
  /** One per level, in the order the levels were given. */
  slices: LevelSliceAnswer[];
}

/** A stored numeric inside its contract bounds, or null: a value outside them is answered as "not known". */
function bounded(stored: string | null, min: number, max: number): number | null {
  if (stored === null) return null;
  const value = Number(stored);
  return Number.isFinite(value) && value >= min && value <= max ? value : null;
}

const isFootprintSource = (value: string | null): value is FootprintSource =>
  (FOOTPRINT_SOURCES as readonly (string | null)[]).includes(value);

const isFootprintKind = (value: string | null): value is FootprintKind =>
  (FOOTPRINT_KINDS as readonly (string | null)[]).includes(value);

/** The reasons the worker stores. `not_read_yet` is never stored: the API works it out. */
const isStoredReason = (
  value: string | null,
): value is Exclude<FootprintMissingReason, 'not_read_yet'> =>
  value !== 'not_read_yet' &&
  (FOOTPRINT_MISSING_REASONS as readonly (string | null)[]).includes(value);

interface Outline {
  footprint: BuildingFootprint | null;
  footprintSource: FootprintSource | null;
  footprintKind: FootprintKind | null;
  footprintMissingReason: FootprintMissingReason | null;
}

/**
 * The outline of the answer, from the stored columns.
 * - A stored outline that has the contract's form, with its source and its kind: given as stored.
 * - A stored outline that does NOT have the contract's form (the database checks only its type and its size), or
 *   one whose source or kind the contract does not know: it cannot be drawn, so it is answered as no outline with `geometry_invalid`, the
 *   contract's reason for an outline that failed a geometry check. One bad row must not fail the whole list.
 * - No stored outline: the stored reason, or `not_read_yet` when none is stored.
 */
function outlineOf(stored: StoredBuildingShape): Outline {
  if (stored.footprint !== null && stored.footprint !== undefined) {
    const parsed = buildingFootprintSchema.safeParse(stored.footprint);
    if (
      parsed.success &&
      isFootprintSource(stored.footprint_source) &&
      isFootprintKind(stored.footprint_kind)
    ) {
      return {
        footprint: parsed.data,
        footprintSource: stored.footprint_source,
        footprintKind: stored.footprint_kind,
        footprintMissingReason: null,
      };
    }
    return {
      footprint: null,
      footprintSource: null,
      footprintKind: null,
      footprintMissingReason: 'geometry_invalid',
    };
  }
  return {
    footprint: null,
    footprintSource: null,
    footprintKind: null,
    footprintMissingReason: isStoredReason(stored.footprint_missing_reason)
      ? stored.footprint_missing_reason
      : 'not_read_yet',
  };
}

/**
 * The shape of one building and the slices of its levels.
 *
 * @param stored the shape columns of the building.
 * @param levels its live levels, in the order of the answer (`sortOrder`, then id), with the elevation and the
 *   height the answer gives them.
 */
export function buildingShapeOf(
  stored: StoredBuildingShape,
  levels: readonly ShapeLevelInput[],
): BuildingShapeAnswer {
  const outline = outlineOf(stored);
  const baseElevationM = bounded(
    stored.base_elevation_m,
    BASE_ELEVATION_M_MIN,
    BASE_ELEVATION_M_MAX,
  );
  const heightM = bounded(stored.height_m, 0.01, BUILDING_HEIGHT_M_MAX);
  const worked = workOutBuildingShape(levels, {
    hasFootprint: outline.footprint !== null,
    noGeoreference: outline.footprintMissingReason === 'no_georeference',
    baseElevationM,
    heightM,
  });
  // The contract: the version and the time are null exactly when the reason is `not_read_yet`, which means that
  // the worker has written no result for this building. Otherwise they are given as stored.
  const written = outline.footprintMissingReason !== 'not_read_yet';
  return {
    shape: {
      footprint: outline.footprint,
      footprintSource: outline.footprintSource,
      footprintKind: outline.footprintKind,
      footprintMissingReason: outline.footprintMissingReason,
      sourceVersionId: written ? stored.shape_source_version_id : null,
      baseElevationM,
      heightM,
      groundLevelElevationM: worked.groundLevelElevationM,
      drawOffsetM: worked.drawOffsetM,
      display: worked.display,
      missing: worked.missing,
      updatedAt: written ? (stored.shape_updated_at?.toISOString() ?? null) : null,
    },
    slices: worked.levels,
  };
}
