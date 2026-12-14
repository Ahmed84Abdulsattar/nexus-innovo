import { describe, expect, it } from 'vitest';
import {
  BudgetSkippedError,
  BudgetTracker,
  DEFAULT_FIXTURES,
  DatomsApi,
  DatomsApiError,
  DatomsClient,
  ENDPOINT_SITES,
  InMemoryBudgetStore,
  InMemoryPageSizeStore,
  MAX_CATALOGUE_SITES,
  REQUEST_WINDOWS,
  SITES_MAX_TRIES,
  createDatomsConfig,
  createFixtureConfig,
  createFixtureFetch,
} from '../src/index.js';
import { TEST_TOKEN, errorReply, fakeFetch, rig, testConfig, type FakeReply } from './helpers.js';

/**
 * D21-06b: `DatomsApi.listSites` (docs/07 section 2.4): the paging walker over `GET /sites`, the `sites` budget group,
 * at most 2 tries a page, completeness, the endpoint-scoped 403.
 */

const site = (id: string) => ({
  id,
  name: `Site ${id}`,
  category_id: 12,
  category_name: 'Water Treatment Plant',
  latitude: null,
  longitude: null,
});

const page = (
  ids: string[],
  p: number,
  totalPages: number,
  total: number,
  extra: object = {},
): FakeReply => ({
  body: {
    success: true,
    status: 'success',
    data: ids.map(site),
    pagination: { total, page: p, limit: 1000, total_pages: totalPages, ...extra },
  },
  headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '50', 'x-ratelimit-reset': '30' },
});

const pageOf = (path: string): number =>
  Number(new URL(`https://x${path}`).searchParams.get('page'));

function sitesRig(handler: Parameters<typeof fakeFetch>[0], opts: { maxShare?: number } = {}) {
  const f = fakeFetch(handler);
  return { ...rig(f.impl, opts), calls: f.calls };
}

describe('listSites: the paging walker', () => {
  it('reads every page with limit 1,000 and records each call in the sites group, no credits', async () => {
    const r = sitesRig((call) => {
      const p = pageOf(call.path);
      return p === 1 ? page(['1', '2'], 1, 2, 3) : page(['3'], 2, 2, 3);
    });
    const out = await r.api.listSites();
    expect(out).toMatchObject({ total: 3, complete: true, invalidRows: 0, capped: false });
    expect(out.sites.map((s) => s.externalId)).toEqual(['1', '2', '3']);
    expect(out).not.toHaveProperty('incompleteReason');
    expect(r.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/sites?page=1&limit=1000'],
      ['GET', '/sites?page=2&limit=1000'],
    ]);
    expect(r.callStore.records.map((c) => [c.endpoint, c.mode, c.credits, c.page])).toEqual([
      [ENDPOINT_SITES, 'sites', 0, 1],
      [ENDPOINT_SITES, 'sites', 0, 2],
    ]);
    expect(r.budget.usage().find((u) => u.name === 'sites-requests-1m')!.used).toBe(2);
    expect(r.budget.usage().find((u) => u.name === 'assets-requests-1m')!.used).toBe(0);
    expect(r.budget.usage().find((u) => u.name === '1m')!.used).toBe(0);
  });

  it('an empty list (total 0, total_pages 0) is one call and complete', async () => {
    const r = sitesRig(() => page([], 1, 0, 0));
    expect(await r.api.listSites()).toMatchObject({ sites: [], total: 0, complete: true });
    expect(r.calls).toHaveLength(1);
  });

  it('serves the synthetic fixtures: two pages, a complete walk (5 of 5)', async () => {
    const api = new DatomsApi({
      client: new DatomsClient(createFixtureConfig(), createFixtureFetch()),
      budget: new BudgetTracker({ fleetSize: 22, maxShare: 1 }),
      pageSizes: new InMemoryPageSizeStore(),
    });
    const out = await api.listSites();
    expect(out.sites.map((s) => s.externalId)).toEqual([
      '4133',
      '4130',
      '4127',
      '1270',
      '3f6c1a2e-8b4d-4c1e-9a7f-2d5e6b7c8d90',
    ]);
    expect(out).toMatchObject({ total: 5, invalidRows: 0, complete: true, capped: false });
    expect(out.sites.find((s) => s.externalId === '4127')).toEqual({
      externalId: '4127',
      name: 'Pune WTP',
      siteTypeId: '12',
      siteTypeName: 'Water Treatment Plant',
      latitude: 18.52,
      longitude: 73.857,
    });
  });

  it('the invalid-row, empty and 403 fixtures', async () => {
    const make = (sitePages: string[]) =>
      new DatomsApi({
        client: new DatomsClient(
          createFixtureConfig(),
          createFixtureFetch(undefined, { ...DEFAULT_FIXTURES, sitePages }),
        ),
        budget: new BudgetTracker({ fleetSize: 22, maxShare: 1 }),
        pageSizes: new InMemoryPageSizeStore(),
      });
    // The invalid id is dropped and counted: the walk lists 1 of 2 and is incomplete.
    const invalid = await make(['sites-list-invalid-row.json']).listSites();
    expect(invalid.sites.map((s) => s.externalId)).toEqual(['4127']);
    expect(invalid).toMatchObject({ total: 2, invalidRows: 1, complete: false, capped: false });
    expect(await make(['sites-list-empty.json']).listSites()).toMatchObject({
      sites: [],
      total: 0,
      complete: true,
    });
    const err = (await make(['sites-403.json'])
      .listSites()
      .catch((e: unknown) => e)) as DatomsApiError;
    expect(err).toBeInstanceOf(DatomsApiError);
    expect(err).toMatchObject({ status: 403, kind: 'auth', authScope: 'endpoint' });
  });
});

describe('listSites: completeness', () => {
  it('a duplicate id never stands in for a missing site', async () => {
    const r = sitesRig(() => page(['1', '1', '2'], 1, 1, 3));
    const out = await r.api.listSites();
    expect(out.sites.map((s) => s.externalId)).toEqual(['1', '2']);
    expect(out.complete).toBe(false);
  });

  it('fewer sites than the total is incomplete', async () => {
    const r = sitesRig(() => page(['1', '2'], 1, 1, 3));
    expect((await r.api.listSites()).complete).toBe(false);
  });

  it('an invalid row is dropped, counted, and makes the walk incomplete', async () => {
    const r = sitesRig(() => ({
      body: {
        data: [site('1'), { ...site('x'), id: 'bad id' }],
        pagination: { total: 2, page: 1, limit: 1000, total_pages: 1 },
      },
    }));
    const out = await r.api.listSites();
    expect(out).toMatchObject({ invalidRows: 1, complete: false });
    expect(out.sites.map((s) => s.externalId)).toEqual(['1']);
    expect(r.lines.some((l) => l.includes('invalid rows') && l.includes('"invalidRows":1'))).toBe(
      true,
    );
    // Counts only: never a name.
    expect(r.lines.join('\n')).not.toContain('Site 1');
  });

  it.each([
    ['missing_pagination', { pagination: undefined }],
    ['page_mismatch', { pagination: { total: 2, page: 2, limit: 1000, total_pages: 1 } }],
    ['limit_mismatch', { pagination: { total: 2, page: 1, limit: 500, total_pages: 1 } }],
  ])('%s: the page is not used and the walk is incomplete', async (reason, override) => {
    const r = sitesRig(() => ({
      body: { data: [site('1'), site('2')], ...override },
    }));
    const out = await r.api.listSites();
    expect(out).toMatchObject({ complete: false, incompleteReason: reason, sites: [] });
    expect(r.calls).toHaveLength(1);
  });

  it('total_changed: the list changed between pages', async () => {
    const r = sitesRig((call) =>
      pageOf(call.path) === 1 ? page(['1'], 1, 2, 2) : page(['2'], 2, 2, 3),
    );
    const out = await r.api.listSites();
    expect(out).toMatchObject({ complete: false, incompleteReason: 'total_changed', total: 2 });
    expect(out.sites.map((s) => s.externalId)).toEqual(['1']);
  });

  it('pages_short: an empty page before the last one', async () => {
    const r = sitesRig((call) =>
      pageOf(call.path) === 1 ? page(['1'], 1, 3, 3) : page([], 2, 3, 3),
    );
    const out = await r.api.listSites();
    expect(out).toMatchObject({ complete: false, incompleteReason: 'pages_short' });
    expect(r.calls).toHaveLength(2);
  });

  it(`more than ${MAX_CATALOGUE_SITES} sites: capped after the first page, no more calls`, async () => {
    const r = sitesRig(() => page(['1', '2'], 1, 6, MAX_CATALOGUE_SITES + 1));
    const out = await r.api.listSites();
    expect(out).toMatchObject({ capped: true, complete: false, total: MAX_CATALOGUE_SITES + 1 });
    expect(out.sites).toHaveLength(2);
    expect(r.calls).toHaveLength(1);
  });

  it('a server that reports absurd pagination stops at the page cap', async () => {
    const r = sitesRig((call) => page([`s${pageOf(call.path)}`], pageOf(call.path), 99, 5));
    const out = await r.api.listSites();
    expect(out).toMatchObject({ capped: true, complete: false });
    expect(r.calls).toHaveLength(Math.ceil(MAX_CATALOGUE_SITES / 1000));
  });
});

describe('listSites: errors and tries', () => {
  it('403 (no sites read permission): endpoint-scoped auth error, never retried', async () => {
    const r = sitesRig(() => errorReply(403, 'FORBIDDEN'));
    const err = (await r.api.listSites().catch((e: unknown) => e)) as DatomsApiError;
    expect(err).toBeInstanceOf(DatomsApiError);
    expect(err).toMatchObject({
      name: 'DatomsApiError',
      status: 403,
      code: 'FORBIDDEN',
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: ENDPOINT_SITES,
    });
    expect(r.calls).toHaveLength(1);
    // The pause of every DATOMS job is not this error's business: no group is blocked.
    expect(r.budget.check(0, 'assets').allowed).toBe(true);
    expect(r.budget.check(1, 'bulk').allowed).toBe(true);
  });

  it('401 stays the global auth error; 400 is a bug; neither is retried', async () => {
    const a = sitesRig(() => errorReply(401, 'UNAUTHORIZED'));
    await expect(a.api.listSites()).rejects.toMatchObject({
      kind: 'auth',
      authScope: 'all',
      endpoint: ENDPOINT_SITES,
    });
    expect(a.calls).toHaveLength(1);
    const b = sitesRig(() => errorReply(400, 'VALIDATION_ERROR'));
    await expect(b.api.listSites()).rejects.toMatchObject({
      kind: 'validation',
      status: 400,
      authScope: undefined,
    });
    expect(b.calls).toHaveLength(1);
  });

  it.each([429, 502, 503])('a %s is tried once more, at most %s tries in all', async (status) => {
    expect(SITES_MAX_TRIES).toBe(2);
    const r = sitesRig(() =>
      errorReply(status, 'X', status === 429 ? { 'retry-after': '2' } : undefined),
    );
    await expect(r.api.listSites()).rejects.toBeInstanceOf(DatomsApiError);
    expect(r.calls).toHaveLength(SITES_MAX_TRIES);
  });

  it('a 502 then a good page: the walk goes on', async () => {
    const r = sitesRig((_call, n) =>
      n === 1 ? errorReply(502, 'BAD_GATEWAY') : page(['1'], 1, 1, 1),
    );
    expect(await r.api.listSites()).toMatchObject({ complete: true });
    expect(r.calls).toHaveLength(2);
  });

  it('a network error is tried once more, then thrown', async () => {
    let n = 0;
    const refused = (() => {
      n++;
      return Promise.reject(new TypeError('fetch failed'));
    }) as typeof fetch;
    const r = rig(refused);
    await expect(r.api.listSites()).rejects.toMatchObject({ name: 'DatomsNetworkError' });
    expect(n).toBe(2);
  });

  it('a 429 on sites pauses only the sites group: the asset list and bulk stay callable', async () => {
    const T0 = Date.parse('2026-10-12T12:00:00Z');
    const r = sitesRig((call) =>
      call.path.startsWith('/sites')
        ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '600' })
        : call.path.startsWith('/assets?')
          ? {
              body: {
                data: [],
                pagination: { total: 0, page: 1, limit: 1000, total_pages: 0 },
              },
            }
          : {
              body: {
                data: [{ asset_id: '1', success: false }],
                pagination: { total: 1, page: 1, limit: 500, total_pages: 1 },
              },
            },
    );
    await expect(r.api.listSites()).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(r.calls).toHaveLength(1);
    expect(r.budget.blockedUntilMs('sites')).toBe(T0 + 600_000);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
    expect(r.budget.check(0, 'assets').allowed).toBe(true);
    expect(r.budget.check(1, 'bulk').allowed).toBe(true);
    await expect(r.api.collectAssets()).resolves.toMatchObject({ complete: true });
    const bulk = [];
    for await (const p of r.api.walkFleet(undefined, 1)) bulk.push(p);
    expect(bulk).toHaveLength(1);
    // The next sites walk skips without calling DATOMS while the pause runs.
    const before = r.calls.length;
    await expect(r.api.listSites()).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(r.calls).toHaveLength(before);
  });

  it('the abort signal stops the walk between pages', async () => {
    const ctrl = new AbortController();
    const r = sitesRig((call) => {
      const p = pageOf(call.path);
      if (p === 1) ctrl.abort(new Error('lost the lock'));
      return page([String(p)], p, 2, 2);
    });
    await expect(r.api.listSites({ signal: ctrl.signal })).rejects.toThrow(/aborted|lost the lock/);
    expect(r.calls).toHaveLength(1);
  });

  it('an aborted signal makes no call', async () => {
    const r = sitesRig(() => page([], 1, 0, 0));
    await expect(r.api.listSites({ signal: AbortSignal.abort() })).rejects.toThrow();
    expect(r.calls).toHaveLength(0);
  });

  it('DATOMS_LIVE=false opens no socket', async () => {
    const f = fakeFetch(() => page([], 1, 0, 0));
    const api = new DatomsApi({
      client: new DatomsClient(
        createDatomsConfig(
          { baseUrl: testConfig.baseUrl, orgId: '20283', token: TEST_TOKEN, live: false },
          { extraAllowedHosts: ['datoms.test'] },
        ),
        f.impl,
      ),
      budget: new BudgetTracker({ fleetSize: 22, maxShare: 1 }),
      pageSizes: new InMemoryPageSizeStore(),
    });
    await expect(api.listSites()).rejects.toThrow(/DATOMS_LIVE/);
    expect(f.calls).toHaveLength(0);
  });
});

describe('the sites budget group (60 a minute times the share)', () => {
  const T0 = Date.parse('2026-12-07T12:00:00Z');
  const tracker = (share: number) =>
    new BudgetTracker({ fleetSize: 500, maxShare: share, now: () => T0 });
  const allowedInARow = (b: BudgetTracker): number => {
    let n = 0;
    while (n < 200 && b.check(0, 'sites').allowed) {
      b.record(T0, 0, 1, 'sites');
      n++;
    }
    return n;
  };

  it('the window is the reference limit', () => {
    expect(REQUEST_WINDOWS.sites).toEqual([
      { name: 'sites-requests-1m', ms: 60_000, requests: 60 },
    ]);
  });

  it('share 1.0: 54 calls in a minute, the 55th (and so the 61st) is refused', () => {
    const b = tracker(1);
    expect(allowedInARow(b)).toBe(54);
    expect(b.check(0, 'sites').allowed).toBe(false);
    // Other groups are untouched.
    expect(b.check(0, 'assets').allowed).toBe(true);
    expect(b.check(1, 'bulk').allowed).toBe(true);
  });

  it('share 0.1: 5 calls in a minute, the 6th (and so the 7th) is refused', () => {
    const b = tracker(0.1);
    expect(allowedInARow(b)).toBe(5);
    const d = b.check(0, 'sites');
    expect(d.allowed).toBe(false);
    expect(d.waitMs).toBe(60_000);
  });

  it('a walk whose budget wait is longer than the caller accepts is skipped without a call', async () => {
    const f = fakeFetch(() => page([], 1, 0, 0));
    const clock = { t: T0 };
    const budget = new BudgetTracker({ fleetSize: 500, maxShare: 0.1, now: () => clock.t });
    budget.record(T0 - 1_000, 0, 5, 'sites');
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget,
      callStore: new InMemoryBudgetStore(),
      pageSizes: new InMemoryPageSizeStore(),
      maxBudgetWaitMs: 10_000,
      now: () => clock.t,
    });
    await expect(api.listSites()).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(0);
  });

  it('a restart restores sites usage from the call log, in its own group', async () => {
    const store = new InMemoryBudgetStore();
    for (let i = 0; i < 5; i++) {
      await store.append({
        at: T0 - 10_000,
        endpoint: ENDPOINT_SITES,
        mode: 'sites',
        status: 200,
        durationMs: 1,
        credits: 0,
        requests: 1,
        correlationId: String(i),
      });
    }
    const b = tracker(0.1);
    await b.restore(store);
    expect(b.check(0, 'sites').allowed).toBe(false);
    expect(b.check(0, 'assets').allowed).toBe(true);
  });
});
