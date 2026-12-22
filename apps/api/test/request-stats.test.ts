import { describe, expect, it } from 'vitest';
import { MAX_SAMPLES, RequestStats } from '../src/common/observability/request-stats.js';

describe('RequestStats', () => {
  it('has nothing to say about a window without requests', () => {
    expect(new RequestStats().flush()).toBeUndefined();
  });

  it('gives count, 5xx count, nearest-rank percentiles and the maximum, then starts again', () => {
    const stats = new RequestStats();
    // 1..100 ms in a mixed order; five of them answered 5xx.
    for (let i = 0; i < 100; i += 1) {
      const ms = ((i * 37) % 100) + 1;
      stats.record(ms, ms > 95 ? 503 : 200);
    }
    expect(stats.flush()).toEqual({
      count: 100,
      errors5xx: 5,
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
      maxMs: 100,
    });
    expect(stats.flush()).toBeUndefined();
    stats.record(12.345, 404);
    expect(stats.flush()).toEqual({
      count: 1,
      errors5xx: 0,
      p50Ms: 12.3,
      p95Ms: 12.3,
      p99Ms: 12.3,
      maxMs: 12.3,
    });
  });

  it('shows one slow request in twenty in the p95 but not in the median', () => {
    const stats = new RequestStats();
    for (let i = 0; i < 18; i += 1) stats.record(20, 200);
    stats.record(900, 200);
    stats.record(950, 200);
    const s = stats.flush();
    expect(s?.p50Ms).toBe(20);
    expect(s?.p95Ms).toBe(900);
    expect(s?.maxMs).toBe(950);
  });

  it('ignores a time that is not a number', () => {
    const stats = new RequestStats();
    stats.record(Number.NaN, 200);
    stats.record(-1, 200);
    stats.record(Number.POSITIVE_INFINITY, 200);
    expect(stats.flush()).toBeUndefined();
  });

  it('keeps a bounded sample of a very busy window, with exact count, 5xx count and maximum', () => {
    let seed = 42;
    const random = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const stats = new RequestStats(random);
    const total = MAX_SAMPLES * 5;
    // 90 % take 10 ms, 10 % take 500 ms; one takes 9 s.
    for (let i = 0; i < total; i += 1)
      stats.record(i % 10 === 0 ? 500 : 10, i % 100 === 0 ? 500 : 200);
    stats.record(9_000, 200);
    const samples = (stats as unknown as { samples: number[] }).samples;
    expect(samples).toHaveLength(MAX_SAMPLES);
    const slowShare = samples.filter((ms) => ms === 500).length / MAX_SAMPLES;
    expect(slowShare).toBeGreaterThan(0.08);
    expect(slowShare).toBeLessThan(0.12);
    const s = stats.flush();
    expect(s?.count).toBe(total + 1);
    expect(s?.errors5xx).toBe(total / 100);
    expect(s?.p50Ms).toBe(10);
    expect(s?.p95Ms).toBe(500);
    expect(s?.maxMs).toBe(9_000);
  });
});
