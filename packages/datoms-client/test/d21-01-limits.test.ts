import { describe, expect, it } from 'vitest';
import {
  ASSET_LIST_REQUESTS_PER_MINUTE,
  BudgetSkippedError,
  BudgetTracker,
  CREDIT_WINDOWS,
  DATOMS_EVENTS_MAX_CONCURRENT,
  DatomsApiError,
  ENDPOINT_ASSETS,
  ENDPOINT_BULK,
  ENDPOINT_EVENTS,
  ENDPOINT_SITES,
  EVENTS_MAX_CONCURRENT,
  InMemoryBudgetStore,
  PER_ASSET_LATEST_LIMITS,
  REQUESTS_PER_MINUTE,
  REQUEST_WINDOWS,
  SITES_REQUESTS_PER_MINUTE,
  authScopeOf,
  createDatomsConfig,
  groupOfMode,
  loadDatomsConfig,
  withRetry,
  type ApiCallRecord,
  type DatomsResponse,
} from '../src/index.js';
import { errorReply, fakeFetch, rig, syntheticAssets, syntheticRows } from './helpers.js';

/**
 * D21-01: the limits and client behaviour of the DATOMS reference of 21 Oct 2026
 * (docs/scope/datoms-api-2026-10-21-gap.md sections 5 and 13).
 */

const T0 = Date.parse('2026-12-04T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function tracker(share = 1) {
  const clock = { t: T0 };
  const b = new BudgetTracker({ fleetSize: 500, maxShare: share, now: () => clock.t });
  return { b, clock };
}

const assetList = (n: number) => ({
  body: {
    success: true,
    data: syntheticAssets(n),
    pagination: { total: n, page: 1, limit: 1000, total_pages: 1 },
  },
});

describe('D21-01: the limits of the 21 Oct 2026 reference', () => {
  it('bulk credits: 4F / 8F / 100F / 2,500F, and no 30-day window', () => {
    expect(CREDIT_WINDOWS.map((w) => [w.name, w.perF])).toEqual([
      ['1m', 4],
      ['5m', 8],
      ['1h', 100],
      ['24h', 2_500],
    ]);
    const { b } = tracker();
    expect(b.usage().map((u) => u.name)).not.toContain('30d');
  });

  it('request limits per API key and organisation: bulk 240/min, list 60/min, sites 60/min, events 30/5m 300/h 4,000/24h', () => {
    expect(REQUESTS_PER_MINUTE).toBe(240);
    expect(ASSET_LIST_REQUESTS_PER_MINUTE).toBe(60);
    expect(SITES_REQUESTS_PER_MINUTE).toBe(60);
    expect(REQUEST_WINDOWS.events.map((w) => [w.ms, w.requests])).toEqual([
      [5 * MIN, 30],
      [HOUR, 300],
      [24 * HOUR, 4_000],
    ]);
    // DATOMS allows 2 at once per key; Nexus sends 1 and leaves the other for a CLI check (D21-03b, ADR 0015).
    expect(DATOMS_EVENTS_MAX_CONCURRENT).toBe(2);
    expect(EVENTS_MAX_CONCURRENT).toBe(1);
    expect(PER_ASSET_LATEST_LIMITS).toEqual({ '5m': 8, '1h': 80, '24h': 1_500 });
  });

  it('every request cap is multiplied by the share (ADR 0005: 0.1 for local runs)', () => {
    const { b } = tracker(0.1);
    const caps = Object.fromEntries(b.usage().map((u) => [u.name, u.cap]));
    expect(caps['requests-1m']).toBeCloseTo(24);
    expect(caps['assets-requests-1m']).toBeCloseTo(6);
    expect(caps['sites-requests-1m']).toBeCloseTo(6);
    expect(caps['events-requests-5m']).toBeCloseTo(3);
    expect(caps['events-requests-1h']).toBeCloseTo(30);
    expect(caps['events-requests-24h']).toBeCloseTo(400);
  });

  it('the sites window (60/min) is its own: it waits at 90% and leaves the list and bulk alone', () => {
    const { b, clock } = tracker();
    b.record(clock.t - 20_000, 0, 54, 'sites');
    expect(b.check(0, 'sites')).toMatchObject({ allowed: false, waitMs: 40_000 });
    expect(b.check(0, 'assets').allowed).toBe(true);
    expect(b.check(1, 'bulk').allowed).toBe(true);
  });

  it('events: 30 per 5 min, 300 per hour and 4,000 per 24 h, each at 90%', () => {
    const five = tracker();
    five.b.record(T0 - 4 * MIN, 0, 27, 'events');
    expect(five.b.check(0, 'events')).toMatchObject({ allowed: false, waitMs: MIN });

    const hour = tracker();
    hour.b.record(T0 - 30 * MIN, 0, 270, 'events'); // older than the exact 5 minutes: read from the ring
    const h = hour.b.check(0, 'events');
    expect(h.allowed).toBe(false);
    expect(h.waitMs).toBeGreaterThanOrEqual(30 * MIN);
    expect(h.waitMs).toBeLessThanOrEqual(31 * MIN);
    expect(hour.b.check(1, 'bulk').allowed).toBe(true);

    const day = tracker();
    day.b.record(T0 - 12 * HOUR, 0, 3_600, 'events');
    const d = day.b.check(0, 'events');
    expect(d.allowed).toBe(false);
    expect(d.waitMs).toBeGreaterThanOrEqual(12 * HOUR);
    expect(day.b.usage().find((u) => u.name === 'events-requests-24h')!.used).toBe(3_600);
  });

  it('call modes map to groups: both bulk modes are one group', () => {
    expect(groupOfMode('fleet')).toBe('bulk');
    expect(groupOfMode('id')).toBe('bulk');
    expect(groupOfMode('assets')).toBe('assets');
    expect(groupOfMode('sites')).toBe('sites');
    expect(groupOfMode('events')).toBe('events');
    expect(groupOfMode(undefined)).toBe('bulk');
  });
});

describe('D21-01: a 429 pauses its own endpoint only', () => {
  it('blockUntil is per group', () => {
    const { b } = tracker();
    b.blockUntil('assets', T0 + 300_000);
    expect(b.check(0, 'assets')).toMatchObject({ allowed: false, waitMs: 300_000 });
    expect(b.check(1, 'bulk').allowed).toBe(true);
    expect(b.blockedUntilMs('assets')).toBe(T0 + 300_000);
    expect(b.blockedUntilMs('bulk')).toBe(0);
  });

  it('a 429 from the Asset List skips the walk but the bulk poll still runs', async () => {
    const f = fakeFetch((call) =>
      call.method === 'GET'
        ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'Retry-After': '600' })
        : { body: { success: true, data: syntheticRows(1) } },
    );
    const r = rig(f.impl);
    await expect(r.api.collectAssets()).rejects.toBeInstanceOf(BudgetSkippedError);
    const out = await r.api.bulkByIds(['1000']);
    expect(out.readings).toHaveLength(1);
    expect(f.calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    // The list stays paused: the next walk sends nothing.
    await expect(r.api.collectAssets()).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(2);
  });

  it('a 429 from bulk does not pause the Asset List', async () => {
    const f = fakeFetch((call) =>
      call.method === 'POST'
        ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'Retry-After': '600' })
        : assetList(3),
    );
    const r = rig(f.impl);
    await expect(r.api.bulkByIds(['1'])).rejects.toBeInstanceOf(BudgetSkippedError);
    const walk = await r.api.collectAssets();
    expect(walk.assets).toHaveLength(3);
  });

  it('a restart restores each pause to its own group', async () => {
    const store = new InMemoryBudgetStore();
    const base: Omit<ApiCallRecord, 'mode' | 'endpoint'> = {
      at: T0 - 1_000,
      status: 429,
      durationMs: 1,
      credits: 0,
      requests: 1,
      retryAfterMs: 600_000,
      correlationId: 'c',
    };
    await store.append({ ...base, endpoint: ENDPOINT_ASSETS, mode: 'assets' });
    await store.append({
      ...base,
      endpoint: ENDPOINT_EVENTS,
      mode: 'events',
      retryAfterMs: 60_000,
    });
    const { b } = tracker();
    await b.restore(store);
    expect(b.check(0, 'assets').allowed).toBe(false);
    expect(b.check(0, 'events').allowed).toBe(false);
    expect(b.check(1, 'bulk').allowed).toBe(true);
    expect(b.check(0, 'sites').allowed).toBe(true);
    expect(await store.loadBlocks()).toEqual({ assets: T0 + 599_000, events: T0 + 59_000 });
  });

  it('the in-memory store groups sites and events calls on their own', async () => {
    const s = new InMemoryBudgetStore();
    const rec = (mode: ApiCallRecord['mode']) =>
      s.append({
        at: T0 - 10_000,
        endpoint: 'x',
        mode,
        status: 200,
        durationMs: 1,
        credits: 0,
        requests: 1,
        correlationId: 'c',
      });
    await rec('sites');
    await rec('events');
    await rec('id');
    const groups = (await s.loadBuckets(T0 - HOUR)).map((b) => b.group).sort();
    expect(groups).toEqual(['bulk', 'events', 'sites']);
  });
});

describe('D21-01: Retry-After on 503', () => {
  const res = (status: number, retryAfter?: string): DatomsResponse => ({
    status,
    ok: status < 300,
    rateLimit: retryAfter === undefined ? {} : { retryAfter },
    durationMs: 1,
  });
  function run(replies: DatomsResponse[]) {
    const waits: number[] = [];
    let i = 0;
    const result = withRetry(() => Promise.resolve(replies[Math.min(i++, replies.length - 1)]!), {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      random: () => 1,
    });
    return { result, waits, calls: () => i };
  }

  it('waits the longer of the backoff and the Retry-After', async () => {
    const r = run([res(503, '20'), res(503, '0'), res(200)]);
    expect((await r.result).status).toBe(200);
    expect(r.waits).toEqual([20_000, 2_000]); // 20 s asked; then "0" is shorter than the 2 s backoff
  });

  it('a 503 without Retry-After keeps the plain backoff', async () => {
    const r = run([res(503), res(200)]);
    await r.result;
    expect(r.waits).toEqual([1_000]);
  });

  it('a Retry-After above the cap is handed back at once (no wait, no retry)', async () => {
    const r = run([res(503, '600'), res(200)]);
    expect((await r.result).status).toBe(503);
    expect(r.calls()).toBe(1);
    expect(r.waits).toEqual([]);
  });

  it('the api remembers a 503 Retry-After for its group: later bulk calls wait, the list does not', async () => {
    const f = fakeFetch((call) =>
      call.method === 'POST'
        ? errorReply(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '600' })
        : assetList(2),
    );
    const r = rig(f.impl);
    const err = await r.api.bulkByIds(['1']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsApiError);
    expect((err as DatomsApiError).kind).toBe('server');
    expect(f.calls).toHaveLength(1); // no retry: 600 s is above the 120 s cap
    expect(r.callStore.records[0]).toMatchObject({ status: 503, retryAfterMs: 600_000 });
    await expect(r.api.bulkByIds(['1'])).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(1);
    expect((await r.api.collectAssets()).assets).toHaveLength(2);
  });

  it('a short 503 Retry-After is waited for and the call goes on', async () => {
    const f = fakeFetch((_c, n) =>
      n === 1
        ? errorReply(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '20' })
        : { body: { success: true, data: syntheticRows(1) } },
    );
    const r = rig(f.impl);
    const out = await r.api.bulkByIds(['1000']);
    expect(out.readings).toHaveLength(1);
    expect(r.waits).toEqual([20_000]);
  });
});

describe('D21-01: any 422 from bulk halves (the error body is not documented any more)', () => {
  it('a 422 with no body halves the fleet page and resumes', async () => {
    const total = 6;
    const rows = syntheticRows(total);
    const f = fakeFetch((call) => {
      const { page, limit } = call.body as { page: number; limit: number };
      if (limit > 2) return { status: 422 };
      const slice = rows.slice((page - 1) * limit, page * limit);
      return {
        body: {
          success: true,
          data: slice,
          pagination: { total, page, limit, total_pages: Math.ceil(total / limit) },
        },
      };
    });
    const r = rig(f.impl);
    const ids: string[] = [];
    for await (const p of r.api.walkFleet()) ids.push(...p.readings.map((x) => x.externalAssetId));
    expect(new Set(ids)).toEqual(new Set(rows.map((x) => x.asset_id)));
    expect((await r.pageSizes.get())?.limit).toBe(50); // the floor (security review M2)
    expect(r.lines.some((l) => l.includes('halving') && l.includes('"code":null'))).toBe(true);
  });

  it('a 422 with another code splits an id list', async () => {
    const f = fakeFetch((call) => {
      const ids = (call.body as { asset_ids: string[] }).asset_ids;
      if (ids.length > 1) return errorReply(422, 'SOMETHING_NEW');
      return {
        body: { success: true, data: syntheticRows(1).map((x) => ({ ...x, asset_id: ids[0] })) },
      };
    });
    const out = await rig(f.impl).api.bulkByIds(['a', 'b', 'c']);
    expect(out.readings.map((x) => x.externalAssetId)).toEqual(['a', 'b', 'c']);
  });
});

describe('D21-01: X-RateLimit-Unit is read first', () => {
  it('a `requests` view never replaces the credit view', () => {
    const { b } = tracker();
    b.applyHeaders({ unit: 'asset-read-credits', limit: '2000', remaining: '30', reset: '45' });
    b.applyHeaders({ unit: 'requests', limit: '240', remaining: '100', reset: '10' }); // an empty page
    expect(b.check(100)).toMatchObject({ allowed: false, waitMs: 45_000 });
    expect(b.check(10).allowed).toBe(true);
  });

  it('`requests` with nothing left waits until the reset', () => {
    const { b } = tracker();
    b.applyHeaders({ unit: 'requests', limit: '240', remaining: '0', reset: '30' });
    expect(b.check(1)).toMatchObject({ allowed: false, waitMs: 30_000 });
    expect(b.check(0, 'assets').allowed).toBe(true);
  });

  it('the Asset List sends no Unit: its Remaining counts list requests only', () => {
    const { b } = tracker();
    b.applyHeaders({ limit: '60', remaining: '0', reset: '20' }, 'assets');
    expect(b.check(0, 'assets')).toMatchObject({ allowed: false, waitMs: 20_000 });
    expect(b.check(1, 'bulk').allowed).toBe(true);
  });

  it('an unknown Unit, or a Remaining that is not a number, is ignored', () => {
    const { b } = tracker();
    b.applyHeaders({ unit: 'bananas', limit: '1', remaining: '0', reset: '30' });
    b.applyHeaders({ unit: 'requests', remaining: 'x', reset: '30' });
    b.applyHeaders({ unit: 'requests', remaining: '', reset: '30' });
    expect(b.check(1).allowed).toBe(true);
  });

  it('the api folds the headers in per group', async () => {
    const f = fakeFetch(() => ({
      ...assetList(1),
      headers: {
        'X-RateLimit-Limit': '60',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': '30',
      },
    }));
    const r = rig(f.impl);
    await r.api.collectAssets();
    expect(r.budget.check(0, 'assets')).toMatchObject({ allowed: false, waitMs: 30_000 });
    expect(r.budget.check(1, 'bulk').allowed).toBe(true);
  });
});

describe('D21-01: the org id is checked', () => {
  it('accepts a numeric id (trimmed) and an unset one', () => {
    expect(createDatomsConfig({ orgId: ' 20283 ' }).orgId).toBe('20283');
    expect(createDatomsConfig({}).orgId).toBe('');
  });

  it('refuses anything else at load, without echoing the value', () => {
    for (const bad of ['org-1', '20283/x', '../1', '1e3', '-1', '12 34', 'x'.repeat(30)]) {
      let msg = '';
      try {
        loadDatomsConfig({ DATOMS_ORG_ID: bad, DATOMS_LIVE: 'true', DATOMS_TOKEN: 't' });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg, bad).toMatch(/DATOMS_ORG_ID must be the numeric/);
      expect(msg).not.toContain(bad);
    }
  });
});

describe('D21-01: which auth failures pause every DATOMS job', () => {
  it('401 anywhere, and 403 from the list or bulk, pause all; 403 from sites or events only that feature', () => {
    expect(authScopeOf(401, ENDPOINT_BULK)).toBe('all');
    expect(authScopeOf(401, ENDPOINT_SITES)).toBe('all');
    expect(authScopeOf(403, ENDPOINT_ASSETS)).toBe('all');
    expect(authScopeOf(403, ENDPOINT_BULK)).toBe('all');
    expect(authScopeOf(403, ENDPOINT_SITES)).toBe('endpoint');
    expect(authScopeOf(403, ENDPOINT_EVENTS)).toBe('endpoint');
    expect(authScopeOf(500, ENDPOINT_BULK)).toBeUndefined();
    const e = new DatomsApiError(403, 'FORBIDDEN', 'auth', 'x', ENDPOINT_EVENTS);
    expect(e.authScope).toBe('endpoint');
    expect(new DatomsApiError(500, undefined, 'server', 'x', ENDPOINT_EVENTS).authScope).toBe(
      undefined,
    );
  });

  it('the api marks a 403 from the Asset List and a 401 from bulk as `all`', async () => {
    const f = fakeFetch((call) =>
      call.method === 'GET' ? errorReply(403, 'FORBIDDEN') : errorReply(401, 'INVALID_TOKEN'),
    );
    const r = rig(f.impl);
    const list = (await r.api.collectAssets().catch((e: unknown) => e)) as DatomsApiError;
    expect(list).toMatchObject({
      kind: 'auth',
      status: 403,
      authScope: 'all',
      endpoint: 'assets.list',
    });
    const bulk = (await r.api.bulkByIds(['1']).catch((e: unknown) => e)) as DatomsApiError;
    // Q83: the live 401 code INVALID_TOKEN is not in the reference; the status decides, never the code.
    expect(bulk).toMatchObject({
      kind: 'auth',
      status: 401,
      code: 'INVALID_TOKEN',
      authScope: 'all',
    });
    expect(f.calls).toHaveLength(2); // never retried
  });
});

describe('D21-01: the request bodies have exactly the documented fields (unknown fields are a 400)', () => {
  it('fleet mode sends {page, limit}; id mode sends {asset_ids}', async () => {
    const f = fakeFetch(() => ({
      body: {
        success: true,
        data: [],
        pagination: { total: 0, page: 1, limit: 500, total_pages: 1 },
      },
    }));
    const r = rig(f.impl);
    for await (const p of r.api.walkFleet()) void p;
    await r.api.bulkByIds(['1', '2']);
    expect(Object.keys(f.calls[0]!.body as object).sort()).toEqual(['limit', 'page']);
    expect(Object.keys(f.calls[1]!.body as object)).toEqual(['asset_ids']);
  });
});
