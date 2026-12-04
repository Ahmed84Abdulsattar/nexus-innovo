import { describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  DatomsApiError,
  InMemoryPageSizeStore,
  MAX_503_PAUSE_MS,
  MIN_LEARNED_PAGE_LIMIT,
  withRetry,
  type DatomsResponse,
} from '../src/index.js';
import { errorReply, fakeFetch, rig, syntheticRows } from './helpers.js';

/** Fixes from the security review of the D21 branch (M2, L1, L2, L6, L7). */

const T0 = Date.parse('2026-12-04T12:00:00Z');

/** A fleet-mode server: `reply` decides per (limit, page); otherwise it serves `total` synthetic rows. */
function fleetServer(total: number, reply: (limit: number, page: number) => object | undefined) {
  const rows = syntheticRows(total);
  return fakeFetch((call) => {
    const { page, limit } = call.body as { page: number; limit: number };
    const special = reply(limit, page);
    if (special) return special;
    return {
      body: {
        success: true,
        data: rows.slice((page - 1) * limit, page * limit),
        pagination: { total, page, limit, total_pages: Math.ceil(total / limit) },
      },
    };
  });
}

async function drain(r: ReturnType<typeof rig>): Promise<number> {
  let n = 0;
  for await (const p of r.api.walkFleet()) n += p.readings.length;
  return n;
}

describe('M2: a learned page size is stored only after a page at it succeeded', () => {
  it('422s all the way down to 1 (the walk fails) leave the stored size unchanged', async () => {
    const stored = { limit: 125, learnedAt: T0 - 3_600_000 };
    const pageSizes = new InMemoryPageSizeStore(stored);
    const s = fleetServer(10, () => errorReply(422, 'PAGE_RESPONSE_TOO_LARGE'));
    const r = rig(s.impl, { pageSizes });
    await expect(drain(r)).rejects.toBeInstanceOf(DatomsApiError);
    expect(s.calls.map((c) => (c.body as { limit: number }).limit)).toEqual([
      125, 62, 31, 15, 7, 3, 1,
    ]);
    expect(await pageSizes.get()).toEqual(stored);
  });

  it('nothing is stored when the halved page then fails for another reason', async () => {
    const pageSizes = new InMemoryPageSizeStore();
    const s = fleetServer(10, (limit) =>
      limit === 500 ? errorReply(422, 'PAGE_RESPONSE_TOO_LARGE') : errorReply(500, 'INTERNAL'),
    );
    const r = rig(s.impl, { pageSizes });
    await expect(drain(r)).rejects.toBeInstanceOf(DatomsApiError);
    expect(await pageSizes.get()).toBeUndefined();
  });

  it('a 422 with another code still halves the walk but is never stored', async () => {
    const pageSizes = new InMemoryPageSizeStore();
    const s = fleetServer(600, (limit) =>
      limit === 500 ? errorReply(422, 'SOMETHING_NEW') : undefined,
    );
    const r = rig(s.impl, { pageSizes });
    expect(await drain(r)).toBe(600);
    expect(await pageSizes.get()).toBeUndefined();
  });

  it('PAGE_RESPONSE_TOO_LARGE (or no code), then a good page: that size is stored, never below 50', async () => {
    const a = new InMemoryPageSizeStore();
    const sa = fleetServer(600, (limit) => (limit === 500 ? { status: 422 } : undefined));
    expect(await drain(rig(sa.impl, { pageSizes: a }))).toBe(600);
    expect((await a.get())?.limit).toBe(250);

    const b = new InMemoryPageSizeStore();
    const sb = fleetServer(40, (limit) =>
      limit > 31 ? errorReply(422, 'PAGE_RESPONSE_TOO_LARGE') : undefined,
    );
    expect(await drain(rig(sb.impl, { pageSizes: b }))).toBe(40);
    expect(MIN_LEARNED_PAGE_LIMIT).toBe(50);
    expect((await b.get())?.limit).toBe(50); // the walk used 31, the next one starts at 50
  });
});

describe('L1: X-RateLimit-Reset is clamped to the group window', () => {
  const tracker = () => {
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => T0 });
    return b;
  };
  it('a bulk or list reset above 60 s, or above 1e9, counts as 60 s', () => {
    for (const reset of ['3600', '2000000000', '1e12', '-5', 'x']) {
      const b = tracker();
      b.applyHeaders({ unit: 'requests', remaining: '0', reset }, 'bulk');
      expect(b.check(1), reset).toMatchObject({ allowed: false, waitMs: 60_000 });
      const l = tracker();
      l.applyHeaders({ remaining: '0', reset }, 'assets');
      expect(l.check(0, 'assets'), reset).toMatchObject({ allowed: false, waitMs: 60_000 });
    }
  });
  it('a reset inside the window is used as sent; events may reset up to 24 h', () => {
    const b = tracker();
    b.applyHeaders({ unit: 'requests', remaining: '0', reset: '45' }, 'bulk');
    expect(b.check(1)).toMatchObject({ waitMs: 45_000 });
    const e = tracker();
    e.applyHeaders({ remaining: '0', reset: '3600' }, 'events');
    expect(e.check(0, 'events')).toMatchObject({ waitMs: 3_600_000 });
    const far = tracker();
    far.applyHeaders({ remaining: '0', reset: '90000' }, 'events'); // over 24 h
    expect(far.check(0, 'events')).toMatchObject({ waitMs: 60_000 });
  });
});

describe('L2: long Retry-After pauses', () => {
  it('a 503 pause is capped at 15 minutes and logged as nexus.sync.warning datoms_retry_after', async () => {
    const f = fakeFetch(() => errorReply(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '7200' }));
    const r = rig(f.impl);
    await expect(r.api.bulkByIds(['1'])).rejects.toBeInstanceOf(DatomsApiError);
    expect(MAX_503_PAUSE_MS).toBe(15 * 60_000);
    expect(r.callStore.records[0]).toMatchObject({ status: 503, retryAfterMs: MAX_503_PAUSE_MS });
    expect(r.budget.blockedUntilMs('bulk')).toBe(r.callStore.records[0]!.at + MAX_503_PAUSE_MS);
    expect(
      r.lines.some(
        (l) => l.startsWith('warn nexus.sync.warning') && l.includes('"code":"datoms_retry_after"'),
      ),
    ).toBe(true);
  });

  it('a 429 may still ask for longer (up to a day), with the same warning', async () => {
    const f = fakeFetch(() => errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'Retry-After': '7200' }));
    const r = rig(f.impl);
    await expect(r.api.bulkByIds(['1'])).rejects.toBeDefined();
    expect(r.callStore.records[0]!.retryAfterMs).toBe(7_200_000);
    expect(r.lines.some((l) => l.includes('datoms_retry_after'))).toBe(true);
  });

  it('a short pause logs no warning', async () => {
    const f = fakeFetch((_c, n) =>
      n === 1
        ? errorReply(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '5' })
        : { body: { success: true, data: syntheticRows(1) } },
    );
    const r = rig(f.impl);
    await r.api.bulkByIds(['1000']);
    expect(r.lines.some((l) => l.includes('datoms_retry_after'))).toBe(false);
  });
});

describe('L6: a 429 wait is at least 1 s', () => {
  it('Retry-After: 0 waits 1 s in the retry loop and pauses the group 1 s', async () => {
    const res = (status: number, retryAfter?: string): DatomsResponse => ({
      status,
      ok: status < 300,
      rateLimit: retryAfter === undefined ? {} : { retryAfter },
      durationMs: 1,
    });
    const waits: number[] = [];
    let i = 0;
    const replies = [res(429, '0'), res(200)];
    await withRetry(() => Promise.resolve(replies[i++]!), {
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    expect(waits).toEqual([1_000]);

    const f = fakeFetch((_c, n) =>
      n === 1
        ? errorReply(429, 'RATE_LIMIT_EXCEEDED', { 'Retry-After': '0' })
        : { body: { success: true, data: syntheticRows(1) } },
    );
    const r = rig(f.impl);
    await r.api.bulkByIds(['1000']);
    expect(r.waits).toEqual([1_000]);
    expect(r.callStore.records[0]!.retryAfterMs).toBe(1_000);
  });
});

describe('L7: rate-limit headers are stored and logged safely', () => {
  it('an unknown Unit is stored as "other"; the two documented ones as sent', async () => {
    const units = ['asset-read-credits', 'requests', 'x'.repeat(500)];
    const f = fakeFetch((_c, n) => ({
      body: { success: true, data: syntheticRows(1) },
      headers: { 'X-RateLimit-Unit': units[n - 1]!, 'X-RateLimit-Remaining': '9' },
    }));
    const r = rig(f.impl);
    for (let k = 0; k < 3; k++) await r.api.bulkByIds(['1000']);
    expect(r.callStore.records.map((x) => x.unit)).toEqual([
      'asset-read-credits',
      'requests',
      'other',
    ]);
  });

  it('logged header values are cut to 64 characters', async () => {
    const long = 'y'.repeat(300);
    const f = fakeFetch(() => ({
      body: { success: true, data: syntheticRows(1) },
      headers: { 'X-RateLimit-Unit': long, 'X-RateLimit-Limit': long },
    }));
    const r = rig(f.impl);
    await r.api.bulkByIds(['1000']);
    const line = r.lines.find((l) => l.startsWith('info DATOMS call'))!;
    expect(line).toContain('y'.repeat(64));
    expect(line).not.toContain('y'.repeat(65));
  });
});
