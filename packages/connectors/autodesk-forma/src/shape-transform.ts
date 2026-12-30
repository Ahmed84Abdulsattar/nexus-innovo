import type { SourceModelBox, SourceModelOutlineMissing } from '@nexus/connectors-core';
import type { AutodeskSvfMetadata, Triple } from './mapping.js';

/**
 * THE ONE PLACE OF EVERY UNCONFIRMED ASSUMPTION of the Autodesk shape reader (P2-48c; Q681 items 2 to 4, Q761).
 * Pure: no request, no clock. It turns the bounding box of an SVF `metadata.json` (as `readOutline` passes it on)
 * into a WGS 84 rectangle and the box's heights in metres. The reader is OFF until the no-point rule is in place
 * (Q767, done) and S1 to S10 are confirmed (`AUTODESK_SHAPE_READER_ENABLED`, Q764).
 *
 * THE SOURCES: public documentation only (review L3). No APS reference page names the fields of `metadata.json`.
 * The public reference of the viewer's `Autodesk.Geolocation` extension,
 *   https://aps.autodesk.com/en/docs/viewer/v7/reference/Extensions/GeolocationExtension/
 * states that `lmvToLonLat` "Converts viewer coordinates ... into { x: Longitude, y: Latitude, z: Height (meters) }
 * in WGS-84 format" and that `hasGeolocationData` is "true when the model contains geolocation data". Revit's public
 * help (help.autodesk.com) states that the `<Default>` location is "the longitude and latitude of the major city
 * specified for your locale". Nothing public says how the fields below combine, so S1 to S3 are ASSUMPTIONS until
 * the spike checks them empirically (S10). The maths below is our own.
 *
 * WHAT THE SPIKE (P2-41a) MUST CONFIRM, each with the reading chosen here. Where nothing is explicit the reading
 * is the one that cannot place a building in a wrong place without saying so; a model that does not state its
 * place gives `no_georeference`, never a guess (hard rule 1).
 *
 * - S1 AXIS ORDER of `georeference.positionLL84` (assumption): `[longitude, latitude, height]`, degrees, WGS 84,
 *   as the field's name and the "x: Longitude, y: Latitude" of the public `lmvToLonLat` suggest. The height is not
 *   used.
 * - S2 THE PLAN TRANSFORM (assumption). When `custom values.refPointTransform` (12 numbers, read as a 3 by 4 matrix
 *   by columns: X column, Y column, Z column, then the translation) is given, it ALONE takes a model point to east
 *   and north of `positionLL84` in the model's unit; `refPointLMV` and the angle are then not used. Only a matrix
 *   whose plan part is a turn (no scale, no shear, no mirror, Z not moving the plan) is used (else
 *   `transform_not_rotation`), and a matrix that is there and unreadable is never replaced by the fallback
 *   (`transform_unreadable`); both give `outline_not_readable`. With no matrix: `refPointLMV` is the model point (the
 *   box's frame and unit) that stands at `positionLL84`.
 * - S3 THE ANGLE `custom values.angleToTrueNorth` (with no matrix; assumption): DEGREES, and a positive angle turns
 *   the model CLOCKWISE seen from above (east = cos a dx + sin a dy, north = -sin a dx + cos a dy, d = p -
 *   refPointLMV). `ANGLE_TO_TRUE_NORTH_SIGN` holds the sign. Revit's help states no sign for its own "Angle to True
 *   North". With neither a matrix nor an angle the placement is incomplete: `no_georeference`, never 0.
 * - S4 THE DISTANCE UNIT `distance unit.value`: the spellings in `DISTANCE_UNIT_METRES` (`foot` is the
 *   international foot, 0.3048 m). A unit not in the table (the US survey foot's spelling is not known) gives no
 *   box and no outline (`outline_not_readable`): a box is never given in an unknown unit.
 * - S5 THE UP AXIS: no `world up vector` key, or `[0, 0, 1]`, is read as model Z up (Revit). Any other, and a key
 *   that is there and unreadable, gives no box and no outline (`outline_not_readable`).
 * - S6 WHAT A MODEL AT THE DEFAULT (NEVER SET) LOCATION LOOKS LIKE. Read as no `positionLL84`, a model with no
 *   matrix and no `refPointLMV`, or a position in `UNSET_POSITIONS_LL84` (today only 0, 0). Each gives
 *   `no_georeference`. Revit's `<Default>` is a city of the locale, and whether such a model's SVF has a
 *   `georeference` block at all is not stated anywhere (Q762). THE BACKSTOP IS PARTIAL: the worker's distance
 *   check (`too_far_from_project`, `SPATIAL_MAX_SHAPE_DISTANCE_M`) stops a default far from the project, and a
 *   project with neither a point nor a boundary stores no outline (`no_project_point`, Q767); a default city
 *   within the limit of the project (a UAE city's own coordinates for a site in that city) is caught by NEITHER.
 *   So the spike must record, from Revit's own Location dialog on a real model, the coordinates of Revit's city
 *   list (for the UAE cities at least) and of the `<Default>` location, and add them here as unset signatures in
 *   `UNSET_POSITIONS_LL84`.
 * - S7 THE ZERO OF THE BOX: whether the box's heights and the level elevations count from one zero. Not proven:
 *   `sharesLevelZero` is always false here, so the worker never takes a box top less a level as a height. The
 *   heights are the box's Z as reported, times the unit.
 * - S8 WHAT THE BOX HOLDS: read as the building. The spike checks that the 3D view's box does not take in the
 *   site, the topography or linked models (it would then be too large; the worker's checks are the backstop).
 * - S9 THE FIELDS NOT USED: `AECModelData.json`'s `refPointTransformation` and `locationParameters`
 *   (`readGeoreference`). The reader does not read the level data for the shape (Q760); the spike says whether it
 *   agrees with S2.
 * - S10 HOW S1 TO S3 ARE CONFIRMED: empirically, through the documented public API only, in two checks.
 *   (a) The viewer: on a real, georeferenced model (with and without a `refPointTransform`, and with a non-zero
 *   angle), load it in the viewer (version `7.*`); the viewer's coordinates are the model's less the viewer's
 *   global offset, so for each corner of `metadata.json`'s box pass (corner - globalOffset) to `Autodesk.Geolocation`'s
 *   public `lmvToLonLat`, and compare with `placeAutodeskBox` on the same `metadata.json`: every corner within a
 *   metre. (b) An independent truth, since (a) only shows that we read the file as the viewer does: at least one
 *   corner of a real Innovo building from `placeAutodeskBox` against the site's surveyed coordinates, or against
 *   the building on the ArcGIS satellite basemap, within a few metres. Any other result of (a) or (b) changes this
 *   file, and the reader stays off.
 *
 * The plane: the box's corners, in metres east and north, are laid on a local equirectangular plane at
 * `positionLL84` (metres per degree from the WGS 84 ellipsoid's radii of curvature). Against the exact ellipsoid
 * it is off by about 1 cm at 500 m from the position, 4 cm at 1 km and 1 m at 5 km: within the 7 decimals (about
 * 1 cm) the outline keeps for a building's size.
 */

/**
 * S4: metres in one unit, by the spelling `distance unit.value` may have (lower case, trimmed). Physical constants,
 * not settings. A spelling not here is an unknown unit.
 */
export const DISTANCE_UNIT_METRES: Readonly<Record<string, number>> = Object.freeze({
  foot: 0.3048,
  feet: 0.3048,
  ft: 0.3048,
  inch: 0.0254,
  inches: 0.0254,
  in: 0.0254,
  meter: 1,
  meters: 1,
  metre: 1,
  metres: 1,
  m: 1,
  decimeter: 0.1,
  decimetre: 0.1,
  dm: 0.1,
  centimeter: 0.01,
  centimetre: 0.01,
  cm: 0.01,
  millimeter: 0.001,
  millimetre: 0.001,
  mm: 0.001,
  yard: 0.9144,
  yards: 0.9144,
  yd: 0.9144,
});

/** S3 (an assumption): +1 turns the model clockwise by a positive angle. The spike confirms it (S10). */
export const ANGLE_TO_TRUE_NORTH_SIGN: 1 | -1 = 1;

/** S6: `[longitude, latitude]` positions that mean "never set". A position this close to one is not a place. */
export const UNSET_POSITIONS_LL84: readonly (readonly [number, number])[] = Object.freeze([
  Object.freeze([0, 0] as const),
]);
/** S6: how close, in degrees (about 0.1 m), counts as the same position. */
export const UNSET_POSITION_TOLERANCE_DEG = 1e-6;
/** Above this latitude the plane of the box is not used (no construction site is there). */
export const MAX_LATITUDE_DEG = 85;

const WGS84_A = 6_378_137;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);
const DEG = Math.PI / 180;

/** Why a box was not placed. Fixed words, for tests and logs. */
export type AutodeskUnplacedReason =
  | 'unit_unknown'
  | 'up_not_z'
  | 'no_position'
  | 'no_ref_point'
  | 'no_angle'
  | 'unset_location'
  | 'position_out_of_range'
  | 'flat_box'
  | 'transform_not_rotation'
  | 'transform_unreadable';

/** What `readOutline` gives when it finds a box: the corners, the unit and the placement, all as reported. */
export interface AutodeskBoxInput {
  min: Triple;
  max: Triple;
  distanceUnit?: string;
  placement: Omit<AutodeskSvfMetadata, 'boundingBox' | 'distanceUnit'>;
}

export interface WgsPolygon {
  type: 'Polygon';
  coordinates: [number, number][][];
}

export type AutodeskPlacedBox =
  | { placed: true; geometry: WgsPolygon; box: SourceModelBox }
  | {
      placed: false;
      outlineMissing: SourceModelOutlineMissing;
      why: AutodeskUnplacedReason;
      /** The heights, when the unit and the up axis are known. */
      box?: SourceModelBox;
    };

/** S4: metres in one `unit`, or undefined when the unit is not known. */
export function metresPerUnit(unit: string | undefined): number | undefined {
  if (unit === undefined) return undefined;
  const key = unit.trim().toLowerCase();
  return Object.hasOwn(DISTANCE_UNIT_METRES, key) ? DISTANCE_UNIT_METRES[key] : undefined;
}

/** S5: whether the reported up vector is model +Z (or not reported at all; one that is there and unreadable is not). */
function isZUp(up: Triple | 'unreadable' | undefined): boolean {
  if (up === undefined) return true;
  if (up === 'unreadable') return false;
  return Math.abs(up[0]) < 1e-9 && Math.abs(up[1]) < 1e-9 && up[2] > 0;
}

/** S6: whether a position is one of the "never set" ones. */
function isUnsetPosition(lon: number, lat: number): boolean {
  return UNSET_POSITIONS_LL84.some(
    ([unsetLon, unsetLat]) =>
      Math.abs(lon - unsetLon) <= UNSET_POSITION_TOLERANCE_DEG &&
      Math.abs(lat - unsetLat) <= UNSET_POSITION_TOLERANCE_DEG,
  );
}

/** Metres in one degree of latitude and of longitude at `latDeg`, on the WGS 84 ellipsoid. */
export function metresPerDegree(latDeg: number): { lat: number; lon: number } {
  const phi = latDeg * DEG;
  const sin = Math.sin(phi);
  const w = 1 - WGS84_E2 * sin * sin;
  const meridian = (WGS84_A * (1 - WGS84_E2)) / (w * Math.sqrt(w));
  const primeVertical = WGS84_A / Math.sqrt(w);
  return { lat: meridian * DEG, lon: primeVertical * Math.cos(phi) * DEG };
}

const round7 = (n: number): number => Math.round(n * 1e7) / 1e7;

/** How far from exact a turn's numbers may be. */
const ROTATION_TOLERANCE = 1e-6;

/**
 * S2 and S3: the map from a model point (x, y, in the model's unit) to (east, north) of `positionLL84`, still in the
 * model's unit; or why there is none.
 */
function planTransformOf(
  placement: AutodeskBoxInput['placement'],
):
  | ((x: number, y: number) => [number, number])
  | 'transform_not_rotation'
  | 'transform_unreadable'
  | 'no_ref_point'
  | 'no_angle' {
  const m = placement.refPointTransform;
  // A matrix that is there and cannot be read is never replaced by the fallback (review L2).
  if (m === 'unreadable') return 'transform_unreadable';
  if (m !== undefined) {
    // By columns: x' = m0 x + m3 y + m6 z + m9, y' = m1 x + m4 y + m7 z + m10.
    const [a, c, , b, d, , zx, zy] = m as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const tx = m[9]!;
    const ty = m[10]!;
    const turn =
      Math.abs(a * a + c * c - 1) < ROTATION_TOLERANCE &&
      Math.abs(b * b + d * d - 1) < ROTATION_TOLERANCE &&
      Math.abs(a * b + c * d) < ROTATION_TOLERANCE &&
      a * d - b * c > 0 &&
      Math.abs(zx) < ROTATION_TOLERANCE &&
      Math.abs(zy) < ROTATION_TOLERANCE;
    if (!turn) return 'transform_not_rotation';
    return (x, y) => [a * x + b * y + tx, c * x + d * y + ty];
  }
  const ref = placement.refPointLMV;
  const angleDeg = placement.angleToTrueNorth;
  if (ref === undefined) return 'no_ref_point';
  if (angleDeg === undefined) return 'no_angle';
  const theta = ANGLE_TO_TRUE_NORTH_SIGN * angleDeg * DEG;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  return (x, y) => {
    const dx = x - ref[0];
    const dy = y - ref[1];
    return [cos * dx + sin * dy, -sin * dx + cos * dy];
  };
}

/**
 * The model's bounding box as a WGS 84 rectangle (`bounding_box`, counter-clockwise, 7 decimals) and its heights
 * in metres; or why it cannot be placed, with the heights when they are known. See the header for S1 to S10.
 */
export function placeAutodeskBox(input: AutodeskBoxInput): AutodeskPlacedBox {
  const { min, max, placement } = input;
  const unitM = metresPerUnit(input.distanceUnit);
  if (unitM === undefined) {
    return { placed: false, outlineMissing: 'outline_not_readable', why: 'unit_unknown' };
  }
  if (!isZUp(placement.worldUpVector)) {
    return { placed: false, outlineMissing: 'outline_not_readable', why: 'up_not_z' };
  }
  // S7: the heights as reported, in metres, never tied to the levels.
  const box: SourceModelBox = {
    bottomM: min[2] * unitM,
    topM: max[2] * unitM,
    sharesLevelZero: false,
  };
  const unplaced = (
    outlineMissing: SourceModelOutlineMissing,
    why: AutodeskUnplacedReason,
  ): AutodeskPlacedBox => ({ placed: false, outlineMissing, why, box });

  // S1 and S6: a model that does not state its place has none.
  const position = placement.positionLL84;
  if (position === undefined) return unplaced('no_georeference', 'no_position');
  const [lon0, lat0] = position;
  if (isUnsetPosition(lon0, lat0)) return unplaced('no_georeference', 'unset_location');
  if (Math.abs(lon0) > 180 || Math.abs(lat0) > MAX_LATITUDE_DEG) {
    return unplaced('outline_not_readable', 'position_out_of_range');
  }
  const plan = planTransformOf(placement);
  if (typeof plan === 'string') {
    return unplaced(
      plan === 'transform_not_rotation' || plan === 'transform_unreadable'
        ? 'outline_not_readable'
        : 'no_georeference',
      plan,
    );
  }
  if (!(max[0] > min[0] && max[1] > min[1])) return unplaced('outline_not_readable', 'flat_box');

  const perDegree = metresPerDegree(lat0);
  const toLonLat = (x: number, y: number): [number, number] => {
    const [east, north] = plan(x, y);
    return [
      round7(lon0 + (east * unitM) / perDegree.lon),
      round7(lat0 + (north * unitM) / perDegree.lat),
    ];
  };
  // Counter-clockwise in the model's plan (X east, Y north, Z up); a turn keeps the direction (RFC 7946).
  const corners: [number, number][] = [
    toLonLat(min[0], min[1]),
    toLonLat(max[0], min[1]),
    toLonLat(max[0], max[1]),
    toLonLat(min[0], max[1]),
  ];
  if (corners.some(([lon, lat]) => !Number.isFinite(lon) || !Number.isFinite(lat))) {
    return unplaced('outline_not_readable', 'position_out_of_range');
  }
  if (corners.some(([lon, lat]) => Math.abs(lon) > 180 || Math.abs(lat) > MAX_LATITUDE_DEG)) {
    return unplaced('outline_not_readable', 'position_out_of_range');
  }
  // A box narrower than the 7 decimals keep is no area once rounded.
  const ring: [number, number][] = [...corners, [corners[0]![0], corners[0]![1]]];
  const [originLon, originLat] = ring[0]!;
  let area2 = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = [ring[i]![0] - originLon, ring[i]![1] - originLat];
    const [x2, y2] = [ring[i + 1]![0] - originLon, ring[i + 1]![1] - originLat];
    area2 += x1 * y2 - x2 * y1;
  }
  if (!(area2 > 0)) return unplaced('outline_not_readable', 'flat_box');
  return { placed: true, geometry: { type: 'Polygon', coordinates: [ring] }, box };
}
