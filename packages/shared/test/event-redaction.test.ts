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

  it('keeps everything when the location may be shown', () => {
    const e = event([temp, lat, lng]);
    const r = redactEventPositions(e, true);
    expect(r.event).toEqual(e);
    expect(r.positionParamsRemoved).toBe(0);
    expect(r.messageWithheld).toBe(false);
    expect(r.event).not.toBe(e); // a copy
  });

  it('with no position element: keeps every element and the message', () => {
    const e = event([temp, param('fuel', 12)]);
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

  it('with one position element: removes it and withholds the message, keeps the rule name', () => {
    const r = redactEventPositions(event([temp, lat]), false);
    expect(r.event.ruleParams).toEqual([temp]);
    expect(r.event.message).toBeNull();
    expect(r.event.ruleName).toBe('Geofence');
    expect(r.event.externalId).toBe('e1');
    expect(r).toMatchObject({ positionParamsRemoved: 1, messageWithheld: true });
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

  it('nulls a string value or threshold that looks like a position, under any key (security review M1)', () => {
    const zone = param('zone_name', 'lat 25.2');
    const speed = param('speed', 25.2);
    const limit = { ...param('zone_limit', 'north gate'), threshold: '25.2048, 55.2708' };
    const r = redactEventPositions(event([zone, speed, limit], 'Speed high'), false);
    expect(r.event.ruleParams).toEqual([
      { ...zone, value: null },
      speed, // numbers and booleans are not inspected
      { ...limit, threshold: null },
    ]);
    expect(r).toMatchObject({ positionParamsRemoved: 0, positionValuesRemoved: 2 });
    expect(r.event.message).toBe('Speed high'); // nothing removed, and the message has no position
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

  it('withholds the whole message of a withheld category while the location is not shown (interim until Q87)', () => {
    const r = redactEventPositions(event([temp], 'Vehicle stopped'), false, {
      categoryWithheld: true,
    });
    expect(r.event.message).toBeNull();
    expect(r.event.ruleName).toBe('Geofence');
    expect(r).toMatchObject({ positionParamsRemoved: 0, messageWithheld: true });
    const shown = redactEventPositions(event([temp], 'Vehicle stopped'), true, {
      categoryWithheld: true,
    });
    expect(shown.event.message).toBe('Vehicle stopped');
  });

  it('does not change its input', () => {
    const e = event([temp, lat]);
    const before = structuredClone(e);
    redactEventPositions(e, false);
    expect(e).toEqual(before);
  });

  describe('truth table: category, entity and elements together (worker and API use the same call)', () => {
    const cases = [
      // name, assetId, categoryId, elements, expected params kept, message kept
      ['reviewed, one position element', 'a1', '18', [temp, lat], [temp, lat], true],
      ['withheld, one position element', 'a1', '67', [temp, lat], [temp], false],
      ['withheld, no position element (message withheld, M1)', 'a1', '67', [temp], [temp], false],
      ['withheld, not reviewed, no position element', 'a1', '132', [temp], [temp], false],
      ['reviewed, no position element', 'a1', '18', [temp], [temp], true],
      ['unreviewed, no position element', 'a1', '999', [temp], [temp], true],
      ['unreviewed, several position elements', 'a1', '999', [lat, lng, temp], [temp], false],
      ['unknown category, one position element', 'a1', undefined, [lat], [], false],
      ['null category, zero elements', 'a1', null, [], [], true],
      ['site event, one position element', null, null, [lat, temp], [temp], false],
      ['site event, no position element', null, null, [temp], [temp], true],
      ['unresolved event, one position element', undefined, '18', [gps], [], false],
    ] as const;
    it.each(cases)('%s', (_name, assetId, categoryId, elements, kept, messageKept) => {
      const { locationShown, categoryWithheld } = eventLocationDecision({
        assetId,
        categoryId,
        reviewed: REVIEWED,
        withheld: WITHHELD,
      });
      const r = redactEventPositions(event([...elements]), locationShown, { categoryWithheld });
      expect(r.event.ruleParams).toEqual(kept);
      expect(r.event.message).toBe(messageKept ? 'Crossed 25.2, 55.3' : null);
      expect(r.event.ruleName).toBe('Geofence');
      expect(r.positionParamsRemoved).toBe(elements.length - kept.length);
    });
  });
});

describe('isEventCategoryWithheld (security review M1)', () => {
  it.each([
    ['withheld category', 'a1', '67', WITHHELD, true],
    ['reviewed category', 'a1', '18', WITHHELD, false],
    ['unreviewed category', 'a1', '999', WITHHELD, false],
    ['null category', 'a1', null, WITHHELD, false],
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
  ])('finds a position in %j', (text) => {
    expect(containsCoordinates(text)).toBe(true);
  });

  it.each([
    '',
    'DG turned on',
    'Temperature 4.8 > 4',
    'Crossed 25.2, 55.3', // one decimal each, so no pair; the withheld-category rule covers vehicles
    'Coolant 95 °C',
    'Oil 120°F',
    'Voltage 230.45, 231.20',
    'latency 25 ms',
    'platform 3',
    'Geofence',
    'fenced area 2', // `fenced` is not the word `fence`
    'lat\n25', // a line break between the word and the number
    'lat is out of range',
  ])('finds no position in %j', (text) => {
    expect(containsCoordinates(text)).toBe(false);
  });

  it('stays fast on long hostile input', () => {
    const hostile = (`123.${'1'.repeat(4000)} ` + ' lat'.repeat(200)).repeat(3);
    const t0 = performance.now();
    containsCoordinates(hostile.slice(0, COORDINATE_SCAN_MAX_CHARS));
    containsCoordinates('9'.repeat(COORDINATE_SCAN_MAX_CHARS));
    containsCoordinates('1.111 '.repeat(2700));
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
