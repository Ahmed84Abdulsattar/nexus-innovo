import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BudgetSkippedError,
  BudgetTracker,
  DatomsApi,
  DatomsApiError,
  DatomsClient,
  ENDPOINT_SITES,
  InMemoryBudgetStore,
  InMemoryPageSizeStore,
  MAX_CATALOGUE_SITES,
  MAX_RETRY_AFTER_MS,
  SITES_MAX_TRIES,
  SITES_PAGE_LIMIT,
  mapAsset,
  mapSite,
  mapSiteId,
  redactFixtureSites,
  sitesListQuery,
  type MappedSite,
} from '../src/index.js';
import { DatomsHttp } from '../src/http.js';
import { fixtureRedactionKind } from '../scripts/record.js';
import { errorReply, fakeFetch, fixture, rig, testConfig, type FakeReply } from './helpers.js';

/**
 * QA for D21-06b (List Sites in the DATOMS client): the walk's completeness rule under random page sequences, the
 * tries and request ceiling per walk, the `sites` budget group through the API, the product path allow-list, the id
 * rules shared with the asset `site_id`, and the committed synthetic fixtures.
 */

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, '..', 'fixtures');

const pageOf = (path: string): number =>
  Number(new URL(`https://x${path}`).searchParams.get('page'));
const limitOf = (path: string): string | null =>
  new URL(`https://x${path}`).searchParams.get('limit');

const idsBody = (
  ids: readonly string[],
  p: number,
  totalPages: number,
  total: number,
  over: Record<string, unknown> = {},
): FakeReply => ({
  body: {
    success: true,
    status: 'success',
    data: ids.map((id) => ({ id })),
    pagination: { total, page: p, limit: SITES_PAGE_LIMIT, total_pages: totalPages, ...over },
  },
});

const range = (from: number, n: number): string[] =>
  Array.from({ length: n }, (_, i) => String(from + i));

/** A small seeded PRNG (mulberry32), so a failing case can be replayed from its seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('QA D21-06b: the walk, page by page', () => {
  it('every request asks for limit=1000, pages 1..n in order, each parameter once', async () => {
    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      return idsBody(range(p * 10_000, p < 3 ? 1000 : 500), p, 3, 2500);
    });
    const api = rig(f.impl).api;
    const out = await api.listSites();
    expect(out).toMatchObject({ total: 2500, complete: true, invalidRows: 0, capped: false });
    expect(out.sites).toHaveLength(2500);
    expect(f.calls.map((c) => c.path)).toEqual([
      '/sites?page=1&limit=1000',
      '/sites?page=2&limit=1000',
      '/sites?page=3&limit=1000',
    ]);
    for (const c of f.calls) expect(limitOf(c.path)).toBe('1000');
  });

  it(`exactly ${MAX_CATALOGUE_SITES} sites over 5 pages is complete; one more is capped after page 1`, async () => {
    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      return idsBody(range(p * 10_000, 1000), p, 5, MAX_CATALOGUE_SITES);
    });
    const out = await rig(f.impl).api.listSites();
    expect(out).toMatchObject({ complete: true, capped: false, total: MAX_CATALOGUE_SITES });
    expect(f.calls).toHaveLength(5);

    const g = fakeFetch((call) => {
      const p = pageOf(call.path);
      return idsBody(range(p * 10_000, 1000), p, 6, MAX_CATALOGUE_SITES + 1);
    });
    const capped = await rig(g.impl).api.listSites();
    expect(capped).toMatchObject({ complete: false, capped: true });
    expect(g.calls).toHaveLength(1);
  });

  it('the 5-page cap: a total within 5,000 but a 6th page reported is capped after 5 calls, no 6th request', async () => {
    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      return idsBody(range(p * 10_000, 1000), p, 6, 5000);
    });
    const out = await rig(f.impl).api.listSites();
    expect(out).toMatchObject({ complete: false, capped: true });
    expect(f.calls.map((c) => pageOf(c.path))).toEqual([1, 2, 3, 4, 5]);
  });

  it('a duplicate across pages never stands in for a missing site (rows read === total, unique ids < total)', async () => {
    // Page 2 repeats the last row of page 1 (an insert at the front shifted the list) and site 1999 is gone.
    const f = fakeFetch((call) =>
      pageOf(call.path) === 1
        ? idsBody(range(0, 1000), 1, 2, 1500)
        : idsBody(['999', ...range(1000, 499)], 2, 2, 1500),
    );
    const out = await rig(f.impl).api.listSites();
    expect(out.sites).toHaveLength(1499);
    expect(out).toMatchObject({ complete: false, total: 1500, invalidRows: 0 });
    expect(out).not.toHaveProperty('incompleteReason');
  });

  it('an invalid row on a later page is counted and makes the walk incomplete; the valid rows are kept', async () => {
    const f = fakeFetch((call) =>
      pageOf(call.path) === 1
        ? idsBody(range(0, 1000), 1, 2, 1002)
        : {
            body: {
              data: [{ id: '1000' }, { id: 'bad id' }],
              pagination: { total: 1002, page: 2, limit: 1000, total_pages: 2 },
            },
          },
    );
    const out = await rig(f.impl).api.listSites();
    expect(out).toMatchObject({ complete: false, invalidRows: 1 });
    expect(out.sites).toHaveLength(1001);
  });

  it('total_changed on page 3: pages 1 and 2 are kept, page 3 is not used, no further call', async () => {
    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      return idsBody(range(p * 10_000, p < 3 ? 1000 : 1), p, 3, p < 3 ? 2001 : 2002);
    });
    const out = await rig(f.impl).api.listSites();
    expect(out).toMatchObject({ complete: false, incompleteReason: 'total_changed', total: 2001 });
    expect(out.sites).toHaveLength(2000);
    expect(f.calls).toHaveLength(3);
  });

  it('pages_short: an empty page before the largest total_pages any page reported', async () => {
    // Page 1 says 2 pages; page 2 says 3 pages and is empty.
    const f = fakeFetch((call) =>
      pageOf(call.path) === 1 ? idsBody(range(0, 1000), 1, 2, 2500) : idsBody([], 2, 3, 2500),
    );
    const out = await rig(f.impl).api.listSites();
    expect(out).toMatchObject({ complete: false, incompleteReason: 'pages_short' });
    expect(f.calls).toHaveLength(2);
  });

  it('a total of 0 with rows, or rows with a total that does not match, is never complete', async () => {
    const a = await rig(fakeFetch(() => idsBody(['1'], 1, 1, 0)).impl).api.listSites();
    expect(a.complete).toBe(false);
    const b = await rig(fakeFetch(() => idsBody(['1', '2'], 1, 1, 1)).impl).api.listSites();
    expect(b.complete).toBe(false);
  });

  it('a walk listing 0 sites is complete (documented; D21-06e must not retire on it)', async () => {
    const f = fakeFetch(() => idsBody([], 1, 0, 0));
    const out = await rig(f.impl).api.listSites();
    expect(out).toEqual({ sites: [], total: 0, complete: true, invalidRows: 0, capped: false });
    expect(f.calls).toHaveLength(1);
    // The documentation names the guard for the catalogue job (security review M1).
    const doc07 = readFileSync(
      join(here, '..', '..', '..', 'docs', '07-datoms-integration.md'),
      'utf8',
    );
    expect(doc07).toContain('An empty list is a valid, complete answer');
    const plan = readFileSync(
      join(here, '..', '..', '..', 'docs', 'sprints', 'D21-06-sites.md'),
      'utf8',
    );
    expect(plan).toMatch(
      /complete walk that lists \*\*0 sites while active `core\.source_site` rows/,
    );
  });
});

/**
 * Property test: a DATOMS-like server whose list changes between pages (newest first: new sites at the front, deletes
 * anywhere; `total` and `total_pages` reported live) plus adversarial corruptions of single pages (a missing row, a
 * duplicate, an invalid row, a wrong page or limit echo, an empty page) and transient 5xx answers. A walk that says
 * `complete` must hold every site that existed for the whole walk, must hold exactly `total` unique ids, and must not
 * have seen a corrupted page. Never more than 10 requests.
 */
describe('QA D21-06b: random page sequences never give a false "complete"', () => {
  type Corruption = 'missing' | 'duplicate' | 'invalid' | 'page_echo' | 'limit_echo' | 'empty';
  const CORRUPTIONS: Corruption[] = [
    'missing',
    'duplicate',
    'invalid',
    'page_echo',
    'limit_echo',
    'empty',
  ];

  async function runCase(seed: number) {
    const rnd = prng(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const sizes = [0, 1, 999, 1000, 1001, 2000, 2500, 4000, 4999, 5000];
    const n = rnd() < 0.4 ? pick(sizes) : Math.floor(rnd() * 5000);
    let nextId = 1_000_000;
    let live: string[] = range(0, n); // newest first
    const initial = new Set(live);
    const deleted = new Set<string>();
    const corrupted: Corruption[] = [];
    const transientDone = new Set<number>();
    const mutate = rnd() < 0.5;
    const corruptRate = rnd() < 0.5 ? 0 : 0.35;

    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      // A transient 5xx (or 429) for some pages, once: the second try answers.
      if (!transientDone.has(p) && rnd() < 0.15) {
        transientDone.add(p);
        return rnd() < 0.25
          ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '1' })
          : errorReply(pick([500, 502, 503, 504]), 'X');
      }
      if (p > 1 && mutate) {
        const inserts = Math.floor(rnd() * 3);
        const deletes = Math.floor(rnd() * 3);
        for (let i = 0; i < inserts; i++) live.unshift(String(nextId++));
        for (let i = 0; i < deletes && live.length > 0; i++) {
          const idx = Math.floor(rnd() * live.length);
          deleted.add(live[idx]!);
          live = live.filter((_, j) => j !== idx);
        }
      }
      const total = live.length;
      const totalPages = Math.ceil(total / SITES_PAGE_LIMIT);
      let ids = live.slice((p - 1) * SITES_PAGE_LIMIT, p * SITES_PAGE_LIMIT);
      let rows: unknown[] = ids.map((id) => ({ id }));
      const pagination = { total, page: p, limit: SITES_PAGE_LIMIT, total_pages: totalPages };
      if (ids.length > 0 && rnd() < corruptRate) {
        const c = pick(CORRUPTIONS);
        corrupted.push(c);
        const at = Math.floor(rnd() * ids.length);
        if (c === 'missing') ids = ids.filter((_, j) => j !== at);
        if (c === 'duplicate') {
          // A row replaced by a copy of another one on the page (or the same row twice on a 1-row page).
          if (ids.length === 1) ids = [ids[0]!, ids[0]!];
          else {
            const other = (at + 1) % ids.length;
            ids = ids.map((id, j) => (j === at ? ids[other]! : id));
          }
        }
        rows = ids.map((id) => ({ id }));
        if (c === 'invalid') rows[at] = { id: 'not a valid id' };
        if (c === 'page_echo') pagination.page = p + 1;
        if (c === 'limit_echo') pagination.limit = 500;
        if (c === 'empty') rows = [];
      }
      return { body: { success: true, data: rows, pagination } };
    });
    const r = rig(f.impl);
    const out = await r.api.listSites();
    return { out, calls: f.calls.length, initial, deleted, corrupted, live };
  }

  it('300 seeded cases: complete implies no corruption seen, total unique ids, and no persistent site missing', async () => {
    let completes = 0;
    let incompletes = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const { out, calls, initial, deleted, corrupted } = await runCase(seed);
      const ctx = `seed ${seed}`;
      expect(calls, ctx).toBeLessThanOrEqual(10);
      const ids = new Set(out.sites.map((s) => s.externalId));
      expect(ids.size, ctx).toBe(out.sites.length);
      if (out.complete) {
        completes++;
        expect(corrupted, ctx).toEqual([]);
        expect(out.invalidRows, ctx).toBe(0);
        expect(out.capped, ctx).toBe(false);
        expect(out.sites.length, ctx).toBe(out.total);
        for (const id of initial) {
          if (!deleted.has(id))
            expect(ids.has(id), `${ctx}: persistent site ${id} missing`).toBe(true);
        }
      } else {
        incompletes++;
      }
    }
    // Both outcomes are exercised.
    expect(completes).toBeGreaterThan(50);
    expect(incompletes).toBeGreaterThan(50);
  }, 120_000);
});

describe('QA D21-06b: tries and limits', () => {
  it.each([500, 504])(
    'a %s is tried once more (2 tries), then thrown as a server error',
    async (status) => {
      const f = fakeFetch(() => errorReply(status, 'X'));
      const err = (await rig(f.impl)
        .api.listSites()
        .catch((e: unknown) => e)) as DatomsApiError;
      expect(err).toBeInstanceOf(DatomsApiError);
      expect(err).toMatchObject({ status, kind: 'server', endpoint: ENDPOINT_SITES });
      expect(f.calls).toHaveLength(SITES_MAX_TRIES);
    },
  );

  it('at most 10 requests in a walk: every one of 5 pages fails once, then answers', async () => {
    const tried = new Set<number>();
    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      if (!tried.has(p)) {
        tried.add(p);
        return errorReply(502, 'BAD_GATEWAY');
      }
      return idsBody(range(p * 10_000, 1000), p, 5, 5000);
    });
    const out = await rig(f.impl).api.listSites();
    expect(out.complete).toBe(true);
    expect(f.calls).toHaveLength(10);
  });

  it('at most 10 requests even when a lying server reports more pages and each page fails once', async () => {
    const tried = new Set<number>();
    const f = fakeFetch((call) => {
      const p = pageOf(call.path);
      if (!tried.has(p)) {
        tried.add(p);
        return errorReply(503, 'UNAVAILABLE');
      }
      return idsBody([`s${p}`], p, 50, 50);
    });
    const out = await rig(f.impl).api.listSites();
    expect(out).toMatchObject({ complete: false, capped: true });
    expect(f.calls.length).toBeLessThanOrEqual(10);
  });

  it('a 503 with Retry-After pauses only the sites group, waits it out, and tries once more', async () => {
    const f = fakeFetch((_c, n) =>
      n === 1 ? errorReply(503, 'UNAVAILABLE', { 'retry-after': '30' }) : idsBody(['1'], 1, 1, 1),
    );
    const r = rig(f.impl);
    const T0 = r.clock.t;
    const out = await r.api.listSites();
    expect(out.complete).toBe(true);
    expect(f.calls).toHaveLength(2);
    expect(r.waits[0]).toBeGreaterThanOrEqual(30_000);
    expect(r.budget.blockedUntilMs('sites')).toBe(T0 + 30_000);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
    expect(r.budget.blockedUntilMs('events')).toBe(0);
  });

  it('a 429 twice (Retry-After within 120 s): 2 tries, a rate_limited error, only sites paused', async () => {
    const f = fakeFetch(() => errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '5' }));
    const r = rig(f.impl);
    const err = (await r.api.listSites().catch((e: unknown) => e)) as DatomsApiError;
    expect(err).toBeInstanceOf(DatomsApiError);
    expect(err).toMatchObject({ status: 429, kind: 'rate_limited', endpoint: ENDPOINT_SITES });
    expect(f.calls).toHaveLength(2);
    expect(r.budget.blockedUntilMs('sites')).toBeGreaterThan(0);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
  });

  it(`a 429 with Retry-After above ${MAX_RETRY_AFTER_MS / 1000} s: BudgetSkippedError after one call, sites paused`, async () => {
    const f = fakeFetch(() => errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'retry-after': '121' }));
    const r = rig(f.impl);
    const T0 = r.clock.t;
    await expect(r.api.listSites()).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(1);
    expect(r.budget.blockedUntilMs('sites')).toBe(T0 + 121_000);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
  });

  it('a 503 with Retry-After above 120 s: one call, the sites group paused; the walk fails (docs/07 item 4: "the 503 fails it") and the next walk skips with no call', async () => {
    const f = fakeFetch(() => errorReply(503, 'UNAVAILABLE', { 'retry-after': '600' }));
    const r = rig(f.impl);
    const T0 = r.clock.t;
    const err = (await r.api.listSites().catch((e: unknown) => e)) as Error;
    expect(f.calls).toHaveLength(1);
    expect(r.budget.blockedUntilMs('sites')).toBe(T0 + 600_000);
    expect(r.budget.blockedUntilMs('assets')).toBe(0);
    expect(r.budget.blockedUntilMs('bulk')).toBe(0);
    expect(err).toMatchObject({ name: 'DatomsApiError', status: 503, kind: 'server' });
    // The rig accepts budget waits up to 120 s: the 600 s pause is longer, so the next walk is skipped.
    await expect(r.api.listSites()).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(1);
  });

  it('a 403 is never retried and pauses no group; the 401 is the global auth error', async () => {
    const f = fakeFetch(() => errorReply(403, 'FORBIDDEN', { 'retry-after': '30' }));
    const r = rig(f.impl);
    await expect(r.api.listSites()).rejects.toMatchObject({
      authScope: 'endpoint',
      endpoint: 'sites.list',
    });
    expect(f.calls).toHaveLength(1);
    for (const g of ['sites', 'assets', 'bulk', 'events'] as const) {
      expect(r.budget.blockedUntilMs(g)).toBe(0);
    }
    const g = fakeFetch(() => errorReply(401, 'INVALID_TOKEN'));
    await expect(rig(g.impl).api.listSites()).rejects.toMatchObject({ authScope: 'all' });
    expect(g.calls).toHaveLength(1);
  });

  describe('the sites window through DatomsApi (fixed clock, waits up to 10 s accepted)', () => {
    const T0 = Date.parse('2026-12-07T12:00:00Z');
    async function walksAllowed(share: number) {
      const f = fakeFetch(() => idsBody([], 1, 0, 0));
      const api = new DatomsApi({
        client: new DatomsClient(testConfig, f.impl),
        budget: new BudgetTracker({ fleetSize: 500, maxShare: share, now: () => T0 }),
        callStore: new InMemoryBudgetStore(),
        pageSizes: new InMemoryPageSizeStore(),
        maxBudgetWaitMs: 10_000,
        now: () => T0,
        sleep: () => Promise.resolve(),
      });
      let ok = 0;
      for (let i = 0; i < 100; i++) {
        try {
          await api.listSites();
          ok++;
        } catch (e) {
          expect(e).toBeInstanceOf(BudgetSkippedError);
          break;
        }
      }
      return { ok, calls: f.calls.length };
    }

    it('share 1.0: 54 one-page walks in a minute; the 55th call is refused without a request', async () => {
      expect(await walksAllowed(1)).toEqual({ ok: 54, calls: 54 });
    });

    it('share 0.1: 5 one-page walks in a minute; the 6th call is refused without a request', async () => {
      expect(await walksAllowed(0.1)).toEqual({ ok: 5, calls: 5 });
    });
  });
});

describe('QA D21-06b: the product path allow-list', () => {
  const http = () => {
    const f = fakeFetch(() => ({ body: { data: [] } }));
    return { http: new DatomsHttp(testConfig, f.impl), calls: f.calls };
  };

  it('exactly GET /sites is allowed (any query), nothing below it', async () => {
    const h = http();
    await expect(h.http.request('GET', '/sites?page=1&limit=1000')).resolves.toMatchObject({
      status: 200,
    });
    await expect(h.http.request('GET', '/sites')).resolves.toMatchObject({ status: 200 });
    expect(h.calls).toHaveLength(2);
  });

  it.each([
    ['GET', '/sites/'],
    ['GET', '/sites/1270'],
    ['GET', '/sites/1270/'],
    ['GET', '//sites'],
    ['GET', '/SITES'],
    ['GET', '/sites.json'],
    ['GET', '/sites%2F1270'],
    ['GET', '/sites%3Fpage=1'],
    ['GET', '/site%73'],
    ['GET', '/sites#x'],
    ['GET', '/sites\\1270'],
    ['GET', '/sites/..'],
    ['GET', '/sites/../assets'],
    ['GET', '/x/../sites'],
    ['GET', 'sites'],
    ['POST', '/sites'],
  ] as const)('%s %s is refused before any request', async (method, path) => {
    const h = http();
    await expect(h.http.request(method, path)).rejects.toThrow(/Refusing|CLI-only/);
    expect(h.calls).toHaveLength(0);
  });

  it('a single-dot segment is normalised by the URL parser to the allowed path itself (no other path is reachable)', async () => {
    const h = http();
    await expect(h.http.request('GET', '/./sites')).resolves.toMatchObject({ status: 200 });
    await expect(h.http.request('GET', '/./sites/1270')).rejects.toThrow(/Refusing/);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.path).toBe('/sites');
  });

  it('the query is built only from checked integers', () => {
    expect(sitesListQuery(1)).toBe('/sites?page=1&limit=1000');
    expect(sitesListQuery(7, 1)).toBe('/sites?page=7&limit=1');
    for (const bad of [0, -1, 1.5, NaN, Infinity, '2', '1&limit=5', null, undefined]) {
      expect(() => sitesListQuery(bad as unknown as number), String(bad)).toThrow(RangeError);
    }
    for (const bad of [0, 1001, 2.5, -3, '1000']) {
      expect(() => sitesListQuery(1, bad as unknown as number), String(bad)).toThrow(RangeError);
    }
  });
});

describe('QA D21-06b: ids, types and positions', () => {
  it.each([[1e21], [2 ** 53], [-1], [-0.5], [Number.MIN_SAFE_INTEGER]])(
    'number %j is no site id: List Sites row invalid, asset site_id absent',
    (id) => {
      expect(mapSiteId(id)).toBeUndefined();
      expect(mapSite({ id })).toBeUndefined();
      const asset = mapAsset({ id: 'a1', site_id: id, site_name: 'X' });
      expect(asset.siteExternalId).toBeUndefined();
      expect(asset.reportedSite.externalId).toBeNull();
    },
  );

  it('-0 is the id "0" (the asset and site rule agree)', () => {
    expect(mapSiteId(-0)).toBe('0');
    expect(mapSite({ id: -0 })?.externalId).toBe('0');
    expect(mapAsset({ id: 'a1', site_id: -0 }).siteExternalId).toBe('0');
  });

  it('text ids follow ^[A-Za-z0-9_-]{1,128}$ after trimming (a text "-1" is a valid id by that rule)', () => {
    expect(mapSiteId('-1')).toBe('-1');
    expect(mapSiteId(' 1270 ')).toBe('1270');
    expect(mapSiteId('1e21')).toBe('1e21');
    expect(mapSiteId('1.5')).toBeUndefined();
    expect(mapSiteId('a'.repeat(128))).toHaveLength(128);
  });

  it('a mapped site carries only the SourceSite fields: never an asset category, kind or status', () => {
    const keys = new Set<string>();
    for (const name of ['sites-list-page1.json', 'sites-list-page2.json']) {
      for (const row of fixture<{ data: unknown[] }>(name).body.data) {
        const s = mapSite(row);
        if (s) for (const k of Object.keys(s)) keys.add(k);
      }
    }
    expect([...keys].sort()).toEqual(
      ['externalId', 'latitude', 'longitude', 'name', 'siteTypeId', 'siteTypeName'].sort(),
    );
    const s: MappedSite | undefined = mapSite({
      id: '4133',
      category_id: 67,
      category_name: 'Car',
      latitude: 25.2,
      longitude: 55.3,
      kind: 'site_metric',
      status: 'running',
      category: 'Car',
    });
    expect(s).toEqual({
      externalId: '4133',
      siteTypeId: '67',
      siteTypeName: 'Car',
      latitude: 25.2,
      longitude: 55.3,
    });
  });

  it('the fixture walk keeps site 4133 (type 67) with its position, and GHAFWOODS has only id and name', async () => {
    const { createFixtureConfig, createFixtureFetch } = await import('../src/index.js');
    const api = new DatomsApi({
      client: new DatomsClient(createFixtureConfig(), createFixtureFetch()),
      budget: new BudgetTracker({ fleetSize: 22, maxShare: 1 }),
      pageSizes: new InMemoryPageSizeStore(),
    });
    const out = await api.listSites();
    expect(out.sites.find((x) => x.externalId === '4133')).toMatchObject({
      siteTypeId: '67',
      latitude: 18.6,
      longitude: 73.8,
    });
    expect(out.sites.find((x) => x.externalId === '1270')).toEqual({
      externalId: '1270',
      name: 'GHAFWOODS',
    });
  });
});

describe('QA D21-06b: the committed site fixtures', () => {
  const files = readdirSync(FIXTURES).filter((n) => n.startsWith('sites-'));

  it('are exactly the five synthetic files', () => {
    expect(files.sort()).toEqual([
      'sites-403.json',
      'sites-list-empty.json',
      'sites-list-invalid-row.json',
      'sites-list-page1.json',
      'sites-list-page2.json',
    ]);
  });

  it.each(files)(
    '%s: synthetic, site redaction path, unchanged by it, positions at most 3 decimals',
    (name) => {
      const f = fixture<Record<string, unknown>>(name);
      expect(f.meta['synthetic']).toBe(true);
      expect(fixtureRedactionKind(name, f.meta)).toBe('sites');
      expect(redactFixtureSites(f.body)).toEqual(f.body);
      const rows = (f.body['data'] as Record<string, unknown>[] | undefined) ?? [];
      for (const row of rows) {
        for (const k of ['latitude', 'longitude']) {
          const v = row[k];
          expect(v === null || typeof v === 'number', `${name} ${k}`).toBe(true);
          if (typeof v === 'number') {
            expect(Math.round(v * 1000) / 1000, `${name} ${k}`).toBe(v);
          }
        }
      }
    },
  );

  it.each(files)('%s: no secret, token, URL or e-mail in the file', (name) => {
    const text = readFileSync(join(FIXTURES, name), 'utf8');
    expect(text).not.toMatch(/https?:\/\//i);
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    expect(text).not.toMatch(/bearer|authorization|api[_-]?key|x-api|token|password|secret/i);
    // JWT-like or long opaque strings (a UUID id is allowed).
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/);
    const withoutUuids = text.replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      '',
    );
    const opaque = withoutUuids.match(/[A-Za-z0-9_+/=-]{33,}/g) ?? [];
    expect(opaque).toEqual([]);
  });

  it('GHAFWOODS (1270) has every field but its id and name null', () => {
    const rows = fixture<{ data: Record<string, unknown>[] }>('sites-list-page1.json').body.data;
    const g = rows.filter((r) => String(r['id']) === '1270');
    expect(g).toHaveLength(1);
    expect(g[0]).toEqual({
      id: '1270',
      name: 'GHAFWOODS',
      category_id: null,
      category_name: null,
      latitude: null,
      longitude: null,
    });
  });

  it('no committed site sits in the UAE (synthetic positions never claim an Innovo site)', () => {
    for (const name of files) {
      const rows = fixture<{ data?: Record<string, unknown>[] }>(name).body.data ?? [];
      for (const r of rows) {
        const lat = r['latitude'];
        const lon = r['longitude'];
        if (typeof lat === 'number' && typeof lon === 'number') {
          const inUae = lat >= 22 && lat <= 26.5 && lon >= 51 && lon <= 56.5;
          expect(inUae, `${name} ${String(r['id'])}`).toBe(false);
        }
      }
    }
  });
});

describe('QA D21-06b: site fixture redaction edge cases', () => {
  const one = (row: Record<string, unknown>) =>
    (redactFixtureSites({ data: [row] }) as { data: Record<string, unknown>[] }).data[0]!;

  it.each([
    ['25.204849', '55.270783'],
    [{ v: 25.2 }, [55.2]],
    [true, false],
    [Infinity, -Infinity],
  ])('position %j, %j becomes null', (latitude, longitude) => {
    expect(one({ id: '1', latitude, longitude })).toMatchObject({
      latitude: null,
      longitude: null,
    });
  });

  it('rounds to 3 decimals (half away handled by Math.round), keeps 0 and negatives', () => {
    expect(one({ id: '1', latitude: 25.2048499, longitude: -55.2705 })).toMatchObject({
      latitude: 25.205,
      longitude: -55.27,
    });
    expect(one({ id: '1', latitude: 0, longitude: 0.0004 })).toMatchObject({
      latitude: 0,
      longitude: 0,
    });
  });

  it.each([['Site at 25.204849, 55.270783'], ['25.2048 N 55.2707 E'], ['lat 25.204849']])(
    'a name or type name like %j becomes null',
    (text) => {
      expect(one({ id: '1', name: text, category_name: text })).toMatchObject({
        name: null,
        category_name: null,
      });
    },
  );

  it('keeps an ordinary name and type, and the six keys only', () => {
    expect(
      one({
        id: 7,
        name: 'Pune WTP',
        category_id: 67,
        category_name: 'Plant',
        x: 1,
        latitude: 1.23456,
        longitude: 2,
      }),
    ).toEqual({
      id: 7,
      name: 'Pune WTP',
      category_id: 67,
      category_name: 'Plant',
      latitude: 1.235,
      longitude: 2,
    });
  });
});
