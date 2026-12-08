import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  DEFAULT_FIXTURES,
  DatomsApi,
  DatomsClient,
  DatomsEventsWalkIncompleteError,
  DatomsNetworkError,
  DatomsWindowTooSlowError,
  EVENTS_MAX_TRIES,
  InMemoryPageSizeStore,
  createFixtureConfig,
  createFixtureFetch,
  eventsWindowEchoMatches,
  mapEvent,
  parseIsoInstant,
  redactFixtureEvents,
  type MappedEventsPage,
} from '../src/index.js';
import { DatomsHttp } from '../src/http.js';
import { fixtureRedactionKind } from '../scripts/record.js';
import { errorReply, fakeFetch, memoryLogger, testConfig, type FakeReply } from './helpers.js';

/** D21-03b security review: M1 (retries and timeouts), M2 (the walker), M4 (slow-down), L1 to L4. */

const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const HOUR = 3_600_000;
const WINDOW = { from: new Date(T0 - HOUR), to: new Date(T0) };
const iso = (d: Date) => d.toISOString();

const event = (id: string) => ({
  id,
  category: 'fault',
  trigger_type: 'violation',
  entity_type: 'asset',
  entity_id: '43512',
  generated_at: '2026-10-18T11:30:00.000Z',
  recorded_at: '2026-10-18T11:30:01.000Z',
  rule_template_name: null,
  message: '',
  rule_params: [],
});

function reply(
  ids: string[],
  pagination: { page: number; limit?: number; total_pages: number; total_capped?: boolean },
  window: { from: string; to: string } | null = { from: iso(WINDOW.from), to: iso(WINDOW.to) },
): FakeReply {
  return {
    body: {
      success: true,
      data: ids.map(event),
      pagination: {
        limit: 1000,
        total: ids.length,
        total_capped: false,
        ...pagination,
      },
      ...(window ? { window } : {}),
    },
  };
}

const pageOf = (path: string) => Number(new URL(`https://x${path}`).searchParams.get('page'));

function apiWith(fetchImpl: typeof fetch, timeoutMs?: number) {
  const { log, lines } = memoryLogger();
  const budget = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
  const api = new DatomsApi({
    client: new DatomsClient(testConfig, fetchImpl, timeoutMs),
    budget,
    pageSizes: new InMemoryPageSizeStore(),
    log,
    now: () => T0,
    sleep: () => Promise.resolve(),
    retry: { random: () => 0.5 },
  });
  return { api, budget, lines };
}

async function walk(
  api: DatomsApi,
  options: { maxPages?: number; startPage?: number } = {},
  window = WINDOW,
): Promise<{
  pages: (MappedEventsPage & { attempts: number; readTo: Date; last: boolean })[];
  error: unknown;
}> {
  const pages: (MappedEventsPage & { attempts: number; readTo: Date; last: boolean })[] = [];
  try {
    for await (const p of api.listEvents(window, options)) pages.push(p);
    return { pages, error: undefined };
  } catch (error) {
    return { pages, error };
  }
}

/** A fetch that never answers until its signal aborts (the request timeout). */
const hung = (() => {
  const calls = { n: 0 };
  const impl = ((_u: unknown, init?: RequestInit) => {
    calls.n++;
    return new Promise((_ok, fail) => {
      init?.signal?.addEventListener('abort', () => fail(init.signal?.reason));
    });
  }) as typeof fetch;
  return { impl, calls };
})();

describe('M1: retries and timeouts never multiply events calls', () => {
  it('at most EVENTS_MAX_TRIES (2) tries per page; the error carries the attempts', async () => {
    expect(EVENTS_MAX_TRIES).toBe(2);
    const f = fakeFetch(() => errorReply(502, 'BAD_GATEWAY'));
    const { api } = apiWith(f.impl);
    const { error } = await walk(api);
    expect(error).toMatchObject({ name: 'DatomsApiError', status: 502, attempts: 2 });
    expect(f.calls).toHaveLength(2);
  });

  it('a page reports the HTTP attempts it took', async () => {
    const f = fakeFetch((c, n) =>
      n === 1 ? errorReply(503, 'X') : reply(['a'], { page: pageOf(c.path), total_pages: 1 }),
    );
    const { api } = apiWith(f.impl);
    const { pages } = await walk(api);
    expect(pages.map((p) => p.attempts)).toEqual([2]);
  });

  it('a 504 is one attempt, never retried', async () => {
    const f = fakeFetch(() => errorReply(504, 'GATEWAY_TIMEOUT'));
    const { api } = apiWith(f.impl);
    const { error } = await walk(api);
    expect(error).toBeInstanceOf(DatomsWindowTooSlowError);
    expect(error).toMatchObject({ timedOut: false, status: 504, attempts: 1 });
    expect(f.calls).toHaveLength(1);
  });

  it('the 30 s request timeout: DatomsNetworkError.timedOut, and for events DatomsWindowTooSlowError, not retried', async () => {
    const http = new DatomsHttp(testConfig, hung.impl, 20);
    const raw = await http.request('GET', '/assets').catch((e: unknown) => e);
    expect(raw).toBeInstanceOf(DatomsNetworkError);
    expect((raw as DatomsNetworkError).timedOut).toBe(true);

    hung.calls.n = 0;
    const { api } = apiWith(hung.impl, 20);
    const { error } = await walk(api);
    expect(error).toBeInstanceOf(DatomsWindowTooSlowError);
    expect(error).toMatchObject({ timedOut: true, status: 0, code: 'TIMEOUT', attempts: 1 });
    expect(hung.calls.n).toBe(1);
  });

  it('a connection failure is not a timeout: retried once, then thrown with its attempts', async () => {
    let n = 0;
    const refused = (() => {
      n++;
      return Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
    }) as typeof fetch;
    const raw = await new DatomsHttp(testConfig, refused)
      .request('GET', '/assets')
      .catch((e: unknown) => e);
    expect((raw as DatomsNetworkError).timedOut).toBe(false);
    n = 0;
    const { api } = apiWith(refused);
    const { error } = await walk(api);
    expect(error).toMatchObject({ name: 'DatomsNetworkError', timedOut: false, attempts: 2 });
    expect(n).toBe(2);
  });

  it('a budget skip makes no request: attempts 0', async () => {
    const f = fakeFetch(() => reply([], { page: 1, total_pages: 0 }));
    const { api, budget } = apiWith(f.impl);
    budget.record(T0 - 1_000, 0, 27, 'events');
    const { error } = await walk(api);
    expect(error).toMatchObject({ name: 'BudgetSkippedError', attempts: 0 });
    expect(f.calls).toHaveLength(0);
  });
});

describe('M2: the page walker never reports a window it did not read whole as complete', () => {
  it('a capped page is the last one: the walk returns right after yielding it', async () => {
    const f = fakeFetch((c) =>
      reply(['a'], { page: pageOf(c.path), total_pages: 100, total_capped: true }),
    );
    const { api } = apiWith(f.impl);
    const { pages, error } = await walk(api);
    expect(error).toBeUndefined();
    expect(pages).toHaveLength(1);
    expect(pages[0]!.totalCapped).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  it('the page cap (maxPages) ends the walk with DatomsEventsWalkIncompleteError, after the allowed pages', async () => {
    const f = fakeFetch((c) =>
      reply([`e${pageOf(c.path)}`], { page: pageOf(c.path), total_pages: 3 }),
    );
    const { api } = apiWith(f.impl);
    const { pages, error } = await walk(api, { maxPages: 2 });
    expect(pages).toHaveLength(2);
    expect(error).toBeInstanceOf(DatomsEventsWalkIncompleteError);
    expect(error).toMatchObject({ reason: 'page_cap', pagesRead: 2, attempts: 0 });
    expect(f.calls).toHaveLength(2);
    // Within the cap, the same window is complete.
    const ok = await walk(apiWith(f.impl).api, { maxPages: 3 });
    expect(ok.error).toBeUndefined();
  });

  it('startPage resumes the same window at that page; maxPages counts this call (D21-03f re-check 3 M1)', async () => {
    const f = fakeFetch((c) =>
      reply([`e${pageOf(c.path)}`], { page: pageOf(c.path), total_pages: 5 }),
    );
    const { api } = apiWith(f.impl);
    const cut = await walk(api, { startPage: 3, maxPages: 2 });
    expect(f.calls.map((c) => pageOf(c.path))).toEqual([3, 4]);
    expect(cut.pages.map((p) => p.events[0]!.externalId)).toEqual(['e3', 'e4']);
    expect(cut.error).toMatchObject({ reason: 'page_cap', pagesRead: 2, attempts: 0 });
    // Resumed again at 5: the last page reported, so the walk is complete.
    const rest = await walk(api, { startPage: 5, maxPages: 2 });
    expect(rest.error).toBeUndefined();
    expect(rest.pages.map((p) => p.last)).toEqual([true]);
    // A window that has fewer pages now: an empty page past the end is the end of the walk.
    const f2 = fakeFetch((c) => reply([], { page: pageOf(c.path), total_pages: 2 }));
    const past = await walk(apiWith(f2.impl).api, { startPage: 4 });
    expect(past.error).toBeUndefined();
    expect(past.pages).toHaveLength(1);
  });

  it('startPage must be 1 to 100, and a walk never asks past page 100', async () => {
    const { api } = apiWith(fakeFetch(() => reply([], { page: 1, total_pages: 0 })).impl);
    for (const startPage of [0, 101, 2.5]) {
      expect((await walk(api, { startPage })).error).toBeInstanceOf(RangeError);
    }
    const f = fakeFetch((c) =>
      reply([`e${pageOf(c.path)}`], { page: pageOf(c.path), total_pages: 100 }),
    );
    const end = await walk(apiWith(f.impl).api, { startPage: 99, maxPages: 5 });
    expect(f.calls.map((c) => pageOf(c.path))).toEqual([99, 100]);
    expect(end.error).toBeUndefined();
  });

  it('maxPages must be 1 to 100', async () => {
    const { api } = apiWith(fakeFetch(() => reply([], { page: 1, total_pages: 0 })).impl);
    for (const maxPages of [0, 101, 1.5]) {
      expect((await walk(api, { maxPages })).error).toBeInstanceOf(RangeError);
    }
  });

  it.each([
    ['page_mismatch', (_p: number) => reply(['a'], { page: 1, total_pages: 3 }), 2],
    ['limit_mismatch', (p: number) => reply(['a'], { page: p, limit: 500, total_pages: 3 }), 1],
    [
      'pages_beyond_total',
      (p: number) => reply(['a'], { page: p, total_pages: p === 1 ? 2 : 1 }),
      2,
    ],
  ] as const)(
    '%s: the page is not yielded and the walk is incomplete',
    async (reason, answer, failingPage) => {
      const f = fakeFetch((c) => answer(pageOf(c.path)));
      const { api, lines } = apiWith(f.impl);
      const { pages, error } = await walk(api);
      expect(pages).toHaveLength(failingPage - 1);
      expect(error).toMatchObject({ name: 'DatomsEventsWalkIncompleteError', reason, attempts: 1 });
      expect(lines.join('\n')).toContain(reason);
    },
  );

  it('an empty page past the last one still ends the walk normally', async () => {
    const f = fakeFetch((c) => reply([], { page: pageOf(c.path), total_pages: 0 }));
    const { error, pages } = await walk(apiWith(f.impl).api);
    expect(error).toBeUndefined();
    expect(pages).toHaveLength(1);
  });
});

describe('L4: the window echo must be the window asked for', () => {
  it('a different from or to is window_mismatch', async () => {
    for (const echo of [
      { from: iso(new Date(T0 - 2 * HOUR)), to: iso(WINDOW.to) },
      { from: iso(WINDOW.from), to: iso(new Date(T0 - 30 * 60_000)) },
    ]) {
      const f = fakeFetch(() => reply(['a'], { page: 1, total_pages: 1 }, echo));
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(pages).toHaveLength(0);
      expect(error).toMatchObject({ reason: 'window_mismatch' });
    }
  });

  it('a `to` in the future clamped to now is accepted; no echo is accepted', () => {
    const future = { from: WINDOW.from, to: new Date(T0 + 5 * 60_000) };
    const clamped = { from: WINDOW.from, to: new Date(T0 - 2_000) };
    expect(eventsWindowEchoMatches(clamped, future, T0)).toBe(true);
    expect(
      eventsWindowEchoMatches({ from: WINDOW.from, to: new Date(T0 - HOUR / 2) }, future, T0),
    ).toBe(false);
    expect(eventsWindowEchoMatches(undefined, WINDOW, T0)).toBe(true);
    expect(
      eventsWindowEchoMatches({ from: new Date(T0 - HOUR + 500), to: WINDOW.to }, WINDOW, T0),
    ).toBe(true);
  });

  it('fixture mode echoes the requested window, so any window reads; a page past the recorded ones names its page', async () => {
    const fixtureApi = () =>
      new DatomsApi({
        client: new DatomsClient(
          createFixtureConfig(),
          createFixtureFetch(undefined, DEFAULT_FIXTURES),
        ),
        budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
        pageSizes: new InMemoryPageSizeStore(),
        now: () => T0,
      });
    // A window that holds every recorded event: the pages as recorded.
    const all = await walk(
      fixtureApi(),
      {},
      { from: new Date('2026-10-18T00:00:00.000Z'), to: new Date(T0) },
    );
    expect(all.error).toBeUndefined();
    expect(all.pages).toHaveLength(2);
    expect(all.pages.flatMap((p) => p.events)).toHaveLength(16);
    // Any other window: only its events (L-d), on page 1, and the walk is complete.
    const { pages, error } = await walk(
      fixtureApi(),
      {},
      { from: new Date(T0 - HOUR), to: new Date(T0) },
    );
    expect(error).toBeUndefined();
    expect(pages).toHaveLength(1);
    expect(pages[0]!.events.map((e) => e.occurredAt.toISOString()).sort()).toEqual([
      '2026-10-18T11:05:30.000Z',
      '2026-10-18T11:53:20.000Z',
    ]);
    const none = await walk(
      fixtureApi(),
      {},
      { from: new Date('2026-09-01T00:00:00.000Z'), to: new Date('2026-09-02T00:00:00.000Z') },
    );
    expect(none.error).toBeUndefined();
    expect(none.pages.flatMap((p) => p.events)).toHaveLength(0);
    const fetchImpl = createFixtureFetch(undefined, {
      ...DEFAULT_FIXTURES,
      eventPages: ['events-list-page1.json'],
    });
    const res = await fetchImpl(
      'https://api.datoms.io/v4/orgs/0/events?from=a&to=b&page=3&limit=1000',
    );
    const body = (await res.json()) as {
      data: unknown[];
      pagination: { page: number };
      window: object;
    };
    expect(body).toMatchObject({
      data: [],
      pagination: { page: 3 },
      window: { from: 'a', to: 'b' },
    });
  });
});

describe('L3: only strict ISO 8601 times with a zone', () => {
  it('parseIsoInstant', () => {
    expect(parseIsoInstant('2026-10-18T11:53:20.000Z')).toEqual(
      new Date('2026-10-18T11:53:20.000Z'),
    );
    expect(parseIsoInstant('2026-10-18T15:53:20+04:00')).toEqual(
      new Date('2026-10-18T11:53:20.000Z'),
    );
    for (const bad of [
      'Oct 18 2026 11:53:20',
      '2026-10-18T11:53:20',
      '2026-10-18',
      '2026-10-18 11:53:20Z',
      '2026-10-18T11:53Z',
      '2026-13-45T11:53:20Z',
      ' 2026-10-18T11:53:20Z',
      1760788400000,
    ]) {
      expect(parseIsoInstant(bad), String(bad)).toBeUndefined();
    }
  });

  it('an event whose generated_at has no zone is invalid; a recorded_at without one is absent', () => {
    const base = { ...event('1'), generated_at: '2026-10-18T11:00:00.000Z' };
    expect(mapEvent({ ...base, generated_at: '2026-10-18T11:00:00' }, T0)).toBeUndefined();
    expect(mapEvent({ ...base, recorded_at: 'Oct 18 2026' }, T0)!.event.recordedAt).toBeUndefined();
  });
});

describe('L1, L2: the HTTP layer', () => {
  it('L1: a network error names the path only, never the query', async () => {
    const refused = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    const err = (await new DatomsHttp(testConfig, refused)
      .request('GET', '/events?from=2026-10-18T11%3A00%3A00.000Z&to=x&page=1&limit=1000')
      .catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('GET /events failed');
    expect(err.message).not.toContain('from=');
  });

  it('L2: only the exact product paths; no fragment, percent-encoding or dot segment in the path', async () => {
    const f = fakeFetch(() => ({ body: { data: [] } }));
    const http = new DatomsHttp(testConfig, f.impl);
    for (const [method, path] of [
      ['POST', '/sites'],
      ['GET', '/sites/'],
      ['GET', '/sites/1270'],
      ['GET', '/assets/telemetry/latest/query'],
      ['POST', '/events'],
      ['POST', '/assets'],
      ['GET', '/assets/'],
      ['GET', '/events/'],
      ['GET', '/assets/../events'],
      ['GET', '/assets/%2e%2e/events'],
      ['GET', '/events%3Fx'],
      ['GET', '/events#frag'],
      ['GET', 'events'],
      ['GET', '/assets/1/data/' + 'latest/x'],
    ] as const) {
      await expect(http.request(method, path), `${method} ${path}`).rejects.toThrow(
        /Refusing|CLI-only/,
      );
    }
    expect(f.calls).toHaveLength(0);
    for (const [method, path] of [
      ['GET', '/assets?page=1&limit=1000&lifecycle_status=all'],
      ['GET', '/events?from=2026-10-18T11%3A00%3A00.000Z&to=x&page=1&limit=1000'],
      // D21-06: List Sites is a product path.
      ['GET', '/sites?page=1&limit=1000'],
      ['POST', '/assets/telemetry/latest/query'],
    ] as const) {
      await expect(
        http.request(method, path, method === 'POST' ? {} : undefined),
      ).resolves.toMatchObject({
        status: 200,
      });
    }
  });

  it('L2: the CLI options appear only in scripts/, src/http.ts and the tests', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repo = join(here, '..', '..', '..');
    const skip = new Set([
      'node_modules',
      'dist',
      '.cli-build',
      'build',
      '.turbo',
      'coverage',
      'fixtures',
      '.git',
      '.claude',
    ]);
    const files: string[] = [];
    const visit = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) visit(p);
        else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) files.push(p);
      }
    };
    visit(join(repo, 'apps'));
    visit(join(repo, 'packages'));
    const allowed = (r: string): boolean =>
      r.startsWith('packages/datoms-client/scripts/') ||
      r === 'packages/datoms-client/src/http.ts' ||
      r.startsWith('packages/datoms-client/test/');
    const offenders = files
      .map((f) => relative(repo, f).split(sep).join('/'))
      .filter((r) => !allowed(r))
      .filter((r) =>
        /allowCliOnlyEvents|allowPerAssetLatest/.test(readFileSync(join(repo, r), 'utf8')),
      );
    expect(offenders).toEqual([]);
    // A file scan of apps/ and packages/: slow under a full parallel test run, so a longer timeout.
  }, 60_000);
});

describe('M4: events use never slows the bulk poll', () => {
  it('with the events group at 85%, the bulk factor stays 1 and the events factor is 2 (logged with its group)', () => {
    const { api, budget, lines } = apiWith(fakeFetch(() => ({ body: {} })).impl);
    budget.record(T0 - 1_000, 0, 26, 'events'); // 26 of 30: 87% of the 5-minute cap
    expect(budget.usage().find((u) => u.name === 'events-requests-5m')!.fraction).toBeGreaterThan(
      0.85,
    );
    expect(api.slowdownFactor('bulk')).toBe(1);
    expect(api.slowdownFactor('events')).toBe(2);
    expect(
      lines.some((l) => l.includes('slowing polls down') && l.includes('"group":"events"')),
    ).toBe(true);
    expect(lines.some((l) => l.includes('"group":"bulk"'))).toBe(false);
  });
});

describe('D21-03b security re-check', () => {
  const at = (id: string, generatedAt: string) => ({ ...event(id), generated_at: generatedAt });
  const body = (
    rows: unknown[],
    pagination: { page: number; total_pages: number },
    window: { from: string; to: string } | null,
  ): FakeReply => ({
    body: {
      success: true,
      data: rows,
      pagination: { limit: 1000, total: rows.length, total_capped: false, ...pagination },
      ...(window ? { window } : {}),
    },
  });

  describe('N1: a past window must come back whole; readTo is how far DATOMS read', () => {
    it('a past window echoed 5 minutes short is window_mismatch', async () => {
      const past = { from: new Date(T0 - 3 * HOUR), to: new Date(T0 - 2 * HOUR) };
      const echo = { from: iso(past.from), to: iso(new Date(past.to.getTime() - 5 * 60_000)) };
      expect(eventsWindowEchoMatches({ from: past.from, to: new Date(echo.to) }, past, T0)).toBe(
        false,
      );
      const f = fakeFetch(() => body([], { page: 1, total_pages: 0 }, echo));
      const { pages, error } = await walk(apiWith(f.impl).api, {}, past);
      expect(pages).toHaveLength(0);
      expect(error).toMatchObject({
        name: 'DatomsEventsWalkIncompleteError',
        reason: 'window_mismatch',
      });
    });

    it('a poll window whose `to` is clamped to now yields readTo = the echoed `to`', async () => {
      const poll = { from: new Date(T0 - 15 * 60_000), to: new Date(T0 + 2 * 60_000) };
      const echo = { from: iso(poll.from), to: iso(new Date(T0 - 1_500)) };
      const f = fakeFetch((c) =>
        body(
          [at(`e${pageOf(c.path)}`, iso(new Date(T0 - 5 * 60_000)))],
          { page: pageOf(c.path), total_pages: 2 },
          pageOf(c.path) === 1 ? { from: echo.from, to: iso(poll.to) } : echo,
        ),
      );
      const { pages, error } = await walk(apiWith(f.impl).api, {}, poll);
      expect(error).toBeUndefined();
      // Page 1 echoed the requested `to`; page 2 the clamped one: readTo is the smallest so far.
      expect(pages.map((p) => p.readTo.toISOString())).toEqual([iso(poll.to), echo.to]);
    });

    it('no echo: readTo is the requested `to`', async () => {
      const f = fakeFetch(() => reply(['a'], { page: 1, total_pages: 1 }, null));
      const { pages } = await walk(apiWith(f.impl).api);
      expect(pages[0]!.readTo).toEqual(WINDOW.to);
    });
  });

  describe('N2: an early empty page or a shrinking page count is a short walk', () => {
    it('page 2 is empty while total_pages is 5', async () => {
      const f = fakeFetch((c) => {
        const p = pageOf(c.path);
        return reply(p === 1 ? ['a'] : [], { page: p, total_pages: 5 });
      });
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(pages).toHaveLength(1);
      expect(error).toMatchObject({
        name: 'DatomsEventsWalkIncompleteError',
        reason: 'pages_short',
        pagesRead: 1,
        attempts: 1,
      });
      expect(f.calls).toHaveLength(2);
    });

    it('total_pages shrinks from 5 to 2: the walk does not stop at page 2', async () => {
      const f = fakeFetch((c) => {
        const p = pageOf(c.path);
        return p <= 2
          ? reply([`e${p}`], { page: p, total_pages: p === 1 ? 5 : 2 })
          : reply([], { page: p, total_pages: 2 });
      });
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(pages).toHaveLength(2);
      expect(error).toMatchObject({ reason: 'pages_short', pagesRead: 2 });
      expect(f.calls).toHaveLength(3);
    });

    it('an empty first page with total_pages 0 is still a complete, empty window', async () => {
      const f = fakeFetch(() => reply([], { page: 1, total_pages: 0 }));
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(error).toBeUndefined();
      expect(pages).toHaveLength(1);
    });
  });

  describe('L-d: every event must be inside the window asked for', () => {
    it('an event outside [from - 1 s, to + 1 s] is window_mismatch, even with a matching echo', async () => {
      const outside = iso(new Date(WINDOW.from.getTime() - 5_000));
      const f = fakeFetch(() =>
        body(
          [at('a', iso(new Date(T0 - 60_000))), at('b', outside)],
          { page: 1, total_pages: 1 },
          {
            from: iso(WINDOW.from),
            to: iso(WINDOW.to),
          },
        ),
      );
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(pages).toHaveLength(0);
      expect(error).toMatchObject({ reason: 'window_mismatch' });
    });

    it('an event within 1 s of the edges is accepted', async () => {
      const f = fakeFetch(() =>
        body(
          [
            // Newest first, as DATOMS sorts (re-check 4 Low-3).
            at('b', iso(new Date(WINDOW.to.getTime() + 500))),
            at('a', iso(new Date(WINDOW.from.getTime() - 500))),
          ],
          { page: 1, total_pages: 1 },
          { from: iso(WINDOW.from), to: iso(WINDOW.to) },
        ),
      );
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(error).toBeUndefined();
      expect(pages[0]!.events).toHaveLength(2);
    });
  });

  describe('D21-03f re-check 4 Low-3: events must come newest first', () => {
    const t = (min: number) => iso(new Date(T0 - min * 60_000));
    const win = { from: iso(WINDOW.from), to: iso(WINDOW.to) };

    it('ties and a newest-first order pass, also across pages', async () => {
      const f = fakeFetch((c) =>
        pageOf(c.path) === 1
          ? body([at('a', t(1)), at('b', t(1)), at('c', t(5))], { page: 1, total_pages: 2 }, win)
          : body([at('d', t(5)), at('e', t(9))], { page: 2, total_pages: 2 }, win),
      );
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(error).toBeUndefined();
      expect(pages).toHaveLength(2);
    });

    it('an older event before a newer one on the same page is order_mismatch (no page yielded)', async () => {
      const f = fakeFetch(() =>
        body([at('a', t(5)), at('b', t(1))], { page: 1, total_pages: 1 }, win),
      );
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(pages).toHaveLength(0);
      expect(error).toBeInstanceOf(DatomsEventsWalkIncompleteError);
      expect(error).toMatchObject({ reason: 'order_mismatch', pagesRead: 0, attempts: 1 });
    });

    it('a page starting newer than the previous page ended is order_mismatch after the first page', async () => {
      const f = fakeFetch((c) =>
        pageOf(c.path) === 1
          ? body([at('a', t(1)), at('b', t(5))], { page: 1, total_pages: 2 }, win)
          : body([at('c', t(3))], { page: 2, total_pages: 2 }, win),
      );
      const { pages, error } = await walk(apiWith(f.impl).api);
      expect(pages).toHaveLength(1);
      expect(error).toMatchObject({ reason: 'order_mismatch', pagesRead: 1, attempts: 1 });
    });

    it('a resumed walk (startPage) checks from its first page on', async () => {
      const f = fakeFetch((c) =>
        body([at('x', t(9)), at('y', t(2))], { page: pageOf(c.path), total_pages: 3 }, win),
      );
      const { error } = await walk(apiWith(f.impl).api, { startPage: 3 });
      expect(error).toMatchObject({ reason: 'order_mismatch', pagesRead: 0 });
    });
  });

  describe('L-a, L-b: committed fixtures keep only documented keys and no free text unless shown', () => {
    const categories = new Map<string, string | null>([
      ['43512', '18'],
      ['70000', '999'],
    ]);
    const raw = (entityType: string, entityId: string) => ({
      id: '1',
      category: 'fault',
      trigger_type: 'violation',
      entity_type: entityType,
      entity_id: entityId,
      generated_at: '2026-10-18T11:00:00.000Z',
      recorded_at: '2026-10-18T11:00:01.000Z',
      rule_template_name: 'Fuel Low',
      message: 'Fuel low at the batching plant',
      rule_params: [{ param: 'fuel', value: 9, operator: 'lt', threshold: 10, unit: '%' }],
    });

    it('L-a: the body is rebuilt from its documented keys, scalars only; rows that are not objects go', () => {
      const out = redactFixtureEvents(
        {
          success: true,
          token: 'secret',
          data: [raw('asset', '43512'), 'text', null, 7, [1]],
          pagination: {
            page: 1,
            limit: 1000,
            total: 1,
            total_pages: 1,
            total_capped: false,
            cursor: 'x',
            nested: { a: 1 },
          },
          window: { from: '2026-10-18T00:00:00.000Z', to: { bad: true }, tz: 'Asia/Dubai' },
          debug: { sql: 'select' },
        },
        { assetCategoryIds: categories },
      ) as Record<string, unknown>;
      expect(Object.keys(out).sort()).toEqual(['data', 'pagination', 'success', 'window']);
      expect(out['pagination']).toEqual({
        page: 1,
        limit: 1000,
        total: 1,
        total_pages: 1,
        total_capped: false,
      });
      expect(out['window']).toEqual({ from: '2026-10-18T00:00:00.000Z', to: null });
      expect(out['data']).toHaveLength(1);
      // A single-event body keeps its shape; a refusal keeps its code and message only.
      const single = redactFixtureEvents(
        { success: true, data: raw('asset', '43512'), extra: 1 },
        { assetCategoryIds: categories },
      ) as Record<string, unknown>;
      expect(Object.keys(single).sort()).toEqual(['data', 'success']);
      expect(
        redactFixtureEvents(
          { success: false, error: { code: 'FORBIDDEN', message: 'no', trace: ['x'] } },
          { assetCategoryIds: categories },
        ),
      ).toEqual({ success: false, error: { code: 'FORBIDDEN', message: 'no' } });
    });

    it('L-b: an unreviewed category and a site event carry no free text; a reviewed one keeps it', () => {
      const out = redactFixtureEvents(
        { data: [raw('asset', '70000'), raw('site', '20283'), raw('asset', '43512')] },
        { assetCategoryIds: categories },
      ) as { data: Record<string, unknown>[] };
      for (const hidden of out.data.slice(0, 2)) {
        expect(hidden).toMatchObject({ message: '', rule_template_name: null });
        expect(hidden['rule_params']).toEqual([
          { param: 'fuel', value: 9, operator: null, threshold: 10, unit: null },
        ]);
      }
      expect(out.data[2]).toMatchObject({
        message: 'Fuel low at the batching plant',
        rule_template_name: 'Fuel Low',
      });
    });
  });

  describe('L-f: fixtures:redact picks the events redaction by endpoint or name', () => {
    it.each([
      // (The CLI-only events paths are not spelled out here: test/boundaries.test.ts forbids them outside scripts/.)
      ['events-list-recorded-page1.json', { endpoint: '/events' }, 'events'],
      ['events-list-recorded-page1.json', undefined, 'events'],
      ['recorded-window.json', { endpoint: '/events' }, 'events'],
      ['recorded-window.json', { endpoint: '/events?from=a&to=b' }, 'events'],
      ['events-list-page1.json', { endpoint: '/events', synthetic: true }, 'none'],
      ['assets-list.json', { endpoint: '/assets' }, 'coordinates'],
      ['bulk.json', { endpoint: '/assets/telemetry/latest/query' }, 'coordinates'],
      ['bulk.json', undefined, 'coordinates'],
    ] as const)('%s %j -> %s', (name, meta, kind) => {
      expect(fixtureRedactionKind(name, meta)).toBe(kind);
    });
  });

  it('nit: parseIsoInstant refuses an impossible UTC date instead of rolling it over', () => {
    expect(parseIsoInstant('2026-02-30T00:00:00Z')).toBeUndefined();
    expect(parseIsoInstant('2026-04-31T10:00:00.000Z')).toBeUndefined();
    expect(parseIsoInstant('2028-02-29T00:00:00Z')).toEqual(new Date('2028-02-29T00:00:00Z'));
    expect(parseIsoInstant('2026-03-01T01:00:00+04:00')).toEqual(
      new Date('2026-02-28T21:00:00.000Z'),
    );
  });
});
