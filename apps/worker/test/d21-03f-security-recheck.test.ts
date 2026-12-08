import type { Database } from '@nexus/db';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventsScript,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import type { EventsStorePort } from '../src/events/events-runner.js';
import { buildEventRow } from '../src/events/events-rules.js';
import { MIN_SPAN_MS } from '../src/events/events-state.js';
import { EventsStore } from '../src/events/events-store.js';
import { startSweep } from '../src/events/events-windows.js';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, tick, type RunnerRig } from './events-rig.js';

/** D21-03f security re-check of d3afd00: N1 to N5 and the nits (runner, planner, store guard). */

function caughtUp(readThrough: number, over: Record<string, unknown> = {}) {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    spanCutAt: null,
    sweep: { lastFinishedAt: iso(readThrough), active: null, lastTo: null, progressAt: null },
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(readThrough),
    ...over,
  };
}

/**
 * A source whose density changes over time, served newest first in pages of `pageSize` (at most `maxPages` built), with
 * optional LATE events: `late(t)` gives the instant an event that occurred at `t` becomes visible (DATOMS recorded it
 * late). Only events visible at the rig's clock are served.
 */
function timedSource(opts: {
  now: () => number;
  stepAt: (t: number) => number;
  pageSize: number;
  maxPages: number;
  late?: { every: number; from: number; to: number; delay: number };
}): FakeEventsScript {
  return (window) => {
    const from = window.from.getTime();
    const to = window.to.getTime();
    const times: { t: number; id: string }[] = [];
    for (let t = to; t >= from;) {
      const step = opts.stepAt(t);
      const aligned = Math.floor(t / step) * step;
      if (aligned >= from && aligned <= to) times.push({ t: aligned, id: `ev-${aligned}` });
      t = aligned - step;
      if (times.length > opts.pageSize * opts.maxPages + 10) break;
    }
    const l = opts.late;
    if (l) {
      for (
        let t = Math.ceil(Math.max(from, l.from) / l.every) * l.every;
        t <= Math.min(to, l.to);
        t += l.every
      ) {
        if (opts.now() >= t + l.delay) times.push({ t: t + 7, id: `late-${t}` });
      }
    }
    times.sort((a, b) => b.t - a.t);
    const pages = [];
    for (let i = 0; i < times.length && pages.length < opts.maxPages; i += opts.pageSize) {
      pages.push(
        eventPage(
          times
            .slice(i, i + opts.pageSize)
            .map((x) => fakeEvent({ externalId: x.id, occurredAt: new Date(x.t) })),
        ),
      );
    }
    return pages.length > 0 ? pages : [eventPage([])];
  };
}

/** Runs ticks one interval apart until `until`; returns per-tick records. */
async function runUntil(rig: RunnerRig, until: number) {
  const ticks: { at: number; sweepCalls: number; calls: number; warnings: string[] }[] = [];
  while (rig.clock.t < until) {
    const before = rig.state.runs.length;
    await tick(rig);
    if (rig.state.runs.length > before) {
      const run = rig.state.lastRun;
      ticks.push({
        at: rig.clock.t,
        calls: run.apiCalls,
        sweepCalls: run.details.windows
          .filter((w) => w.kind === 'sweep')
          .reduce((n, w) => n + w.pages, 0),
        warnings: run.details.warnings.map((w) => w.code),
      });
    }
    rig.clock.t += await rig.runner.nextIntervalMs();
  }
  return ticks;
}

describe('N1: the span grows back after a storm', () => {
  it('a 20-minute storm, then 3 quiet hours: spanMs is back to at least 2 x the lookback; <= 3 sweep calls an hour', async () => {
    const stormFrom = T0 + 10 * MIN;
    const stormTo = stormFrom + 20 * MIN;
    const source = timedSource({
      now: () => T0,
      // 3,500 events in 16 minutes during the storm, one every 10 minutes otherwise.
      stepAt: (t) => (t >= stormFrom && t <= stormTo ? 274 : 10 * MIN),
      pageSize: 1000,
      maxPages: 5,
    });
    const c = new FakeConnector({ events: source });
    const r = makeRunner(c, {}, { ...ON, sweepHours: 2 });
    r.state.value = caughtUp(T0 - MIN);
    const ticks = await runUntil(r, stormTo + 3 * HOUR);
    // The storm cut the span.
    expect(ticks.some((t) => t.warnings.includes('window_shrunk'))).toBe(true);
    // Back to at least twice the 15-minute lookback.
    expect(r.state.state.spanMs).toBeGreaterThanOrEqual(30 * MIN);
    // The last hour (the storm is out of the 2-hour sweep): at most 3 sweep calls.
    const lastHour = ticks.filter((t) => t.at > stormTo + 2 * HOUR);
    expect(lastHour.reduce((n, t) => n + t.sweepCalls, 0)).toBeLessThanOrEqual(3);
  });
});

describe('N2: the sweep is never starved or pinned', () => {
  // With one call a tick the sweep waits while the forward part is behind (re-check 3 L3), so it covers less per hour:
  // `sweep_hours` 3 there (still shorter than the storm).
  it.each([
    [3, 2],
    [1, 3],
  ])(
    'max_calls_per_tick %i, sweep_hours %i: events recorded 25 min late during a storm longer than sweep_hours are still stored',
    async (max, sweepHours) => {
      const ref: { rig?: RunnerRig } = {};
      // A storm longer than `sweep_hours`: once it is over, a sweep of the last 2 h no longer reaches its start, so
      // late events there are found only if sweeps ran DURING the storm.
      const stormFrom = T0 + 30 * MIN;
      const stormTo = T0 + 5 * HOUR;
      // Recorded 25 min late: past the 15-minute lookback, so only a sweep finds them.
      const late = { every: 5 * MIN, from: stormFrom, to: stormTo, delay: 25 * MIN };
      const source = timedSource({
        now: () => ref.rig!.clock.t,
        // 15 events a minute during the storm (a 16-minute poll window is 3 pages of 100, so before the fix the
        // forward part used every call of a 3-call tick), one every 10 minutes otherwise.
        stepAt: (t) => (t >= stormFrom && t <= stormTo ? 4_000 : 10 * MIN),
        pageSize: 100,
        maxPages: 50,
        late,
      });
      const r = makeRunner(
        new FakeConnector({ events: source }),
        {},
        { ...ON, maxCallsPerTick: max, sweepHours },
      );
      ref.rig = r;
      r.state.value = caughtUp(T0 - MIN);
      const ticks = await runUntil(r, T0 + 10 * HOUR);
      for (const t of ticks) expect(t.calls).toBeLessThanOrEqual(max + 1);
      const stored = new Set(r.store.rows.keys());
      const missing: string[] = [];
      for (let t = Math.ceil(late.from / late.every) * late.every; t <= late.to; t += late.every) {
        const key = [...stored].find((k) => k.startsWith(`late-${t}\u0000`));
        if (!key) missing.push(iso(t));
      }
      expect(missing).toEqual([]);
    },
    60_000,
  );

  it('a new sweep starts no later than the last sweep’s `to` (capped at 168 h)', () => {
    const rt = T0;
    expect(startSweep(rt, { sweepHours: 24 }, rt - 30 * HOUR)).toMatchObject({
      from: iso(rt - 30 * HOUR),
    });
    expect(startSweep(rt, { sweepHours: 24 }, rt - HOUR)).toMatchObject({
      from: iso(rt - 24 * HOUR),
    });
    expect(startSweep(rt, { sweepHours: 24 }, rt - 400 * HOUR)).toMatchObject({
      from: iso(rt - 168 * HOUR),
    });
  });

  it('a due sweep with no progress for a whole sweep interval warns sweep_starved', async () => {
    // Every sweep chunk (24 h) comes back incomplete; the poll (16 min) is fine.
    const c = new FakeConnector({
      events: (w) =>
        w.to.getTime() - w.from.getTime() > HOUR
          ? fakeSourceError('walk_incomplete', 'events.list', {
              reason: 'page_mismatch',
              attempts: 1,
            })
          : [eventPage([])],
    });
    const r = makeRunner(c);
    r.state.value = caughtUp(T0 - MIN, {
      sweep: { lastFinishedAt: iso(T0 - HOUR), active: null, lastTo: null, progressAt: null },
    });
    const ticks = await runUntil(r, T0 + 90 * MIN);
    const first = ticks.findIndex((t) => t.warnings.includes('sweep_starved'));
    expect(first).toBeGreaterThan(0);
    // Due at T0 - 1 min; starved from one interval later, not before.
    expect(ticks[first]!.at).toBeGreaterThanOrEqual(T0 + 59 * MIN);
    expect(ticks.slice(0, first).every((t) => !t.warnings.includes('sweep_starved'))).toBe(true);
  });

  it('with one call a tick, a due sweep and the forward part take turns', async () => {
    const c = new FakeConnector({ events: () => [eventPage([])] });
    const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: 1 });
    r.state.value = caughtUp(T0 - MIN, {
      sweep: { lastFinishedAt: iso(T0 - 2 * HOUR), active: null, lastTo: null, progressAt: null },
      spanMs: 10 * MIN,
      spanCutAt: iso(T0),
    });
    const kinds: string[][] = [];
    for (let i = 0; i < 4; i++) {
      await tick(r);
      kinds.push(r.state.lastRun.details.windows.map((w) => w.kind));
      r.clock.t += MIN;
    }
    expect(kinds.slice(0, 2)).toEqual([['poll'], ['sweep']]);
  });
});

describe('QA F4: a sweep stopped at its own `from` finishes; an instant too big for a tick is skipped loudly', () => {
  const X = T0 - 2 * HOUR;
  const at = (id: string, t: number) => fakeEvent({ externalId: id, occurredAt: new Date(t) });
  /** Newest first (then id descending), one event per page, inclusive window ends like DATOMS. */
  const onePerPage =
    (events: ReturnType<typeof at>[]): FakeEventsScript =>
    (w) => {
      const inWin = events
        .filter((e) => e.occurredAt >= w.from && e.occurredAt <= w.to)
        .sort(
          (a, b) =>
            b.occurredAt.getTime() - a.occurredAt.getTime() ||
            (a.externalId < b.externalId ? 1 : -1),
        );
      return inWin.length === 0 ? [eventPage([])] : inWin.map((e) => eventPage([e]));
    };
  const active = (from: number, to: number, upTo: number) => ({
    lastFinishedAt: iso(T0 - 3 * HOUR),
    active: { from: iso(from), to: iso(to), upTo: iso(upTo) },
    lastTo: null,
    progressAt: null,
  });

  it('a cursor left at upTo = from (the old bug, restored after a restart) reads the instant and finishes', async () => {
    const r = makeRunner(
      new FakeConnector({ events: onePerPage([at('f1', X - HOUR), at('f2', X - HOUR)]) }),
    );
    r.state.value = caughtUp(T0 - MIN, { sweep: active(X - HOUR, X, X - HOUR) });
    await tick(r);
    expect(r.state.lastRun.details.windows.filter((w) => w.kind === 'sweep')).toEqual([
      { kind: 'sweep', from: iso(X - HOUR), to: iso(X - HOUR), pages: 2, complete: true },
    ]);
    expect(r.state.state.sweep).toMatchObject({
      active: null,
      lastFinishedAt: iso(T0),
      lastTo: iso(X),
    });
    expect(new Set([...r.store.rows.values()].map((e) => e.externalId))).toEqual(
      new Set(['f1', 'f2']),
    );
  });

  it('one instant with more pages than the sweep can read in a tick: read on page by page next tick (re-check 3 L1)', async () => {
    const crowd = ['a', 'b', 'c', 'd'].map((id) => at(id, X));
    const r = makeRunner(
      new FakeConnector({ events: onePerPage([...crowd, at('older', X - 30 * MIN)]) }),
    );
    r.state.value = caughtUp(T0 - MIN, { sweep: active(X - HOUR, X, X) });
    await tick(r);
    // The poll took 1 call, the sweep 2: both pages at the instant X, no progress by time: paged on, not skipped.
    expect(r.state.lastRun.details.warnings).not.toContainEqual(
      expect.objectContaining({ code: 'sweep_instant_skipped' }),
    );
    expect(r.state.state.sweep.active).toMatchObject({
      upTo: iso(X),
      walk: { from: iso(X - HOUR), to: iso(X), nextPage: 3 },
    });
    // One page a call: pages 3 and 4 next tick, then page 5 (the last) and the sweep is done.
    for (let i = 0; i < 2; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    expect(r.state.state.sweep.active).toBeNull();
    const stored = new Set([...r.store.rows.values()].map((e) => e.externalId));
    expect(['a', 'b', 'c', 'd', 'older'].every((id) => stored.has(id))).toBe(true);
  });
});

describe('N3: no cut on a reduced tick; at the floor the window is read on page by page (re-check 3 M1)', () => {
  const busy = () => [
    eventPage([fakeEvent()]),
    eventPage([fakeEvent()]),
    eventPage([fakeEvent()]),
    eventPage([]),
  ];

  it('a tick reduced by a retry debt does not halve the span', async () => {
    const r = makeRunner(new FakeConnector({ events: busy }));
    r.state.value = caughtUp(T0 - MIN, {
      sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    });
    (r.runner as unknown as { debt: number }).debt = 1;
    await tick(r);
    expect(r.state.lastRun.apiCalls).toBe(2);
    expect(r.state.state.spanMs).toBe(DAY);
    expect(r.state.lastRun.details.warnings).not.toContainEqual(
      expect.objectContaining({ code: 'window_shrunk' }),
    );
  });

  it('a 403 retry tick (one call) does not halve the span', async () => {
    const r = makeRunner(new FakeConnector({ events: busy }));
    r.state.value = caughtUp(T0 - MIN, {
      forbiddenSince: iso(T0 - 2 * HOUR),
      lastForbiddenTryAt: iso(T0 - 2 * HOUR),
      lastState: 'forbidden',
    });
    await tick(r);
    expect(r.state.lastRun.apiCalls).toBe(1);
    expect(r.state.state.spanMs).toBe(DAY);
  });

  it('at the shortest window, a window that still does not fit goes on from its next page next tick', async () => {
    const r = makeRunner(new FakeConnector({ events: busy }));
    r.state.value = caughtUp(T0 - MIN, {
      spanMs: MIN_SPAN_MS,
      sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    });
    await tick(r);
    expect(r.state.lastRun.status).not.toBe('failed');
    expect(r.state.state.readThrough).toBe(iso(T0 - MIN));
    expect(r.state.state.forwardWalk).toMatchObject({ nextPage: 4 });
    const c = (r.runner as unknown as { deps: { connector: FakeConnector } }).deps.connector;
    r.clock.t += MIN;
    await tick(r);
    // Page 4 of the same window (the last), then the read mark moves; the next poll window is busy again.
    expect(c.eventReads.some((x) => x.startPage === 4)).toBe(true);
    expect(r.state.lastRun.details.windows[0]).toMatchObject({ complete: true });
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(T0 - MIN);
  });
});

describe('N4: no partitions at all', () => {
  it('a page with events fails (EventsStoreError) instead of being skipped as history; an empty page is fine', async () => {
    const store = new EventsStore({} as Database, 'datoms');
    const privacy = { reviewed: new Set(['18']), withheld: new Set(['67']) };
    await expect(store.writePage([fakeEvent()], privacy, [])).rejects.toMatchObject({
      name: 'EventsStoreError',
      events: 1,
    });
    await expect(store.writePage([], privacy, [])).resolves.toMatchObject({ received: 0 });
  });

  it('the runner keeps the read mark (the window is read again after maintenance)', async () => {
    const r = makeRunner(
      new FakeConnector({
        events: () => [eventPage([fakeEvent({ occurredAt: new Date(T0 - 2 * MIN) })])],
      }),
    );
    r.state.value = caughtUp(T0 - MIN);
    // The real store's guard, with no partition at all.
    const port: EventsStorePort = r.store;
    const real = new EventsStore({} as Database, 'datoms');
    port.loadPartitions = () => Promise.resolve([]);
    port.writePage = (events, privacy, partitions) => real.writePage(events, privacy, partitions);
    await tick(r);
    expect(r.state.lastRun.status).toBe('failed');
    expect(r.state.state.readThrough).toBe(iso(T0 - MIN));
  });
});

describe('nit: a rule-parameter KEY that looks like a position', () => {
  it('is removed (with the text) while the location is not shown; kept when shown', () => {
    const ev = fakeEvent({
      message: 'Over limit',
      ruleName: 'Limit',
      ruleParams: [
        { param: '25.2048,55.2708', value: 3, operator: 'gt', threshold: 1, unit: null },
        { param: 'speed', value: 81, operator: 'gt', threshold: 80, unit: 'km/h' },
      ],
    });
    const privacy = { reviewed: new Set(['18']), withheld: new Set(['67']) };
    const site = { kind: 'site' as const, projectId: '00000000-0000-4000-8000-000000000002' };
    const hidden = buildEventRow(ev, site, privacy);
    expect(hidden.row.payload.ruleParams.map((p) => p.param)).toEqual(['speed']);
    expect(hidden.positionParamsRemoved).toBe(1);
    expect(hidden.row.message).toBeNull();
    const shown = buildEventRow(ev, { kind: 'asset', assetId: 'a', categoryId: '18' }, privacy);
    expect(shown.row.payload.ruleParams).toHaveLength(2);
  });
});
