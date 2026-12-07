import { describe, expect, it } from 'vitest';
import {
  BudgetSkippedError,
  BudgetTracker,
  DEFAULT_FIXTURES,
  DatomsApi,
  DatomsApiError,
  DatomsClient,
  DatomsEventsWindowError,
  DatomsWindowTooSlowError,
  ENDPOINT_EVENTS,
  InMemoryBudgetStore,
  InMemoryPageSizeStore,
  createFixtureConfig,
  createFixtureFetch,
  type MappedEventsPage,
} from '../src/index.js';
import { DatomsHttp } from '../src/http.js';
import { errorReply, fakeFetch, rig, testConfig, type FakeReply } from './helpers.js';

/**
 * D21-03b: `DatomsApi.listEvents` (ADR 0015): the paging walker over `GET /events`, the `events` budget group, one
 * request at a time, the typed 504 and the endpoint-scoped 403.
 */

const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const HOUR = 3_600_000;
const WINDOW = { from: new Date(T0 - HOUR), to: new Date(T0) };

const event = (id: string, minutesAgo = 1) => ({
  id,
  category: 'fault',
  trigger_type: 'violation',
  entity_type: 'asset',
  entity_id: '43512',
  generated_at: new Date(T0 - minutesAgo * 60_000).toISOString(),
  recorded_at: new Date(T0 - minutesAgo * 60_000).toISOString(),
  rule_template_name: null,
  message: '',
  rule_params: [],
});

const page = (ids: string[], p: number, totalPages: number, extra: object = {}): FakeReply => ({
  body: {
    success: true,
    status: 'success',
    data: ids.map((id) => event(id)),
    pagination: {
      page: p,
      limit: 1000,
      total: totalPages * 2,
      total_pages: totalPages,
      total_capped: false,
      ...extra,
    },
    window: { from: WINDOW.from.toISOString(), to: WINDOW.to.toISOString() },
  },
  headers: { 'x-ratelimit-limit': '30', 'x-ratelimit-remaining': '20', 'x-ratelimit-reset': '10' },
});

/** The rig with its clock at T0 (the helper starts earlier). */
function eventsRig(handler: Parameters<typeof fakeFetch>[0], opts: { maxShare?: number } = {}) {
  const f = fakeFetch(handler);
  const r = rig(f.impl, opts);
  r.clock.t = T0;
  return { ...r, calls: f.calls };
}

async function collect<T extends MappedEventsPage>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const p of it) out.push(p);
  return out;
}

describe('listEvents: the paging walker', () => {
  it('reads every page of one fixed window, limit 1,000, and records each call in the events group', async () => {
    const r = eventsRig((call) => {
      const p = Number(new URL(`https://x${call.path}`).searchParams.get('page'));
      return page(p === 1 ? ['1', '2'] : ['3', '4'], p, 2);
    });
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages.flatMap((p) => p.events.map((e) => e.externalId))).toEqual(['1', '2', '3', '4']);
    // `last` marks the page after which the walk makes no request (D21-03e/03f security review L2).
    expect(pages.map((p) => p.last)).toEqual([false, true]);
    expect(r.calls).toHaveLength(2);
    for (const [i, call] of r.calls.entries()) {
      expect(call.method).toBe('GET');
      const url = new URL(`https://x${call.path}`);
      expect(url.pathname).toBe('/events');
      expect(url.searchParams.get('from')).toBe('2026-10-18T11:00:00.000Z');
      expect(url.searchParams.get('to')).toBe('2026-10-18T12:00:00.000Z'); // the same `to` on every page
      expect(url.searchParams.get('page')).toBe(String(i + 1));
      expect(url.searchParams.get('limit')).toBe('1000');
      expect(url.searchParams.has('category')).toBe(false);
    }
    expect(r.callStore.records.map((c) => [c.endpoint, c.mode, c.credits, c.page])).toEqual([
      [ENDPOINT_EVENTS, 'events', 0, 1],
      [ENDPOINT_EVENTS, 'events', 0, 2],
    ]);
    expect(r.budget.usage().find((u) => u.name === 'events-requests-5m')!.used).toBe(2);
    // Events spend no bulk credits.
    expect(r.budget.usage().find((u) => u.name === '1m')!.used).toBe(0);
  });

  it('the window is fixed when the walk starts: changing the Date objects passed in later changes nothing', async () => {
    const from = new Date(T0 - HOUR);
    const to = new Date(T0);
    const r = eventsRig((call) => {
      const p = Number(new URL(`https://x${call.path}`).searchParams.get('page'));
      return page(['x'], p, 2);
    });
    const it = r.api.listEvents({ from, to });
    await it.next();
    to.setTime(T0 + HOUR);
    await it.next();
    expect(new URL(`https://x${r.calls[1]!.path}`).searchParams.get('to')).toBe(
      '2026-10-18T12:00:00.000Z',
    );
  });

  it('a bad window throws before any request', async () => {
    const r = eventsRig(() => page([], 1, 0));
    await expect(
      collect(r.api.listEvents({ from: new Date(T0), to: new Date(T0 - 1) })),
    ).rejects.toBeInstanceOf(DatomsEventsWindowError);
    await expect(
      collect(r.api.listEvents({ from: new Date(T0 - 32 * 24 * HOUR), to: new Date(T0) })),
    ).rejects.toBeInstanceOf(DatomsEventsWindowError);
    expect(r.calls).toHaveLength(0);
    expect(r.callStore.records).toHaveLength(0);
  });

  it('stops on an empty window and on the last page; reports totalCapped on every page', async () => {
    const empty = eventsRig(() => page([], 1, 0));
    const emptyPages = await collect(empty.api.listEvents(WINDOW));
    expect(emptyPages.map((p) => p.last)).toEqual([true]);
    expect(empty.calls).toHaveLength(1);
    // An empty page before the reported last page is a short walk (security re-check N2), never a normal end.
    const short = eventsRig(() => page([], 1, 5));
    await expect(collect(short.api.listEvents(WINDOW))).rejects.toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'pages_short',
    });
    expect(short.calls).toHaveLength(1);

    const capped = eventsRig((call) => {
      const p = Number(new URL(`https://x${call.path}`).searchParams.get('page'));
      return page(['a'], p, 100, { total: 100_000, total_capped: true });
    });
    const it = capped.api.listEvents(WINDOW);
    const first = await it.next();
    expect((first.value as MappedEventsPage).totalCapped).toBe(true);
    expect((first.value as { last: boolean }).last).toBe(true);
    await it.return(undefined); // the caller splits the window and stops here
    expect(capped.calls).toHaveLength(1);
  });

  it('a response with no pagination is an error, never a silent one-page window', async () => {
    const r = eventsRig(() => ({ body: { success: true, data: [event('1')] } }));
    await expect(collect(r.api.listEvents(WINDOW))).rejects.toMatchObject({
      name: 'DatomsApiError',
      code: 'MISSING_PAGINATION',
    });
  });

  it('counts invalid events and dropped elements per page, and logs counts only, never the text', async () => {
    const r = eventsRig(() => ({
      body: {
        data: [
          { ...event('ok'), message: 'secret place text', rule_params: [{ param: '' }] },
          { ...event('bad id') },
        ],
        pagination: { page: 1, limit: 1000, total: 2, total_pages: 1, total_capped: false },
      },
    }));
    const [p] = await collect(r.api.listEvents(WINDOW));
    expect(p).toMatchObject({ invalid: 1, paramsDropped: 1, totalCapped: false });
    expect(r.lines.join('\n')).not.toContain('secret place text');
  });

  it('aborting between pages stops the walk: no further call', async () => {
    const ac = new AbortController();
    const r = eventsRig((call) => {
      const p = Number(new URL(`https://x${call.path}`).searchParams.get('page'));
      return page(['x'], p, 3);
    });
    const it = r.api.listEvents(WINDOW, { signal: ac.signal });
    await it.next();
    ac.abort();
    await expect(it.next()).rejects.toThrow();
    expect(r.calls).toHaveLength(1);
  });
});

describe('listEvents: errors', () => {
  it('504: a typed DatomsWindowTooSlowError at once, never retried (the job halves the window)', async () => {
    const r = eventsRig(() => errorReply(504, 'GATEWAY_TIMEOUT'));
    const err = await collect(r.api.listEvents(WINDOW)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsWindowTooSlowError);
    expect(err).toBeInstanceOf(DatomsApiError);
    expect(err).toMatchObject({
      name: 'DatomsWindowTooSlowError',
      status: 504,
      endpoint: ENDPOINT_EVENTS,
    });
    expect(r.calls).toHaveLength(1);
    expect(r.waits).toEqual([]);
  });

  it('403 (no events_read): endpoint-scoped auth error that must not trip the shared auth pause', async () => {
    const r = eventsRig(() => errorReply(403, 'FORBIDDEN'));
    const err = (await collect(r.api.listEvents(WINDOW)).catch(
      (e: unknown) => e,
    )) as DatomsApiError;
    expect(err).toBeInstanceOf(DatomsApiError);
    expect(err).toMatchObject({
      name: 'DatomsApiError',
      status: 403,
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: ENDPOINT_EVENTS,
    });
    // The worker's rule (`isSharedAuthFailure`, apps/worker/src/poll/live-poller.ts): name, kind and authScope.
    const shared =
      err.name === 'DatomsApiError' && err.kind === 'auth' && err.authScope !== 'endpoint';
    expect(shared).toBe(false);
    expect(r.calls).toHaveLength(1); // never retried
  });

  it('401: auth error that pauses every DATOMS job; 400: validation, never retried', async () => {
    const r401 = eventsRig(() => errorReply(401, 'UNAUTHORIZED'));
    await expect(collect(r401.api.listEvents(WINDOW))).rejects.toMatchObject({
      kind: 'auth',
      authScope: 'all',
    });
    const r400 = eventsRig(() => errorReply(400, 'VALIDATION_ERROR'));
    await expect(collect(r400.api.listEvents(WINDOW))).rejects.toMatchObject({
      kind: 'validation',
    });
    expect(r401.calls).toHaveLength(1);
    expect(r400.calls).toHaveLength(1);
  });

  it('503 is retried once (2 tries at most), every try counted against the events quota and in attempts', async () => {
    const r = eventsRig((_, n) =>
      n < 2 ? errorReply(503, 'SERVICE_UNAVAILABLE') : page(['1'], 1, 1),
    );
    const pages = await collect(r.api.listEvents(WINDOW));
    expect(pages[0]!.events).toHaveLength(1);
    expect(pages[0]!.attempts).toBe(2);
    expect(r.calls).toHaveLength(2);
    expect(r.budget.usage().find((u) => u.name === 'events-requests-5m')!.used).toBe(2);
  });

  it('a 429 on events pauses only the events group: the bulk poll stays callable', async () => {
    const r = eventsRig((call) =>
      call.path.startsWith('/events')
        ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '600' })
        : {
            body: {
              data: [{ asset_id: '1', success: false }],
              pagination: { total: 1, page: 1, limit: 500, total_pages: 1 },
            },
          },
    );
    await expect(collect(r.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(r.budget.blockedUntilMs('events')).toBe(T0 + 600_000);
    expect(r.budget.check(0, 'events').allowed).toBe(false);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
    expect(r.budget.check(1, 'bulk').allowed).toBe(true);
    const bulk = [];
    for await (const p of r.api.walkFleet(undefined, 1)) bulk.push(p);
    expect(bulk).toHaveLength(1);
    // And the next events walk waits for the pause (skips the tick) without calling DATOMS.
    const before = r.calls.length;
    await expect(collect(r.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(r.calls).toHaveLength(before);
  });

  it('the budget refuses an events call once 90% of the 5-minute cap is used (share 1.0 and 0.1)', async () => {
    const full = eventsRig(() => page(['1'], 1, 1));
    full.budget.record(T0 - 1_000, 0, 27, 'events');
    await expect(collect(full.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    const dev = eventsRig(() => page(['1'], 1, 1), { maxShare: 0.1 });
    dev.budget.record(T0 - 1_000, 0, 2, 'events');
    await expect(collect(dev.api.listEvents(WINDOW))).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(full.calls).toHaveLength(0);
    expect(dev.calls).toHaveLength(0);
  });

  it('the server headers are the truth: Remaining 0 waits for the Reset of the tightest window', async () => {
    const r = eventsRig(() => ({
      ...page(['1'], 1, 1),
      headers: {
        'x-ratelimit-limit': '30',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1800',
      },
    }));
    await collect(r.api.listEvents(WINDOW));
    expect(r.budget.check(0, 'events')).toMatchObject({ allowed: false, waitMs: 1_800_000 });
    expect(r.budget.check(1, 'bulk').allowed).toBe(true);
  });
});

describe('listEvents: one events request at a time', () => {
  it('two walks at once never have two requests in flight', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const f = fakeFetch(async (call) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const p = Number(new URL(`https://x${call.path}`).searchParams.get('page'));
      return page([`e${p}`], p, 2);
    });
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
    });
    const [a, b] = await Promise.all([
      collect(api.listEvents(WINDOW)),
      collect(api.listEvents(WINDOW)),
    ]);
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(f.calls).toHaveLength(4);
    expect(maxInFlight).toBe(1);
  });

  it('a walk waiting for the slot stops when its signal aborts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fakeFetch(async () => {
      await gate;
      return page(['1'], 1, 1);
    });
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
    });
    const first = collect(api.listEvents(WINDOW));
    await new Promise((r) => setTimeout(r, 0));
    const ac = new AbortController();
    const second = collect(api.listEvents(WINDOW, { signal: ac.signal }));
    ac.abort();
    await expect(second).rejects.toThrow();
    release();
    await expect(first).resolves.toHaveLength(1);
    expect(f.calls).toHaveLength(1);
    // The slot is free again.
    await expect(collect(api.listEvents(WINDOW))).resolves.toHaveLength(1);
  });
});

describe('the CLI-only events paths are refused for the product (ADR 0015 section 1, P21)', () => {
  // Built in pieces: only the CLI scripts may spell these paths out (test/boundaries.test.ts).
  const p = (...parts: string[]): string => ['', ...parts].join('/');
  it.each([
    p('assets', '13727', 'events') + '?from=x',
    p('sites', '4127', 'events'),
    p('events', '8412093'),
    p('assets', 'a-b', 'events'),
  ])('DatomsHttp refuses %s unless the CLI allows it', async (path) => {
    const f = fakeFetch(() => page([], 1, 0));
    const http = new DatomsHttp(testConfig, f.impl);
    await expect(http.request('GET', path)).rejects.toThrow(/CLI-only/);
    const cli = new DatomsHttp(testConfig, f.impl, undefined, { allowCliOnlyEvents: true });
    await expect(cli.request('GET', path)).resolves.toMatchObject({ status: 200 });
    expect(f.calls).toHaveLength(1);
  });

  it('the organisation-wide list is allowed', async () => {
    const f = fakeFetch(() => page([], 1, 0));
    const http = new DatomsHttp(testConfig, f.impl);
    await expect(
      http.request('GET', '/events?from=a&to=b&page=1&limit=1000'),
    ).resolves.toMatchObject({
      status: 200,
    });
  });
});

describe('fixture mode: GET /events from the synthetic fixtures', () => {
  function fixtureApi(eventPages?: readonly string[]) {
    const budget = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    const callStore = new InMemoryBudgetStore();
    const fetchImpl = createFixtureFetch(undefined, {
      ...DEFAULT_FIXTURES,
      ...(eventPages ? { eventPages } : {}),
    });
    const api = new DatomsApi({
      client: new DatomsClient(createFixtureConfig(), fetchImpl),
      budget,
      callStore,
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
      retry: { random: () => 0.5 },
      sleep: () => Promise.resolve(),
    });
    return { api, callStore };
  }
  const window = {
    from: new Date('2026-10-18T00:00:00.000Z'),
    to: new Date('2026-10-18T12:00:00.000Z'),
  };

  it('pages by the page query parameter: 2 pages, 16 rows, one duplicate across pages', async () => {
    const { api, callStore } = fixtureApi();
    const pages = await collect(api.listEvents(window));
    expect(pages).toHaveLength(2);
    const ids = pages.flatMap((p) => p.events.map((e) => e.externalId));
    expect(ids).toHaveLength(16);
    expect(new Set(ids).size).toBe(15);
    expect(callStore.records.every((c) => c.endpoint === ENDPOINT_EVENTS && c.credits === 0)).toBe(
      true,
    );
  });

  it('the capped, empty and 403 fixtures', async () => {
    const capped = await collect(fixtureApi(['events-list-capped.json']).api.listEvents(window));
    expect(capped[0]!.totalCapped).toBe(true);
    const empty = await collect(fixtureApi(['events-list-empty.json']).api.listEvents(window));
    expect(empty).toHaveLength(1);
    expect(empty[0]!.events).toEqual([]);
    await expect(
      collect(fixtureApi(['events-403.json']).api.listEvents(window)),
    ).rejects.toMatchObject({ status: 403, authScope: 'endpoint', endpoint: ENDPOINT_EVENTS });
  });

  it('an events page file name is checked like every fixture name', () => {
    expect(() =>
      createFixtureFetch(undefined, { ...DEFAULT_FIXTURES, eventPages: ['../x.json'] }),
    ).toThrow(/fixture/);
  });
});
