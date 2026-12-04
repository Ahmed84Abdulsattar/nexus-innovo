import { describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  DatomsNetworkError,
  DatomsResponseTooLargeError,
  defaultSleep,
  safeErrorText,
  withRetry,
  type DatomsResponse,
} from '../src/index.js';
import { DatomsHttp, readCappedText } from '../src/http.js';
import { errorReply, fakeFetch, rig, syntheticRows, testConfig } from './helpers.js';

const credits = { 'X-RateLimit-Unit': 'asset-read-credits', 'X-RateLimit-Limit': '2000' };

/** A fetch that never answers until its own signal aborts (like a hung connection). */
const hungFetch = ((_input: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
    );
  })) as typeof fetch;

describe('L1: abortable work', () => {
  it('an abort ends an in-flight request at once, and is not a network error', async () => {
    const http = new DatomsHttp(testConfig, hungFetch, 30_000);
    const ac = new AbortController();
    const p = http.request('GET', '/assets', undefined, ac.signal);
    setTimeout(() => ac.abort(), 10);
    const err = await p.catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(DatomsNetworkError);
    expect((err as Error).name).toBe('AbortError');
  });

  it('an already aborted signal makes no request', async () => {
    let calls = 0;
    const http = new DatomsHttp(testConfig, (() => {
      calls++;
      return Promise.resolve(new Response('{}'));
    }) as typeof fetch);
    const ac = new AbortController();
    ac.abort();
    await expect(http.request('GET', '/assets', undefined, ac.signal)).rejects.toThrow();
    expect(calls).toBe(0);
  });

  it('the 30 s timeout still applies next to the caller signal (a timeout is a network error)', async () => {
    const http = new DatomsHttp(testConfig, hungFetch, 20);
    const err = await http
      .request('GET', '/assets', undefined, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsNetworkError);
  });

  it('defaultSleep rejects when the signal aborts, and clears its timer', async () => {
    const ac = new AbortController();
    const p = defaultSleep(60_000, ac.signal);
    ac.abort(new Error('lock lost'));
    await expect(p).rejects.toThrow('lock lost');
    const done = new AbortController();
    done.abort();
    await expect(defaultSleep(1, done.signal)).rejects.toBeDefined();
  });

  it('withRetry: abort during the backoff wait stops the retries', async () => {
    const ac = new AbortController();
    let tries = 0;
    const p = withRetry<unknown>(
      () => {
        tries++;
        return Promise.resolve({ status: 503, ok: false, rateLimit: {}, durationMs: 1 });
      },
      { sleep: defaultSleep, signal: ac.signal, random: () => 0 },
    );
    setTimeout(() => ac.abort(), 20);
    await expect(p).rejects.toBeDefined();
    expect(tries).toBe(1);
  });

  it('withRetry: throwIfAborted runs before each attempt', async () => {
    const ac = new AbortController();
    let tries = 0;
    const p = withRetry<unknown>(
      () => {
        tries++;
        ac.abort();
        return Promise.resolve({
          status: 500,
          ok: false,
          rateLimit: {},
          durationMs: 1,
        } as DatomsResponse);
      },
      { sleep: () => Promise.resolve(), signal: ac.signal },
    );
    await expect(p).rejects.toBeDefined();
    expect(tries).toBe(1);
  });

  it('the budget wait is abortable', async () => {
    const f = fakeFetch(() => ({ body: { success: true, data: [] }, headers: credits }));
    const r = rig(f.impl);
    // Fill the 1-minute window so the next call has to wait.
    r.budget.record(r.clock.t, 1_900, 1);
    const ac = new AbortController();
    const seen: AbortSignal[] = [];
    const api = new DatomsApi({
      client: new DatomsClient(testConfig, f.impl),
      budget: r.budget,
      pageSizes: r.pageSizes,
      maxBudgetWaitMs: 120_000,
      now: () => r.clock.t,
      sleep: (_ms, signal) =>
        new Promise<void>((_res, rej) => {
          if (signal) seen.push(signal);
          signal?.addEventListener('abort', () => rej(signal.reason));
        }),
    });
    const p = api.bulkByIds(['1', '2', '3', '4', '5'], ac.signal);
    setTimeout(() => ac.abort(new Error('stop')), 10);
    await expect(p).rejects.toThrow('stop');
    expect(seen).toHaveLength(1);
    expect(f.calls).toHaveLength(0);
  });

  it('walkFleet and bulkByIds stop on an aborted signal before calling', async () => {
    const f = fakeFetch(() => ({ body: { success: true, data: [] }, headers: credits }));
    const { api } = rig(f.impl);
    const ac = new AbortController();
    ac.abort();
    await expect(api.bulkByIds(['1'], ac.signal)).rejects.toBeDefined();
    await expect(api.walkFleet(ac.signal).next()).rejects.toBeDefined();
    expect(f.calls).toHaveLength(0);
  });

  it('an abort between pages of a fleet walk ends it', async () => {
    const rows = syntheticRows(1200);
    const f = fakeFetch((call) => {
      const { page = 1, limit = 500 } = call.body as { page?: number; limit?: number };
      return {
        body: {
          success: true,
          data: rows.slice((page - 1) * limit, page * limit),
          pagination: { total: 1200, page, limit, total_pages: 3 },
        },
        headers: credits,
      };
    });
    const { api } = rig(f.impl);
    const ac = new AbortController();
    const walk = api.walkFleet(ac.signal);
    await walk.next();
    ac.abort();
    await expect(walk.next()).rejects.toBeDefined();
    expect(f.calls).toHaveLength(1);
  });
});

describe('response too large is its own error and is never retried', () => {
  it('readCappedText throws DatomsResponseTooLargeError, which is not a network error', async () => {
    const err = await readCappedText(new Response('x'.repeat(200)), 100).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsResponseTooLargeError);
    expect(err).not.toBeInstanceOf(DatomsNetworkError);
  });

  it('through DatomsHttp: one request only, even with retries available', async () => {
    let calls = 0;
    const http = new DatomsHttp(
      testConfig,
      (() => {
        calls++;
        return Promise.resolve(new Response('y'.repeat(500)));
      }) as typeof fetch,
      30_000,
      { maxResponseBytes: 100 },
    );
    const sleeps: number[] = [];
    const err = await withRetry(() => http.request('GET', '/assets'), {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatomsResponseTooLargeError);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('a network error is still retried (control)', async () => {
    let calls = 0;
    await withRetry(
      () => {
        calls++;
        if (calls < 3) throw new DatomsNetworkError('boom');
        return Promise.resolve({ status: 200, ok: true, rateLimit: {}, durationMs: 1 });
      },
      { sleep: () => Promise.resolve(), random: () => 0 },
    );
    expect(calls).toBe(3);
  });
});

describe('budget ceiling inside the tracker (I1/L4)', () => {
  it('the share in use never exceeds the ceiling, whatever setMaxShare is given', () => {
    const b = new BudgetTracker({ fleetSize: 500, maxShare: 1, maxShareCeiling: 0.1 });
    expect(b.maxShare).toBe(0.1);
    b.setMaxShare(1);
    expect(b.maxShare).toBe(0.1);
    b.setMaxShare(0.05);
    expect(b.maxShare).toBe(0.05);
    // 1-minute cap = 4 x 500 x 0.1 = 200 credits; 90% = 180.
    const small = new BudgetTracker({ fleetSize: 500, maxShare: 1, maxShareCeiling: 0.1 });
    expect(small.check(181).allowed).toBe(false);
    expect(small.check(180).allowed).toBe(true);
  });

  it('refuses a ceiling outside (0, 1]', () => {
    for (const bad of [0, -1, 2, NaN, Infinity]) {
      expect(
        () => new BudgetTracker({ fleetSize: 1, maxShare: 1, maxShareCeiling: bad }),
      ).toThrow();
    }
  });
});

describe('persisted usage restores the windows (L3)', () => {
  it('restore() brings back earlier calls, so a restart does not reset the budget', async () => {
    const f = fakeFetch(() => errorReply(500, 'X'));
    const r = rig(f.impl);
    for (let i = 0; i < 9; i++)
      r.callStore.records.push({
        at: r.clock.t - i * 60_000,
        endpoint: 'telemetry.bulk',
        mode: 'fleet',
        status: 200,
        durationMs: 1,
        credits: 500,
        requests: 1,
        correlationId: 'c',
      });
    const fresh = new BudgetTracker({ fleetSize: 500, maxShare: 1, now: () => r.clock.t });
    expect(fresh.usage().find((u) => u.name === '1h')!.used).toBe(0);
    await fresh.restore(r.callStore);
    expect(fresh.usage().find((u) => u.name === '1h')!.used).toBe(4_500);
    expect(fresh.usage().find((u) => u.name === '24h')!.used).toBe(4_500);
    expect(fresh.usage().find((u) => u.name === '30d')).toBeUndefined(); // no 30-day cap (D21-01)
  });
});

describe('L2: the small sanitiser of this package', () => {
  it('keeps only name and code for coded errors, redacts the rest', () => {
    const net = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    expect(safeErrorText(net)).toBe('Error ECONNREFUSED');
    const out = safeErrorText(new Error('failed https://u:p@h/x Bearer abc123 token=zzz'));
    expect(out).not.toMatch(/abc123|zzz|u:p@h/);
    expect(safeErrorText('x')).toBe('unknown error');
    expect(safeErrorText(new Error('a'.repeat(500))).length).toBeLessThanOrEqual(200);
  });
});
