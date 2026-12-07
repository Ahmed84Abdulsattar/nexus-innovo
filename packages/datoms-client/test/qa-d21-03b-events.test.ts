import { describe, expect, it } from 'vitest';
import {
  BudgetSkippedError,
  BudgetTracker,
  DatomsApi,
  DatomsApiError,
  DatomsClient,
  DatomsEventsWalkIncompleteError,
  DatomsWindowTooSlowError,
  EVENTS_MAX_TRIES,
  ENDPOINT_EVENTS,
  EVENTS_TOTAL_CAP,
  EVENT_MAX_BYTES,
  EVENT_MESSAGE_MAX_CHARS,
  InMemoryBudgetStore,
  InMemoryPageSizeStore,
  createDatomsConfig,
  mapEvent,
  mapEventsPage,
  type MappedEvent,
  type MappedEventsPage,
} from '../src/index.js';
import {
  TEST_TOKEN,
  errorReply,
  fakeFetch,
  rig,
  testConfig,
  type FakeCall,
  type FakeReply,
} from './helpers.js';

/**
 * QA for D21-03b (Customer Events client, ADR 0015): edge cases the task's own tests do not cover. Mapping (unknown
 * values, size limits, null and zero, time parsing in UTC), the page walker (caps, empty pages, a page count that
 * disagrees with the total, aborts, one request at a time), and the budget and error rules of the `events` group.
 */

const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const WINDOW = { from: new Date(T0 - HOUR), to: new Date(T0) };

const raw = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'e1',
  category: 'fault',
  trigger_type: 'violation',
  entity_type: 'asset',
  entity_id: '43512',
  generated_at: '2026-10-18T11:00:00.000Z',
  recorded_at: '2026-10-18T11:00:04.000Z',
  rule_template_name: null,
  message: '',
  rule_params: [],
  ...extra,
});
const map = (r: unknown): MappedEvent | undefined => mapEvent(r, T0)?.event;

// ---------------------------------------------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------------------------------------------

describe('QA mapping: unknown values and text limits', () => {
  it('unknown category, trigger type and entity type pass through exactly; the entity is kept', () => {
    const e = map(
      raw({
        category: 'calibration',
        trigger_type: 'acknowledged',
        entity_type: 'gateway',
        entity_id: 'GW-7',
      }),
    )!;
    expect(e).toMatchObject({
      category: 'calibration',
      triggerType: 'acknowledged',
      entityType: 'gateway',
      entityExternalId: 'GW-7',
    });
    // Nothing is invented for an unknown value.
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

  it.each([
    ['category', 64, 'category'],
    ['trigger_type', 64, 'triggerType'],
    ['entity_type', 32, 'entityType'],
  ] as const)(
    '%s: %i characters kept, one more is absent (never cut); the event is kept',
    (field, max, out) => {
      const ok = map(raw({ [field]: 'x'.repeat(max) }))!;
      expect(ok[out]).toBe('x'.repeat(max));
      const long = map(raw({ [field]: 'x'.repeat(max + 1) }))!;
      expect(long).toBeDefined();
      expect(long[out]).toBeUndefined();
      expect(out in long).toBe(false);
    },
  );

  it('category, trigger and entity type that are not text, or empty after cleaning, are absent', () => {
    for (const v of [42, true, null, {}, [], '', '   ', '\u202E\u200B']) {
      const e = map(raw({ category: v, trigger_type: v, entity_type: v }))!;
      expect(e).toBeDefined();
      expect(e.category).toBeUndefined();
      expect(e.triggerType).toBeUndefined();
      expect(e.entityType).toBeUndefined();
    }
  });

  it('rule_template_name: 512 kept, 513 null; message: 4,096 kept, 4,097 null; never cut', () => {
    expect(map(raw({ rule_template_name: 'r'.repeat(512) }))!.ruleName).toBe('r'.repeat(512));
    expect(map(raw({ rule_template_name: 'r'.repeat(513) }))!.ruleName).toBeNull();
    const m = 'm'.repeat(EVENT_MESSAGE_MAX_CHARS);
    expect(map(raw({ message: m }))!.message).toBe(m);
    expect(map(raw({ message: `${m}m` }))!.message).toBeNull();
    // Not text at all: null, never a guess.
    expect(map(raw({ message: 12 }))!.message).toBeNull();
    expect(map(raw({ message: null }))!.message).toBeNull();
    expect(map(raw({ rule_template_name: 7 }))!.ruleName).toBeNull();
  });

  it('a too-long text counts after cleaning: invisible characters do not push it over the limit', () => {
    const name = `${'r'.repeat(512)}\u200B\u202E`;
    expect(map(raw({ rule_template_name: name }))!.ruleName).toBe('r'.repeat(512));
  });

  it('the id: 64 characters kept, 65 invalid; unsafe characters, floats and negatives invalid; 0 is "0"', () => {
    expect(map(raw({ id: 'a'.repeat(64) }))!.externalId).toBe('a'.repeat(64));
    for (const bad of ['a'.repeat(65), 'a.b', 'a b', 'a/b', '', -1, 1.5, null, {}, '\u00E9']) {
      expect(mapEvent(raw({ id: bad }), T0)).toBeUndefined();
    }
    expect(map(raw({ id: 0 }))!.externalId).toBe('0');
  });

  it('entity_id: a number becomes its digits; over 128 characters or unsafe is absent, the event kept', () => {
    expect(map(raw({ entity_id: 43512 }))!.entityExternalId).toBe('43512');
    for (const bad of ['x'.repeat(129), 'a\u0000b', 'a\u202Eb', '', -3, 2.5, null, {}]) {
      const e = map(raw({ entity_id: bad }))!;
      expect(e).toBeDefined();
      expect(e.entityExternalId).toBeUndefined();
    }
  });
});

describe('QA mapping: rule_params elements', () => {
  const el = (extra: Record<string, unknown> = {}) => ({
    param: 'temp',
    value: 4.8,
    operator: 'gt',
    threshold: 4,
    unit: '\u00B0C',
    ...extra,
  });
  const params = (list: unknown[]) => mapEvent(raw({ rule_params: list }), T0)!;

  it('null and zero values are kept exactly as reported (0 is never null, null is never 0)', () => {
    const r = params([
      el({ value: 0, threshold: 0 }),
      el({ value: null, threshold: null, operator: null, unit: null }),
      el({ value: false, threshold: true }),
      el({ value: -0.5, threshold: '' }),
    ]);
    expect(r.paramsDropped).toBe(0);
    expect(r.event.ruleParams).toEqual([
      { param: 'temp', value: 0, operator: 'gt', threshold: 0, unit: '\u00B0C' },
      { param: 'temp', value: null, operator: null, threshold: null, unit: null },
      { param: 'temp', value: false, operator: 'gt', threshold: true, unit: '\u00B0C' },
      { param: 'temp', value: -0.5, operator: 'gt', threshold: '', unit: '\u00B0C' },
    ]);
  });

  it('a missing value, threshold, operator or unit key is null (the reference says every key is present)', () => {
    const r = params([{ param: 'temp' }]);
    expect(r.event.ruleParams).toEqual([
      { param: 'temp', value: null, operator: null, threshold: null, unit: null },
    ]);
  });

  it('every kind of invalid element is dropped and counted; valid ones keep their order', () => {
    const bad: unknown[] = [
      null,
      'temp',
      42,
      [],
      el({ param: undefined }),
      el({ param: '' }),
      el({ param: 'p'.repeat(129) }),
      el({ param: 'a\u0007b' }),
      el({ param: 7 }),
      el({ value: { nested: 1 } }),
      el({ value: [1, 2] }),
      el({ value: Number.POSITIVE_INFINITY }),
      el({ value: Number.NaN }),
      el({ threshold: 'x'.repeat(257) }),
      el({ operator: 'o'.repeat(17) }),
      el({ operator: 3 }),
      el({ unit: 'u'.repeat(33) }),
      el({ unit: false }),
    ];
    const r = params([el({ param: 'first' }), ...bad, el({ param: 'last' })]);
    expect(r.paramsDropped).toBe(bad.length);
    expect(r.event.ruleParams.map((p) => p.param)).toEqual(['first', 'last']);
  });

  it('limits are inclusive: 128-char key, 256-char text value, 16-char operator and 32-char unit are kept', () => {
    const r = params([
      el({
        param: 'p'.repeat(128),
        value: 'v'.repeat(256),
        operator: 'o'.repeat(16),
        unit: 'u'.repeat(32),
      }),
    ]);
    expect(r.paramsDropped).toBe(0);
    expect(r.event.ruleParams).toHaveLength(1);
  });

  it('101 elements with 2 invalid in the first 100: 98 kept, 3 dropped', () => {
    const list = Array.from({ length: 101 }, (_, i) =>
      i === 5 || i === 50 ? el({ param: '' }) : el({ param: `p${i}` }),
    );
    const r = params(list);
    expect(r.event.ruleParams).toHaveLength(98);
    expect(r.paramsDropped).toBe(3);
    expect(r.event.ruleParams.some((p) => p.param === 'p100')).toBe(false);
  });

  it('a page sums paramsDropped over its events and counts invalid events once each; zero when clean', () => {
    const clean = mapEventsPage(
      {
        data: [raw({ id: 'a' }), raw({ id: 'b' })] as never,
        pagination: { page: 1, limit: 1000, total: 2, total_pages: 1, total_capped: false },
      },
      T0,
    );
    expect(clean).toMatchObject({ invalid: 0, paramsDropped: 0, totalCapped: false });
    const dirty = mapEventsPage(
      {
        data: [
          raw({ id: 'a', rule_params: [{ param: '' }, { param: 'ok' }] }),
          raw({ id: 'b', rule_params: [null] }),
          raw({ id: 'bad id', rule_params: [null, null, null] }), // invalid event: its elements are not counted
          'not an object',
        ] as never,
        pagination: { page: 1, limit: 1000, total: 4, total_pages: 1, total_capped: false },
      },
      T0,
    );
    expect(dirty.events.map((e) => e.externalId)).toEqual(['a', 'b']);
    expect(dirty.invalid).toBe(2);
    expect(dirty.paramsDropped).toBe(2);
  });
});

describe('QA mapping: event size', () => {
  it('an event of exactly 16 KB is kept; one byte more is invalid (UTF-8 bytes, not characters)', () => {
    const base = JSON.stringify(raw({ message: '' }));
    const pad = EVENT_MAX_BYTES - Buffer.byteLength(base, 'utf8');
    // The message is over 4,096 characters, so it maps to null, but the event itself is valid.
    const exact = raw({ message: 'm'.repeat(pad) });
    expect(Buffer.byteLength(JSON.stringify(exact), 'utf8')).toBe(EVENT_MAX_BYTES);
    expect(map(exact)).toBeDefined();
    expect(map(raw({ message: 'm'.repeat(pad + 1) }))).toBeUndefined();
    // Multi-byte text: 3 bytes a character.
    const wide = raw({ message: '\u20AC'.repeat(Math.ceil(pad / 3) + 1) });
    expect(map(wide)).toBeUndefined();
  });
});

describe('QA mapping: generated_at and recorded_at are parsed to the UTC instant', () => {
  it('a Z time and an offset time give the same instant; the output is a Date in UTC', () => {
    const z = map(raw({ generated_at: '2026-10-18T07:00:00.000Z' }))!;
    const dubai = map(raw({ generated_at: '2026-10-18T11:00:00.000+04:00' }))!;
    expect(z.occurredAt.getTime()).toBe(dubai.occurredAt.getTime());
    expect(dubai.occurredAt.toISOString()).toBe('2026-10-18T07:00:00.000Z');
    const rec = map(raw({ recorded_at: '2026-10-18T15:00:04.123+04:00' }))!;
    expect(rec.recordedAt!.toISOString()).toBe('2026-10-18T11:00:04.123Z');
  });

  it('milliseconds are kept; recorded_at may be later than generated_at', () => {
    const e = map(
      raw({ generated_at: '2026-10-18T11:00:00.123Z', recorded_at: '2026-10-18T11:59:59.999Z' }),
    )!;
    expect(e.occurredAt.getTime() % 1000).toBe(123);
    expect(e.recordedAt!.getTime()).toBeGreaterThan(e.occurredAt.getTime());
  });

  it('generated_at: exactly 10 minutes ahead is kept, 1 ms more is invalid', () => {
    const at = (ms: number) => new Date(T0 + ms).toISOString();
    expect(map(raw({ generated_at: at(10 * MIN) }))).toBeDefined();
    expect(map(raw({ generated_at: at(10 * MIN + 1) }))).toBeUndefined();
  });

  it('generated_at: year 2000 kept, 1999 invalid; numbers, garbage and over-long strings invalid', () => {
    expect(map(raw({ generated_at: '2000-01-01T00:00:00.000Z' }))).toBeDefined();
    for (const bad of [
      '1999-12-31T23:59:59.999Z',
      1_760_785_200_000,
      'yesterday',
      '',
      null,
      `2026-10-18T11:00:00.000Z${' '.repeat(60)}`,
      '2026-02-30T25:61:00Z',
    ]) {
      expect(mapEvent(raw({ generated_at: bad }), T0)).toBeUndefined();
    }
  });

  it('recorded_at that is in the future, too old, garbage or missing is absent; the event is kept', () => {
    for (const bad of [
      new Date(T0 + 11 * MIN).toISOString(),
      '1990-01-01T00:00:00Z',
      'x',
      5,
      null,
    ]) {
      const e = map(raw({ recorded_at: bad }))!;
      expect(e).toBeDefined();
      expect(e.recordedAt).toBeUndefined();
      expect('recordedAt' in e).toBe(false);
    }
    const missing = { ...raw() };
    delete missing['recorded_at'];
    expect(map(missing)!.recordedAt).toBeUndefined();
  });

  it('the page window echo is parsed the same way; an unreadable one is absent and flagged (F1)', () => {
    const page = (body: Record<string, unknown>) =>
      mapEventsPage(
        {
          data: [],
          pagination: { page: 1, limit: 1000, total: 0, total_pages: 0, total_capped: false },
          ...body,
        } as never,
        T0,
      );
    const p = (window: unknown) => page({ window });
    expect(p({ from: '2026-10-18T14:00:00+04:00', to: '2026-10-18T12:00:00Z' })).toMatchObject({
      window: {
        from: new Date('2026-10-18T10:00:00.000Z'),
        to: new Date('2026-10-18T12:00:00.000Z'),
      },
      windowUnreadable: false,
    });
    // Present but not whole or not readable: no window, and flagged so the walk calls it window_mismatch.
    for (const w of [
      { from: 'x', to: '2026-10-18T12:00:00Z' },
      { from: 1, to: 2 },
      { from: '2026-10-18T12:00:00Z' },
      {},
      null,
      'now',
      undefined,
    ]) {
      expect(p(w)).toMatchObject({ window: undefined, windowUnreadable: true });
    }
    // No `window` key at all: the older shape, accepted until Q77.
    expect(page({})).toMatchObject({ window: undefined, windowUnreadable: false });
  });
});

describe('QA mapping: pagination and the 100,000 cap', () => {
  const pg = (pagination: unknown) => mapEventsPage({ data: [], pagination } as never, T0);

  it('total exactly 100,000 is capped even when total_capped is false; 99,999 is not', () => {
    const at = pg({
      page: 1,
      limit: 1000,
      total: EVENTS_TOTAL_CAP,
      total_pages: 100,
      total_capped: false,
    });
    expect(at.totalCapped).toBe(true);
    expect(at.pagination!.totalCapped).toBe(true);
    const below = pg({
      page: 1,
      limit: 1000,
      total: 99_999,
      total_pages: 100,
      total_capped: false,
    });
    expect(below.totalCapped).toBe(false);
  });

  it('total_capped true with a small total is still capped (the flag wins)', () => {
    expect(
      pg({ page: 1, limit: 1000, total: 10, total_pages: 1, total_capped: true }).totalCapped,
    ).toBe(true);
  });

  it('pagination with a negative, fractional or text number is absent', () => {
    for (const bad of [
      { page: 1, limit: 1000, total: -1, total_pages: 1 },
      { page: 1, limit: 1000, total: 1.5, total_pages: 1 },
      { page: '1', limit: 1000, total: 1, total_pages: 1 },
      { page: 1, limit: 1000, total: 1, total_pages: 1, total_capped: 'yes' },
    ]) {
      expect(pg(bad).pagination).toBeUndefined();
      expect(pg(bad).totalCapped).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The page walker
// ---------------------------------------------------------------------------------------------------------------

const ev = (id: string) => raw({ id, generated_at: new Date(T0 - MIN).toISOString() });
const pageOf = (call: FakeCall): number =>
  Number(new URL(`https://x${call.path}`).searchParams.get('page'));
const reply = (
  ids: string[],
  pagination: Record<string, unknown>,
  headers: Record<string, string> = {},
): FakeReply => ({
  body: { success: true, data: ids.map(ev), pagination: { limit: 1000, ...pagination } },
  headers,
});

function eventsRig(handler: Parameters<typeof fakeFetch>[0], opts: { maxShare?: number } = {}) {
  const f = fakeFetch(handler);
  const r = rig(f.impl, opts);
  r.clock.t = T0;
  return { ...r, calls: f.calls };
}

async function collect(it: AsyncIterable<MappedEventsPage>): Promise<MappedEventsPage[]> {
  const out: MappedEventsPage[] = [];
  for await (const p of it) out.push(p);
  return out;
}

describe('QA walker: totals, empty pages and page counts', () => {
  it('total exactly 100,000 without the flag counts as capped: that page is yielded and ends the walk', async () => {
    // Updated after the security review (M2): a capped page is now the last page of the walk, even when the caller
    // keeps reading (before, the walk went on and every page said totalCapped).
    const r = eventsRig((call) =>
      reply([`e${pageOf(call)}`], {
        page: pageOf(call),
        total: EVENTS_TOTAL_CAP,
        total_pages: 100,
        total_capped: false,
      }),
    );
    const it = r.api.listEvents(WINDOW);
    const first = await it.next();
    expect((first.value as MappedEventsPage).totalCapped).toBe(true);
    const second = await it.next();
    expect(second.done).toBe(true);
    expect(r.calls).toHaveLength(1);
  });

  it('total_capped: the walk yields the first page and makes no further call once the caller stops', async () => {
    const r = eventsRig((call) =>
      reply(['a'], {
        page: pageOf(call),
        total: EVENTS_TOTAL_CAP,
        total_pages: 100,
        total_capped: true,
      }),
    );
    for await (const p of r.api.listEvents(WINDOW)) {
      expect(p.totalCapped).toBe(true);
      break;
    }
    expect(r.calls).toHaveLength(1);
  });

  it('an empty first page (total 0, total_pages 0) is one page with no events and one call', async () => {
    const r = eventsRig(() =>
      reply([], { page: 1, total: 0, total_pages: 0, total_capped: false }),
    );
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({
      events: [],
      invalid: 0,
      paramsDropped: 0,
      totalCapped: false,
    });
    expect(r.calls).toHaveLength(1);
  });

  it('an empty page before the last page reported is pages_short: not yielded, the walk is incomplete', async () => {
    // Updated after the security re-check (N2): an early empty page used to end the walk normally (so the caller
    // would advance its read mark past events it never read); it now throws.
    const r = eventsRig((call) =>
      reply(pageOf(call) === 2 ? [] : ['x'], { page: pageOf(call), total: 30, total_pages: 5 }),
    );
    const seen: MappedEventsPage[] = [];
    const err = await (async () => {
      for await (const p of r.api.listEvents(WINDOW)) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(err).toBeInstanceOf(DatomsEventsWalkIncompleteError);
    expect(err).toMatchObject({ reason: 'pages_short', pagesRead: 1, attempts: 1 });
    expect(r.calls).toHaveLength(2);
  });

  it('a page of only invalid events is not "empty": the walk goes on to the next page', async () => {
    const r = eventsRig((call) =>
      pageOf(call) === 1
        ? {
            body: {
              data: [{ id: 'bad id' }],
              pagination: { page: 1, limit: 1000, total: 2, total_pages: 2, total_capped: false },
            },
          }
        : reply(['ok'], { page: 2, total: 2, total_pages: 2, total_capped: false }),
    );
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages.map((p) => [p.events.length, p.invalid])).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(r.calls).toHaveLength(2);
  });

  it('total_pages smaller than the total implies: an incomplete walk (pages_short), nothing yielded (F2)', async () => {
    // Total 5,000 at limit 1,000 means 5 pages, but DATOMS says 1: the walk would end with 4,999 events unread.
    const r = eventsRig((call) =>
      reply(['x'], { page: pageOf(call), total: 5_000, total_pages: 1, total_capped: false }),
    );
    const seen: MappedEventsPage[] = [];
    const err = await (async () => {
      for await (const p of r.api.listEvents(WINDOW)) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(0);
    expect(err).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'pages_short',
      pagesRead: 0,
      attempts: 1,
    });
    expect(r.calls).toHaveLength(1);
  });

  it('F2 edges: total exactly fills total_pages is fine; a capped page is not checked', async () => {
    const exact = eventsRig((call) =>
      reply(['x'], { page: pageOf(call), total: 2_000, total_pages: 2, total_capped: false }),
    );
    expect(await collect(exact.api.listEvents(WINDOW))).toHaveLength(2);
    const capped = eventsRig((call) =>
      reply(['x'], { page: pageOf(call), total: 100_000, total_pages: 1, total_capped: true }),
    );
    const pages = await collect(capped.api.listEvents(WINDOW));
    expect(pages).toHaveLength(1);
    expect(pages[0]!.totalCapped).toBe(true);
  });

  it('total_pages larger than the total implies: the walk reads on until a page is empty or the last', async () => {
    const r = eventsRig((call) =>
      reply(pageOf(call) <= 3 ? ['x'] : [], { page: pageOf(call), total: 1, total_pages: 4 }),
    );
    expect(await collect(r.api.listEvents(WINDOW))).toHaveLength(4);
    expect(r.calls).toHaveLength(4);
  });

  it('total_pages 0 with rows on page 1 is pages_beyond_total: nothing yielded, one call', async () => {
    // Updated after the security review (M2): rows past the reported page count are not trusted.
    const r = eventsRig(() => reply(['x'], { page: 1, total: 0, total_pages: 0 }));
    const seen: MappedEventsPage[] = [];
    const err = await (async () => {
      for await (const p of r.api.listEvents(WINDOW)) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(0);
    expect(err).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'pages_beyond_total',
      pagesRead: 0,
      attempts: 1,
    });
    expect(r.calls).toHaveLength(1);
  });

  it('never more than 100 pages (DATOMS refuses pages beyond the first 100,000 events)', async () => {
    const f = fakeFetch((call) =>
      reply(['x'], { page: pageOf(call), total: 10, total_pages: 500, total_capped: false }),
    );
    const lines: string[] = [];
    const log = (m: string) => void lines.push(m);
    // A budget that always allows, so only the walker's own page cap stops the walk (the real budget would skip
    // the tick after 27 pages in 5 minutes).
    const budget = Object.assign(Object.create(BudgetTracker.prototype) as BudgetTracker, {
      check: () => ({ allowed: true, waitMs: 0 }),
      record: () => undefined,
      applyHeaders: () => undefined,
      blockUntil: () => undefined,
    });
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget,
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
      log: { info: log, warn: log, error: log },
    });
    const pages: MappedEventsPage[] = [];
    const err = await (async () => {
      for await (const p of api.listEvents(WINDOW)) pages.push(p);
    })().catch((e: unknown) => e);
    expect(f.calls).toHaveLength(100);
    expect(pages).toHaveLength(100);
    // Updated after the security review (M2): the earlier QA finding (a silent, truncated walk) is fixed. Page 101 is
    // never requested; the walk throws page_cap with 0 attempts, so the caller never advances its read mark.
    expect(err).toBeInstanceOf(DatomsEventsWalkIncompleteError);
    expect(err).toMatchObject({ reason: 'page_cap', pagesRead: 100, attempts: 0 });
    expect(lines).toContain('DATOMS events walk hit the page cap: the window is not complete');
  });
});

describe('QA walker: abort', () => {
  it('abort while waiting for the budget: the wait rejects and no request is made', async () => {
    const ac = new AbortController();
    const f = fakeFetch(() => reply(['x'], { page: 1, total: 1, total_pages: 1 }));
    const budget = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    budget.record(T0 - 4 * MIN - 59_000, 0, 27, 'events'); // frees up in 1 s
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget,
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
      maxBudgetWaitMs: 10_000,
      sleep: (_ms, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          ac.abort();
        }),
    });
    await expect(collect(api.listEvents(WINDOW, { signal: ac.signal }))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(f.calls).toHaveLength(0);
  });

  it('abort during a request: not retried, not recorded as a failed call, slot freed', async () => {
    const ac = new AbortController();
    let n = 0;
    const impl = ((_: unknown, init?: RequestInit) => {
      n++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        ac.abort();
      });
    }) as unknown as typeof fetch;
    const r = rig(impl);
    r.clock.t = T0;
    await expect(collect(r.api.listEvents(WINDOW, { signal: ac.signal }))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(n).toBe(1);
    expect(r.callStore.records).toHaveLength(0);
  });

  it('an already aborted signal: nothing is called', async () => {
    const r = eventsRig(() => reply(['x'], { page: 1, total: 1, total_pages: 1 }));
    await expect(
      collect(r.api.listEvents(WINDOW, { signal: AbortSignal.abort() })),
    ).rejects.toThrow();
    expect(r.calls).toHaveLength(0);
  });
});

describe('QA walker: at most one events request in flight', () => {
  function apiWith(f: ReturnType<typeof fakeFetch>, sleep?: (ms: number) => Promise<void>) {
    return new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
      retry: { random: () => 0.5 },
      ...(sleep ? { sleep } : {}),
    });
  }

  it('three walks at once, three pages each: never two requests at the same time', async () => {
    let inFlight = 0;
    let max = 0;
    const f = fakeFetch(async (call) => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
      return reply(['x'], { page: pageOf(call), total: 3, total_pages: 3 });
    });
    const api = apiWith(f);
    const all = await Promise.all([1, 2, 3].map(() => collect(api.listEvents(WINDOW))));
    expect(all.map((p) => p.length)).toEqual([3, 3, 3]);
    expect(f.calls).toHaveLength(9);
    expect(max).toBe(1);
  });

  it('the slot is held through a 503 backoff: a second walk does not send while the first waits to retry', async () => {
    const order: string[] = [];
    let first = true;
    const f = fakeFetch((call) => {
      const tag = new URL(`https://x${call.path}`).searchParams.get('from')!;
      order.push(tag);
      if (first) {
        first = false;
        return errorReply(503, 'SERVICE_UNAVAILABLE');
      }
      return reply(['x'], { page: 1, total: 1, total_pages: 1 });
    });
    const api = apiWith(f, () => new Promise((r) => setTimeout(r, 5)));
    const a = { from: new Date(T0 - 2 * HOUR), to: new Date(T0) };
    const b = { from: new Date(T0 - HOUR), to: new Date(T0) };
    const pa = collect(api.listEvents(a));
    await new Promise((r) => setTimeout(r, 0));
    const pb = collect(api.listEvents(b));
    await Promise.all([pa, pb]);
    // a (503), a (retry), then b: b never went out while a was backing off.
    expect(order).toEqual([a.from.toISOString(), a.from.toISOString(), b.from.toISOString()]);
  });

  it('the slot is freed after an error (504, 403) and after the caller stops early', async () => {
    let mode: 'slow' | 'forbidden' | 'ok' = 'slow';
    const f = fakeFetch((call) =>
      mode === 'slow'
        ? errorReply(504, 'GATEWAY_TIMEOUT')
        : mode === 'forbidden'
          ? errorReply(403, 'FORBIDDEN')
          : reply(['x'], { page: pageOf(call), total: 9, total_pages: 9 }),
    );
    const api = apiWith(f);
    await expect(collect(api.listEvents(WINDOW))).rejects.toBeInstanceOf(DatomsWindowTooSlowError);
    mode = 'forbidden';
    await expect(collect(api.listEvents(WINDOW))).rejects.toMatchObject({ status: 403 });
    mode = 'ok';
    const early = api.listEvents(WINDOW);
    await early.next();
    await early.return(undefined); // the caller stops after one page
    const done = await Promise.race([
      collect(api.listEvents(WINDOW)).then(() => 'done'),
      new Promise((r) => setTimeout(() => r('stuck'), 1_000)),
    ]);
    expect(done).toBe('done');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Budget and errors
// ---------------------------------------------------------------------------------------------------------------

describe('QA budget: the events windows refuse in time', () => {
  it('share 1.0: 27 real walks go out, the 28th is refused before any request; 5 minutes later it goes', async () => {
    const r = eventsRig(() => reply(['x'], { page: 1, total: 1, total_pages: 1 }));
    for (let i = 0; i < 27; i++) await collect(r.api.listEvents(WINDOW));
    expect(r.calls).toHaveLength(27);
    const err = await collect(r.api.listEvents(WINDOW)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetSkippedError);
    expect(r.calls).toHaveLength(27);
    r.clock.t = T0 + 5 * MIN;
    await collect(r.api.listEvents({ from: new Date(r.clock.t - HOUR), to: new Date(r.clock.t) }));
    expect(r.calls).toHaveLength(28);
  });

  it('share 0.1: 2 go out, the 3rd is refused (so never the 4th)', async () => {
    const r = eventsRig(() => reply(['x'], { page: 1, total: 1, total_pages: 1 }), {
      maxShare: 0.1,
    });
    await collect(r.api.listEvents(WINDOW));
    await collect(r.api.listEvents(WINDOW));
    await expect(collect(r.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    await expect(collect(r.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(r.calls).toHaveLength(2);
  });

  it('a multi-page walk stops at the budget mid-window: pages already read are yielded first', async () => {
    const r = eventsRig((call) => reply(['x'], { page: pageOf(call), total: 10, total_pages: 10 }));
    r.budget.record(T0 - 10_000, 0, 25, 'events');
    const seen: MappedEventsPage[] = [];
    const err = await (async () => {
      for await (const p of r.api.listEvents(WINDOW)) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(2);
    expect(err).toBeInstanceOf(BudgetSkippedError);
    expect(r.calls).toHaveLength(2);
  });

  it('the 1-hour window: 270 calls in the last hour (none in the last 5 minutes) refuse the next', () => {
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    for (let i = 0; i < 10; i++) b.record(T0 - (50 - i * 4) * MIN, 0, 27, 'events');
    expect(b.usage().find((u) => u.name === 'events-requests-5m')!.used).toBe(0);
    const d = b.check(0, 'events');
    expect(d.allowed).toBe(false);
    expect(d.waitMs).toBeGreaterThan(0);
    expect(d.waitMs).toBeLessThanOrEqual(HOUR);
    // 269 fit.
    const ok = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    ok.record(T0 - 30 * MIN, 0, 269, 'events');
    expect(ok.check(0, 'events').allowed).toBe(true);
  });

  it('the 24-hour window: 3,600 calls earlier today refuse the next; share 0.1 caps at 360', () => {
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    for (let h = 2; h < 14; h++) b.record(T0 - h * HOUR, 0, 300, 'events');
    expect(b.check(0, 'events').allowed).toBe(false);
    const dev = new BudgetTracker({ fleetSize: 500, maxShare: 0.1, now: () => T0 });
    for (let h = 2; h < 14; h++) dev.record(T0 - h * HOUR, 0, 30, 'events');
    expect(dev.check(0, 'events').allowed).toBe(false);
    // The bulk poll is not affected by either.
    expect(b.check(1, 'bulk').allowed).toBe(true);
    expect(dev.check(1, 'bulk').allowed).toBe(true);
  });
});

describe('QA errors', () => {
  const bulkOk: FakeReply = {
    body: {
      data: [{ asset_id: '1', success: false }],
      pagination: { total: 1, page: 1, limit: 500, total_pages: 1 },
    },
  };

  it('a 429 with a short Retry-After waits it, retries once, and pauses only the events group meanwhile', async () => {
    const r = eventsRig((_call, n) =>
      n === 1
        ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '5' })
        : reply(['x'], { page: 1, total: 1, total_pages: 1 }),
    );
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages).toHaveLength(1);
    expect(r.waits).toEqual([5_000]);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
  });

  it('a 429 on events never blocks the Asset List or the bulk poll; both still call DATOMS', async () => {
    const r = eventsRig((call) => {
      if (call.path.startsWith('/events')) {
        return errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '3600' });
      }
      if (call.path.startsWith('/assets')) {
        return {
          body: { data: [], pagination: { total: 0, page: 1, limit: 1000, total_pages: 0 } },
        };
      }
      return bulkOk;
    });
    await expect(collect(r.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    const before = r.calls.length;
    for await (const _ of r.api.walkFleet(undefined, 1)) void _;
    for await (const _ of r.api.walkAssets(1000)) void _;
    expect(r.calls.length).toBe(before + 2);
    expect(r.budget.blockedUntilMs('events')).toBe(T0 + HOUR);
  });

  it('504 on events: one call, no wait, DatomsWindowTooSlowError; a bulk 504 is still retried', async () => {
    const r = eventsRig((call) =>
      call.path.startsWith('/events') ? errorReply(504, 'GATEWAY_TIMEOUT') : errorReply(504, 'X'),
    );
    const err = await collect(r.api.listEvents(WINDOW)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsWindowTooSlowError);
    expect((err as Error).name).toBe('DatomsWindowTooSlowError');
    expect((err as DatomsApiError).kind).toBe('server');
    expect(r.calls).toHaveLength(1);
    expect(r.waits).toEqual([]);
    expect(r.callStore.records.map((c) => [c.endpoint, c.status])).toEqual([
      [ENDPOINT_EVENTS, 504],
    ]);
    // The no-retry rule is scoped to events: the bulk endpoint keeps its 5 tries on 504.
    await expect(collect(r.api.walkFleet(undefined, 1) as never)).rejects.toBeInstanceOf(
      DatomsApiError,
    );
    expect(r.calls.filter((c) => !c.path.startsWith('/events'))).toHaveLength(5);
  });

  it('502 backs off once (1 s with jitter) and then succeeds; two 502s end in a server error (2 tries)', async () => {
    // Updated after the security review (M1): an events page gets EVENTS_MAX_TRIES (2) tries, not the 5 of bulk.
    expect(EVENTS_MAX_TRIES).toBe(2);
    const r = eventsRig((_c, n) =>
      n === 1
        ? errorReply(502, 'BAD_GATEWAY')
        : reply(['x'], { page: 1, total: 1, total_pages: 1 }),
    );
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages).toHaveLength(1);
    expect((pages[0] as MappedEventsPage & { attempts: number }).attempts).toBe(2);
    expect(r.waits).toEqual([750]);
    const dead = eventsRig(() => errorReply(502, 'BAD_GATEWAY'));
    await expect(collect(dead.api.listEvents(WINDOW))).rejects.toMatchObject({
      name: 'DatomsApiError',
      status: 502,
      kind: 'server',
      endpoint: ENDPOINT_EVENTS,
      attempts: 2,
    });
    expect(dead.calls).toHaveLength(2);
    expect(dead.waits).toHaveLength(1);
    expect(dead.callStore.records.map((c) => c.status)).toEqual([502, 502]);
  });

  it('503 with Retry-After waits the longer of backoff and Retry-After, and pauses only events', async () => {
    const r = eventsRig((_c, n) =>
      n === 1
        ? errorReply(503, 'SERVICE_UNAVAILABLE', { 'retry-after': '30' })
        : reply(['x'], { page: 1, total: 1, total_pages: 1 }),
    );
    expect(await collect(r.api.listEvents(WINDOW))).toHaveLength(1);
    expect(r.waits).toEqual([30_000]);
    expect(r.budget.blockedUntilMs('events')).toBe(T0 + 30_000);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
  });

  it('403 is endpoint-scoped on events but shared on the bulk endpoint; 401 is shared on both', async () => {
    const r403 = eventsRig(() => errorReply(403, 'FORBIDDEN'));
    await expect(collect(r403.api.listEvents(WINDOW))).rejects.toMatchObject({
      status: 403,
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: ENDPOINT_EVENTS,
    });
    await expect(collect(r403.api.walkFleet(undefined, 1) as never)).rejects.toMatchObject({
      status: 403,
      authScope: 'all',
    });
    const r401 = eventsRig(() => errorReply(401, 'UNAUTHORIZED'));
    await expect(collect(r401.api.listEvents(WINDOW))).rejects.toMatchObject({
      status: 401,
      authScope: 'all',
      endpoint: ENDPOINT_EVENTS,
    });
    // A 403 on events does not pause any budget group.
    expect(r403.budget.blockedUntilMs('events')).toBe(0);
    expect(r403.budget.blockedUntilMs('bulk')).toBe(0);
  });

  it('the error message names no event text and no token', async () => {
    const r = eventsRig(() => errorReply(403, 'FORBIDDEN'));
    const err = (await collect(r.api.listEvents(WINDOW)).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(testConfig.token);
    expect(r.lines.join('\n')).not.toContain(testConfig.token);
  });

  it('our own request timeout on events is DatomsWindowTooSlowError (timedOut), one attempt, never retried', async () => {
    // Updated after the security review (M1): it used to be a network error retried 5 times, each spending the
    // events quota. A fetch that hangs until the DatomsHttp timeout (20 ms here) fires.
    let n = 0;
    const impl = ((_u: unknown, init?: RequestInit) => {
      n++;
      return new Promise((_ok, fail) => {
        init?.signal?.addEventListener('abort', () => fail(init.signal?.reason), { once: true });
      });
    }) as unknown as typeof fetch;
    const callStore = new InMemoryBudgetStore();
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, impl, 20),
      budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
      callStore,
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
      sleep: () => Promise.resolve(),
      retry: { random: () => 0.5 },
    });
    const err = await collect(api.listEvents(WINDOW)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsWindowTooSlowError);
    expect(err).toMatchObject({
      timedOut: true,
      status: 0,
      code: 'TIMEOUT',
      kind: 'server',
      endpoint: ENDPOINT_EVENTS,
      attempts: 1,
    });
    expect(n).toBe(1);
    // The one try is still recorded against the events quota (status 0).
    expect(callStore.records.map((c) => [c.endpoint, c.status])).toEqual([[ENDPOINT_EVENTS, 0]]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Re-QA after the two security rounds (2026-12-07): request building, pages_short, maxPages, readTo, the window
// echo, events outside the window, retries and attempts, the per-group slow-down.
// ---------------------------------------------------------------------------------------------------------------

const isoAt = (ms: number) => new Date(ms).toISOString();

/** A page with an optional `window` echo; events at `generatedAt` (default inside WINDOW). */
function echoReply(
  ids: string[],
  pagination: Record<string, unknown>,
  window?: Record<string, unknown>,
  generatedAt?: number,
): FakeReply {
  return {
    body: {
      success: true,
      data: ids.map((id) =>
        generatedAt === undefined ? ev(id) : raw({ id, generated_at: isoAt(generatedAt) }),
      ),
      pagination: { limit: 1000, total: ids.length, total_capped: false, ...pagination },
      ...(window ? { window } : {}),
    },
  };
}

type WalkPage = MappedEventsPage & { attempts: number; readTo: Date };

async function walkAll(
  api: DatomsApi,
  window: { from: Date; to: Date } = WINDOW,
  options: { maxPages?: number } = {},
): Promise<{ pages: WalkPage[]; error: unknown }> {
  const pages: WalkPage[] = [];
  try {
    for await (const p of api.listEvents(window, options)) pages.push(p);
    return { pages, error: undefined };
  } catch (error) {
    return { pages, error };
  }
}

describe('QA re-check: request building through listEvents', () => {
  it('every page: from and to in UTC with Z, page, limit=1000; never category; each key once; same window', async () => {
    const r = eventsRig((call) => reply(['x'], { page: pageOf(call), total: 3, total_pages: 3 }));
    // A window given in the Dubai offset is still sent in UTC.
    const dubai = {
      from: new Date('2026-10-18T15:00:00+04:00'),
      to: new Date('2026-10-18T16:00:00+04:00'),
    };
    await collect(r.api.listEvents(dubai));
    expect(r.calls).toHaveLength(3);
    for (const [i, c] of r.calls.entries()) {
      expect(c.method).toBe('GET');
      expect(c.path.startsWith('/events?')).toBe(true);
      const q = new URL(`https://x${c.path}`).searchParams;
      expect([...q.keys()]).toEqual(['from', 'to', 'page', 'limit']);
      expect(q.get('from')).toBe('2026-10-18T11:00:00.000Z');
      expect(q.get('to')).toBe('2026-10-18T12:00:00.000Z');
      expect(q.get('page')).toBe(String(i + 1));
      expect(q.get('limit')).toBe('1000');
      expect(q.has('category')).toBe(false);
    }
  });

  it('bad windows throw DatomsEventsWindowError before any request; the exact limits are accepted', async () => {
    const DAY = 24 * HOUR;
    const r = eventsRig(() => reply([], { page: 1, total: 0, total_pages: 0 }));
    const bad = [
      { from: new Date(T0), to: new Date(T0 - 1) }, // from after to
      { from: new Date(T0 - 31 * DAY - 1), to: new Date(T0) }, // 31 days + 1 ms
      { from: new Date(T0 - 365 * DAY - 1), to: new Date(T0 - 364 * DAY) }, // starts 365 days + 1 ms ago
      { from: new Date(Number.NaN), to: new Date(T0) },
      { from: new Date(T0 - HOUR), to: new Date(Number.NaN) },
    ];
    for (const w of bad) {
      const { error, pages } = await walkAll(r.api, w);
      expect(error).toMatchObject({ name: 'DatomsEventsWindowError' });
      expect(error).toBeInstanceOf(RangeError);
      expect(pages).toHaveLength(0);
    }
    expect(r.calls).toHaveLength(0);
    const good = [
      { from: new Date(T0), to: new Date(T0) }, // zero length
      { from: new Date(T0 - 31 * DAY), to: new Date(T0) }, // exactly 31 days
      { from: new Date(T0 - 365 * DAY), to: new Date(T0 - 364 * DAY) }, // starts exactly 365 days ago
      { from: new Date(T0 - HOUR), to: new Date(T0 + HOUR) }, // a `to` after now (DATOMS reads it as now)
    ];
    for (const w of good) expect((await walkAll(r.api, w)).error).toBeUndefined();
    expect(r.calls).toHaveLength(good.length);
  });
});

describe('QA re-check: DATOMS_LIVE=false', () => {
  it('a client built with live false refuses the events call before fetch is ever called', async () => {
    const f = fakeFetch(() => reply(['x'], { page: 1, total: 1, total_pages: 1 }));
    const callStore = new InMemoryBudgetStore();
    const api = new DatomsApi({
      client: new DatomsClient(
        createDatomsConfig(
          { baseUrl: testConfig.baseUrl, orgId: '20283', token: TEST_TOKEN, live: false },
          { extraAllowedHosts: ['datoms.test'] },
        ),
        f.impl,
      ),
      budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
      callStore,
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
      sleep: () => Promise.resolve(),
    });
    const { error } = await walkAll(api);
    expect(String((error as Error).message)).toMatch(/DATOMS_LIVE/);
    expect(f.calls).toHaveLength(0);
    // Observation: the refusal is still booked as one status-0 events call (see the QA report).
    expect(callStore.records.map((c) => [c.endpoint, c.status])).toEqual([[ENDPOINT_EVENTS, 0]]);
  });
});

describe('QA re-check: pages_short, mismatches and maxPages', () => {
  it('the page count grows on page 2, then page 3 is empty: pages_short (the largest count so far wins)', async () => {
    const r = eventsRig((call) => {
      const p = pageOf(call);
      return reply(p === 3 ? [] : ['x'], { page: p, total: 4, total_pages: p === 1 ? 2 : 4 });
    });
    const { pages, error } = await walkAll(r.api);
    expect(pages).toHaveLength(2);
    expect(error).toMatchObject({ reason: 'pages_short', pagesRead: 2, attempts: 1 });
    expect(r.calls).toHaveLength(3);
  });

  it('pages_short carries the attempts of the failing page (a 503, then the early empty page: 2)', async () => {
    const r = eventsRig((call, n) => {
      if (n === 2) return errorReply(503, 'SERVICE_UNAVAILABLE');
      const p = pageOf(call);
      return reply(p === 2 ? [] : ['x'], { page: p, total: 3, total_pages: 3 });
    });
    const { pages, error } = await walkAll(r.api);
    expect(pages.map((p) => p.attempts)).toEqual([1]);
    expect(error).toMatchObject({ reason: 'pages_short', pagesRead: 1, attempts: 2 });
  });

  it('page_mismatch on page 1 (DATOMS answers another page) and limit_mismatch: nothing yielded', async () => {
    for (const [pagination, reason] of [
      [{ page: 2, total: 3, total_pages: 3 }, 'page_mismatch'],
      [{ page: 1, limit: 999, total: 3, total_pages: 3 }, 'limit_mismatch'],
      [{ page: 1, limit: 1001, total: 3, total_pages: 3 }, 'limit_mismatch'],
    ] as const) {
      const r = eventsRig(() => reply(['x'], pagination));
      const { pages, error } = await walkAll(r.api);
      expect(pages).toHaveLength(0);
      expect(error).toMatchObject({ reason, pagesRead: 0, attempts: 1 });
      expect(r.calls).toHaveLength(1);
    }
  });

  it('maxPages: 1 to 100 only (RangeError, no request); 1 reads one page; 100 is the default', async () => {
    const r = eventsRig((call) => reply(['x'], { page: pageOf(call), total: 2, total_pages: 2 }));
    for (const maxPages of [0, -1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((await walkAll(r.api, WINDOW, { maxPages })).error).toBeInstanceOf(RangeError);
    }
    expect(r.calls).toHaveLength(0);
    const one = await walkAll(r.api, WINDOW, { maxPages: 1 });
    expect(one.pages).toHaveLength(1);
    expect(one.error).toMatchObject({ reason: 'page_cap', pagesRead: 1, attempts: 0 });
    expect(r.calls).toHaveLength(1);
    expect((await walkAll(r.api, WINDOW, { maxPages: 100 })).error).toBeUndefined();
  });
});

describe('QA re-check: readTo and the window echo', () => {
  const MIN10 = 10 * MIN;

  it('a poll window ending now, clamped by DATOMS: readTo is the smallest echoed `to` so far, page by page', async () => {
    const poll = { from: new Date(T0 - 15 * MIN), to: new Date(T0) };
    const echoTo = [T0 - 2 * MIN, T0 - 1 * MIN];
    const r = eventsRig((call) => {
      const p = pageOf(call);
      return echoReply(
        ['x'],
        { page: p, total_pages: 2 },
        { from: isoAt(poll.from.getTime()), to: isoAt(echoTo[p - 1]!) },
        T0 - 5 * MIN,
      );
    });
    const { pages, error } = await walkAll(r.api, poll);
    expect(error).toBeUndefined();
    expect(pages.map((p) => p.readTo.toISOString())).toEqual([
      isoAt(T0 - 2 * MIN),
      isoAt(T0 - 2 * MIN),
    ]);
  });

  it('a `to` in the future echoed as now: accepted, readTo = now; no echo: readTo = the requested `to`', async () => {
    const future = { from: new Date(T0 - HOUR), to: new Date(T0 + 5 * MIN) };
    const r = eventsRig(() =>
      echoReply(['x'], { page: 1, total_pages: 1 }, { from: isoAt(T0 - HOUR), to: isoAt(T0) }),
    );
    const { pages, error } = await walkAll(r.api, future);
    expect(error).toBeUndefined();
    expect(pages[0]!.readTo.toISOString()).toBe(isoAt(T0));
    const none = eventsRig(() => echoReply(['x'], { page: 1, total_pages: 1 }));
    expect((await walkAll(none.api)).pages[0]!.readTo.toISOString()).toBe(isoAt(T0));
  });

  it('a past window must come back whole: 2 s short is window_mismatch; within 1 s is accepted', async () => {
    const past = { from: new Date(T0 - 2 * HOUR), to: new Date(T0 - HOUR) };
    const at = (toMs: number) =>
      eventsRig(() =>
        echoReply(
          ['x'],
          { page: 1, total_pages: 1 },
          { from: isoAt(past.from.getTime()), to: isoAt(toMs) },
          T0 - 90 * MIN,
        ),
      );
    const short = await walkAll(at(past.to.getTime() - 2_000).api, past);
    expect(short.pages).toHaveLength(0);
    expect(short.error).toMatchObject({ reason: 'window_mismatch', pagesRead: 0, attempts: 1 });
    const near = await walkAll(at(past.to.getTime() - 500).api, past);
    expect(near.error).toBeUndefined();
    // readTo follows the echo even inside the tolerance (never later than asked).
    expect(near.pages[0]!.readTo.toISOString()).toBe(isoAt(past.to.getTime() - 500));
  });

  it.each([
    ['`to` later than asked by 2 s', 0, 2_000],
    ['`from` 2 s later than asked', 2_000, 0],
    ['`from` 2 s earlier than asked', -2_000, 0],
    ['a clamped `to` more than 10 minutes before now', 0, -(MIN10 + 1_000)],
  ] as const)('%s is window_mismatch', async (_label, fromShift, toShift) => {
    const poll = { from: new Date(T0 - 15 * MIN), to: new Date(T0) };
    const r = eventsRig(() =>
      echoReply(
        ['x'],
        { page: 1, total_pages: 1 },
        { from: isoAt(poll.from.getTime() + fromShift), to: isoAt(T0 + toShift) },
        T0 - 14 * MIN,
      ),
    );
    const { pages, error } = await walkAll(r.api, poll);
    expect(pages).toHaveLength(0);
    expect(error).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'window_mismatch',
    });
  });

  it('a clamped `to` before `from` is window_mismatch', async () => {
    const poll = { from: new Date(T0 - 2 * MIN), to: new Date(T0) };
    const r = eventsRig(() =>
      echoReply(
        [],
        { page: 1, total_pages: 0 },
        { from: isoAt(poll.from.getTime()), to: isoAt(T0 - 3 * MIN) },
      ),
    );
    expect((await walkAll(r.api, poll)).error).toMatchObject({ reason: 'window_mismatch' });
  });

  it('a mismatch on page 2 keeps page 1 (already yielded) and throws with pagesRead 1', async () => {
    // WINDOW ends at T0 = now, so a clamp of 30 minutes is beyond the 10-minute allowance.
    const r = eventsRig((call) => {
      const p = pageOf(call);
      return echoReply(
        ['x'],
        { page: p, total_pages: 2 },
        { from: isoAt(WINDOW.from.getTime()), to: isoAt(p === 1 ? T0 : T0 - HOUR / 2) },
      );
    });
    const { pages, error } = await walkAll(r.api);
    expect(pages).toHaveLength(1);
    expect(error).toMatchObject({ reason: 'window_mismatch', pagesRead: 1 });
  });

  it('an echo that is present but unreadable or partial is window_mismatch, not "no echo" (F1)', async () => {
    // docs/07 section 2.5 accepts a response with NO `window` key for now (TODO Q77). A key that is there but not a
    // whole pair of strict ISO instants fails closed.
    for (const window of [
      { from: '2026-10-18', to: isoAt(T0) },
      { from: isoAt(T0 - 3 * HOUR), to: 'now' },
      { from: isoAt(T0 - 3 * HOUR) },
    ]) {
      const r = eventsRig(() => echoReply(['x'], { page: 1, total_pages: 1 }, window));
      const { pages, error } = await walkAll(r.api);
      expect(pages).toHaveLength(0);
      expect(error).toMatchObject({
        name: 'DatomsEventsWalkIncompleteError',
        reason: 'window_mismatch',
        attempts: 1,
      });
    }
    // No `window` key: still accepted, readTo is the requested `to`.
    const r = eventsRig(() => echoReply(['x'], { page: 1, total_pages: 1 }));
    const { pages, error } = await walkAll(r.api);
    expect(error).toBeUndefined();
    expect(pages[0]!.readTo.toISOString()).toBe(isoAt(T0));
  });
});

describe('QA re-check: every event must be inside the window asked for', () => {
  const past = { from: new Date(T0 - 2 * HOUR), to: new Date(T0 - HOUR) };

  it.each([
    ['1,001 ms after `to`', T0 - HOUR + 1_001],
    ['1,001 ms before `from`', T0 - 2 * HOUR - 1_001],
    ['a day before `from`', T0 - 26 * HOUR],
  ] as const)(
    'an event %s is window_mismatch, with a matching echo and with none',
    async (_l, at) => {
      for (const echo of [
        { from: isoAt(past.from.getTime()), to: isoAt(past.to.getTime()) },
        undefined,
      ]) {
        const r = eventsRig(() => echoReply(['x'], { page: 1, total_pages: 1 }, echo, at));
        const { pages, error } = await walkAll(r.api, past);
        expect(pages).toHaveLength(0);
        expect(error).toMatchObject({ reason: 'window_mismatch', attempts: 1 });
      }
    },
  );

  it('an invalid event (unusable generated_at) is counted, not a window mismatch', async () => {
    const r = eventsRig(() => ({
      body: {
        data: [raw({ id: 'bad', generated_at: 'yesterday' }), ev('ok')],
        pagination: { page: 1, limit: 1000, total: 2, total_pages: 1, total_capped: false },
      },
    }));
    const { pages, error } = await walkAll(r.api);
    expect(error).toBeUndefined();
    expect(pages[0]).toMatchObject({ invalid: 1 });
    expect(pages[0]!.events.map((e) => e.externalId)).toEqual(['ok']);
  });
});

describe('QA re-check: tries and attempts', () => {
  it('two short 429s: 2 tries, then a DatomsApiError with attempts 2; only events is paused', async () => {
    const r = eventsRig(() => errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '2' }));
    const { error } = await walkAll(r.api);
    expect(error).toMatchObject({
      name: 'DatomsApiError',
      status: 429,
      endpoint: ENDPOINT_EVENTS,
      attempts: 2,
    });
    expect(r.calls).toHaveLength(2);
    expect(r.budget.blockedUntilMs('events')).toBeGreaterThan(0);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
  });

  it('a long Retry-After ends the page after one request: BudgetSkippedError with attempts 1', async () => {
    const r = eventsRig(() => errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '3600' }));
    const { error } = await walkAll(r.api);
    expect(error).toBeInstanceOf(BudgetSkippedError);
    expect(error).toMatchObject({ attempts: 1 });
    expect(r.calls).toHaveLength(1);
    // The next walk is refused by the pause before any request: attempts 0.
    const again = await walkAll(r.api);
    expect(again.error).toMatchObject({ name: 'BudgetSkippedError', attempts: 0 });
    expect(r.calls).toHaveLength(1);
  });

  it('400 and 401 are one attempt each, never retried', async () => {
    for (const [status, code] of [
      [400, 'VALIDATION_ERROR'],
      [401, 'UNAUTHORIZED'],
    ] as const) {
      const r = eventsRig(() => errorReply(status, code));
      const { error } = await walkAll(r.api);
      expect(error).toMatchObject({ status, attempts: 1 });
      expect(r.calls).toHaveLength(1);
    }
  });

  it('a 504 after a good page: page 1 kept (attempts 1), then DatomsWindowTooSlowError (attempts 1), no wait', async () => {
    const r = eventsRig((call) =>
      pageOf(call) === 2
        ? errorReply(504, 'GATEWAY_TIMEOUT')
        : reply(['x'], { page: 1, total: 2, total_pages: 2 }),
    );
    const { pages, error } = await walkAll(r.api);
    expect(pages.map((p) => p.attempts)).toEqual([1]);
    expect(error).toBeInstanceOf(DatomsWindowTooSlowError);
    expect(error).toMatchObject({ status: 504, timedOut: false, attempts: 1 });
    expect(r.calls).toHaveLength(2);
    expect(r.waits).toEqual([]);
  });

  it('the attempts of a walk add up to the HTTP requests sent (what the job counts against its tick budget)', async () => {
    const r = eventsRig((call, n) =>
      n === 2 || n === 4
        ? errorReply(503, 'SERVICE_UNAVAILABLE')
        : reply(['x'], { page: pageOf(call), total: 3, total_pages: 3 }),
    );
    const { pages, error } = await walkAll(r.api);
    expect(error).toBeUndefined();
    expect(pages.map((p) => p.attempts)).toEqual([1, 2, 2]);
    expect(pages.reduce((s, p) => s + p.attempts, 0)).toBe(r.calls.length);
  });
});

describe('QA re-check: the per-group slow-down', () => {
  it('events at 97% of its 5-minute cap: events 5x, bulk 1x, overall 5x; bulk use never slows events', () => {
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    b.record(T0 - MIN, 0, 29, 'events');
    expect(b.slowdownFactor('events')).toBe(5);
    expect(b.slowdownFactor('bulk')).toBe(1);
    expect(b.slowdownFactor('assets')).toBe(1);
    expect(b.slowdownFactor()).toBe(5);
    const busyBulk = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    busyBulk.record(T0 - 1_000, 0, 230, 'bulk'); // 230 of 240 requests a minute
    expect(busyBulk.slowdownFactor('bulk')).toBe(5);
    expect(busyBulk.slowdownFactor('events')).toBe(1);
  });

  it('DatomsApi.slowdownFactor passes the group through', () => {
    const r = eventsRig(() => reply([], { page: 1, total: 0, total_pages: 0 }));
    r.budget.record(T0 - MIN, 0, 25, 'events'); // 83%: 2x
    expect(r.api.slowdownFactor('events')).toBe(2);
    expect(r.api.slowdownFactor('bulk')).toBe(1);
  });
});
