import { describe, expect, it } from 'vitest';
import {
  categoryIdListSchema,
  isLocationKey,
  isLocationShown,
  LOCATION_KEY_NAMES,
  normaliseLocationKey,
  stripPositionKeys,
} from '../src/location-keys.js';

describe('isLocationKey (Q55, security follow-up)', () => {
  it('matches every listed name, the gps_ prefix and the object names', () => {
    for (const k of LOCATION_KEY_NAMES) expect(isLocationKey(k), k).toBe(true);
    for (const k of [
      'gps_x',
      'gps_',
      'GPS_Speed',
      'location',
      'Position',
      'COORDINATES',
      'geometry',
    ]) {
      expect(isLocationKey(k), k).toBe(true);
    }
  });

  it('ignores case, padding and every character outside [A-Za-z0-9_]', () => {
    for (const k of [
      ' LAT ',
      'Lat\t',
      'la​t', // zero-width space
      'la­t', // soft hyphen
      'la⁠t', // word joiner
      'l‮at', // bidi override
      'lat󠁁', // a tag character
      'lat᠎', // Mongolian vowel separator
      'la-t',
      'la.t',
      'latitude﻿',
    ]) {
      expect(isLocationKey(k), JSON.stringify(k)).toBe(true);
    }
  });

  it('applies NFKC first, so full-width and compatibility forms match', () => {
    expect(isLocationKey('ＬＡＴ')).toBe(true); // ＬＡＴ
    expect(isLocationKey('ｇｐｓ＿ｘ')).toBe(true); // ｇｐｓ＿ｘ
    expect(normaliseLocationKey('ＬＡＴ')).toBe('lat');
  });

  it('drops non-ASCII letters instead of case-mapping them (the same in PostgreSQL)', () => {
    // U+0130 (I with dot above) is removed, not lower-cased to "i" plus a combining dot.
    expect(normaliseLocationKey('LATİTUDE')).toBe('lattude');
  });

  it('does not match other keys', () => {
    for (const k of ['rpm', 'latency', 'lat2', 'gpslat', 'g_ps_lat', 'mlat', 'locations', '']) {
      expect(isLocationKey(k), k).toBe(false);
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
