import { z } from 'zod';

/**
 * Location privacy (Q55, Q71): which keys carry a position, and whose position may be shown.
 *
 * The ONE place for both rules. The worker (`redactReading` / `isLocationWithheld` in
 * packages/datoms-client/src/mapping.ts), the API's history reads (`locationShown` in
 * apps/api/src/modules/trends/history-reader.ts) and `stripPositionKeys` call these functions; the API's SQL
 * copies (`locationShownSql`, `locationKeySql` in apps/api/src/modules/project-summary/project-summary.repository.ts)
 * implement the same rules, and apps/api/test/location-rule-db.test.ts runs one truth table through both.
 */

/**
 * The bulk parameter keys that carry one coordinate (ordinary parameters in the DATOMS rows; not assumed to
 * be "the" location, Q22). Compared after `normaliseLocationKey`.
 */
export const LOCATION_PARAMETER_KEYS: readonly string[] = [
  'lat',
  'long',
  'lng',
  'lon',
  'latitude',
  'longitude',
  'gps_lat',
  'gps_long',
  'gps_lon',
  'gps_lng',
];

/** Keys whose value is (or may be) a whole position: `{ lat, lng }`, a GeoJSON point, a coordinate pair. */
export const LOCATION_OBJECT_KEYS: readonly string[] = [
  'location',
  'position',
  'coordinates',
  'geometry',
];

/** Every exact key name that is a position key (the SQL copy binds this list). */
export const LOCATION_KEY_NAMES: readonly string[] = [
  ...LOCATION_PARAMETER_KEYS,
  ...LOCATION_OBJECT_KEYS,
];

/** Any key that starts with this (after normalising) is a position key too. */
export const LOCATION_KEY_PREFIX = 'gps_';

/**
 * The form a key is compared in: Unicode NFKC (so full-width and other compatibility forms become ASCII), then
 * only the ASCII letters, digits and `_` are kept (invisible, joiner, bidi and tag characters, spaces, `-` and
 * every other character are dropped), then ASCII lower case. Lower-casing after the filter keeps the result the
 * same in JavaScript and PostgreSQL (no locale-dependent case mapping is involved).
 */
export function normaliseLocationKey(key: string): string {
  return key
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9_]/g, '')
    .toLowerCase();
}

/**
 * True for a key that carries a position: after `normaliseLocationKey` it is one of LOCATION_KEY_NAMES or starts
 * with `gps_`. Over-matching only hides a value (fail closed); a new variant is added to the lists above.
 */
export function isLocationKey(key: string): boolean {
  const k = normaliseLocationKey(key);
  return LOCATION_KEY_NAMES.includes(k) || k.startsWith(LOCATION_KEY_PREFIX);
}

/** A DATOMS category id as the privacy settings list it (the same rule as `mapCategoryId` in the worker). */
export const CATEGORY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The value of `privacy.location_reviewed_category_ids` and `privacy.location_withheld_category_ids`: a JSON list
 * of category ids. Anything else is invalid, and an invalid or missing setting hides every position.
 */
export const categoryIdListSchema = z.array(z.string().regex(CATEGORY_ID_PATTERN)).max(1_000);

/** A list of DATOMS category ids as a setting holds it (an array, or a set); null = missing or invalid. */
export type CategoryIdList = ReadonlySet<string> | readonly string[] | null | undefined;

const listHas = (list: ReadonlySet<string> | readonly string[], id: string): boolean =>
  list instanceof Set ? list.has(id) : (list as readonly string[]).includes(id);

/**
 * May the position of an asset of this DATOMS category be stored and shown? (Q55; Q71 answered by Ahmed on
 * 2026-12-01: "Hide until reviewed".)
 *
 * True only when BOTH hold:
 *   - `typeId` is in `reviewed` (the setting `privacy.location_reviewed_category_ids`: categories an admin has
 *     reviewed), and
 *   - `typeId` is not in `withheld` (the setting `privacy.location_withheld_category_ids`).
 * Everything else is hidden (fail closed): a null or missing category id, a missing or invalid setting (null),
 * an id nobody has reviewed. Ids match exactly (case-sensitive): a case variant is another, unreviewed id.
 */
export function isLocationShown(
  reviewed: CategoryIdList,
  withheld: CategoryIdList,
  typeId: string | null | undefined,
): boolean {
  if (reviewed == null || withheld == null || typeId == null) return false;
  return listHas(reviewed, typeId) && !listHas(withheld, typeId);
}

/**
 * A copy of a nameplate or other source object without any position, at every depth (Q55): every key for which
 * `isLocationKey` is true is removed, whatever its value. Used where positions must not leave the API (the
 * equipment list always; the device card when the asset's location may not be shown).
 */
export function stripPositionKeys(value: Record<string, unknown>): Record<string, unknown> {
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 20) return null;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v === null || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!isLocationKey(k)) {
        Object.defineProperty(out, k, {
          value: walk(x, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  };
  return walk(value, 0) as Record<string, unknown>;
}
