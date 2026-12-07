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
 * (`qa-d21-03f-no-lost-events-sim.test.ts`). Each test pins the CURRENT behaviour and says what it should be; when
 * the runner is fixed, the test fails and must be turned round (assert the "should" lines).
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
  it('documents current behaviour: the sweep stays active for ever, no sweep runs again, an event at `from` is never read', async () => {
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
    expect(rig.state.state.sweep.active).toEqual({ from: iso(F), to: iso(T0), upTo: iso(F) });

    // Four more hours of ticks.
    let sweepWindows = 0;
    for (let m = 0; m < 4 * 60; m++) {
      rig.clock.t += MIN;
      await tick(rig);
      sweepWindows += rig.state.lastRun.details.windows.filter((w) => w.kind === 'sweep').length;
    }
    // CURRENT: the sweep is never closed (`sweepChunk` returns nothing for upTo <= from, and the loop breaks without
    // setting lastFinishedAt), so `sweepDue` is true for ever and no new sweep starts.
    expect(rig.state.state.sweep.active).toEqual({ from: iso(F), to: iso(T0), upTo: iso(F) });
    expect(rig.state.state.sweep.lastFinishedAt).toBe(iso(RT - 2 * HOUR));
    expect(sweepWindows).toBe(0);
    // The other event at F (f1, on the page that was not read) is never stored, and neither is the late event the next
    // sweeps should have found (recorded 2.5 h after its time: outside the 15-minute lookback).
    const stored = new Set([...rig.store.rows.values()].map((e) => e.externalId));
    expect(stored.has('f2')).toBe(true);
    expect(stored.has('f1')).toBe(false);
    expect(stored.has('late')).toBe(false);
    // Silent: every run is `ok`, with no warning.
    expect(
      rig.state.runs.slice(1).every((r) => r.status === 'ok' && r.details.warnings.length === 0),
    ).toBe(true);
    // SHOULD: the sweep reads the instant F again until a walk of it is complete (both ends are inclusive), then
    // finishes (lastFinishedAt set, active null); a new sweep starts one interval later and stores `late` and `f1`.
  });
});

describe('QA finding F5 (medium): a forward window that never fits a tick stalls readThrough for ever', () => {
  it('documents current behaviour: more events in [readThrough - lookback, readThrough + 1 min] than max_calls_per_tick pages freezes the poll', async () => {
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
    // CURRENT: readThrough never moves; the span is cut to its 1-minute floor and the first window of every tick is
    // still [RT - 15 min, RT + 1 min], 8 pages for 3 calls. Every run is `ok` with no warning; only lag grows.
    expect(rig.state.state.readThrough).toBe(iso(RT));
    expect(rig.state.state.spanMs).toBeLessThanOrEqual(16 * MIN);
    expect(rig.state.runs.every((r) => r.status === 'ok' && r.details.warnings.length === 0)).toBe(
      true,
    );
    expect(rig.state.lastRun.lagSeconds).toBeGreaterThan(55 * 60);
    // Events after the burst are never read (the sweep needs a caught-up poll and never runs either).
    const stored = new Set([...rig.store.rows.values()].map((e) => e.externalId));
    expect(after.filter((e) => stored.has(e.externalId))).toHaveLength(0);
    // Each tick spends its 3 calls on the same newest pages of the stuck window.
    expect(rig.state.runs.every((r) => r.apiCalls === 3)).toBe(true);
    // SHOULD: a forward window that does not fit a tick is paced like the sweep (fixed `to`, an `upTo` that moves
    // back to the oldest event read), or the lookback part is a re-read that does not hold readThrough back; and a
    // run that makes no progress says so (a warning, `partial`). In production this needs more than 3,000 events in
    // 16 minutes (1,000 at max_calls_per_tick 1, the dev setting): for example every asset of a 20,000-asset fleet
    // going offline at once.
  });
});

describe('QA finding F6 (medium): the window span never grows back in steady state, so the sweep costs many calls', () => {
  it('documents current behaviour: after a cut, every 24 h sweep is read in spans of at most 32 min', async () => {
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
    // The 504s cut the span to the 1-hour floor of a slow window; the 16-minute poll windows are shorter than the
    // span, so it never doubles again.
    expect(rig.state.state.spanMs).toBeGreaterThan(16 * MIN);
    expect(rig.state.state.spanMs).toBeLessThan(DAY);
    const lastDay = perTick.slice(-24 * 60).reduce((a, b) => a + b, 0);
    // CURRENT: 1,440 poll calls + 24 sweeps of 24 one-hour chunks = 2,016 calls a day (ADR 0015 section 2 plans
    // 1,512, and the D21-03f acceptance says <= 1,600).
    expect(lastDay).toBeGreaterThan(1_600);

    // SHOULD: a quiet sweep chunk read in one page lets the span double again (as a forward window does), so a quiet
    // day returns to about 1,464 calls. Worse case: after a `totalCapped` or tick-budget cut below 16 min the span
    // settles at 16 to 32 min, so each sweep is 45 to 90 chunks (about 2,500 to 3,600 calls a day, up to 90% of the
    // 24 h cap, into the 80% slow-down).
  });
});
