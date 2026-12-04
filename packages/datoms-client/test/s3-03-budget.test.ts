import { describe, expect, it } from 'vitest';
import {
  BudgetSkippedError,
  BudgetTracker,
  InMemoryBudgetStore,
  type BudgetStore,
  type UsageBucket,
} from '../src/index.js';
import { DatomsNetworkError } from '../src/index.js';
import { errorReply, fakeFetch, rig, syntheticRows } from './helpers.js';

const credits = { 'X-RateLimit-Unit': 'asset-read-credits', 'X-RateLimit-Limit': '2000' };
const NOW = Date.parse('2026-11-18T12:00:00Z');

describe('M4: a Retry-After is remembered and every attempt is checked', () => {
  it('blockUntil refuses every call until then, and never shortens a pause', () => {
    let t = NOW;
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => t });
    b.blockUntil('bulk', NOW + 300_000);
    b.blockUntil('bulk', NOW + 10_000);
    const d = b.check(1);
    expect(d).toMatchObject({ allowed: false, waitMs: 300_000 });
    t = NOW + 299_999;
    expect(b.check(1).allowed).toBe(false);
    t = NOW + 300_000;
    expect(b.check(1).allowed).toBe(true);
  });

  it('a 429 with a long Retry-After skips the tick AND blocks the next call without a request', async () => {
    const f = fakeFetch(() => errorReply(429, 'RATE_LIMITED', { 'Retry-After': '600' }));
    const r = rig(f.impl);
    await expect(r.api.bulkByIds(['1'])).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(1);
    expect(r.callStore.records[0]).toMatchObject({ status: 429, retryAfterMs: 600_000 });
    // The next call (a later tick) is refused by the tracker, no request leaves.
    await expect(r.api.bulkByIds(['1'])).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(1);
    // After a restart the pause is restored from the store.
    const fresh = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => r.clock.t });
    await fresh.restore(r.callStore);
    expect(fresh.check(1).allowed).toBe(false);
    r.clock.t += 600_001;
    expect(fresh.check(1).allowed).toBe(true);
  });

  it('the budget is checked again before each retry attempt', async () => {
    // eslint-disable-next-line prefer-const -- assigned after the fetch handler that uses it
    let r!: ReturnType<typeof rig>;
    const f = fakeFetch((_call, n) => {
      if (n === 1) {
        r.budget.blockUntil('bulk', r.clock.t + 3_600_000); // another consumer made us stop meanwhile
        return errorReply(503, 'UNAVAILABLE');
      }
      return { body: { success: true, data: [] }, headers: credits };
    });
    r = rig(f.impl);
    await expect(r.api.bulkByIds(['1'])).rejects.toBeInstanceOf(BudgetSkippedError);
    expect(f.calls).toHaveLength(1);
  });

  it('a timeout or network error is counted with its estimated credits and logged as status 0', async () => {
    const f = fakeFetch(() => {
      throw new DatomsNetworkError('boom');
    });
    // fakeFetch rethrows from the handler as a rejected fetch: DatomsHttp wraps it in a network error.
    const r = rig(f.impl);
    await expect(r.api.bulkByIds(['1', '2', '3'])).rejects.toBeDefined();
    const zero = r.callStore.records.filter((x) => x.status === 0);
    expect(zero.length).toBeGreaterThan(1); // every attempt
    expect(zero.every((x) => x.credits === 3)).toBe(true);
    expect(r.budget.usage().find((u) => u.name === '1m')!.used).toBe(3 * zero.length);
  });

  it('an abort is not recorded as a call', async () => {
    const f = fakeFetch(() => ({ body: { success: true, data: syntheticRows(1) } }));
    const r = rig(f.impl);
    const ac = new AbortController();
    ac.abort();
    await expect(r.api.bulkByIds(['1'], ac.signal)).rejects.toBeDefined();
    expect(r.callStore.records).toHaveLength(0);
  });
});

describe('M5: the tracker and its restore scale', () => {
  /** A store that has 30 days of usage as the SQL aggregate would return it (about 500,000 calls). */
  function bigStore(): { store: BudgetStore; calls: number } {
    const buckets: UsageBucket[] = [];
    let calls = 0;
    for (let m = 30 * 24 * 60; m >= 1; m--) {
      const n = 11 + (m % 3); // about 12 calls a minute
      calls += n;
      buckets.push({ minuteMs: NOW - m * 60_000, group: 'bulk', requests: n, credits: n * 22 });
    }
    return {
      calls,
      store: {
        append: () => Promise.resolve(),
        loadSince: () => Promise.resolve([]),
        loadBuckets: () => Promise.resolve(buckets),
      },
    };
  }

  it('restores 30 days (about 500k calls) in well under a second and keeps check() fast', async () => {
    const { store, calls } = bigStore();
    expect(calls).toBeGreaterThan(450_000);
    // The 30 days are read for the optional monthly allowance (DATOMS itself has no 30-day cap since 21 Oct 2026).
    const b = new BudgetTracker({
      fleetSize: 500,
      maxShare: 1,
      monthlyAllowance: 1e12,
      now: () => NOW,
    });
    const t0 = performance.now();
    await b.restore(store);
    const restoreMs = performance.now() - t0;
    expect(restoreMs).toBeLessThan(1_000);
    const used = b.usage().find((u) => u.name === 'monthly-allowance')!.used;
    expect(used).toBeGreaterThan(450_000 * 22 * 0.99);

    const t1 = performance.now();
    for (let i = 0; i < 1_000; i++) b.check(22);
    const perCheckMs = (performance.now() - t1) / 1_000;
    console.info(
      `[bench budget] restore of ${calls} calls: ${Math.round(restoreMs)} ms; check(): ${perCheckMs.toFixed(3)} ms`,
    );
    expect(perCheckMs).toBeLessThan(3);
  });

  it('prune does not assume an order: out-of-order records and restores are all counted', () => {
    let t = NOW;
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => t });
    b.record(NOW - 30_000, 100);
    b.record(NOW - 200_000, 100); // older than the 1 m window, inside 5 m
    b.record(NOW - 10_000, 100);
    expect(b.usage().find((u) => u.name === '1m')!.used).toBe(200);
    expect(b.usage().find((u) => u.name === '5m')!.used).toBe(300);
    t = NOW + 400_000; // 6.7 minutes later: the exact calls are gone, the hour still has them
    b.record(t, 1);
    expect(b.usage().find((u) => u.name === '5m')!.used).toBe(1);
    expect(b.usage().find((u) => u.name === '1h')!.used).toBe(301);
  });

  it('the in-memory store aggregates per minute and group like the SQL does', async () => {
    const s = new InMemoryBudgetStore();
    const rec = (at: number, mode: 'fleet' | 'assets', c: number) =>
      s.append({
        at,
        endpoint: 'x',
        mode,
        status: 200,
        durationMs: 1,
        credits: c,
        requests: 1,
        correlationId: 'c',
      });
    await rec(NOW - 90_000, 'fleet', 5);
    await rec(NOW - 80_000, 'fleet', 7);
    await rec(NOW - 80_000, 'assets', 0);
    const buckets = await s.loadBuckets(NOW - 3_600_000);
    expect(buckets).toEqual([
      { minuteMs: NOW - 120_000, group: 'bulk', requests: 2, credits: 12 },
      { minuteMs: NOW - 120_000, group: 'assets', requests: 1, credits: 0 },
    ]);
  });
});

describe('N2: the ring windows over-count a partial minute, never under-count', () => {
  it('a call 59 min 50 s ago is inside the 1 h window even when the clock is mid-minute', () => {
    const t = NOW + 30_000; // 12:00:30
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => t });
    b.record(t - 3_590_000, 100); // 11:00:40: inside the last hour, in the minute that started 60 minutes ago
    expect(b.usage().find((u) => u.name === '1h')!.used).toBe(100);
    b.record(t - 3_700_000, 50); // 10:58:50: outside
    expect(b.usage().find((u) => u.name === '1h')!.used).toBe(100);
  });
});
