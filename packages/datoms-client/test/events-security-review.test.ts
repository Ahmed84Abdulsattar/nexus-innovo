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
  type MappedEventsPage,
} from '../src/index.js';
import { DatomsHttp } from '../src/http.js';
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
  options: { maxPages?: number } = {},
  window = WINDOW,
): Promise<{ pages: (MappedEventsPage & { attempts: number })[]; error: unknown }> {
  const pages: (MappedEventsPage & { attempts: number })[] = [];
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
    const api = new DatomsApi({
      client: new DatomsClient(
        createFixtureConfig(),
        createFixtureFetch(undefined, DEFAULT_FIXTURES),
      ),
      budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 }),
      pageSizes: new InMemoryPageSizeStore(),
      now: () => T0,
    });
    const { pages, error } = await walk(
      api,
      {},
      { from: new Date(T0 - 15 * 60_000), to: new Date(T0) },
    );
    expect(error).toBeUndefined();
    expect(pages.flatMap((p) => p.events)).toHaveLength(16);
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
      ['GET', '/sites'],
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
