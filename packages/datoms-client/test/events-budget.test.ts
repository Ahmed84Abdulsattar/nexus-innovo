import { describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  ENDPOINT_EVENTS,
  EVENT_WINDOWS,
  InMemoryBudgetStore,
  REQUEST_WINDOWS,
  type ApiCallRecord,
} from '../src/index.js';

/**
 * D21-03b: the `events` budget group (ADR 0015 section 2 item 6): 30 per 5 min, 300 per hour, 4,000 per 24 h, each
 * times the effective share, waiting or skipping above 90%; its own slow-down; restored per group after a restart.
 */

const T0 = Date.parse('2026-12-04T12:00:00Z');
const MIN = 60_000;

function tracker(share = 1, ceiling?: number) {
  const clock = { t: T0 };
  const b = new BudgetTracker({
    fleetSize: 500,
    maxShare: share,
    ...(ceiling !== undefined ? { maxShareCeiling: ceiling } : {}),
    now: () => clock.t,
  });
  return { b, clock };
}

/** Calls `check` then `record` until the tracker refuses; returns how many were allowed. */
function allowedInARow(b: BudgetTracker, at: number, max = 100): number {
  let n = 0;
  while (n < max && b.check(0, 'events').allowed) {
    b.record(at, 0, 1, 'events');
    n++;
  }
  return n;
}

describe('events budget group', () => {
  it('the group windows are the reference limits', () => {
    expect(EVENT_WINDOWS).toBe(REQUEST_WINDOWS.events);
    expect(EVENT_WINDOWS.map((w) => [w.ms / MIN, w.requests])).toEqual([
      [5, 30],
      [60, 300],
      [24 * 60, 4_000],
    ]);
  });

  it('share 1.0: 27 calls in 5 minutes, the 28th (and so the 31st) is refused', () => {
    const { b } = tracker(1);
    expect(allowedInARow(b, T0)).toBe(27);
    expect(b.check(0, 'events').allowed).toBe(false);
  });

  it('share 0.1: 2 calls in 5 minutes, the 3rd (and so the 4th) is refused', () => {
    const { b } = tracker(0.1);
    expect(allowedInARow(b, T0)).toBe(2);
    const d = b.check(0, 'events');
    expect(d.allowed).toBe(false);
    // It waits until the oldest call leaves the 5-minute window.
    expect(d.waitMs).toBe(5 * MIN);
  });

  it('the share ceiling applies to the events group too', () => {
    const { b } = tracker(1, 0.1);
    expect(allowedInARow(b, T0)).toBe(2);
  });

  it('events calls never touch the other groups, and the other groups never touch events', () => {
    const { b } = tracker(1);
    b.record(T0, 0, 27, 'events');
    expect(b.check(0, 'events').allowed).toBe(false);
    expect(b.check(500, 'bulk').allowed).toBe(true);
    expect(b.check(0, 'assets').allowed).toBe(true);
    const other = tracker(1).b;
    other.record(T0, 1_800, 216, 'bulk');
    other.record(T0, 0, 54, 'assets');
    expect(other.check(0, 'events').allowed).toBe(true);
  });

  it('slowdownFactor per group: the events job slows on its own quota, the bulk poll ignores it', () => {
    const { b } = tracker(1);
    b.record(T0, 0, 25, 'events'); // 83% of the 5-minute cap
    expect(b.slowdownFactor('events')).toBe(2);
    expect(b.slowdownFactor('bulk')).toBe(1);
    expect(b.slowdownFactor()).toBe(2); // the worst of all windows, unchanged
    b.record(T0, 0, 3, 'events'); // 93%
    expect(b.slowdownFactor('events')).toBe(5);

    const bulk = tracker(1).b;
    bulk.record(T0, 1_700, 1, 'bulk'); // 85% of the 1-minute credit cap (4F = 2,000)
    expect(bulk.slowdownFactor('bulk')).toBe(2);
    expect(bulk.slowdownFactor('events')).toBe(1);
  });

  it('a restart restores events usage from integration.api_call, per group', async () => {
    const store = new InMemoryBudgetStore();
    const call = (mode: ApiCallRecord['mode'], at: number): Promise<void> =>
      store.append({
        at,
        endpoint: mode === 'events' ? ENDPOINT_EVENTS : 'telemetry.bulk',
        mode,
        status: 200,
        durationMs: 1,
        credits: mode === 'events' ? 0 : 10,
        requests: 1,
        correlationId: 'c',
      });
    for (let i = 0; i < 20; i++) await call('events', T0 - 2 * MIN);
    for (let i = 0; i < 100; i++) await call('events', T0 - 3 * 60 * MIN);
    await call('fleet', T0 - 2 * MIN);
    const { b } = tracker(1);
    await b.restore(store);
    const used = Object.fromEntries(b.usage().map((u) => [u.name, u.used]));
    expect(used['events-requests-5m']).toBe(20);
    expect(used['events-requests-1h']).toBe(20);
    expect(used['events-requests-24h']).toBe(120);
    expect(used['requests-1m']).toBe(0);
    expect(used['5m']).toBe(10); // only the bulk call spent credits
    // 20 of 27 used: 7 more events calls fit in this 5-minute window.
    expect(allowedInARow(b, T0)).toBe(7);
  });
});
