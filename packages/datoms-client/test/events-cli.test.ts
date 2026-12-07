import { describe, expect, it } from 'vitest';
import {
  FIXTURE_REVIEWED_CATEGORY_IDS,
  assetCategoryIdsOf,
  redactFixtureEvents,
  type RawEventsList,
} from '../src/index.js';
import {
  MAX_EVENTS_PAGES,
  assetEventsPath,
  eventPath,
  eventsWindowOfHours,
  parseEventsHours,
  siteEventsPath,
} from '../scripts/guards.js';
import { serializeFixture } from '../scripts/record.js';
import { fixture } from './helpers.js';

/** D21-03b: the events CLI guards and the redaction of recorded events (ADR 0015 section 7, Q87). */

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

describe('events CLI guards', () => {
  it('--hours N takes a whole number from 1 to 24', () => {
    expect(parseEventsHours(['events', '--hours', '1'])).toBe(1);
    expect(parseEventsHours(['--hours', '24'])).toBe(24);
    for (const bad of [
      [],
      ['--hours'],
      ['--hours', '0'],
      ['--hours', '25'],
      ['--hours', '1.5'],
      ['--hours', '-1'],
      ['--hours', '2h'],
    ]) {
      expect(() => parseEventsHours(bad)).toThrow(/--hours/);
    }
    expect(MAX_EVENTS_PAGES).toBe(2);
  });

  it('the window ends now and is N hours long', () => {
    expect(eventsWindowOfHours(3, NOW)).toEqual({
      from: new Date('2026-12-04T09:00:00.000Z'),
      to: new Date('2026-12-04T12:00:00.000Z'),
    });
  });

  it('builds the CLI-only paths with checked, encoded ids and an explicit UTC window', () => {
    const w = eventsWindowOfHours(1, NOW);
    const a = assetEventsPath('13727', w, NOW);
    expect(a.split('?')[0]).toBe(['', 'assets', '13727', 'events'].join('/'));
    const q = new URLSearchParams(a.split('?')[1]);
    expect([...q.keys()]).toEqual(['from', 'to', 'limit']);
    expect(q.get('from')).toBe('2026-12-04T11:00:00.000Z');
    expect(siteEventsPath('4127', w, NOW).split('?')[0]).toBe(
      ['', 'sites', '4127', 'events'].join('/'),
    );
    expect(eventPath('8412093')).toBe(['', 'events', '8412093'].join('/'));
    expect(() => assetEventsPath('../x', w, NOW)).toThrow(/Invalid asset id/);
    expect(() => siteEventsPath('41a', w, NOW)).toThrow(/Invalid site id/);
    expect(() => eventPath('84 12')).toThrow(/Invalid event id/);
    expect(() => eventPath('a'.repeat(65))).toThrow(/Invalid event id/);
  });
});

describe('recorded events are redacted before they are saved (record events; security review M3)', () => {
  const body = (data: unknown[]): RawEventsList => ({ data }) as unknown as RawEventsList;
  const ev = (entity_type: string, entity_id: string, extra: object = {}) => ({
    id: `e-${entity_id}`,
    category: 'violation',
    trigger_type: 'violation',
    entity_type,
    entity_id,
    generated_at: '2026-12-04T11:00:00.000Z',
    recorded_at: '2026-12-04T11:00:01.000Z',
    rule_template_name: 'Geofence Exit',
    message: 'Left the yard at 25.20481, 55.27083',
    rule_params: [
      { param: 'lat', value: 25.204812, operator: 'gt', threshold: 25.2, unit: null },
      { param: 'speed', value: 82, operator: 'gt', threshold: 80, unit: 'km/h' },
      { param: 'zone', value: 'N25.2 E55.3', operator: 'eq', threshold: 'yard', unit: null },
    ],
    ...extra,
  });
  // Car (withheld), DG Set (reviewed), a category nobody reviewed.
  const assetCategoryIds = new Map<string, string | null>([
    ['46493', '67'],
    ['43512', '18'],
    ['50000', '999'],
    ['50001', null],
  ]);
  const opts = { assetCategoryIds };
  const redact = (e: object) => redactFixtureEvents(body([e]), opts).data[0]!;

  it('a withheld asset (Car): position elements removed, every text value, operator and unit removed, no text', () => {
    const out = redact(ev('asset', '46493'));
    expect(out.rule_params).toEqual([
      { param: 'speed', value: 82, operator: null, threshold: 80, unit: null },
      { param: 'zone', value: null, operator: null, threshold: null, unit: null },
    ]);
    expect(out.message).toBe('');
    expect(out.rule_template_name).toBeNull();
    expect(out.id).toBe('e-46493'); // everything else as recorded
  });

  it('an unknown asset, an asset of unknown category or an unknown entity type is treated as withheld', () => {
    for (const e of [ev('asset', '99999'), ev('asset', '50001'), ev('gateway', 'GW-7')]) {
      const out = redact(e);
      expect(out.rule_params).toEqual([
        { param: 'speed', value: 82, operator: null, threshold: 80, unit: null },
        { param: 'zone', value: null, operator: null, threshold: null, unit: null },
      ]);
      expect(out.message).toBe('');
      expect(out.rule_template_name).toBeNull();
    }
  });

  it('an unreviewed category and a site fail closed like a withheld one: no position, no free text (re-check L-b)', () => {
    for (const e of [ev('asset', '50000'), ev('site', '1270')]) {
      const out = redact(e);
      expect(out.rule_params).toEqual([
        { param: 'speed', value: 82, operator: null, threshold: 80, unit: null },
        { param: 'zone', value: null, operator: null, threshold: null, unit: null },
      ]);
      expect(out.message).toBe('');
      expect(out.rule_template_name).toBeNull();
    }
    // Fixtures only: even with no position element, their text is not committed.
    const plain = redact(ev('site', '1270', { message: 'Supply changed', rule_params: [] }));
    expect(plain).toMatchObject({ message: '', rule_template_name: null });
  });

  it('a reviewed category (DG Set): positions rounded; with a position element the message and rule name go', () => {
    const out = redact(ev('asset', '43512'));
    expect(out.rule_params).toEqual([
      { param: 'lat', value: 25.205, operator: 'gt', threshold: 25.2, unit: null },
      { param: 'speed', value: 82, operator: 'gt', threshold: 80, unit: 'km/h' },
      { param: 'zone', value: null, operator: 'eq', threshold: 'yard', unit: null },
    ]);
    expect(out.message).toBe('');
    expect(out.rule_template_name).toBeNull();
    const plain = redact(ev('asset', '43512', { message: 'DG-3062 turned ON', rule_params: [] }));
    expect(plain).toMatchObject({
      message: 'DG-3062 turned ON',
      rule_template_name: 'Geofence Exit',
    });
    // Position-like text in operator or unit is removed too.
    const odd = redact(
      ev('asset', '43512', {
        message: 'ok',
        rule_params: [
          { param: 'kw', value: 1, operator: '25.2, 55.3', threshold: 2, unit: 'N25 E55' },
        ],
      }),
    );
    expect(odd.rule_params).toEqual([
      { param: 'kw', value: 1, operator: null, threshold: 2, unit: null },
    ]);
  });

  it('only the ten documented keys and the five element keys are saved; anything nested becomes null', () => {
    const out = redact(
      ev('asset', '43512', {
        secret_extra: 'x',
        category: { nested: 1 },
        message: 'plain',
        rule_params: [
          {
            param: 'kw',
            value: { nested: 1 },
            operator: 'gt',
            threshold: [1],
            unit: 'kW',
            extra: 'x',
          },
          'not an element',
        ],
      }),
    );
    expect(Object.keys(out).sort()).toEqual(
      [
        'category',
        'entity_id',
        'entity_type',
        'generated_at',
        'id',
        'message',
        'recorded_at',
        'rule_params',
        'rule_template_name',
        'trigger_type',
      ].sort(),
    );
    expect(out.category).toBeNull();
    expect(out.rule_params).toEqual([
      { param: 'kw', value: null, operator: 'gt', threshold: null, unit: 'kW' },
    ]);
  });

  it('a reviewed position more than 0.5 degrees from the median of the file is set to null', () => {
    const lats = [25.1, 25.11, 25.12, 25.13, 27.5];
    const out = redactFixtureEvents(
      body(
        lats.map((lat, i) =>
          ev('asset', '43512', {
            id: `p${i}`,
            rule_params: [
              { param: 'lat', value: lat, operator: null, threshold: null, unit: null },
            ],
          }),
        ),
      ),
      opts,
    ).data;
    expect(out.map((e) => e.rule_params[0]!.value)).toEqual([25.1, 25.11, 25.12, 25.13, null]);
  });

  it('the input is never changed; a single-event body (data is an object) is redacted too', () => {
    const input = { data: ev('asset', '46493') };
    const before = JSON.stringify(input);
    const out = redactFixtureEvents(input, opts);
    expect(JSON.stringify(input)).toBe(before);
    expect((out.data as { message: string }).message).toBe('');
  });

  it('serializeFixture applies it to an events recording; meta.endpoint keeps the path only', () => {
    const res = {
      status: 200,
      ok: true,
      body: body([ev('asset', '46493'), ev('asset', '43512')]),
      rateLimit: {},
      durationMs: 1,
    };
    const text = serializeFixture(
      'GET',
      '/events?from=a&to=b&page=1&limit=1000',
      res,
      'TOKEN-XYZ',
      new Set(['46493']),
      assetCategoryIds,
    );
    const file = JSON.parse(text) as { meta: { endpoint: string }; body: RawEventsList };
    expect(file.meta.endpoint).toBe('/events');
    expect(file.body.data[0]!.message).toBe('');
    expect(file.body.data[0]!.rule_params.map((p) => p.param)).toEqual(['speed', 'zone']);
    expect(file.body.data[1]!.rule_params[0]).toMatchObject({ param: 'lat', value: 25.205 });
    expect(text).not.toContain('25.204812');
    expect(text).not.toContain('TOKEN-XYZ');
    // With no recorded asset list (the default), every asset event is redacted fail closed.
    const blind = JSON.parse(serializeFixture('GET', '/events?page=1', res)) as {
      body: RawEventsList;
    };
    expect(
      blind.body.data.every(
        (e) => e.message === '' && e.rule_params.every((p) => p.param !== 'lat'),
      ),
    ).toBe(true);
  });

  it('on the synthetic fixtures: the Car keeps no position and no text, the DG Set keeps its rounded one', () => {
    const list = fixture<{ data: unknown[] }>('assets-list-page1.json').body;
    const out = redactFixtureEvents(fixture<RawEventsList>('events-list-page2.json').body, {
      assetCategoryIds: assetCategoryIdsOf(list),
    });
    const car = out.data.find((e) => e.id === '8412501')!;
    expect(car.rule_params.map((p) => p.param)).toEqual(['speed']);
    expect(car.message).toBe('');
    expect(car.rule_template_name).toBeNull();
    const dg = out.data.find((e) => e.id === '8412523')!;
    expect(dg.rule_params).toEqual([
      { param: 'lat', value: 25.123, operator: 'gt', threshold: 25.12, unit: null },
    ]);
    expect(dg.message).toBe('');
    expect(dg.rule_template_name).toBeNull();
    const unknown = out.data.find((e) => e.id === '8412612')!;
    expect(unknown.message).toBe('');
    expect(FIXTURE_REVIEWED_CATEGORY_IDS).toEqual(new Set(['18', '71', '79', '93', '133', '135']));
  });
});
