import type { SourceEvent } from '@nexus/connectors-core';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventsScript,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, tick } from './events-rig.js';

/**
 * QA findings for D21-03f (events runner), found by the long "no lost events" simulation
 * (`qa-d21-03f-no-lost-events-sim.test.ts`). Each test first pinned the buggy behaviour; after the fixes (F4 in the
 * security re-check round, F5 = security review M1, F6 = security re-check N1) each asserts the fixed behaviour.
 */

function initial(readThrough: number, over: Record<string, unknown> = {}) {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    sweep: { lastFinishedAt: iso(readThrough), active: null },
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(readThrough),
    ...over,
  };
}

const ev = (id: string, t: number): SourceEvent =>
  fakeEvent({ externalId: id, occurredAt: new Date(t), recordedAt: new Date(t) });

/** Newest first, `pageSize` per page; one empty page for an empty window. */
function pagesOf(events: SourceEvent[], pageSize: number) {
  const sorted = [...events].sort(
    (a, b) =>
      b.occurredAt.getTime() - a.occurredAt.getTime() || (a.externalId < b.externalId ? 1 : -1),
  );
  if (sorted.length === 0) return [eventPage([])];
  const out = [];
  for (let i = 0; i < sorted.length; i += pageSize)
    out.push(eventPage(sorted.slice(i, i + pageSize)));
  return out;
}

/** A source over a fixed list of events (inclusive `from` and `to`, like DATOMS). */
function source(events: SourceEvent[], pageSize: number): FakeEventsScript {
  return (w) =>
    pagesOf(
      events.filter(
        (e) =>
          e.occurredAt.getTime() >= w.from.getTime() && e.occurredAt.getTime() <= w.to.getTime(),
      ),
      pageSize,
    );
}

describe('QA finding F4 (high): a paced sweep whose oldest event read is at its `from` never finishes', () => {
  it('fixed: the instant `from` is read again, the sweep finishes, the next sweeps run and find the late event', async () => {
    const RT = T0 - MIN;
    // The poll of tick 1 reads up to T0, so the sweep is [T0 - 24 h, T0].
    const F = T0 - ON.sweepHours * HOUR; // the sweep's `from`
    // The sweep window holds 3 pages (1 per page): newest at RT - 1 h, then two events at exactly F (inclusive).
    // A late event (recorded 2.5 h late) is added later, inside the sweep range, for the NEXT sweep to find.
    const late = ev('late', RT + 30 * MIN);
    const events = [ev('n1', RT - HOUR), ev('f1', F), ev('f2', F)];
    const c = new FakeConnector({
      events: (w, call) => {
        const visible = [...events, ...(rig.clock.t >= RT + 3 * HOUR ? [late] : [])];
        return source(visible, 1)(w, call);
      },
    });
    const rig = makeRunner(c);
    rig.state.value = initial(RT, {
      sweep: { lastFinishedAt: iso(RT - 2 * HOUR), active: null },
    });

    // Tick 1: the poll (1 call), then the sweep with the 2 calls left: pages n1 and f2 (newest first: time, then id), then out of calls.
    await tick(rig);
    expect(rig.state.lastRun.details.windows.map((w) => [w.kind, w.pages, w.complete])).toEqual([
      ['poll', 1, true],
      ['sweep', 2, false],
    ]);
    // `upTo` moved back to the oldest event read, which is the sweep's own `from`.
    expect(rig.state.state.sweep.active).toEqual({
      from: iso(F),
      to: iso(T0),
      upTo: iso(F),
      walk: null,
    });

    // Four more hours of ticks.
    let sweepWindows = 0;
    for (let m = 0; m < 4 * 60; m++) {
      rig.clock.t += MIN;
      await tick(rig);
      sweepWindows += rig.state.lastRun.details.windows.filter((w) => w.kind === 'sweep').length;
    }
    // FIXED: the next tick reads the instant [F, F] (both ends inclusive) whole and closes the sweep; new sweeps run
    // every interval after that.
    const second = rig.state.runs[1]!;
    expect(second.details.windows.filter((w) => w.kind === 'sweep')).toEqual([
      { kind: 'sweep', from: iso(F), to: iso(F), pages: 2, complete: true },
    ]);
    expect(rig.state.state.sweep.lastFinishedAt).not.toBe(iso(RT - 2 * HOUR));
    expect(sweepWindows).toBeGreaterThan(3);
    // f1 (on the page not read in tick 1) and the late event (found by a later sweep) are stored.
    const stored = new Set([...rig.store.rows.values()].map((e) => e.externalId));
    expect(stored.has('f2')).toBe(true);
    expect(stored.has('f1')).toBe(true);
    expect(stored.has('late')).toBe(true);
    expect(rig.state.runs.every((r) => r.status !== 'failed')).toBe(true);
  });
});

describe('QA finding F5 (medium): a forward window that never fits a tick stalls readThrough for ever', () => {
  it('fixed (security review M1): the window shrinks with its lookback, readThrough moves on, nothing after the burst is lost', async () => {
    const RT = T0 - MIN;
    // A burst: 8 events in the lookback (1 per page at a page size of 1 = 8 pages > 3 calls a tick), then one event
    // a minute after RT for the next hour (what the poll should go on reading).
    const burst = Array.from({ length: 8 }, (_, i) => ev(`burst${i}`, RT - 10 * MIN + i * 1_000));
    const after = Array.from({ length: 60 }, (_, i) => ev(`after${i}`, RT + (i + 2) * MIN));
    const c = new FakeConnector({
      events: (w, call) =>
        source([...burst, ...after.filter((e) => e.occurredAt.getTime() <= rig.clock.t)], 1)(
          w,
          call,
        ),
    });
    const rig = makeRunner(c);
    rig.state.value = initial(RT);
    for (let m = 0; m < 60; m++) {
      await tick(rig);
      rig.clock.t += MIN;
    }
    // FIXED: the first tick cannot read the window and says so (`window_shrunk`, partial); the lookback is at most
    // half the span, so the next windows really are shorter and readThrough keeps up with the clock.
    expect(rig.state.runs[0]!.status).toBe('partial');
    expect(rig.state.runs[0]!.details.warnings).toContainEqual({ code: 'window_shrunk', count: 1 });
    expect(Date.parse(rig.state.state.readThrough!)).toBeGreaterThanOrEqual(rig.clock.t - 2 * MIN);
    expect(rig.state.lastRun.lagSeconds).toBeLessThanOrEqual(2 * 60);
    // Every event after the burst that DATOMS held by the last tick is stored.
    const stored = new Set([...rig.store.rows.values()].map((e) => e.externalId));
    const due = after.filter((e) => e.occurredAt.getTime() <= rig.clock.t - 2 * MIN);
    expect(due.filter((e) => !stored.has(e.externalId))).toEqual([]);
    expect(rig.state.runs.every((r) => r.apiCalls <= 3)).toBe(true);
  });
});

describe('QA finding F6 (medium): the window span never grows back in steady state, so the sweep costs many calls', () => {
  it('fixed (security re-check N1): quiet poll windows and one-page sweep chunks grow the span back; a quiet day costs <= 1,600 calls', async () => {
    const RT = T0 - MIN;
    // One 504 on the first long sweep chunk, then a quiet source (every window one empty page).
    let slowSent = 0;
    const c = new FakeConnector({
      events: (w) => {
        if (w.to.getTime() - w.from.getTime() > HOUR && slowSent < 6) {
          slowSent++;
          return fakeSourceError('window_too_slow');
        }
        return [eventPage([])];
      },
    });
    const rig = makeRunner(c);
    rig.state.value = initial(RT, { sweep: { lastFinishedAt: iso(RT - 2 * HOUR), active: null } });
    const perTick: number[] = [];
    for (let m = 0; m < 26 * 60; m++) {
      await tick(rig);
      perTick.push(rig.state.lastRun.apiCalls);
      rig.clock.t += MIN;
    }
    // The 504s cut the span (window_shrunk); quiet windows read in one page double it again an hour later.
    expect(
      rig.state.runs.some((r) => r.details.warnings.some((w) => w.code === 'window_shrunk')),
    ).toBe(true);
    expect(rig.state.state.spanMs).toBe(DAY);
    const lastDay = perTick.slice(-24 * 60).reduce((a, b) => a + b, 0);
    // FIXED: 1,440 poll calls + one 24 h chunk per hourly sweep = 1,464 calls a day (the D21-03f acceptance: <= 1,600).
    expect(lastDay).toBeLessThanOrEqual(1_600);
  });
});
