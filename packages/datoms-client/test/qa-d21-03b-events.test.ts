import { describe, expect, it } from 'vitest';
import {
  BudgetSkippedError,
  BudgetTracker,
  DatomsApi,
  DatomsApiError,
  DatomsClient,
  DatomsNetworkError,
  DatomsWindowTooSlowError,
  ENDPOINT_EVENTS,
  EVENTS_TOTAL_CAP,
  EVENT_MAX_BYTES,
  EVENT_MESSAGE_MAX_CHARS,
  InMemoryPageSizeStore,
  mapEvent,
  mapEventsPage,
  type MappedEvent,
  type MappedEventsPage,
} from '../src/index.js';
import {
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

  it('the page window echo is parsed the same way, and an unreadable one is absent', () => {
    const p = (window: unknown) =>
      mapEventsPage(
        {
          data: [],
          pagination: { page: 1, limit: 1000, total: 0, total_pages: 0, total_capped: false },
          window,
        } as never,
        T0,
      ).window;
    expect(p({ from: '2026-10-18T14:00:00+04:00', to: '2026-10-18T12:00:00Z' })).toEqual({
      from: new Date('2026-10-18T10:00:00.000Z'),
      to: new Date('2026-10-18T12:00:00.000Z'),
    });
    expect(p({ from: 'x', to: '2026-10-18T12:00:00Z' })).toBeUndefined();
    expect(p({ from: 1, to: 2 })).toBeUndefined();
    expect(p(undefined)).toBeUndefined();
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
  it('total exactly 100,000 without the flag: every page says totalCapped, so the caller can split', async () => {
    const r = eventsRig((call) =>
      reply([`e${pageOf(call)}`], {
        page: pageOf(call),
        total: EVENTS_TOTAL_CAP,
        total_pages: 100,
        total_capped: false,
      }),
    );
    const it = r.api.listEvents(WINDOW);
    const first = (await it.next()).value as MappedEventsPage;
    const second = (await it.next()).value as MappedEventsPage;
    expect(first.totalCapped).toBe(true);
    expect(second.totalCapped).toBe(true);
    await it.return(undefined);
    expect(r.calls).toHaveLength(2);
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

  it('an empty page in the middle ends the walk, whatever total_pages says', async () => {
    const r = eventsRig((call) =>
      reply(pageOf(call) === 2 ? [] : ['x'], { page: pageOf(call), total: 30, total_pages: 5 }),
    );
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages).toHaveLength(2);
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

  it('total_pages smaller than the total implies: the walk trusts total_pages and stops', async () => {
    const r = eventsRig((call) =>
      reply(['x'], { page: pageOf(call), total: 5_000, total_pages: 1, total_capped: false }),
    );
    expect(await collect(r.api.listEvents(WINDOW))).toHaveLength(1);
    expect(r.calls).toHaveLength(1);
  });

  it('total_pages larger than the total implies: the walk reads on until a page is empty or the last', async () => {
    const r = eventsRig((call) =>
      reply(pageOf(call) <= 3 ? ['x'] : [], { page: pageOf(call), total: 1, total_pages: 4 }),
    );
    expect(await collect(r.api.listEvents(WINDOW))).toHaveLength(4);
    expect(r.calls).toHaveLength(4);
  });

  it('total_pages 0 with rows on page 1: one page, then stop (no second call)', async () => {
    const r = eventsRig(() => reply(['x'], { page: 1, total: 0, total_pages: 0 }));
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages[0]!.events).toHaveLength(1);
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
    const pages = await collect(api.listEvents(WINDOW));
    expect(f.calls).toHaveLength(100);
    expect(pages).toHaveLength(100);
    expect(lines).toContain('events walk hit the page cap');
    // QA finding: the walk ends without an error and the pages said totalCapped: false, so the caller cannot tell
    // this truncated walk from a complete one (it would advance readThrough). See the QA report.
    expect(pages.every((p) => !p.totalCapped)).toBe(true);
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

  it('502 backs off (1 s, 2 s with jitter) and then succeeds; five 502s end in a server error', async () => {
    const r = eventsRig((_c, n) =>
      n <= 2 ? errorReply(502, 'BAD_GATEWAY') : reply(['x'], { page: 1, total: 1, total_pages: 1 }),
    );
    expect(await collect(r.api.listEvents(WINDOW))).toHaveLength(1);
    expect(r.waits).toEqual([750, 1_500]);
    const dead = eventsRig(() => errorReply(502, 'BAD_GATEWAY'));
    await expect(collect(dead.api.listEvents(WINDOW))).rejects.toMatchObject({
      name: 'DatomsApiError',
      status: 502,
      kind: 'server',
      endpoint: ENDPOINT_EVENTS,
    });
    expect(dead.calls).toHaveLength(5);
    expect(dead.waits).toHaveLength(4);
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

  it('a client-side timeout (network error) on events is retried 5 times, not mapped to window-too-slow', async () => {
    // Documents current behaviour (QA observation): only a DATOMS 504 halves the window; our own 30 s timeout is a
    // network error, retried with backoff, every try spending the events quota.
    const impl = (() =>
      Promise.reject(
        new DOMException('The operation timed out.', 'TimeoutError'),
      )) as unknown as typeof fetch;
    const r = rig(impl);
    r.clock.t = T0;
    const err = await collect(r.api.listEvents(WINDOW)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsNetworkError);
    expect(err).not.toBeInstanceOf(DatomsWindowTooSlowError);
    expect(r.callStore.records).toHaveLength(5);
    expect(r.callStore.records.every((c) => c.status === 0 && c.endpoint === ENDPOINT_EVENTS)).toBe(
      true,
    );
  });
});
