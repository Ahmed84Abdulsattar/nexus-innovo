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

/**
 * The position TOKENS (Q71 security review M1). A key is split into tokens on `_` and digits; it is a position key
 * when any token, or the whole key with its `_` removed, is one of these. So `gps`, `gnss_lat`, `location_lat`,
 * `vehicle_lat`, `lat_deg`, `latlng`, `lat_lng`, `lat_long`, `geo_location`, `coords`, `pos`, `lat2` all match, while
 * `latency`, `platform` and `calculated_energy` do not (a token must be a whole word, never a part of one).
 * The SQL copy (`locationKeySql`) binds this list.
 */
export const LOCATION_KEY_TOKENS: readonly string[] = [
  'lat',
  'lon',
  'lng',
  'long',
  'latitude',
  'longitude',
  'latlng',
  'latlon',
  'latlong',
  'gps',
  'gnss',
  'geo',
  'geolocation',
  'location',
  'position',
  'pos',
  'coord',
  'coords',
  'coordinates',
  'geometry',
  // Second review round (L-a): more position words. Over-matching only hides values of categories that are not
  // reviewed (or withheld), so the list leans towards including a word. Plurals are included on purpose:
  // `locations`, `positions`, `lats`, `lngs`, `lons` name lists of positions, which are positions all the same.
  'coordinate',
  'loc',
  'locations',
  'positions',
  'lats',
  'lngs',
  'lons',
  'geom',
  'geohash',
  'geojson',
  'easting',
  'northing',
  'utm',
  'mgrs',
  'wkt',
  // D21-03d security review M1 (ADR 0015 section 7): words for a place or a height. A DATOMS event rule may watch a
  // geofence or an address, so these hide event rule parameters (and readings) of categories that may not show a
  // position. The SQL copy (`locationKeySql`) binds this same list, so it follows without a change of its own.
  'geofence',
  'fence',
  'address',
  'altitude',
  // Q75 security review L4: common misspellings and Spanish forms of latitude and longitude, as whole words too.
  'latitud',
  'longitud',
  'lattitud',
  'longtitud',
];

/**
 * A key whose `_`-less form starts with one of these is a position key too: GPS and GNSS fields are positioning
 * data by definition, so a run-together name such as `gpslat` or `gnssfix` is hidden as well (fail closed). No such
 * rule exists for `lat` and the others: a prefix `lat` would also hide `latency`.
 */
export const LOCATION_KEY_PREFIXES: readonly string[] = ['gps', 'gnss'];

/**
 * Long, unambiguous position words that match ANYWHERE inside the `_`-less, lower-cased key (Q75, Ahmed 2026-12-04),
 * so a run-together key such as `vehiclelatitude`, `devicegeolocation` or `vehicleLATitude` is a position key too.
 * `location` and `position` stay whole-word only (as parts of a word they would hide `allocation` and
 * `composition`), and the short tokens (`lat`, `lon`, `pos`, `geo`) never match inside a word (`latency`,
 * `platform`, `calculated_*`). None of the 121 keys in docs/source/datoms-parameters.md contains one of these words.
 * The SQL copy (`locationKeySql`) binds this same list.
 */
export const LOCATION_KEY_SUBSTRINGS: readonly string[] = [
  'latitude',
  'longitude',
  'geolocation',
  'coordinate',
  'geohash',
  'geojson',
  'northing',
  // Security review L4 (still none of them in the DATOMS parameter list): the misspellings and Spanish forms
  // (`latitud` also covers `latitude`, `lattitude`), and the other long place and height words.
  'latitud',
  'longitud',
  'lattitud',
  'longtitud',
  'altitude',
  'geofence',
  'geometry',
  'easting',
];

/** Every exact key name that is a position key (kept for callers and docs; `isLocationKey` decides). */
export const LOCATION_KEY_NAMES: readonly string[] = [
  ...LOCATION_PARAMETER_KEYS,
  ...LOCATION_OBJECT_KEYS,
];

/**
 * True when the key holds any character outside ASCII (U+0000-U+007F). Written as the complement range so the
 * pattern holds no control character: every UTF-16 code unit from U+0080 up, surrogates included.
 */
const NON_ASCII = /[\u0080-\uFFFF]/;

/**
 * A key longer than this is a position key, unchecked (fail closed; final review Low-1). DATOMS keys are short (the
 * longest of the 121 listed keys has 36 characters) and the worker refuses keys over 128 characters.
 */
export const LOCATION_KEY_MAX_CHARS = 256;

/**
 * The form an ASCII key is compared in: only the ASCII letters, digits and `_` are kept (spaces, `-`, `.` and every
 * other character are dropped), then A-Z become a-z. The case mapping is ASCII only, so JavaScript and PostgreSQL
 * agree whatever the database collation (the SQL copy uses `translate`, not `lower`, Q71 review L1). NFKC is
 * applied first for callers that pass other text; `isLocationKey` never gets that far with a non-ASCII key.
 */
export function normaliseLocationKey(key: string): string {
  return key
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9_]/g, '')
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * True for a key that carries a position (Q55; Q71 security review M1, L2):
 *   1. a key with ANY non-ASCII character is a position key (fail closed: DATOMS keys are ASCII, and this avoids
 *      depending on the Unicode version or the database encoding for look-alike and invisible characters);
 *   2. otherwise the key is normalised (`normaliseLocationKey`) and split on `_` and digits; it matches when any
 *      token, or the whole key with `_` removed, is in LOCATION_KEY_TOKENS, or the `_`-less key starts with `gps` or
 *      `gnss`, or the `_`-less key contains one of LOCATION_KEY_SUBSTRINGS (Q75);
 *   3. and the RAW key is split into words before anything is stripped or lower-cased (`locationKeyWords`), so
 *      separators and camelCase still separate words: `vehicleLat`, `lat-deg`, `pos-x`, `Vehicle Latitude`,
 *      `geo.lat` and `device.position` match (second review round, M-1); it matches when any word is a token.
 * Over-matching only hides a value; a new variant is added to LOCATION_KEY_TOKENS.
 *   0. A key longer than LOCATION_KEY_MAX_CHARS is a position key without any further check (fail closed, final review
 *      Low-1): no real key is that long, and the regexes never run on an attacker-sized string.
 */
export function isLocationKey(key: string): boolean {
  if (key.length > LOCATION_KEY_MAX_CHARS) return true;
  if (NON_ASCII.test(key)) return true;
  const k = normaliseLocationKey(key);
  const whole = k.replace(/_/g, '');
  return (
    LOCATION_KEY_TOKENS.includes(whole) ||
    LOCATION_KEY_PREFIXES.some((p) => whole.startsWith(p)) ||
    LOCATION_KEY_SUBSTRINGS.some((w) => whole.includes(w)) ||
    k.split(/[_0-9]+/).some((t) => LOCATION_KEY_TOKENS.includes(t)) ||
    locationKeyWords(key).some((w) => LOCATION_KEY_TOKENS.includes(w))
  );
}

/**
 * The words of an ASCII key, split before it is stripped or lower-cased: an upper-case run followed by a capitalised
 * word is split (`GPSLat` -> `GPS_Lat`), a lower-case letter or digit followed by a capital is split
 * (`vehicleLat` -> `vehicle_Lat`), A-Z become a-z (ASCII only, like the SQL copy), and the result is split on every
 * character that is not a-z. `LATency` gives `la`, `tency` and `ABCDe` gives `abc`, `de`: neither is a position word.
 * The first step is a single capital with a lookahead, linear in the key's length (a `([A-Z]+)([A-Z][a-z])` form
 * backtracks quadratically on a long run of capitals; final review Low-1).
 */
export function locationKeyWords(key: string): string[] {
  return key
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .split(/[^a-z]+/)
    .filter((w) => w !== '');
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
