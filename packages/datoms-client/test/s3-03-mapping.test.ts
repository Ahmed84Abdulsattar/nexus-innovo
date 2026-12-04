import { describe, expect, it } from 'vitest';
import {
  isLocationParameterKey,
  isLocationWithheld,
  mapCategoryId,
  withheldAssetIdsOf,
  redactReading,
  safeErrorText,
  MAX_KEY_CHARS,
  MAX_PARAMETER_KEYS,
  STATUS_MAX_CHARS,
  mapAsset,
  mapAssetListPage,
  mapBulkPage,
  mapBulkRows,
  mapSiteId,
  redactFixtureCoordinates,
  sanitizeJson,
  sanitizeText,
  type RawAsset,
} from '../src/index.js';
import { fixture } from './helpers.js';

const NUL = String.fromCharCode(0);
const RLO = String.fromCharCode(0x202e);
const LRI = String.fromCharCode(0x2066);
const row = (parameters: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  asset_id: '1',
  success: true,
  data: { time: '2026-10-22T10:00:00Z', parameters },
  ...extra,
});

describe('L7: one sanitiser for DATOMS strings', () => {
  it('strips control and bidi characters, trims, and never cuts', () => {
    expect(sanitizeText(`  Gen${NUL}erator${RLO} 1\n`)).toBe('Generator 1');
    expect(sanitizeText(`${NUL}${RLO}  `)).toBeNull();
    expect(sanitizeText('x'.repeat(600))).toBeNull();
    expect(sanitizeText(42)).toBeNull();
    expect(sanitizeText('a'.repeat(STATUS_MAX_CHARS), STATUS_MAX_CHARS)).toHaveLength(64);
    expect(sanitizeText('a'.repeat(STATUS_MAX_CHARS + 1), STATUS_MAX_CHARS)).toBeNull();
  });

  it('sanitizeJson cleans every string and nested key, and leaves numbers and booleans alone', () => {
    const out = sanitizeJson({ [`k${NUL}`]: [`a${LRI}b`, 1, false, null], n: { s: `x${NUL}` } });
    expect(out).toEqual({ k: ['ab', 1, false, null], n: { s: 'x' } });
  });

  it('sanitizeJson drops a nested key longer than MAX_KEY_CHARS with its value (Q71 final review Low-1)', () => {
    const long = 'k'.repeat(MAX_KEY_CHARS + 1);
    const ok = 'k'.repeat(MAX_KEY_CHARS);
    expect(sanitizeJson({ n: { [long]: 1, [ok]: 2 }, [long]: 3 })).toEqual({ n: { [ok]: 2 } });
  });

  it('asset names, category, lifecycle, site name and nameplate are cleaned; a NUL never reaches the database', () => {
    const a = mapAsset({
      id: '7',
      name: `Crane${NUL} 7${RLO}`,
      category_name: `Tower${NUL} Crane`,
      lifecycle_status: `act${NUL}ive`,
      site_id: '1270',
      site_name: `GHAF${NUL}WOODS`,
      asset_info: { make: `Li${NUL}ebherr`, kva: null },
    });
    expect(a.name).toBe('Crane 7');
    expect(a.sourceTypeName).toBe('Tower Crane');
    expect(a.lifecycleStatus).toBe('active');
    expect(a.sourceSite).toEqual({ externalId: '1270', name: 'GHAFWOODS' });
    expect(a.nameplate).toEqual({ make: 'Liebherr', kva: null });
    expect(JSON.stringify(a)).not.toContain('\\u0000');
  });

  it('a site id is trimmed and must match ^[A-Za-z0-9_-]{1,128}$; otherwise it is absent', () => {
    expect(mapSiteId('  1270 ')).toBe('1270');
    expect(mapSiteId('SITE_a-1')).toBe('SITE_a-1');
    expect(mapSiteId(1270)).toBe('1270');
    for (const bad of [
      '',
      '   ',
      'a b',
      'a/b',
      `1${NUL}`,
      'é',
      'x'.repeat(129),
      null,
      undefined,
      {},
      -1,
      1.5,
    ]) {
      expect(mapSiteId(bad)).toBeUndefined();
    }
    const a = mapAsset({ id: '1', site_id: 'bad id!', site_name: 'S' });
    expect(a.sourceSite).toBeNull();
    expect(a.siteExternalId).toBeUndefined();
  });

  it('a status label longer than 64 characters is absent, a normal one is stored exactly as sent', () => {
    expect(mapAsset({ id: '1', status: 'running' }).sourceStatus).toBe('running');
    expect(mapAsset({ id: '1', status: 'Under Maintenance' }).sourceStatus).toBe(
      'Under Maintenance',
    );
    expect(mapAsset({ id: '1', status: 'x'.repeat(65) }).sourceStatus).toBeNull();
    expect(mapAsset({ id: '1', status: `run${NUL}ning` }).sourceStatus).toBe('running');
  });

  it('an asset row whose id has a control character is rejected and counted', () => {
    const page = mapAssetListPage({
      data: [{ id: `1${NUL}` }, { id: '2', name: 'ok' }] as RawAsset[],
      pagination: { total: 2, page: 1, limit: 1000, total_pages: 1 },
    });
    expect(page.assets.map((a) => a.externalId)).toEqual(['2']);
    expect(page.invalidRows).toBe(1);
  });
});

describe('bulk rows are validated (zod and size)', () => {
  it('a row without a usable asset id or success flag is rejected and counted', () => {
    const out = mapBulkRows([
      { success: true },
      { asset_id: '', success: true },
      { asset_id: `a${NUL}`, success: true },
      { asset_id: 'x'.repeat(200), success: true },
      { asset_id: '9', success: 'yes' },
      null,
      'text',
      row({ a: 1 }),
    ]);
    expect(out.rejectedRows).toBe(7);
    expect(out.readings.map((r) => r.externalAssetId)).toEqual(['1']);
  });

  it('bad or missing time, non-object parameters and absurd years make the row invalid', () => {
    const bad = [
      { asset_id: '1', success: true, data: { time: 'not a time', parameters: {} } },
      { asset_id: '2', success: true, data: { time: '2026-10-22T10:00:00Z' } },
      { asset_id: '3', success: true, data: { time: '2026-10-22T10:00:00Z', parameters: [1] } },
      { asset_id: '4', success: true, data: { time: '0001-01-01T00:00:00Z', parameters: {} } },
      { asset_id: '5', success: true },
      { asset_id: '6', success: true, data: { time: 5, parameters: {} } },
    ];
    const out = mapBulkRows(bad);
    expect(out.invalid).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(out.readings).toEqual([]);
  });

  it('size limits: too many keys or a huge row make the row invalid', () => {
    const many = Object.fromEntries(
      Array.from({ length: MAX_PARAMETER_KEYS + 1 }, (_, i) => [`k${i}`, i]),
    );
    expect(mapBulkRows([row(many)]).invalid).toEqual(['1']);
    const huge = {
      blob: { a: 'x'.repeat(5_000), b: Array.from({ length: 300 }, () => 'y'.repeat(1_000)) },
    };
    expect(mapBulkRows([row(huge)]).invalid).toEqual(['1']);
  });

  it('keys with control characters, empty or over 128 characters are dropped; long strings are dropped', () => {
    const out = mapBulkRows([
      row({
        ok: 1,
        [`bad${NUL}`]: 2,
        [`bidi${RLO}`]: 3,
        '': 4,
        ['k'.repeat(129)]: 5,
        long: 'z'.repeat(5_000),
        text: `a${NUL}b`,
        nulled: null,
      }),
    ]);
    const r = out.readings[0]!;
    expect(r.seenKeys).toEqual(['ok', 'text', 'nulled']);
    expect(r.values).toEqual({ ok: 1, text: 'ab' });
  });

  it('values pass through unchanged: 0, false, empty string and nested numbers are kept', () => {
    const r = mapBulkRows([row({ a: 0, b: false, c: '', d: { x: 1.5 }, e: [1, 2] })]).readings[0]!;
    expect(r.values).toEqual({ a: 0, b: false, c: '', d: { x: 1.5 }, e: [1, 2] });
  });

  it('a body whose data is not an array maps to nothing instead of throwing', () => {
    expect(mapBulkPage({ data: 'nope' as never }).readings).toEqual([]);
  });

  it('every recorded real row is accepted (the fixtures still satisfy the schema)', () => {
    const body = fixture<{ data: unknown[] }>('bulk-fleet-page1-run1.json').body;
    const out = mapBulkRows(body.data);
    expect(out.rejectedRows).toBe(0);
    expect(out.invalid).toEqual([]);
    expect(out.readings).toHaveLength(22);
  });
});

describe('location privacy is a setting by category id (M3, Q55, Q71) and fixtures are redacted (L6)', () => {
  const withheld = new Set(['67', '132', '98']);
  // Q71: a position is stored only for a reviewed category. 67 is reviewed AND withheld (withheld wins).
  const reviewed = new Set(['18', '71', '67']);
  const reading = {
    externalAssetId: '1',
    ts: new Date(),
    values: { lat: 25.2, long: 55.3, rpm: 1500 },
    seenKeys: ['lat', 'long', 'rpm', 'mc_st'],
  };

  it('mapAsset keeps the asset-list position; the worker decides by category id', () => {
    const a = mapAsset({
      id: '1',
      category_id: 67,
      category_name: 'Car',
      latitude: 25.2,
      longitude: 55.3,
    });
    expect(a.location).toEqual({ lat: 25.2, lon: 55.3 });
    expect(a.sourceTypeId).toBe('67');
    expect(isLocationWithheld(reviewed, withheld, a.sourceTypeId)).toBe(true);
    expect(isLocationWithheld(reviewed, withheld, '18')).toBe(false);
    // Q71: nothing withheld still needs a review; an unreviewed category is withheld.
    expect(isLocationWithheld(reviewed, new Set(), '67')).toBe(false);
    expect(isLocationWithheld(reviewed, new Set(), '133')).toBe(true);
    expect(isLocationWithheld(new Set(), new Set(), '18')).toBe(true);
    expect(isLocationWithheld(null, new Set(), '18')).toBe(true); // reviewed list unreadable
    expect(isLocationWithheld(reviewed, new Set(), null)).toBe(true); // no category id
  });

  it('redactReading drops lat and long from values AND seenKeys for a withheld category', () => {
    const out = redactReading(reviewed, withheld, '67', reading);
    expect(out.values).toEqual({ rpm: 1500 });
    expect(out.seenKeys).toEqual(['rpm', 'mc_st']);
    expect(reading.values).toHaveProperty('lat'); // the input is not changed
  });

  it('reviewed categories are untouched (same object); unknown and unreviewed ones fail closed', () => {
    expect(redactReading(reviewed, withheld, '18', reading)).toBe(reading);
    expect(redactReading(reviewed, new Set(), '67', reading)).toBe(reading);
    expect(redactReading(reviewed, withheld, null, reading).values).toEqual({ rpm: 1500 });
    expect(redactReading(reviewed, withheld, undefined, reading).seenKeys).not.toContain('lat');
    // Q71: an unreviewed id, an empty reviewed list or an unreadable one (null) hide the position.
    expect(redactReading(reviewed, new Set(), '133', reading).values).toEqual({ rpm: 1500 });
    expect(redactReading(new Set(), new Set(), '18', reading).values).toEqual({ rpm: 1500 });
    expect(redactReading(null, new Set(), '18', reading).values).toEqual({ rpm: 1500 });
    // A case variant of a reviewed id is another id.
    expect(redactReading(new Set(['ab']), new Set(), 'AB', reading).values).toEqual({ rpm: 1500 });
  });

  it('redaction rounds to 3 decimals, removes vehicles and nulls an off-site outlier', () => {
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: String(i),
        category_name: 'DG Set',
        latitude: 25.077123 + i / 10_000,
        longitude: 55.310456,
      })),
      { id: 'far', category_name: 'AC Sub-Meter', latitude: 24.1029, longitude: 52.4603 },
      { id: 'car', category_name: 'Car', category_id: 67, latitude: 25.077, longitude: 55.31 },
    ];
    const out = redactFixtureCoordinates({ data: rows });
    const byId = new Map(out.data.map((r) => [r.id, r]));
    expect(byId.get('0')).toMatchObject({ latitude: 25.077, longitude: 55.31 });
    expect(byId.get('far')).toMatchObject({ latitude: null, longitude: null });
    expect(byId.get('car')).toMatchObject({ latitude: null, longitude: null });
    // The input is not changed.
    expect(rows[0]!.latitude).toBe(25.077123);
  });

  it('bulk rows and single-asset bodies: lat/long parameters are rounded', () => {
    const bulk = redactFixtureCoordinates({
      data: [
        { asset_id: '1', success: true, data: { parameters: { lat: 25.07749, long: 55.31021 } } },
      ],
    });
    expect(bulk.data[0]!.data.parameters).toEqual({ lat: 25.077, long: 55.31 });
    const one = redactFixtureCoordinates({
      data: { time: 't', parameters: { lat: 25.07749, long: 55.31021, rpm: 1500.1234 } },
    });
    expect(one.data.parameters).toEqual({ lat: 25.077, long: 55.31, rpm: 1500.1234 });
  });

  it('the committed fixtures carry no coordinate finer than 3 decimals and no outlier', () => {
    const list = fixture<{ data: RawAsset[] }>('assets-list-page1.json').body.data;
    const decimals = (v: number): number => (String(v).split('.')[1] ?? '').length;
    for (const a of list) {
      if (typeof a.latitude === 'number') expect(decimals(a.latitude)).toBeLessThanOrEqual(3);
      if (typeof a.longitude === 'number') expect(decimals(a.longitude)).toBeLessThanOrEqual(3);
    }
    const located = list.filter((a) => a.latitude != null);
    expect(located).toHaveLength(20);
    expect(list.find((a) => a.id === '33902')).toMatchObject({ latitude: null, longitude: null });
    expect(list.find((a) => a.id === '33852')).toMatchObject({ latitude: null, longitude: null });
    for (const name of [
      'bulk-fleet-page1-run1.json',
      'bulk-latest-id-mode.json',
      'asset-latest-42485.json',
    ]) {
      const text = JSON.stringify(fixture(name).body);
      for (const m of text.matchAll(/"(?:lat|long)":(-?\d+\.\d+)/g)) {
        expect((m[1]!.split('.')[1] ?? '').length).toBeLessThanOrEqual(3);
      }
    }
  });
});

describe('M2: lone surrogates, L5: own properties, M6: row bytes, L1: secrets', () => {
  const LONE = String.fromCharCode(0xd800);
  it('a lone surrogate in text or a value becomes U+FFFD; in an id or a key the row/key is rejected', () => {
    expect(sanitizeText(`ab${LONE}cd`)).toBe('ab\uFFFDcd');
    expect(sanitizeText('ok \u{1F600}')).toBe('ok \u{1F600}'); // a real pair is kept
    expect(sanitizeJson({ a: `x${LONE}` })).toEqual({ a: 'x\uFFFD' });
    const out = mapBulkRows([
      row({ ok: 1, [`k${LONE}`]: 2, t: `v${LONE}` }),
      { asset_id: `id${LONE}`, success: true },
    ]);
    expect(out.rejectedRows).toBe(1);
    expect(out.readings[0]!.seenKeys).toEqual(['ok', 't']);
    expect(out.readings[0]!.values['t']).toBe('v\uFFFD');
  });

  it('a key named __proto__ is an own property and does not change the prototype', () => {
    const params = JSON.parse('{"__proto__": {"x": 1}, "a": 1}') as Record<string, unknown>;
    const r = mapBulkRows([row(params)]).readings[0]!;
    expect(Object.getPrototypeOf(r.values)).toBe(Object.prototype);
    expect(Object.hasOwn(r.values, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });

  it('M6: a row of parameters over 32 KB (UTF-8 bytes) is invalid', () => {
    expect(mapBulkRows([row({ text: 'x'.repeat(20_000) })]).invalid).toEqual([]);
    const half = '\u00e9'.repeat(9_000); // 18 KB each as UTF-8
    expect(mapBulkRows([row({ a: half, b: half })]).invalid).toEqual(['1']);
  });

  it('the sanitiser redacts api_key, access_token, DATOMS_TOKEN, client_secret, apikey, quoted values and Authorization schemes', () => {
    const msgs = [
      'api_key=abc123def',
      'access_token=tok999',
      'DATOMS_TOKEN=tok888',
      'client_secret: sec777',
      'apikey=k666',
      'password="two words here"',
      "secret='quoted value'",
      'Authorization: Basic dXNlcjpwdw==',
      'Authorization: Token tkn555',
    ];
    for (const m of msgs) {
      const out = safeErrorText(new Error(`failed ${m} done`));
      expect(out).not.toMatch(
        /abc123|tok999|tok888|sec777|k666|two words|quoted value|dXNlcjpwdw|tkn555/,
      );
    }
  });
});

describe('N1: the category id is validated, never cleaned', () => {
  it('accepts an integer or a short safe string; anything else is absent (so the position stays withheld)', () => {
    expect(mapCategoryId(67)).toBe('67');
    expect(mapCategoryId('67')).toBe('67');
    expect(mapCategoryId('cat_1-b')).toBe('cat_1-b');
    for (const bad of [
      '',
      'x'.repeat(65),
      `6${String.fromCharCode(0)}7`,
      `6${String.fromCharCode(0xd800)}`,
      'a b',
      '6\u202e7',
      -1,
      1.5,
      NaN,
      null,
      undefined,
      {},
      [],
    ]) {
      expect(mapCategoryId(bad)).toBeUndefined();
    }
  });

  it('mapAsset gives sourceTypeId only for a valid id; the row itself is kept', () => {
    expect(mapAsset({ id: '1', category_id: 67 }).sourceTypeId).toBe('67');
    const a = mapAsset({ id: '1', category_id: `7${String.fromCharCode(0)}`, name: 'ok' });
    expect(a.sourceTypeId).toBeUndefined();
    expect(a.name).toBe('ok');
    expect(isLocationWithheld(new Set(['7']), new Set(['67']), a.sourceTypeId)).toBe(true); // unknown: fail closed
  });
});

describe('location parameter keys are matched case-insensitively, with common variants', () => {
  it('matches lat, long, lng, lon, latitude, longitude and the gps_ forms in any case', () => {
    for (const k of [
      'lat',
      'LAT',
      'Long',
      'lng',
      'Lon',
      'latitude',
      'LONGITUDE',
      'gps_lat',
      'GPS_Long',
      'gps_lon',
      'gps_lng',
    ]) {
      expect(isLocationParameterKey(k)).toBe(true);
    }
    // lat2 is a position key since the Q71 security review (M1: keys are split on `_` and numbers).
    expect(isLocationParameterKey('lat2')).toBe(true);
    for (const k of ['rpm', 'platform', 'longevity', 'latency', 'calculated_energy', 'mc_st']) {
      expect(isLocationParameterKey(k)).toBe(false);
    }
  });

  it('is the shared matcher: padding, invisible characters, full-width forms and the object names', () => {
    for (const k of [
      ' lat ',
      `la${String.fromCharCode(0x200b)}t`,
      `lat${String.fromCharCode(0xad)}`,
      'ＬＡＴ', // full-width LAT
      'gps_speed',
      'location',
      'Position',
      'coordinates',
      'geometry',
    ]) {
      expect(isLocationParameterKey(k), JSON.stringify(k)).toBe(true);
    }
  });

  it('redactReading drops every variant from values and seenKeys', () => {
    const r = redactReading(new Set(['18']), new Set(['67']), '67', {
      values: { LAT: 1, Lng: 2, gps_long: 3, rpm: 4, location: { lat: 1 }, ' Long ': 5 },
      seenKeys: ['LAT', 'Lng', 'gps_long', 'rpm', 'Latitude', 'location', ' Long '],
    });
    expect(r.values).toEqual({ rpm: 4 });
    expect(r.seenKeys).toEqual(['rpm']);
  });
});

describe('N5: redaction by asset id for bulk rows', () => {
  it('withheldAssetIdsOf reads the withheld ids of an asset list', () => {
    expect(
      withheldAssetIdsOf({
        data: [
          { id: '9', category_id: 67 },
          { id: '1', category_id: 18 },
        ],
      }),
    ).toEqual(['9']);
  });

  it('bulk rows of withheld assets lose their position parameters, others are only rounded', () => {
    const body = {
      data: [
        {
          asset_id: '9',
          success: true,
          data: { parameters: { lat: 25.12345, LONG: 55.12345, rpm: 1 } },
        },
        { asset_id: '1', success: true, data: { parameters: { lat: 25.12345, long: 55.12345 } } },
      ],
    };
    const out = redactFixtureCoordinates(body, undefined, new Set(['9']));
    expect(out.data[0]!.data.parameters).toEqual({ lat: null, LONG: null, rpm: 1 });
    expect(out.data[1]!.data.parameters).toEqual({ lat: 25.123, long: 55.123 });
  });
});
