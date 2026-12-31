import { createHash } from 'node:crypto';
import type { SourceModelBox, SourceModelShapeRead } from '@nexus/connectors-core';
import {
  BUILDING_HEIGHT_M_MAX,
  cleanBuildingFootprint,
  distanceFromProjectM,
  footprintCentroid,
  FOOTPRINT_KINDS,
  type CleanZoneBoundary,
  type FootprintKind,
  type FootprintMissingReason,
  type FootprintRefusal,
  type ProjectPlace,
} from '@nexus/shared';

/**
 * What one read of a model version's shape changes on its `core.building` row (P2-48b, ADR 0026; `05` section
 * 7.2a; the task note of P2-48 in `docs/sprints/P2.md`). Pure: no database, no clock.
 *
 * THE SHAPE IS ONE UNIT FROM ONE VERSION: the outline (or the reason there is none), its kind, its source, the
 * height, the version and the time are written together, in one statement, or not at all. It is never mixed from
 * two versions:
 * - an outline that is read and passes the checks replaces the stored shape;
 * - a read that ends with a reason (no georeference, not readable, the geometry refused, too far from the project)
 *   while the stored outline comes from ANOTHER version writes nothing: the old outline, kind, height and version
 *   all stay, and the reason goes to `notShown[]`. With no stored outline (or one from this same version), the unit
 *   is written with no outline: the height, and the reason.
 *
 * Nothing is guessed (hard rule 1): no default height, no outline from a pin, a name, a zone or the project's
 * boundary. `base_elevation_m` is never written (no source gives it).
 */

/** A live level of the building, as stored (P2-50 wrote it from the version shown). Metres, or null. */
export interface ShapeLevel {
  id: string;
  sortOrder: number;
  elevationM: number | null;
  heightM: number | null;
}

/** Why a height that could be worked out is not stored. */
export type HeightHeld = 'box_zero_not_proven' | 'height_out_of_range';

export interface BuildingHeight {
  /** Metres, 2 decimals, inside (0, 1000]. Null: not known. */
  heightM: number | null;
  /** Set when a height could be worked out and is not stored, for the log. */
  held?: HeightHeld;
}

/** Whole centimetres: the levels are stored with 2 decimals, so this is exact for them. */
const cents = (metres: number): number => Math.round(metres * 100);

const usableBox = (box: SourceModelBox | undefined): SourceModelBox | undefined =>
  box !== undefined &&
  Number.isFinite(box.bottomM) &&
  Number.isFinite(box.topM) &&
  box.topM > box.bottomM
    ? box
    : undefined;

/**
 * THE BUILDING'S PHYSICAL HEIGHT: a size, not an elevation (`05` section 7.2a; step 1 of the task note).
 *
 * - The ground level is the smallest elevation at or above 0 among the levels that have one.
 * - The top is the last level's elevation plus its own height, when the model gives that level both; otherwise the
 *   top of the model's bounding box.
 * - The height is the top less the ground level. When no level is at or above 0, it is the height of the bounding
 *   box. With neither, null.
 * - The box's top less a level's elevation is a height ONLY when the reader says that the box and the levels share
 *   one zero (proven by P2-41a). Until then that height is null (`box_zero_not_proven`).
 * - A height that is not above 0 or is above the limit of the contract is not stored (`height_out_of_range`).
 *
 * "The last level" goes by `sortOrder`, then id; "the ground level" by elevation. Counted in whole centimetres.
 */
export function buildingHeight(
  levels: readonly ShapeLevel[],
  rawBox: SourceModelBox | undefined,
): BuildingHeight {
  const box = usableBox(rawBox);
  const ordered = [...levels].sort((a, b) =>
    a.sortOrder !== b.sortOrder
      ? a.sortOrder - b.sortOrder
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0,
  );
  const elevations = ordered
    .map((level) => level.elevationM)
    .filter((e): e is number => e !== null && Number.isFinite(e))
    .map(cents);
  const atOrAbove = elevations.filter((e) => e >= 0);
  const ground = atOrAbove.length > 0 ? Math.min(...atOrAbove) : undefined;

  let heightCm: number | undefined;
  let held: HeightHeld | undefined;
  if (ground === undefined) {
    if (box) heightCm = cents(box.topM) - cents(box.bottomM);
  } else {
    const last = ordered[ordered.length - 1];
    if (
      last !== undefined &&
      last.elevationM !== null &&
      last.heightM !== null &&
      Number.isFinite(last.elevationM) &&
      Number.isFinite(last.heightM)
    ) {
      heightCm = cents(last.elevationM) + cents(last.heightM) - ground;
    } else if (box) {
      if (box.sharesLevelZero) heightCm = cents(box.topM) - ground;
      else held = 'box_zero_not_proven';
    }
  }
  if (heightCm === undefined) return { heightM: null, ...(held ? { held } : {}) };
  if (heightCm <= 0 || heightCm > cents(BUILDING_HEIGHT_M_MAX)) {
    return { heightM: null, held: 'height_out_of_range' };
  }
  return { heightM: heightCm / 100 };
}

/**
 * THE INPUTS OF A READ, besides the version (as P2-51's `zoneInputHash`, Q642). The unit rests on the live levels
 * of the building (the height), the building, the project's point and boundary and the distance limit (the distance
 * check). When one changes, the same version is read again; while none changes, it is not. Order-free: the levels
 * are sorted.
 *
 * `kept`: the OLDER version whose outline stays in the row instead of this version's (Q685), and whether that version
 * is retired. A result that kept an older outline rests on it: once that version is retired (or the row changes),
 * the same version is read again, so its reason replaces the outline (P2-48b re-check L1). Null or absent when the
 * row holds this version's own unit (or nothing), so a write never makes a second read.
 */
export function shapeInputHash(input: {
  buildingId: string;
  levels: readonly ShapeLevel[];
  projectPoint?: { longitude: number; latitude: number };
  /** The stored `core.project.boundary`, as stored (any JSON), or null. */
  projectBoundary: unknown;
  maxDistanceM: number;
  kept?: { versionId: string; retired: boolean } | null;
}): string {
  const levels = [...input.levels]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((l) => [l.id, l.sortOrder, l.elevationM, l.heightM]);
  const point = input.projectPoint
    ? [input.projectPoint.longitude, input.projectPoint.latitude]
    : null;
  return createHash('sha256')
    .update(
      JSON.stringify({
        b: input.buildingId,
        l: levels,
        p: point,
        g: input.projectBoundary ?? null,
        d: input.maxDistanceM,
        ...(input.kept ? { k: [input.kept.versionId, input.kept.retired] } : {}),
      }),
    )
    .digest('base64url')
    .slice(0, 22);
}

/** The reasons the worker stores (`not_read_yet` is the API's alone). */
export type StoredFootprintReason = Exclude<FootprintMissingReason, 'not_read_yet'>;

/** The shape columns of the building as stored, as far as the plan needs them. */
export interface StoredShapeState {
  hasFootprint: boolean;
  /** `core.building.shape_source_version_id`: the version the stored shape was read from. */
  versionId: string | null;
  /**
   * That version is retired: the source took it away. Its outline then counts as no outline (review L3, Q685), so
   * after a rollback (Q612) the version shown again replaces it, even with only a reason.
   */
  versionRetired?: boolean;
}

/** The one unit to write: every shape column the worker owns, from one version. */
export interface ShapeUnit {
  footprint: CleanZoneBoundary | null;
  kind: FootprintKind | null;
  reason: StoredFootprintReason | null;
  heightM: number | null;
  /** `bim.model_version.id` the unit was read from. */
  versionId: string;
}

export interface ShapePlan {
  /** Null: nothing is written, the stored shape stays (an older version's outline is kept). */
  unit: ShapeUnit | null;
  /** Why the version's outline is not on the map, for `notShown[]`. Null: it is. */
  notShown: StoredFootprintReason | null;
  /** For the log: why the outline was refused, when it was. */
  refused?: FootprintRefusal | 'unknown_kind';
  /** For the log: the positions before and after a simplification. */
  simplified?: { from: number; to: number };
  /** For the log: why a height that could be worked out is not stored. */
  heightHeld?: HeightHeld;
}

export interface ShapePlanInput {
  read: Extract<SourceModelShapeRead, { found: true }>;
  /** `bim.model_version.id` of the version read (the current one). */
  versionId: string;
  levels: readonly ShapeLevel[];
  /** Where the project is. Neither a boundary nor a point: no outline is stored (`no_project_point`, Q767). */
  project: ProjectPlace;
  maxDistanceM: number;
  stored: StoredShapeState;
}

const isKind = (value: unknown): value is FootprintKind =>
  (FOOTPRINT_KINDS as readonly unknown[]).includes(value);

export function planShape(input: ShapePlanInput): ShapePlan {
  const { read } = input;
  const height = buildingHeight(input.levels, read.box);
  const extra: Pick<ShapePlan, 'refused' | 'simplified' | 'heightHeld'> = height.held
    ? { heightHeld: height.held }
    : {};

  let outline: { footprint: CleanZoneBoundary; kind: FootprintKind } | undefined;
  let reason: StoredFootprintReason = 'outline_not_readable';
  if (read.outline === null) {
    reason = read.outlineMissing === 'no_georeference' ? 'no_georeference' : 'outline_not_readable';
  } else if (!isKind(read.outline.kind)) {
    reason = 'geometry_invalid';
    extra.refused = 'unknown_kind';
  } else {
    const clean = cleanBuildingFootprint(read.outline.geometry);
    if (!clean.ok) {
      reason = 'geometry_invalid';
      extra.refused = clean.reason;
    } else {
      if (clean.simplifiedFrom !== undefined) {
        extra.simplified = { from: clean.simplifiedFrom, to: clean.points };
      }
      const distance = distanceFromProjectM(footprintCentroid(clean.footprint), input.project);
      // P2-48c review M1 (Q767): with neither a point nor a boundary nothing shows the outline stands at the
      // project (a model at a default location would be drawn there), so it is not stored.
      if (distance === null) reason = 'no_project_point';
      else if (distance > input.maxDistanceM) reason = 'too_far_from_project';
      else outline = { footprint: clean.footprint, kind: read.outline.kind };
    }
  }

  if (outline) {
    return {
      unit: {
        footprint: outline.footprint,
        kind: outline.kind,
        reason: null,
        heightM: height.heightM,
        versionId: input.versionId,
      },
      notShown: null,
      ...extra,
    };
  }
  // An outline of another version stays as it is, whole: nothing of this version is mixed into it. Unless that
  // version is retired: an outline the source took away is not kept over the version shown (L3).
  if (
    input.stored.hasFootprint &&
    input.stored.versionId !== input.versionId &&
    input.stored.versionRetired !== true
  ) {
    return { unit: null, notShown: reason, ...extra };
  }
  return {
    unit: {
      footprint: null,
      kind: null,
      reason,
      heightM: height.heightM,
      versionId: input.versionId,
    },
    notShown: reason,
    ...extra,
  };
}
