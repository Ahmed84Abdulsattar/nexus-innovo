import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  categoryIdListSchema,
  isLocationKey,
  isLocationShown,
  LOCATION_KEY_MAX_CHARS,
  LOCATION_KEY_NAMES,
  LOCATION_KEY_SUBSTRINGS,
  LOCATION_KEY_TOKENS,
  locationKeyWords,
  normaliseLocationKey,
  stripPositionKeys,
} from '../src/location-keys.js';

/**
 * Q75 (Ahmed 2026-12-04): the long position words match inside run-together keys; `location`, `position` and the
 * short tokens do not. apps/api/test/location-rule-db.test.ts checks the same rows against the SQL copy.
 */
export const RUN_TOGETHER_MATCH: readonly string[] = [
  'vehiclelatitude',
  'vehicleLATitude', // camelCase split gives `vehicle`, `la`, `titude`; the substring rule still sees `latitude`
  'gpslongitudedeg',
  'sitelongitude',
  'devicegeolocation',
  'DeviceGeoLocation',
  'coordinatex',
  'xcoordinates',
  'cellgeohash',
  'shapegeojson',
  'gridnorthing',
  'utmnorthing2',
  'lat_itude', // the `_`-less form is `latitude`
  // Security review L4: misspellings, Spanish forms and the other long words.
  'vehiclelatitud',
  'sitelongitud',
  'mylattitude',
  'devicelongtitude',
  'maxaltitude',
  'sitegeofenceid',
  'shapegeometry',
  'utmeasting2',
  'Vehicle-Lattitud',
];
export const RUN_TOGETHER_NO_MATCH: readonly string[] = [
  'devicelocation', // `location` stays whole-word only
  'allocation',
  'allocation_pct',
  'composition',
  'devicepositionx',
  'latency',
  'platform',
  'calculated_energy',
  'mlat',
  'geostationary',
  'northbound',
  'coordinat', // not the whole word
  'geometric_mean',
  'heating',
  'longevity',
  'altitud',
];

describe('isLocationKey (Q55; Q71 security review M1, L1, L2)', () => {
  const ch = (cp: number) => String.fromCodePoint(cp);

  it('matches every listed name and every position token', () => {
    for (const k of [...LOCATION_KEY_NAMES, ...LOCATION_KEY_TOKENS]) {
      expect(isLocationKey(k), k).toBe(true);
    }
  });

  it('matches keys that contain a position token (M1)', () => {
    for (const k of [
      'gps',
      'gps_x',
      'gps_',
      'GPS_Speed',
      'gnss_lat',
      'location_lat',
      'vehicle_lat',
      'lat_deg',
      'latitude_deg',
      'latlng',
      'lat_lng',
      'latlong',
      'lat_long',
      'latlon',
      'geo',
      'geolocation',
      'geo_location',
      'coords',
      'coord',
      'coord_x',
      'pos',
      'pos_x',
      'lat2', // split on digits: the token is `lat`
      '2lon',
      'g_ps_lat', // the token `lat`
      'COORDINATES',
      'Position',
      // Decided (M1): run-together GPS and GNSS names are positioning data by definition, so the `_`-less key
      // starting with `gps` or `gnss` matches (fail closed).
      'gpslat',
      'gnssfix',
      // D21-03d security review M1 (ADR 0015 section 7): place and height words.
      'geofence',
      'Geofence_ID',
      'fence',
      'virtual_fence',
      'address',
      'site_address',
      'altitude',
      'gpsAltitude',
    ]) {
      expect(isLocationKey(k), k).toBe(true);
    }
  });

  it('ignores case, padding and the ASCII characters outside [A-Za-z0-9_]', () => {
    for (const k of [' LAT ', 'Lat\t', 'la-t', 'la.t', 'l.a.t', 'LAT/LNG']) {
      expect(isLocationKey(k), JSON.stringify(k)).toBe(true);
    }
  });

  it('treats any key with a non-ASCII character as a position key (L2, fail closed)', () => {
    for (const k of [
      `la${ch(0x200b)}t`, // zero-width space
      `la${ch(0xad)}t`, // soft hyphen
      `la${ch(0x2060)}t`, // word joiner
      `l${ch(0x202e)}at`, // bidi override
      `lat${ch(0xe0041)}`, // a tag character
      `lat${ch(0x180e)}`, // Mongolian vowel separator
      `latitude${ch(0xfeff)}`,
      'ＬＡＴ', // full-width LAT
      `${ch(0x1d543)}${ch(0x1d538)}${ch(0x1d54b)}`, // outlined (double-struck) LAT
      `LAT${ch(0x130)}TUDE`, // Turkish capital I with dot (L1)
      `rpm${ch(0xe9)}`, // any non-ASCII letter, even in an ordinary word
    ]) {
      expect(isLocationKey(k), JSON.stringify(k)).toBe(true);
    }
  });

  it('maps only A-Z to a-z, the same in PostgreSQL whatever its collation (L1)', () => {
    expect(normaliseLocationKey(' LAT_Lng ')).toBe('lat_lng');
    expect(normaliseLocationKey('ＬＡＴ')).toBe('lat');
    expect(normaliseLocationKey(`LAT${ch(0x130)}TUDE`)).toBe('lattude');
  });

  it('does not match other keys', () => {
    for (const k of [
      'rpm',
      'latency', // `lat` is not a whole token here
      'platform',
      'longevity',
      'calculated_energy',
      'calculated_idle_hour',
      'mc_st',
      'fenced_area_count', // `fenced` is not the word `fence`
      'addressable',
      // Decided (M1): `mlat` is not a position name; matching `lat` inside a word would also hide
      // `calculated_*` and `platform`, and there is no `_` or digit to split on.
      'mlat',
      'MLAT',
      'geometric_mean',
      // Second round, M-1: the camelCase split must not invent position words.
      'LATency', // words `la`, `tency`
      'Latency',
      'PLATFORM',
      'ABCDe', // words `abc`, `de`
      // Keys with nothing but separators or numbers.
      '_',
      '123',
      '',
    ]) {
      expect(isLocationKey(k), k).toBe(false);
    }
  });

  it('any token decides: a position word anywhere in the key matches', () => {
    expect(isLocationKey('position_count2x')).toBe(true);
    expect(isLocationKey('fuel_lat_x')).toBe(true);
    expect(isLocationKey('__lat__')).toBe(true);
  });

  it('splits words on separators and camelCase before stripping them (second round, M-1)', () => {
    for (const k of [
      'vehicleLat',
      'lat-deg',
      'pos-x',
      'Vehicle Latitude',
      'device.position',
      'geo.lat',
      'GPSLat',
      'GNSS-Fix',
      'vehicleGeoHash',
      'siteUTMEasting',
    ]) {
      expect(isLocationKey(k), k).toBe(true);
    }
    expect(locationKeyWords('GPSLat')).toEqual(['gps', 'lat']);
    expect(locationKeyWords('vehicleLat')).toEqual(['vehicle', 'lat']);
    expect(locationKeyWords('LATency')).toEqual(['la', 'tency']);
    expect(locationKeyWords('ABCDe')).toEqual(['abc', 'de']);
    expect(locationKeyWords('geo.lat')).toEqual(['geo', 'lat']);
  });

  it('final review Low-1: a key over 256 characters is a position key, and long capital runs stay fast', () => {
    expect(isLocationKey('k'.repeat(LOCATION_KEY_MAX_CHARS))).toBe(false);
    expect(isLocationKey('k'.repeat(LOCATION_KEY_MAX_CHARS + 1))).toBe(true);
    expect(isLocationKey('r'.repeat(300))).toBe(true);
    const capitals = 'A'.repeat(40_000);
    expect(isLocationKey(capitals)).toBe(true);
    expect(isLocationKey(`${capitals}b`)).toBe(true);
    // The word split itself is linear too (no early return involved).
    const started = performance.now();
    expect(locationKeyWords(`${capitals}b`)).toEqual([`${'a'.repeat(39_999)}`, 'ab']);
    expect(locationKeyWords(capitals)).toEqual(['a'.repeat(40_000)]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('matches the long position words inside run-together keys (Q75, Ahmed 2026-12-04)', () => {
    for (const k of RUN_TOGETHER_MATCH) expect(isLocationKey(k), k).toBe(true);
    for (const k of RUN_TOGETHER_NO_MATCH) expect(isLocationKey(k), k).toBe(false);
    // Every listed long word is a substring rule, and each is still a whole-word token too.
    for (const w of LOCATION_KEY_SUBSTRINGS) {
      expect(isLocationKey(`zz${w}zz`), w).toBe(true);
      expect(LOCATION_KEY_TOKENS, w).toContain(w);
    }
    // `location`, `position` and the short tokens are never part of the substring rule.
    for (const w of ['location', 'position', 'lat', 'lon', 'lng', 'long', 'pos', 'geo', 'gps']) {
      expect(LOCATION_KEY_SUBSTRINGS, w).not.toContain(w);
    }
  });

  it('classifies every DATOMS parameter key exactly as before Q75: only `lat` and `long` match', () => {
    const md = readFileSync(
      fileURLToPath(new URL('../../../docs/source/datoms-parameters.md', import.meta.url)),
      'utf8',
    );
    // Every key cell of the four category tables (`| name | `key` | unit |`) and of the shared-keys table.
    const keys = new Set(
      [...md.matchAll(/^\|(?:[^|\n]*\|)?\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]!),
    );
    // 164 rows over four categories, 120 distinct keys (the docs called it "the 121 keys").
    expect(keys.size).toBe(120);
    expect([...keys].filter((k) => isLocationKey(k)).sort()).toEqual(['lat', 'long']);
  });

  it('matches a key whose `_`-less form is a token, even when the parts are not (whole-key check)', () => {
    for (const k of ['la_t', 'g_eo', 'co_ords']) expect(isLocationKey(k), k).toBe(true);
  });

  it('includes the second-round words; plurals are position words too (L-a)', () => {
    // Decided: `locations` and `positions` (and `lats`, `lngs`, `lons`) name lists of positions, which are
    // positions all the same, so they are hidden like the singular. Over-matching only hides values of categories
    // that are not reviewed.
    for (const k of [
      'coordinate',
      'loc',
      'locations',
      'positions',
      'lats',
      'lngs',
      'geom',
      'geohash',
      'geojson',
      'easting',
      'northing',
      'utm',
      'mgrs',
      'wkt',
    ]) {
      expect(isLocationKey(k), k).toBe(true);
    }
  });
});

describe('isLocationShown (Q71: hide until reviewed)', () => {
  const REVIEWED = ['18', 'ab', '67'];
  const WITHHELD = ['67', '98'];
  const CASES: [
    string,
    readonly string[] | null,
    readonly string[] | null,
    string | null,
    boolean,
  ][] = [
    ['reviewed and not withheld', REVIEWED, WITHHELD, '18', true],
    ['reviewed and withheld', REVIEWED, WITHHELD, '67', false],
    ['withheld, not reviewed', REVIEWED, WITHHELD, '98', false],
    ['unknown id', REVIEWED, WITHHELD, '999', false],
    ['no category id', REVIEWED, WITHHELD, null, false],
    ['case variant of a reviewed id', REVIEWED, WITHHELD, 'AB', false],
    ['reviewed list missing', null, WITHHELD, '18', false],
    ['withheld list missing', REVIEWED, null, '18', false],
    ['nothing reviewed', [], [], '18', false],
    ['nothing withheld', REVIEWED, [], '18', true],
    ['nothing withheld, no category id', REVIEWED, [], null, false],
  ];
  it.each(CASES)('%s', (_label, reviewed, withheld, typeId, shown) => {
    expect(isLocationShown(reviewed, withheld, typeId)).toBe(shown);
    // Sets give the same answer as arrays.
    expect(
      isLocationShown(reviewed && new Set(reviewed), withheld && new Set(withheld), typeId),
    ).toBe(shown);
  });

  it('treats undefined like null', () => {
    expect(isLocationShown(undefined, [], '18')).toBe(false);
    expect(isLocationShown(['18'], undefined, '18')).toBe(false);
    expect(isLocationShown(['18'], [], undefined)).toBe(false);
  });
});

describe('categoryIdListSchema', () => {
  it('accepts a list of ids and refuses anything else', () => {
    expect(categoryIdListSchema.safeParse(['18', 'a_b-C']).success).toBe(true);
    expect(categoryIdListSchema.safeParse([]).success).toBe(true);
    for (const bad of [null, '18', [18], [''], [' 18'], ['a'.repeat(65)], [{}], { 0: '18' }]) {
      expect(categoryIdListSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('stripPositionKeys (Q55)', () => {
  it('removes position keys at every depth, case-insensitively and trimmed', () => {
    const input = {
      Latitude: 1,
      ' LNG ': 2,
      gps_anything: 3,
      GPS_X: 4,
      'la​t': 5,
      a: { lat: 1, b: [{ longitude: 2, keep: 1 }] },
      keep: 'k',
    };
    expect(stripPositionKeys(input)).toEqual({ a: { b: [{ keep: 1 }] }, keep: 'k' });
  });

  it('removes location, position, coordinates and geometry whatever their value', () => {
    expect(
      stripPositionKeys({
        location: { lat: 1 },
        Position: [1, 2],
        position: 'Gate 3',
        coordinates: [55.1, 25.2],
        Geometry: { type: 'Point' },
        ok: 1,
      }),
    ).toEqual({ ok: 1 });
  });

  it('keeps a __proto__ key as an own property', () => {
    const input = JSON.parse('{"__proto__": {"x": 1}, "lat": 2}') as Record<string, unknown>;
    const out = stripPositionKeys(input);
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  it('does not change its input', () => {
    const input = { lat: 1, n: { lng: 2, k: 3 } };
    stripPositionKeys(input);
    expect(input).toEqual({ lat: 1, n: { lng: 2, k: 3 } });
  });
});
