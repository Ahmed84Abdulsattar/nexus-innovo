import {
  createDatomsConnector,
  type ApiCallRecord,
  type BudgetStore,
} from '@nexus/connectors-datoms';
import { FakeConnector, eventPage, type FakeEventsScript } from '@nexus/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventsRunner } from '../src/events/events-runner.js';
import { WorkerConnector } from '../src/jobs/worker-connector.js';
import {
  DAY,
  HOUR,
  MIN,
  MemoryEventsState,
  MemoryEventsStore,
  ON,
  T0,
  iso,
  makeRunner,
  steadySource,
  tick,
} from './events-rig.js';

/**
 * D21-03f: the events budget of ADR 0015 section 2, reproduced on a simulated clock.
 *
 * 1. The ADR table with the production defaults (fake connector): at most 1,600 calls a day, never more than 8 in
 *    5 minutes and at most 70 in an hour with 1 to 3 sweep pages; a busy day stays at most 15 in 5 minutes.
 * 2. The most aggressive in-range settings (D21-03d security review L3) through the REAL connector, budget tracker
 *    and fixtures (`createDatomsConnector`, fixtures mode), at share 1.0 and 0.1: every events cap (5 min, 1 h,
 *    24 h) stays at or under 90% in every window, counted from the calls the client recorded.
 */

/** The largest sum of `n` over any window of `ms` ending at a call (the window is `(t - ms, t]`). */
function maxIn(calls: readonly { at: number; n: number }[], ms: number): number {
  const sorted = [...calls].sort((a, b) => a.at - b.at);
  let best = 0;
  let sum = 0;
  let lo = 0;
  for (const c of sorted) {
    sum += c.n;
    while (sorted[lo]!.at <= c.at - ms) sum -= sorted[lo++]!.n;
    best = Math.max(best, sum);
  }
  return best;
}

/** A state that has read up to `t` with the sweep just done: the steady state the ADR table describes. */
function caughtUp(t: number) {
  return {
    v: 1,
    readThrough: iso(t),
    spanMs: DAY,
    sweep: { lastFinishedAt: iso(t), active: null },
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(t),
  };
}

/** Runs the fake-connector rig for `hours` on its own clock; returns the calls of each recorded run. */
async function simulate(script: FakeEventsScript, hours: number) {
  const rig = makeRunner(new FakeConnector({ events: script }));
  rig.state.value = caughtUp(T0 - MIN);
  const calls: { at: number; n: number }[] = [];
  const sweepPages: number[] = [];
  let sweepRun = 0;
  const end = T0 + hours * HOUR;
  while (rig.clock.t < end) {
    const before = rig.state.runs.length;
    const out = await tick(rig);
    expect('error' in out).toBe(false);
    if (rig.state.runs.length > before) {
      const run = rig.state.lastRun;
      calls.push({ at: rig.clock.t, n: run.apiCalls });
      expect(run.apiCalls).toBeLessThanOrEqual(ON.maxCallsPerTick);
      for (const w of run.details.windows) if (w.kind === 'sweep') sweepRun += w.pages;
      if (sweepRun > 0 && rig.state.state.sweep.active === null) {
        sweepPages.push(sweepRun);
        sweepRun = 0;
      }
    }
    rig.clock.t += await rig.runner.nextIntervalMs();
  }
  return { calls, sweepPages, rig };
}

describe('ADR 0015 section 2: the production defaults over a simulated 24 h', () => {
  it.each([
    // [label, script, sweep pages]
    ['1 sweep page (quiet)', () => [eventPage([])], 1],
    ['2 sweep pages', steadySource(15 * MIN, 50), 2],
    ['3 sweep pages', steadySource(10 * MIN, 50), 3],
  ] as [string, FakeEventsScript, number][])(
    '%s: <= 1,600 calls a day, <= 8 in any 5 min, <= 70 in any hour',
    async (_l, script, pages) => {
      const { calls, sweepPages } = await simulate(script, 24);
      const total = calls.reduce((s, c) => s + c.n, 0);
      expect(total).toBeLessThanOrEqual(1_600);
      expect(maxIn(calls, 5 * MIN)).toBeLessThanOrEqual(8);
      expect(maxIn(calls, HOUR)).toBeLessThanOrEqual(70);
      // One sweep an hour, each the expected number of pages.
      expect(sweepPages.length).toBeGreaterThanOrEqual(23);
      expect(new Set(sweepPages)).toEqual(new Set([pages]));
    },
  );

  it('a busy day (an 18-page sweep every hour) stays <= 15 calls in any 5 min and <= 3 a tick', async () => {
    // One event every 48 s (1,800 a day) in pages of 100: the 24 h sweep is 19 pages, paced 2 a tick.
    const { calls, sweepPages } = await simulate(steadySource(48_000, 100), 24);
    expect(maxIn(calls, 5 * MIN)).toBeLessThanOrEqual(15);
    expect(Math.max(...calls.map((c) => c.n))).toBeLessThanOrEqual(3);
    // The sweeps still finish (every hour or so), paced over ticks.
    expect(sweepPages.length).toBeGreaterThanOrEqual(20);
  });
});

/** Records every DATOMS call the client makes (what `integration.api_call` would hold). */
class RecordingStore implements BudgetStore {
  readonly records: ApiCallRecord[] = [];
  append(record: ApiCallRecord): Promise<void> {
    this.records.push(record);
    return Promise.resolve();
  }
  loadSince(): Promise<ApiCallRecord[]> {
    return Promise.resolve([]);
  }
}

/**
 * Settles a promise while the timers are fake: lets I/O and microtasks run, and when nothing else moves, jumps to the
 * next timer (a short budget wait of the client, at most 10 s), so the simulated clock moves as a real one would.
 */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  const tracked = p.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  for (let i = 0; !done && i < 10_000; i++) {
    for (let j = 0; j < 5 && !done; j++) await new Promise<void>((r) => setImmediate(r));
    if (!done && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
  }
  return tracked;
}

describe('the most aggressive in-range settings, real connector and budget tracker (fixtures)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const AGGRESSIVE = {
    ...ON,
    pollIntervalSeconds: 60,
    lookbackMinutes: 48,
    sweepIntervalMinutes: 15,
    sweepHours: 12,
    maxCallsPerTick: 5,
    backfillDays: 31,
  };

  it.each([1.0, 0.1])(
    'share %f: every events cap stays at or under 90% in every window (5 min, 1 h, 24 h)',
    async (share) => {
      const start = Date.parse('2026-10-19T00:00:00.000Z');
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: start });
      const calls = new RecordingStore();
      const connector = new WorkerConnector(
        () => Promise.resolve(share),
        (maxShare) =>
          createDatomsConnector({ env: {}, maxShare, maxShareCeiling: 1, callStore: calls }),
        { warn() {} },
        1,
      );
      const state = new MemoryEventsState();
      const store = new MemoryEventsStore();
      const runner = new EventsRunner({
        connector,
        store,
        state,
        settings: () => Promise.resolve(AGGRESSIVE),
        privacy: () => Promise.resolve({ reviewed: new Set(['18']), withheld: new Set(['67']) }),
        now: () => Promise.resolve(Date.now()),
        mode: 'fixtures',
        callsAllowed: true,
        slowdown: () => connector.slowdownFactor('events'),
        requestEarlyCatalogue: () => undefined,
        onWarning: () => undefined,
        log: { log() {}, warn() {}, error() {} },
      });

      // 26 hours: the 31-day first catch-up, then a whole day of polls and quarter-hour sweeps.
      const end = start + 26 * HOUR;
      let ticks = 0;
      while (Date.now() < end) {
        await settle(connector.refreshBudgetShare('events_sync'));
        await settle(runner.run(new AbortController().signal).catch(() => undefined));
        ticks++;
        vi.setSystemTime(Date.now() + (await settle(runner.nextIntervalMs())));
      }

      const events = calls.records
        .filter((r) => r.mode === 'events')
        .map((r) => ({ at: r.at, n: r.requests }));
      expect(events.length).toBeGreaterThan(0);
      expect(ticks).toBeGreaterThan(100);
      // The settings ask for more than the share allows at 0.1: the tracker, not luck, holds the line.
      if (share < 1) expect(maxIn(events, DAY)).toBeGreaterThanOrEqual(0.8 * 0.9 * 4_000 * share);
      // ADR 0015: 30 / 5 min, 300 / h, 4,000 / 24 h, each times the share; the tracker stops at 90%.
      expect(maxIn(events, 5 * MIN)).toBeLessThanOrEqual(0.9 * 30 * share);
      expect(maxIn(events, HOUR)).toBeLessThanOrEqual(0.9 * 300 * share);
      expect(maxIn(events, DAY)).toBeLessThanOrEqual(0.9 * 4_000 * share);
      // No other DATOMS call was made by this job.
      expect(calls.records.every((r) => r.mode === 'events')).toBe(true);
      if (share === 1) {
        // With the whole share the 31-day catch-up finishes and the job keeps up.
        expect(Date.parse(state.state.readThrough!)).toBeGreaterThan(end - 10 * MIN);
      }
    },
    120_000,
  );
});
