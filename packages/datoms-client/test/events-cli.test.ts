import { describe, expect, it } from 'vitest';
import { redactFixtureEvents, type RawEventsList } from '../src/index.js';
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

describe('recorded events are redacted before they are saved (record events)', () => {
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
  const opts = { withheldAssetIds: new Set(['46493']), knownAssetIds: new Set(['46493', '43512']) };

  it('a withheld asset (Car): position elements removed, all free text removed', () => {
    const out = redactFixtureEvents(body([ev('asset', '46493')]), opts).data[0]!;
    expect(out.rule_params).toEqual([
      { param: 'speed', value: 82, operator: 'gt', threshold: 80, unit: 'km/h' },
      { param: 'zone', value: null, operator: 'eq', threshold: null, unit: null },
    ]);
    expect(out.message).toBe('');
    expect(out.rule_template_name).toBeNull();
    expect(out.id).toBe('e-46493'); // everything else as recorded
  });

  it('an unknown asset or an unknown entity type is treated as withheld (fail closed)', () => {
    for (const e of [ev('asset', '99999'), ev('gateway', 'GW-7')]) {
      const out = redactFixtureEvents(body([e]), opts).data[0]!;
      expect(out.rule_params.map((p) => p.param)).toEqual(['speed', 'zone']);
      expect(out.message).toBe('');
      expect(out.rule_template_name).toBeNull();
    }
  });

  it('a known non-withheld asset or a site: positions rounded to 3 decimals, position-like text removed', () => {
    for (const e of [ev('asset', '43512'), ev('site', '1270')]) {
      const out = redactFixtureEvents(body([e]), opts).data[0]!;
      expect(out.rule_params).toEqual([
        { param: 'lat', value: 25.205, operator: 'gt', threshold: 25.2, unit: null },
        { param: 'speed', value: 82, operator: 'gt', threshold: 80, unit: 'km/h' },
        { param: 'zone', value: null, operator: 'eq', threshold: 'yard', unit: null },
      ]);
      expect(out.message).toBe(''); // it held a coordinate pair
      expect(out.rule_template_name).toBe('Geofence Exit');
    }
    const plain = redactFixtureEvents(
      body([ev('asset', '43512', { message: 'DG-3062 turned ON', rule_params: [] })]),
      opts,
    ).data[0]!;
    expect(plain.message).toBe('DG-3062 turned ON');
  });

  it('the input is never changed; a single-event body (data is an object) is redacted too', () => {
    const input = { data: ev('asset', '46493') };
    const before = JSON.stringify(input);
    const out = redactFixtureEvents(input, opts);
    expect(JSON.stringify(input)).toBe(before);
    expect((out.data as { message: string }).message).toBe('');
  });

  it('serializeFixture applies it to an events recording, with the known ids of the recorded lists', () => {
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
      new Set(['46493', '43512']),
    );
    const saved = (JSON.parse(text) as { body: RawEventsList }).body.data;
    expect(saved[0]!.message).toBe('');
    expect(saved[0]!.rule_params.map((p) => p.param)).toEqual(['speed', 'zone']);
    expect(saved[1]!.rule_params[0]).toMatchObject({ param: 'lat', value: 25.205 });
    expect(text).not.toContain('25.204812');
    expect(text).not.toContain('TOKEN-XYZ');
    // With no known asset list at all, every asset event is redacted fail closed.
    const blind = JSON.parse(
      serializeFixture('GET', '/events?page=1', res, '', new Set(), new Set()),
    ) as { body: RawEventsList };
    expect(
      blind.body.data.every(
        (e) => e.message === '' && e.rule_params.every((p) => p.param !== 'lat'),
      ),
    ).toBe(true);
  });

  it('on the synthetic fixtures: the Car keeps no position and no text, the DG Set keeps its rounded one', () => {
    const list = fixture<{ data: { id: string; category_id: number }[] }>('assets-list-page1.json')
      .body.data;
    const known = new Set(list.map((a) => a.id));
    const withheld = new Set(
      list.filter((a) => [67, 132, 98].includes(a.category_id)).map((a) => a.id),
    );
    const out = redactFixtureEvents(fixture<RawEventsList>('events-list-page2.json').body, {
      withheldAssetIds: withheld,
      knownAssetIds: known,
    });
    const car = out.data.find((e) => e.id === '8412501')!;
    expect(car.rule_params.map((p) => p.param)).toEqual(['speed']);
    expect(car.message).toBe('');
    expect(car.rule_template_name).toBeNull();
    const dg = out.data.find((e) => e.id === '8412523')!;
    expect(dg.rule_params).toEqual([
      { param: 'lat', value: 25.123, operator: 'gt', threshold: 25.12, unit: null },
    ]);
    const unknown = out.data.find((e) => e.id === '8412612')!;
    expect(unknown.message).toBe('');
  });
});
