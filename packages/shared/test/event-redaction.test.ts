import { describe, expect, it } from 'vitest';
import {
  containsCoordinates,
  COORDINATE_SCAN_MAX_CHARS,
  eventLocationDecision,
  isEventCategoryWithheld,
  isEventLocationShown,
  redactEventPositions,
  type EventRuleParam,
} from '../src/event-redaction.js';

/**
 * ADR 0015 section 7 (Q55, Q71; message rule interim until Q87): one truth table for the worker (before storing) and
 * the API (when reading). Categories follow the seeds of migrations 0004 and 0013: 18 DG Set is reviewed, 67 Car is
 * withheld (and, in one case below, also reviewed), 999 nobody has reviewed.
 */
const REVIEWED = ['18', '67'] as const;
const WITHHELD = ['67', '132', '98'] as const;

const param = (p: string, value: EventRuleParam['value'] = 1): EventRuleParam => ({
  param: p,
  value,
  operator: 'gt',
  threshold: 0,
  unit: null,
});

interface TestEvent {
  externalId: string;
  ruleName: string | null;
  message: string | null;
  ruleParams: EventRuleParam[];
}

const event = (
  ruleParams: EventRuleParam[],
  message: string | null = 'Crossed 25.2, 55.3',
): TestEvent => ({
  externalId: 'e1',
  ruleName: 'Geofence',
  message,
  ruleParams,
});

describe('isEventLocationShown (fail closed)', () => {
  it.each([
    ['reviewed category', 'a1', '18', true],
    ['withheld category (even when also reviewed)', 'a1', '67', false],
    ['withheld, not reviewed', 'a1', '132', false],
    ['unreviewed category', 'a1', '999', false],
    ['null category', 'a1', null, false],
    ['unknown (undefined) category', 'a1', undefined, false],
    ['site event (no asset)', null, null, false],
    ['site event even with a reviewed category id passed by mistake', null, '18', false],
    ['unresolved event (no asset)', undefined, '18', false],
    ['empty asset id', '', '18', false],
  ] as const)('%s', (_name, assetId, categoryId, shown) => {
    expect(
      isEventLocationShown({ assetId, categoryId, reviewed: REVIEWED, withheld: WITHHELD }),
    ).toBe(shown);
  });

  it('hides everything when a privacy list is missing or invalid (null)', () => {
    expect(
      isEventLocationShown({ assetId: 'a1', categoryId: '18', reviewed: null, withheld: WITHHELD }),
    ).toBe(false);
    expect(
      isEventLocationShown({ assetId: 'a1', categoryId: '18', reviewed: REVIEWED, withheld: null }),
    ).toBe(false);
    expect(
      isEventLocationShown({
        assetId: 'a1',
        categoryId: '18',
        reviewed: new Set(['18']),
        withheld: new Set(),
      }),
    ).toBe(true);
  });
});

describe('redactEventPositions (ADR 0015 section 7)', () => {
  const temp = param('temp', 4.8);
  const lat = param('lat', 25.2);
  const lng = param('lng', 55.3);
  const gps = param('gps_location', '25.2,55.3');
  /** An element of a withheld category: its text `operator` (and `unit`) are free text too (D21-04a review M1). */
  const textless = (p: EventRuleParam): EventRuleParam => ({ ...p, operator: null, unit: null });

  it('keeps everything when the location may be shown', () => {
    const e = event([temp, lat, lng]);
    const r = redactEventPositions(e, true);
    expect(r.event).toEqual(e);
    expect(r.positionParamsRemoved).toBe(0);
    expect(r.messageWithheld).toBe(false);
    expect(r.event).not.toBe(e); // a copy
  });

  it('with no position element: keeps every element and the message', () => {
    const e = event([temp, param('fuel', 12)], 'Temperature high');
    const r = redactEventPositions(e, false);
    expect(r.event).toEqual(e);
    expect(r).toMatchObject({ positionParamsRemoved: 0, messageWithheld: false });
  });

  it('with an empty rule_params ([] for faults, DG on/off, offline/online): unchanged', () => {
    const e = event([], 'DG turned on');
    const r = redactEventPositions(e, false);
    expect(r.event).toEqual(e);
    expect(r).toMatchObject({ positionParamsRemoved: 0, messageWithheld: false });
  });

  it('with one position element: removes it and withholds the message and the rule name (re-check M-b)', () => {
    const r = redactEventPositions(event([temp, lat]), false);
    expect(r.event.ruleParams).toEqual([temp]);
    expect(r.event.message).toBeNull();
    expect(r.event.ruleName).toBeNull();
    expect(r.event.externalId).toBe('e1');
    expect(r).toMatchObject({
      positionParamsRemoved: 1,
      messageWithheld: true,
      ruleNameWithheld: true,
    });
  });

  it('with several position elements: removes all of them, keeps the others in order', () => {
    const fuel = param('fuel', 3);
    const r = redactEventPositions(event([lat, temp, gps, fuel, lng]), false);
    expect(r.event.ruleParams).toEqual([temp, fuel]);
    expect(r.event.message).toBeNull();
    expect(r).toMatchObject({ positionParamsRemoved: 3, messageWithheld: true });
  });

  it('uses isLocationKey for every spelling (case, separators, tokens) and treats non-ASCII keys as positions', () => {
    const keys = [
      'LAT',
      'Longitude',
      'vehicleLat',
      'geo.lat',
      'position',
      'gnss_fix',
      'lаt' /* Cyrillic a */,
    ];
    const r = redactEventPositions(event(keys.map((k) => param(k))), false);
    expect(r.event.ruleParams).toEqual([]);
    expect(r.positionParamsRemoved).toBe(keys.length);
  });

  it('does not take a word that only contains "lat" for a position (latency, platform)', () => {
    const e = event([param('latency'), param('platform'), param('calculated_energy')]);
    expect(redactEventPositions(e, false).event.ruleParams).toHaveLength(3);
  });

  it('message already null or empty: messageWithheld is false, the message ends up null', () => {
    const fromNull = redactEventPositions(event([lat], null), false);
    expect(fromNull.event.message).toBeNull();
    expect(fromNull).toMatchObject({ positionParamsRemoved: 1, messageWithheld: false });
    const fromEmpty = redactEventPositions(event([lat], ''), false);
    expect(fromEmpty.event.message).toBeNull();
    expect(fromEmpty).toMatchObject({ positionParamsRemoved: 1, messageWithheld: false });
  });

  it('fails closed for anything but locationShown === true', () => {
    for (const shown of [false, undefined, null, 1, 'true'] as unknown as boolean[]) {
      expect(redactEventPositions(event([lat]), shown).positionParamsRemoved, String(shown)).toBe(
        1,
      );
    }
  });

  it('treats an element whose param is not a string as a position (fail closed)', () => {
    const bad = {
      param: 42,
      value: 25.2,
      operator: null,
      threshold: null,
      unit: null,
    } as unknown as EventRuleParam;
    const r = redactEventPositions(event([temp, bad]), false);
    expect(r.event.ruleParams).toEqual([temp]);
    expect(r.event.message).toBeNull();
  });

  it('removes an element whose KEY looks like a position, like a position key (D21-03f re-check nit)', () => {
    const odd = param('25.2048,55.2708', 3);
    const r = redactEventPositions(event([temp, odd], 'Speed high'), false);
    expect(r.event.ruleParams).toEqual([temp]);
    expect(r.positionParamsRemoved).toBe(1);
    expect(r.event.message).toBeNull(); // an element was removed: the text goes with it (re-check M-b)
    // Shown: kept as reported.
    expect(redactEventPositions(event([temp, odd]), true).event.ruleParams).toEqual([temp, odd]);
  });

  it('nulls a string value or threshold that looks like a position, under any key (security review M1)', () => {
    const zone = param('zone_name', 'lat 25.2');
    const speed = param('speed', 25.2);
    const limit = { ...param('zone_limit', 'north gate'), threshold: '25.2048, 55.2708' };
    const r = redactEventPositions(
      { ...event([zone, speed, limit], 'Speed high'), ruleName: 'Overspeed' },
      false,
    );
    expect(r.event.ruleParams).toEqual([
      { ...zone, value: null },
      speed, // numbers and booleans are not inspected
      { ...limit, threshold: null },
    ]);
    expect(r).toMatchObject({ positionParamsRemoved: 0, positionValuesRemoved: 2 });
    expect(r.event.message).toBe('Speed high'); // nothing removed, and the message has no position
    expect(r.event.ruleName).toBe('Overspeed');
    expect(redactEventPositions(event([zone]), true).event.ruleParams).toEqual([zone]);
  });

  it('withholds a message or a rule name that looks like a position, even with no position element', () => {
    const e = { ...event([temp], 'Left geofence at 25.20481, 55.27082'), ruleName: 'Lat 25 zone' };
    const r = redactEventPositions(e, false);
    expect(r.event.message).toBeNull();
    expect(r.event.ruleName).toBeNull();
    expect(r).toMatchObject({
      positionParamsRemoved: 0,
      messageWithheld: true,
      ruleNameWithheld: true,
    });
    const shown = redactEventPositions(e, true);
    expect(shown.event.message).toBe(e.message);
    expect(shown.event.ruleName).toBe(e.ruleName);
  });

  it('withholds all free text of a withheld category: message, rule name, text values, operators, units (M-b; Q87)', () => {
    const zone = param('zone_name', 'North gate');
    const flag = param('door_open', true);
    const limit = { ...param('speed', 82), threshold: '80 km/h', unit: 'km/h' };
    const e = event([temp, zone, flag, limit], 'Vehicle stopped');
    const r = redactEventPositions(e, false, { categoryWithheld: true });
    expect(r.event.message).toBeNull();
    expect(r.event.ruleName).toBeNull(); // the stored title (the rule name) is then ''
    expect(r.event.ruleParams).toEqual([
      textless(temp), // numbers and booleans are kept
      { ...textless(zone), value: null },
      textless(flag),
      { ...textless(limit), threshold: null },
    ]);
    expect(r).toMatchObject({
      positionParamsRemoved: 0,
      positionValuesRemoved: 7, // 2 text values, 4 operators, 1 unit
      messageWithheld: true,
      ruleNameWithheld: true,
    });
  });

  it('a withheld category fails closed even when locationShown is true (re-check L-c)', () => {
    const e = event([temp, lat, param('zone_name', 'North gate')], 'Vehicle stopped');
    const r = redactEventPositions(e, true, { categoryWithheld: true });
    expect(r.event.message).toBeNull();
    expect(r.event.ruleName).toBeNull();
    expect(r.event.ruleParams).toEqual([
      textless(temp),
      { ...textless(param('zone_name', 'North gate')), value: null },
    ]);
    expect(r).toMatchObject({ positionParamsRemoved: 1, messageWithheld: true });
    // Only `categoryWithheld: true` changes it; false or absent keeps the shown event as it is.
    expect(redactEventPositions(e, true, { categoryWithheld: false }).event).toEqual(e);
  });

  it('does not change its input', () => {
    const e = event([temp, lat]);
    const before = structuredClone(e);
    redactEventPositions(e, false);
    expect(e).toEqual(before);
  });

  describe('truth table: category, entity and elements together (worker and API use the same call)', () => {
    const POS = 'Crossed 25.2, 55.3'; // a message with a position in it (a coordinate pair, M-a)
    const PLAIN = 'DG stopped'; // a message without one
    const cases = [
      // name, assetId, categoryId, elements, params kept, message, message out, rule name out
      [
        'reviewed, one position element',
        'a1',
        '18',
        [temp, lat],
        [temp, lat],
        POS,
        POS,
        'Geofence',
      ],
      ['reviewed, no position element', 'a1', '18', [temp], [temp], POS, POS, 'Geofence'],
      [
        'withheld, one position element',
        'a1',
        '67',
        [temp, lat],
        [textless(temp)],
        POS,
        null,
        null,
      ],
      [
        'withheld, no position element (M-b)',
        'a1',
        '67',
        [temp],
        [textless(temp)],
        PLAIN,
        null,
        null,
      ],
      [
        'withheld, not reviewed, no position element',
        'a1',
        '132',
        [temp],
        [textless(temp)],
        PLAIN,
        null,
        null,
      ],
      [
        'withheld, an operator and a unit as text (D21-04a review M1)',
        'a1',
        '67',
        [{ ...param('speed', 82), operator: 'gte', unit: 'km/h' }],
        [{ ...param('speed', 82), operator: null, unit: null }],
        PLAIN,
        null,
        null,
      ],
      [
        'unreviewed, a coordinate in the unit (D21-04a review M1)',
        'a1',
        '999',
        [{ ...temp, unit: '25.2048, 55.2708' }],
        [{ ...temp, unit: null }],
        PLAIN,
        PLAIN,
        'Geofence',
      ],
      [
        'unreviewed, a coordinate in the operator, a plain unit',
        'a1',
        '999',
        [{ ...temp, operator: 'N25 E55', unit: 'degC' }],
        [{ ...temp, operator: null, unit: 'degC' }],
        PLAIN,
        PLAIN,
        'Geofence',
      ],
      [
        'reviewed, a coordinate in the unit stays (the location may be shown)',
        'a1',
        '18',
        [{ ...temp, unit: '25.2048, 55.2708' }],
        [{ ...temp, unit: '25.2048, 55.2708' }],
        PLAIN,
        PLAIN,
        'Geofence',
      ],
      [
        'unreviewed, no position element, position in the message',
        'a1',
        '999',
        [temp],
        [temp],
        POS,
        null,
        'Geofence',
      ],
      [
        'unreviewed, no position element, plain message',
        'a1',
        '999',
        [temp],
        [temp],
        PLAIN,
        PLAIN,
        'Geofence',
      ],
      [
        'unreviewed, several position elements',
        'a1',
        '999',
        [lat, lng, temp],
        [temp],
        PLAIN,
        null,
        null,
      ],
      ['unknown category, one position element', 'a1', undefined, [lat], [], PLAIN, null, null],
      [
        'null category, zero elements (counts as withheld, L-a)',
        'a1',
        null,
        [],
        [],
        PLAIN,
        null,
        null,
      ],
      ['site event, one position element', null, null, [lat, temp], [temp], PLAIN, null, null],
      [
        'site event, no position element, plain message',
        null,
        null,
        [temp],
        [temp],
        PLAIN,
        PLAIN,
        'Geofence',
      ],
      [
        'site event, no position element, position in the message',
        null,
        null,
        [temp],
        [temp],
        POS,
        null,
        'Geofence',
      ],
      ['unresolved event, one position element', undefined, '18', [gps], [], PLAIN, null, null],
      [
        'unresolved event, plain message',
        undefined,
        '18',
        [temp],
        [temp],
        PLAIN,
        PLAIN,
        'Geofence',
      ],
    ] as const;
    it.each(cases)(
      '%s',
      (_name, assetId, categoryId, elements, kept, message, messageOut, ruleOut) => {
        const { locationShown, categoryWithheld } = eventLocationDecision({
          assetId,
          categoryId,
          reviewed: REVIEWED,
          withheld: WITHHELD,
        });
        const r = redactEventPositions(event([...elements], message), locationShown, {
          categoryWithheld,
        });
        expect(r.event.ruleParams).toEqual(kept);
        expect(r.event.message).toBe(messageOut);
        expect(r.event.ruleName).toBe(ruleOut);
        expect(r.positionParamsRemoved).toBe(elements.length - kept.length);
      },
    );
  });
});

describe('isEventCategoryWithheld (security review M1)', () => {
  it.each([
    ['withheld category', 'a1', '67', WITHHELD, true],
    ['reviewed category', 'a1', '18', WITHHELD, false],
    ['unreviewed category', 'a1', '999', WITHHELD, false],
    ['null category (fail closed, L-a)', 'a1', null, WITHHELD, true],
    ['undefined category (fail closed, L-a)', 'a1', undefined, WITHHELD, true],
    ['missing or invalid withheld list (fail closed)', 'a1', '18', null, true],
    ['site event', null, null, WITHHELD, false],
    ['unresolved event', undefined, '67', WITHHELD, false],
  ] as const)('%s', (_name, assetId, categoryId, withheld, expected) => {
    expect(isEventCategoryWithheld({ assetId, categoryId, reviewed: REVIEWED, withheld })).toBe(
      expected,
    );
  });

  it('agrees with isEventLocationShown: a withheld category is never shown', () => {
    const ctx = { assetId: 'a1', categoryId: '67', reviewed: REVIEWED, withheld: WITHHELD };
    expect(eventLocationDecision(ctx)).toEqual({ locationShown: false, categoryWithheld: true });
    expect(isEventLocationShown(ctx)).toBe(false);
  });
});

describe('containsCoordinates (security review M1)', () => {
  it.each([
    '25.2048, 55.2708',
    'at 25.204;55.270 now',
    '-1.234 / 2.345',
    '25.2048 55.2708',
    '25°',
    '25° 12\' 17" N',
    '55 ° E',
    '25º N',
    '25˚',
    'lat 25.2',
    'Latitude: 25',
    'LNG=55.3',
    'GPS 25.2',
    'position -3',
    'address 12 Sheikh Zayed Road',
    'geofence #3 left',
    'Altitude: 120 m',
    'vehicle at long: +55',
    'x'.repeat(COORDINATE_SCAN_MAX_CHARS + 1),
    // Re-check M-a: pairs of any precision, the first number a latitude.
    'Crossed 25.2, 55.3',
    'at 25 55',
    '25.2\t55.3',
    '25.2\n55.3',
    '25.2\u00A055.3',
    '25.2 | 55.3',
    '25.2048 - 55.2708',
    'q=25.2048%2C55.2708',
    'q=25.2048%2c55.2708',
    '25.2048,+55.2708',
    '-25.2, -55.3',
    '25,2048 55,2708',
    '55.2708, 25.2048',
    // Hemisphere forms.
    'N25.2048 E55.2708',
    'N 25.2, E 55.3',
    'S 33.9 / E 18.4',
    '25.2048N 55.2708E',
    '25.2 N, 55.3 E',
    '251217N0551615E',
    // A position word, also inside camelCase or after `_` and a short word.
    'vehicleLat: 25.2048',
    'GPSLat 25',
    'lat_deg 25',
    'latitude_deg: 25.2',
    'Lat Deg 25',
    // Security review L3 and L4: the long words inside a run-together word (Q75), and the new words.
    'vehiclelatitude: 25.2',
    'vehicleLATitude 25',
    'gpslongitude=55.3',
    'vehicle_latitude_deg: 25.2',
    'latitud 25.2',
    'longitud: -55',
    'lattitude 25',
    'longtitude=55',
    'maxaltitude 120',
    'siteGeofenceId 3',
    'geometry: 25',
    'utmeasting 327000',
    // Other systems.
    '7HQQ67M6+XX',
    'near 67M6+XX Dubai',
    '///filled.count.soap',
    '40RCN1234567890',
    '40R CN 12345 67890',
    '40R 327000 2789000',
    '40R 327000mE 2789000mN',
    // DMS without a degree sign.
    '25 12 17N',
    '25 12 17.5 E',
    '25d12m',
    '25d 12m 17s',
  ])('finds a position in %j', (text) => {
    expect(containsCoordinates(text)).toBe(true);
  });

  it.each([
    '',
    'DG turned on',
    'Temperature 4.8 > 4',
    'Coolant 95 °C',
    'Oil 120°F',
    'Voltage 230.45, 231.20',
    'latency 25 ms',
    'platform 3',
    'Geofence',
    'fenced area 2', // `fenced` is not the word `fence`
    'lat\n25', // a line break between the word and the number
    'lat is out of range',
    'vehiclelatitude out of range', // a long word with no number
    'latitude\n25', // a line break between the word and the number
    // Re-check M-a: things that look a little like coordinates but are not, and stay shown.
    'Voltage 230.45, 231.20', // 230 is no latitude
    'Run hours 1234',
    'Fuel 45 %',
    'DG on at 2026-12-04 10:30', // a date is not a pair
    'Service due 12/04/2026',
    'Version 1.2, build 3',
    'S1 alarm',
    'Load 120, 240',
  ])('finds no position in %j', (text) => {
    expect(containsCoordinates(text)).toBe(false);
  });

  it('rejects a long run of separators in linear time (re-check L-b)', () => {
    const text = '1.111' + ' '.repeat(16_000) + 'x';
    containsCoordinates('warm-up 1');
    const t0 = performance.now();
    expect(containsCoordinates(text)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('stays fast on long hostile input', () => {
    const hostile = (`123.${'1'.repeat(4000)} ` + ' lat'.repeat(200)).repeat(3);
    const t0 = performance.now();
    containsCoordinates(hostile.slice(0, COORDINATE_SCAN_MAX_CHARS));
    containsCoordinates('9'.repeat(COORDINATE_SCAN_MAX_CHARS));
    containsCoordinates('1.111 '.repeat(2700));
    containsCoordinates('1 '.repeat(8000));
    containsCoordinates('N1'.repeat(8000));
    containsCoordinates('///a'.repeat(4000));
    containsCoordinates('aB'.repeat(8000));
    containsCoordinates('latitude'.repeat(2000));
    containsCoordinates('easting '.repeat(2000));
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
