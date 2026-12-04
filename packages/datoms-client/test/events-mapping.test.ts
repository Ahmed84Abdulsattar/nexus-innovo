import { describe, expect, it } from 'vitest';
import {
  DatomsEventsWindowError,
  EVENTS_LIST_PATH,
  EVENTS_PAGE_LIMIT,
  EVENT_MAX_RULE_PARAMS,
  assertEventsWindow,
  eventsListQuery,
  eventsPageOf,
  mapEvent,
  mapEventsPage,
  type MappedEvent,
  type RawEventsList,
} from '../src/index.js';
import { fixture } from './helpers.js';

/**
 * D21-03b: Customer Events in `mapping.ts` (ADR 0015; docs/source/datoms-api-v4.md section 5). Every field of the
 * reference maps to the Nexus `SourceEvent` names; unknown values pass through; bad events and elements are counted.
 */

const NOW = Date.parse('2026-10-18T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The first event of the reference's sample response, as printed. */
const SAMPLE = {
  id: '8412093',
  category: 'violation',
  trigger_type: 'violation',
  entity_type: 'asset',
  entity_id: '13727',
  generated_at: '2026-10-18T11:53:20.000Z',
  recorded_at: '2026-10-18T11:53:24.000Z',
  rule_template_name: 'Temperature Greater Than Threshold L1',
  message: 'Chamber 1 Temperature Greater Than Threshold L1 for more than 5 Minutes',
  rule_params: [{ param: 'temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' }],
};

const map = (raw: unknown): MappedEvent | undefined => mapEvent(raw, NOW)?.event;
const dropped = (raw: unknown): number | undefined => mapEvent(raw, NOW)?.paramsDropped;

describe('events request: path and query', () => {
  const window = { from: new Date(NOW - HOUR), to: new Date(NOW) };

  it('sends from and to in UTC with Z, then page and limit 1,000; never category; each parameter once', () => {
    const q = eventsListQuery(window, 3, NOW);
    expect(q.startsWith(`${EVENTS_LIST_PATH}?`)).toBe(true);
    const params = new URLSearchParams(q.split('?')[1]);
    expect([...params.keys()]).toEqual(['from', 'to', 'page', 'limit']);
    expect(params.get('from')).toBe('2026-10-18T11:00:00.000Z');
    expect(params.get('to')).toBe('2026-10-18T12:00:00.000Z');
    expect(params.get('page')).toBe('3');
    expect(params.get('limit')).toBe(String(EVENTS_PAGE_LIMIT));
    expect(EVENTS_PAGE_LIMIT).toBe(1000);
    expect(params.has('category')).toBe(false);
    expect(eventsPageOf(params)).toBe(3);
    expect(eventsPageOf(new URLSearchParams('page=x'))).toBe(1);
  });

  it('a window given in another offset is still sent in UTC', () => {
    const q = eventsListQuery(
      { from: new Date('2026-10-18T14:00:00+04:00'), to: new Date('2026-10-18T16:00:00+04:00') },
      1,
      NOW,
    );
    expect(q).toContain('from=2026-10-18T10%3A00%3A00.000Z');
    expect(q).toContain('to=2026-10-18T12%3A00%3A00.000Z');
  });

  it.each([
    ['from after to', { from: new Date(NOW), to: new Date(NOW - 1) }],
    ['longer than 31 days', { from: new Date(NOW - 31 * DAY - 1), to: new Date(NOW) }],
    [
      'starts more than 365 days ago',
      { from: new Date(NOW - 366 * DAY), to: new Date(NOW - 360 * DAY) },
    ],
    ['an invalid date', { from: new Date('nope'), to: new Date(NOW) }],
  ])('refuses a window that is %s, before any request', (_, w) => {
    expect(() => assertEventsWindow(w, NOW)).toThrow(DatomsEventsWindowError);
    expect(() => eventsListQuery(w, 1, NOW)).toThrow(DatomsEventsWindowError);
  });

  it('accepts exactly 31 days and a window starting exactly 365 days ago; refuses a bad page or limit', () => {
    expect(() =>
      assertEventsWindow({ from: new Date(NOW - 31 * DAY), to: new Date(NOW) }, NOW),
    ).not.toThrow();
    expect(() =>
      assertEventsWindow({ from: new Date(NOW - 365 * DAY), to: new Date(NOW - 364 * DAY) }, NOW),
    ).not.toThrow();
    expect(() => eventsListQuery(window, 0, NOW)).toThrow(DatomsEventsWindowError);
    expect(() => eventsListQuery(window, 1.5, NOW)).toThrow(DatomsEventsWindowError);
    expect(() => eventsListQuery(window, 1, NOW, 1001)).toThrow(DatomsEventsWindowError);
  });
});

describe('events mapping: every field of the reference', () => {
  it('maps the sample event to the Nexus names, values unchanged', () => {
    expect(map(SAMPLE)).toEqual({
      externalId: '8412093',
      occurredAt: new Date('2026-10-18T11:53:20.000Z'),
      recordedAt: new Date('2026-10-18T11:53:24.000Z'),
      category: 'violation',
      triggerType: 'violation',
      entityType: 'asset',
      entityExternalId: '13727',
      ruleName: 'Temperature Greater Than Threshold L1',
      message: 'Chamber 1 Temperature Greater Than Threshold L1 for more than 5 Minutes',
      ruleParams: [{ param: 'temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' }],
    });
    expect(dropped(SAMPLE)).toBe(0);
  });

  it('unknown category, trigger type, entity type and operator pass through as reported', () => {
    const e = map({
      ...SAMPLE,
      category: 'inspection',
      trigger_type: 'escalation',
      entity_type: 'gateway',
      entity_id: 'GW-7',
      rule_params: [{ param: 'x', value: 'on', operator: 'between', threshold: true, unit: null }],
    })!;
    expect(e).toMatchObject({
      category: 'inspection',
      triggerType: 'escalation',
      entityType: 'gateway',
      entityExternalId: 'GW-7',
      ruleParams: [{ param: 'x', value: 'on', operator: 'between', threshold: true, unit: null }],
    });
  });

  it('no severity, state or pairing is added; null rule name and "" message stay as reported', () => {
    const e = map({ ...SAMPLE, rule_template_name: null, message: '', rule_params: [] })!;
    expect(e.ruleName).toBeNull();
    expect(e.message).toBe('');
    expect(e.ruleParams).toEqual([]);
    expect(Object.keys(e).sort()).toEqual(
      [
        'category',
        'entityExternalId',
        'entityType',
        'externalId',
        'message',
        'occurredAt',
        'recordedAt',
        'ruleName',
        'ruleParams',
        'triggerType',
      ].sort(),
    );
  });

  it('cleans control, bidi and invisible characters from every text, and never cuts text', () => {
    const e = map({
      ...SAMPLE,
      category: 'viol\u202Eation',
      trigger_type: 'viol\u0000ation',
      rule_template_name: 'Temp\u200B L1',
      message: 'Fan\u0007 \u2066one\u2069 is connected',
      rule_params: [
        {
          param: 'temp',
          value: 'hi\u202Egh',
          operator: 'g\u200Bt',
          threshold: 4,
          unit: '°\u0000C',
        },
      ],
    })!;
    expect(e).toMatchObject({
      category: 'violation',
      triggerType: 'violation',
      ruleName: 'Temp L1',
      message: 'Fan one is connected',
      ruleParams: [{ param: 'temp', value: 'high', operator: 'gt', threshold: 4, unit: '°C' }],
    });
    // Too long: absent (or null), never cut.
    const long = map({
      ...SAMPLE,
      category: 'c'.repeat(65),
      trigger_type: 't'.repeat(65),
      entity_type: 'e'.repeat(33),
      rule_template_name: 'r'.repeat(513),
      message: 'm'.repeat(4097),
    })!;
    expect(long.category).toBeUndefined();
    expect(long.triggerType).toBeUndefined();
    expect(long.entityType).toBeUndefined();
    expect(long.ruleName).toBeNull();
    expect(long.message).toBeNull();
    const fits = map({ ...SAMPLE, category: 'c'.repeat(64), message: 'm'.repeat(4096) })!;
    expect(fits.category).toHaveLength(64);
    expect(fits.message).toHaveLength(4096);
  });

  it('recorded_at that is unusable is absent; the event is kept', () => {
    for (const recorded_at of [
      null,
      'yesterday',
      '1999-12-31T23:59:59Z',
      '2026-10-18T12:11:00Z',
      7,
    ]) {
      const e = map({ ...SAMPLE, recorded_at })!;
      expect(e.externalId).toBe('8412093');
      expect(e.recordedAt).toBeUndefined();
    }
  });

  it('an unusable entity id is absent (the event is stored unresolved later), not invalid', () => {
    for (const entity_id of ['', 'a\u0000b', 'x'.repeat(129), null, -1, 1.5]) {
      expect(map({ ...SAMPLE, entity_id })!.entityExternalId).toBeUndefined();
    }
    expect(map({ ...SAMPLE, entity_id: 13727 })!.entityExternalId).toBe('13727');
  });
});

describe('events mapping: invalid events and elements are counted, never guessed', () => {
  it.each([
    ['no id', { ...SAMPLE, id: undefined }],
    ['an empty id', { ...SAMPLE, id: '' }],
    ['an id with a space', { ...SAMPLE, id: '84 12' }],
    ['an id longer than 64', { ...SAMPLE, id: 'a'.repeat(65) }],
    ['an id with a control character', { ...SAMPLE, id: '84\u000012' }],
    ['no generated_at', { ...SAMPLE, generated_at: undefined }],
    ['a generated_at that is not a date', { ...SAMPLE, generated_at: 'soon' }],
    ['a generated_at before 2000', { ...SAMPLE, generated_at: '1999-12-31T23:59:59.000Z' }],
    [
      'a generated_at more than 10 minutes ahead',
      { ...SAMPLE, generated_at: '2026-10-18T12:10:01.000Z' },
    ],
    ['more than 16 KB', { ...SAMPLE, message: 'x'.repeat(17_000) }],
    ['not an object', 'event'],
    ['an array', [SAMPLE]],
    ['null', null],
  ])('rejects an event with %s', (_, raw) => {
    expect(mapEvent(raw, NOW)).toBeUndefined();
  });

  it('accepts a generated_at up to 10 minutes ahead (clock skew) and an integer id', () => {
    expect(map({ ...SAMPLE, generated_at: '2026-10-18T12:10:00.000Z' })).toBeDefined();
    expect(map({ ...SAMPLE, id: 8412093 })!.externalId).toBe('8412093');
  });

  it('drops and counts invalid rule_params elements, keeps the valid ones in order', () => {
    const good = { param: 'kw', value: 120.5, operator: 'gt', threshold: 100, unit: 'kW' };
    const raw = {
      ...SAMPLE,
      rule_params: [
        good,
        { ...good, value: { nested: 1 } },
        { ...good, threshold: [1] },
        { ...good, value: Number.NaN },
        { ...good, value: 'v'.repeat(257) },
        { ...good, operator: 'o'.repeat(17) },
        { ...good, operator: 5 },
        { ...good, unit: 'u'.repeat(33) },
        { ...good, param: '' },
        { ...good, param: 'k'.repeat(129) },
        { ...good, param: 'k\u202E' },
        { ...good, param: 7 },
        null,
        'kw',
        { param: 'on', value: true, operator: null, threshold: null, unit: null },
        {
          param: 'state',
          value: 'v'.repeat(256),
          operator: 'eq',
          threshold: 'running',
          unit: null,
        },
      ],
    };
    const out = mapEvent(raw, NOW)!;
    expect(out.paramsDropped).toBe(13);
    expect(out.event.ruleParams.map((p) => p.param)).toEqual(['kw', 'on', 'state']);
    expect(out.event.ruleParams[1]).toEqual({
      param: 'on',
      value: true,
      operator: null,
      threshold: null,
      unit: null,
    });
  });

  it('keeps at most 100 elements and counts the rest as dropped', () => {
    const many = Array.from({ length: 105 }, (_, i) => ({
      param: `p${i}`,
      value: i,
      operator: null,
      threshold: null,
      unit: null,
    }));
    const out = mapEvent({ ...SAMPLE, rule_params: many }, NOW)!;
    expect(out.event.ruleParams).toHaveLength(EVENT_MAX_RULE_PARAMS);
    expect(out.paramsDropped).toBe(5);
  });

  it('rule_params that is not an array maps to no elements', () => {
    expect(map({ ...SAMPLE, rule_params: { param: 'temp' } })!.ruleParams).toEqual([]);
    expect(map({ ...SAMPLE, rule_params: undefined })!.ruleParams).toEqual([]);
  });

  it('an element value or threshold is a scalar, never an object; `__proto__` keys cannot leak in', () => {
    const raw = JSON.parse(
      '{"id":"1","generated_at":"2026-10-18T11:00:00Z","rule_params":[{"param":"__proto__","value":1,"operator":null,"threshold":null,"unit":null}]}',
    ) as unknown;
    const e = map(raw)!;
    expect(e.ruleParams[0]!.param).toBe('__proto__');
    expect(Object.getPrototypeOf(e.ruleParams[0])).toBe(Object.prototype);
  });
});

describe('events page', () => {
  const page = (body: unknown) => mapEventsPage(body as RawEventsList, NOW);

  it('reads pagination, total_capped and the window used', () => {
    const p = page({
      data: [SAMPLE, { ...SAMPLE, id: '' }],
      pagination: { page: 1, limit: 1000, total: 2, total_pages: 1, total_capped: false },
      window: { from: '2026-10-17T20:00:00.000Z', to: '2026-10-18T12:00:00.000Z' },
    });
    expect(p.events).toHaveLength(1);
    expect(p.invalid).toBe(1);
    expect(p.totalCapped).toBe(false);
    expect(p.pagination).toEqual({
      page: 1,
      limit: 1000,
      total: 2,
      totalPages: 1,
      totalCapped: false,
    });
    expect(p.window).toEqual({
      from: new Date('2026-10-17T20:00:00.000Z'),
      to: new Date('2026-10-18T12:00:00.000Z'),
    });
  });

  it('total_capped true, or no flag at the 100,000 cap, means capped (fail safe)', () => {
    const pg = (extra: object) => ({ page: 1, limit: 1000, total_pages: 100, ...extra });
    expect(
      page({ data: [], pagination: pg({ total: 100_000, total_capped: true }) }).totalCapped,
    ).toBe(true);
    expect(page({ data: [], pagination: pg({ total: 100_000 }) }).totalCapped).toBe(true);
    expect(page({ data: [], pagination: pg({ total: 99_999 }) }).totalCapped).toBe(false);
  });

  it('no or broken pagination is absent (the walker refuses it); rows beyond the page size are invalid', () => {
    expect(page({ data: [SAMPLE] }).pagination).toBeUndefined();
    expect(page({ data: [SAMPLE], pagination: { page: '1' } }).pagination).toBeUndefined();
    const over = mapEventsPage(
      { data: [SAMPLE, SAMPLE, SAMPLE] } as unknown as RawEventsList,
      NOW,
      2,
    );
    expect(over.events).toHaveLength(2);
    expect(over.invalid).toBe(1);
    expect(page(undefined).events).toEqual([]);
    expect(page({ data: 'x' }).events).toEqual([]);
  });
});

describe('synthetic events fixtures (made from the reference sample, D21-03b)', () => {
  const NAMES = [
    'events-list-page1.json',
    'events-list-page2.json',
    'events-list-empty.json',
    'events-list-capped.json',
    'events-403.json',
  ];

  it('every events fixture is marked synthetic with its source', () => {
    for (const name of NAMES) {
      const f = fixture(name);
      expect(f.meta['synthetic'], name).toBe(true);
      expect(f.meta['source'], name).toBe('docs/source/datoms-api-v4.md §5 sample');
    }
    expect(fixture('events-403.json').meta['status']).toBe(403);
  });

  it('the two pages hold every case the plan lists', () => {
    const p1 = mapEventsPage(fixture<RawEventsList>('events-list-page1.json').body, NOW);
    const p2 = mapEventsPage(fixture<RawEventsList>('events-list-page2.json').body, NOW);
    const all = [...p1.events, ...p2.events];
    expect(p1.invalid + p2.invalid).toBe(0);
    expect(p1.paramsDropped + p2.paramsDropped).toBe(1); // the malformed `kw` element
    expect(p1.pagination).toMatchObject({ page: 1, totalPages: 2 });
    const byId = new Map(all.map((e) => [e.externalId, e]));
    // the sample's temp 4.8 > 4 °C
    expect(byId.get('8412093')!.ruleParams).toEqual([
      { param: 'temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' },
    ]);
    expect(byId.get('8412236')).toMatchObject({
      category: 'activity',
      triggerType: 'revocation',
      ruleParams: [],
    });
    expect(all.map((e) => e.category)).toEqual(
      expect.arrayContaining(['violation', 'activity', 'fault', 'maintenance', 'inspection']),
    );
    expect(byId.get('8412377')).toMatchObject({
      category: 'inspection',
      triggerType: 'escalation',
    });
    expect(byId.get('8412402')).toMatchObject({ entityType: 'site', entityExternalId: '1270' });
    expect(byId.get('8412433')).toMatchObject({ entityType: 'gateway' });
    expect(byId.get('8412460')).toMatchObject({ ruleName: null, message: '' });
    expect(byId.get('8412544')!.message).toBe('Tower Crane sub-meter is disconnected');
    expect(byId.get('8412501')).toMatchObject({ entityExternalId: '46493' }); // Car, withheld
    expect(byId.get('8412501')!.ruleParams.map((p) => p.param)).toEqual(['lat', 'speed']);
    expect(byId.get('8412523')).toMatchObject({ entityExternalId: '43512' }); // DG Set, reviewed
    expect(byId.get('8412523')!.ruleParams.map((p) => p.param)).toEqual(['lat']);
    expect(byId.get('8412566')!.message).toBeNull(); // over-long: absent, never cut
    expect(byId.get('8412590')!.ruleParams).toHaveLength(1);
    expect(byId.get('8412612')).toMatchObject({ entityExternalId: '99999' }); // unknown asset
    // The duplicate across pages: same id and time on both.
    const dup = all.filter((e) => e.externalId === '8412488');
    expect(dup).toHaveLength(2);
    expect(dup[0]!.occurredAt).toEqual(dup[1]!.occurredAt);
  });

  it('uses asset and site ids of the recorded asset list, plus one unknown asset', () => {
    const list = fixture<{ data: { id: string; site_id: string | null }[] }>(
      'assets-list-page1.json',
    ).body.data;
    const ids = new Set(list.map((a) => a.id));
    const sites = new Set(list.map((a) => a.site_id).filter(Boolean));
    const events = ['events-list-page1.json', 'events-list-page2.json'].flatMap(
      (n) => fixture<{ data: { entity_type: string; entity_id: string }[] }>(n).body.data,
    );
    const unknownAssets = events.filter((e) => e.entity_type === 'asset' && !ids.has(e.entity_id));
    expect(unknownAssets.map((e) => e.entity_id)).toEqual(['99999']);
    expect(
      events.filter((e) => e.entity_type === 'site').every((e) => sites.has(e.entity_id)),
    ).toBe(true);
  });

  it('the capped page says total_capped; the empty page has no events', () => {
    expect(
      mapEventsPage(fixture<RawEventsList>('events-list-capped.json').body, NOW).totalCapped,
    ).toBe(true);
    const empty = mapEventsPage(fixture<RawEventsList>('events-list-empty.json').body, NOW);
    expect(empty.events).toEqual([]);
    expect(empty.pagination).toMatchObject({ total: 0, totalPages: 0 });
  });
});
