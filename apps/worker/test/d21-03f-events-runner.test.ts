import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventsScript,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, steadySource, tick } from './events-rig.js';

/**
 * D21-03f: the events runner on a fixed clock with the fake connector and an in-memory store (ADR 0015 section 2).
 * The read mark (`readThrough`) moves only after a complete walk, to its smallest `readTo`.
 */

/** A connector that answers every window with one empty page. */
const empty = () => new FakeConnector({ events: [] });

/** Runs ticks every `everyMs` until the forward part has caught up (a poll window was read). */
async function catchUp(rig: ReturnType<typeof makeRunner>, everyMs = MIN) {
  for (let i = 0; i < 20; i++) {
    const r = await tick(rig);
    if ('details' in r && r.details?.windows.some((w) => w.kind === 'poll' && w.complete)) return;
    rig.clock.t += everyMs;
  }
  throw new Error('never caught up');
}

describe('steady state and catch-up', () => {
  it('first run: catches up from now - backfill_days in windows of at most 24 h, oldest first', async () => {
    const c = empty();
    const rig = makeRunner(c);
    await tick(rig);
    // 3 calls per tick: the first three days of the 7-day backfill.
    expect(
      c.eventReads.map((r) => [iso(r.window.from.getTime()), iso(r.window.to.getTime())]),
    ).toEqual([
      [iso(T0 - 7 * DAY), iso(T0 - 6 * DAY)],
      [iso(T0 - 6 * DAY), iso(T0 - 5 * DAY)],
      [iso(T0 - 5 * DAY), iso(T0 - 4 * DAY)],
    ]);
    expect(rig.state.state.readThrough).toBe(iso(T0 - 4 * DAY));
    expect(rig.state.lastRun.details.windows.map((w) => w.kind)).toEqual([
      'catchup',
      'catchup',
      'catchup',
    ]);
    expect(rig.state.lastRun).toMatchObject({ status: 'ok', apiCalls: 3 });
    // No backfill_limited on the first run (nothing was read before).
    expect(rig.state.lastRun.details.warnings).toEqual([]);
  });

  it('steady state: one call a minute, one poll window from readThrough - lookback to now', async () => {
    const c = empty();
    const rig = makeRunner(c);
    await catchUp(rig);
    const before = c.eventReads.length;
    for (let i = 0; i < 10; i++) {
      rig.clock.t += MIN;
      const rt = Date.parse(rig.state.state.readThrough!);
      await tick(rig);
      const read = c.eventReads[c.eventReads.length - 1]!;
      expect(read.window.from.getTime()).toBe(rt - 15 * MIN);
      expect(read.window.to.getTime()).toBe(rig.clock.t);
      expect(rig.state.lastRun.apiCalls).toBe(1);
      expect(rig.state.lastRun.details.windows).toEqual([
        { kind: 'poll', from: iso(rt - 15 * MIN), to: iso(rig.clock.t), pages: 1, complete: true },
      ]);
    }
    expect(c.eventReads.length - before).toBe(10);
    expect(await rig.runner.nextIntervalMs()).toBe(60_000);
    rig.slowdown.value = 2;
    expect(await rig.runner.nextIntervalMs()).toBe(120_000);
  });

  it('catch-up after 3 days down: windows of at most 24 h, oldest first; readThrough moves after each', async () => {
    const c = empty();
    const rig = makeRunner(c);
    await catchUp(rig);
    const rt = Date.parse(rig.state.state.readThrough!);
    rig.clock.t = rt + 3 * DAY;
    c.eventReads.length = 0;
    await tick(rig);
    const from = rt - 15 * MIN;
    // The sweep is due (the last one finished 3 days ago): it keeps one of the 3 calls (re-check N2), so the
    // catch-up reads two windows of 24 h a tick, oldest first, and the sweep one chunk.
    expect(rig.state.lastRun.details.windows.map((w) => w.kind)).toEqual([
      'catchup',
      'catchup',
      'sweep',
    ]);
    expect(
      c.eventReads.slice(0, 2).map((r) => [r.window.from.getTime(), r.window.to.getTime()]),
    ).toEqual([
      [from, from + DAY],
      [from + DAY, from + 2 * DAY],
    ]);
    expect(rig.state.state.readThrough).toBe(iso(from + 2 * DAY));
    rig.clock.t += MIN;
    await tick(rig);
    // The sweep (one empty chunk) finished in the first tick: the next one catches up the last day and polls.
    expect(rig.state.state.sweep.active).toBeNull();
    expect(rig.state.lastRun.details.windows.map((w) => w.kind)).toEqual(['catchup', 'poll']);
    expect(rig.state.state.readThrough).toBe(iso(rig.clock.t));
  });

  it('backfill_limited after 10 days down: the catch-up starts at now - backfill_days', async () => {
    const c = empty();
    const rig = makeRunner(c);
    await catchUp(rig);
    rig.clock.t += 10 * DAY;
    c.eventReads.length = 0;
    await tick(rig);
    expect(c.eventReads[0]!.window.from.getTime()).toBe(rig.clock.t - 7 * DAY);
    expect(rig.state.lastRun.details.warnings).toContainEqual({ code: 'backfill_limited' });
    expect(rig.state.lastRun.status).toBe('partial');
  });

  it('a `to` clamped by the source: readThrough moves to the smallest readTo, never to the requested `to`', async () => {
    const script: FakeEventsScript = (w) => [
      eventPage([], { readTo: new Date(w.to.getTime() - 5_000) }),
      eventPage([], { readTo: new Date(w.to.getTime() - 3_000) }),
    ];
    const rig = makeRunner(new FakeConnector({ events: script }));
    rig.state.value = { ...JSON.parse(JSON.stringify(initial(T0 - 5 * MIN))) };
    await tick(rig);
    expect(rig.state.state.readThrough).toBe(iso(T0 - 5_000));
    // The poll ends the tick's forward part: no second call for the last five seconds.
    expect(rig.state.lastRun.apiCalls).toBe(2);
  });
});

/** A state that has read up to `readThrough` (the sweep just finished). */
function initial(readThrough: number) {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    sweep: { lastFinishedAt: iso(readThrough), active: null },
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(readThrough),
  };
}

describe('the sweep', () => {
  it('runs once an hour after the poll, reading the last sweep_hours; the resolve pass runs hourly', async () => {
    const c = empty();
    const rig = makeRunner(c);
    rig.state.value = initial(T0 - MIN);
    const sweeps: number[] = [];
    for (let m = 0; m < 125; m++) {
      await tick(rig);
      const kinds = rig.state.lastRun.details.windows.map((w) => w.kind);
      if (kinds.includes('sweep')) {
        sweeps.push(m);
        const s = rig.state.lastRun.details.windows.find((w) => w.kind === 'sweep')!;
        expect(Date.parse(s.to) - Date.parse(s.from)).toBe(24 * HOUR);
        expect(kinds).toEqual(['poll', 'sweep']);
      }
      rig.clock.t += MIN;
    }
    expect(sweeps).toEqual([59, 119]);
    expect(rig.store.resolvePasses).toBe(2);
  });

  it('a busy sweep is paced over ticks: at most max_calls_per_tick, newest first, `upTo` moving back', async () => {
    // 200 events a day in pages of 10: the 24 h sweep is 20 pages, the 16-minute poll 1 page.
    const c = new FakeConnector({ events: steadySource(DAY / 200, 10) });
    const rig = makeRunner(c);
    rig.state.value = {
      ...initial(T0 - MIN),
      sweep: { lastFinishedAt: iso(T0 - 2 * HOUR), active: null },
    };
    const perTick: number[] = [];
    for (let m = 0; m < 15; m++) {
      await tick(rig);
      perTick.push(rig.state.lastRun.apiCalls);
      if (rig.state.state.sweep.active === null && m > 0) break;
      rig.clock.t += MIN;
    }
    // 1 poll + 2 sweep pages a tick (ADR 0015 section 2: "paced 2 per tick"): the 201 events of the window (both ends
    // included) are 21 pages, so 11 ticks.
    expect(Math.max(...perTick)).toBe(3);
    expect(perTick.length).toBe(11);
    expect(rig.state.state.sweep.active).toBeNull();
    // Every event of the sweep window was read once at least.
    const sweepFrom = T0 - MIN - 24 * HOUR;
    const step = DAY / 200;
    const expected = [];
    for (let t = Math.ceil(sweepFrom / step) * step; t <= T0 - MIN; t += step) expected.push(t);
    const stored = new Set([...rig.store.rows.values()].map((e) => e.occurredAt.getTime()));
    expect(expected.every((t) => stored.has(t))).toBe(true);
  });
});

describe('splits, shrinks and incomplete walks', () => {
  it('total_capped: the window is split in half and read again; readThrough never moves past the capped one', async () => {
    const c = new FakeConnector({
      events: (w) =>
        w.to.getTime() - w.from.getTime() > 12 * HOUR
          ? [
              eventPage([fakeEvent({ occurredAt: new Date(w.to.getTime() - MIN) })], {
                totalCapped: true,
              }),
            ]
          : [eventPage([])],
    });
    const rig = makeRunner(c);
    await tick(rig);
    const run = rig.state.lastRun;
    expect(
      run.details.windows.map((w) => [w.complete, Date.parse(w.to) - Date.parse(w.from)]),
    ).toEqual([
      [false, DAY],
      [true, 12 * HOUR],
      [true, 12 * HOUR],
    ]);
    expect(run.details.warnings).toContainEqual({ code: 'total_capped', count: 1 });
    expect(rig.state.state.readThrough).toBe(iso(T0 - 6 * DAY));
  });

  it.each(['window_too_slow', 'timed_out'] as const)(
    '%s: the window is halved down to 1 h (window_shrunk); below that the run fails',
    async (kind) => {
      const c = new FakeConnector({
        events: (w) =>
          w.to.getTime() - w.from.getTime() > 6 * HOUR ? fakeSourceError(kind) : [eventPage([])],
      });
      const rig = makeRunner(c);
      await tick(rig);
      expect(rig.state.lastRun.details.windows.map((w) => w.complete)).toEqual([
        false,
        false,
        true,
      ]);
      expect(rig.state.lastRun.details.warnings).toContainEqual({
        code: 'window_shrunk',
        count: 2,
      });
      expect(rig.state.state.spanMs).toBe(6 * HOUR);
      expect(rig.state.state.readThrough).toBe(iso(T0 - 7 * DAY + 6 * HOUR));

      // A poll window (16 minutes) that is too slow cannot be halved below 1 h: the run fails, the mark stays.
      const slow = new FakeConnector({ events: () => fakeSourceError(kind) });
      const r2 = makeRunner(slow);
      r2.state.value = initial(T0 - MIN);
      const out = await tick(r2);
      expect('error' in out).toBe(true);
      expect(r2.state.lastRun.status).toBe('failed');
      expect(r2.state.state.readThrough).toBe(iso(T0 - MIN));
    },
  );

  it.each([
    'page_mismatch',
    'limit_mismatch',
    'pages_beyond_total',
    'pages_short',
    'window_mismatch',
  ])(
    'DatomsEventsWalkIncompleteError (%s): readThrough never moves; pages written stay; read again next tick',
    async (reason) => {
      let fail = true;
      const c = new FakeConnector({
        events: () =>
          fail
            ? [
                eventPage([fakeEvent({ externalId: 'kept', occurredAt: new Date(T0 - 2 * MIN) })]),
                fakeSourceError('walk_incomplete', 'events.list', { reason, attempts: 1 }),
              ]
            : [eventPage([])],
      });
      const rig = makeRunner(c);
      rig.state.value = initial(T0 - MIN);
      await tick(rig);
      expect(rig.state.state.readThrough).toBe(iso(T0 - MIN));
      expect(rig.state.lastRun.status).toBe('partial');
      expect(rig.state.lastRun.apiCalls).toBe(2);
      expect(rig.state.lastRun.details.windows).toEqual([
        expect.objectContaining({ kind: 'poll', pages: 1, complete: false }),
      ]);
      expect(rig.store.rows.size).toBe(1);
      expect(rig.logs.filter((l) => l.includes('events_window_incomplete'))).toHaveLength(1);
      // Logged once per state change, with the reason code only.
      await tick(rig);
      expect(rig.logs.filter((l) => l.includes('events_window_incomplete'))).toHaveLength(1);
      fail = false;
      rig.clock.t += MIN;
      await tick(rig);
      expect(rig.state.state.readThrough).toBe(iso(rig.clock.t));
    },
  );
});

describe('the window planner', () => {
  it('a span cut below the lookback still moves readThrough with one call a tick', async () => {
    const c = new FakeConnector({ events: () => [eventPage([])] });
    const rig = makeRunner(c, {}, { ...ON, maxCallsPerTick: 1 });
    // No sweep due here (with one call a due sweep takes every other tick, re-check N2).
    rig.state.value = {
      ...initial(T0 - HOUR),
      spanMs: 5 * MIN,
      sweep: { lastFinishedAt: iso(T0), active: null },
    };
    const marks: number[] = [];
    for (let i = 0; i < 5; i++) {
      await tick(rig);
      marks.push(Date.parse(rig.state.state.readThrough!));
      rig.clock.t += MIN;
    }
    for (let i = 1; i < marks.length; i++) expect(marks[i]!).toBeGreaterThan(marks[i - 1]!);
  });
});

describe('calls per tick', () => {
  it('counts real attempts: a page that took 2 requests spends 2 of the tick’s calls; an overshoot is paid back', async () => {
    const c = new FakeConnector({ events: () => [eventPage([], { attempts: 2 })] });
    const rig = makeRunner(c);
    await tick(rig);
    // Window 1: 2 calls; window 2: 1 call left, its page took 2 (a retry): 4 in all; the next tick makes 2.
    expect(rig.state.lastRun.apiCalls).toBe(4);
    expect(c.eventCalls).toBe(4);
    rig.clock.t += MIN;
    await tick(rig);
    expect(rig.state.lastRun.apiCalls).toBe(2);
  });

  it.each([1, 3, 5])('max_calls_per_tick %i: never more calls than that in a tick', async (max) => {
    const c = new FakeConnector({ events: steadySource(HOUR / 5_000, 10) });
    const rig = makeRunner(c, {}, { ...ON, maxCallsPerTick: max });
    for (let i = 0; i < 30; i++) {
      await tick(rig);
      expect(rig.state.lastRun.apiCalls).toBeLessThanOrEqual(max);
      rig.clock.t += MIN;
    }
  });

  it('a budget refusal before any request stops the tick as skipped; a long Retry-After after one call is counted', async () => {
    const rig = makeRunner(new FakeConnector({ events: () => fakeSourceError('budget_skipped') }));
    rig.state.value = initial(T0 - MIN);
    await tick(rig);
    expect(rig.state.lastRun).toMatchObject({ status: 'skipped', apiCalls: 0 });
    expect(rig.state.state.readThrough).toBe(iso(T0 - MIN));
    const r2 = makeRunner(new FakeConnector({ events: () => fakeSourceError('retry_after_skip') }));
    r2.state.value = initial(T0 - MIN);
    await tick(r2);
    expect(r2.state.lastRun).toMatchObject({ status: 'skipped', apiCalls: 1 });
    // A 429 still refused after its retry stops the tick the same way.
    const r3 = makeRunner(new FakeConnector({ events: () => fakeSourceError('rate_limited') }));
    r3.state.value = initial(T0 - MIN);
    await tick(r3);
    expect(r3.state.lastRun).toMatchObject({ status: 'skipped', apiCalls: 2 });
  });
});

describe('403, 401, disabled and the non-prod opt-in', () => {
  it('403 from events: only this job is off (skipped, events_forbidden), one retry an hour, logged once per change', async () => {
    let forbidden = true;
    const c = new FakeConnector({
      events: () => (forbidden ? fakeSourceError('forbidden') : [eventPage([])]),
    });
    const rig = makeRunner(c);
    rig.state.value = initial(T0 - MIN);
    await tick(rig);
    expect(rig.state.lastRun).toMatchObject({ status: 'skipped', apiCalls: 1 });
    expect(rig.state.lastRun.details).toMatchObject({ state: 'forbidden' });
    expect(rig.state.lastRun.details.warnings).toEqual([{ code: 'events_forbidden' }]);
    expect(rig.state.state.forbiddenSince).toBe(iso(T0));
    expect(await rig.runner.nextIntervalMs()).toBe(60 * MIN);

    // A tick before the retry is due makes no call and records nothing.
    rig.clock.t += MIN;
    const runs = rig.state.runs.length;
    expect(await tick(rig)).toMatchObject({ status: 'none' });
    expect(rig.state.runs).toHaveLength(runs);
    expect(c.eventReads).toHaveLength(1);

    // After 60 minutes: exactly one call; still 403: recorded, not logged again.
    rig.clock.t = T0 + 60 * MIN;
    await tick(rig);
    expect(c.eventReads).toHaveLength(2);
    expect(rig.state.lastRun.apiCalls).toBe(1);
    expect(rig.logs.filter((l) => l.includes('nexus.datoms.events_forbidden"'))).toHaveLength(1);

    // The key gets events_read: the next retry clears the state, logged once.
    forbidden = false;
    rig.clock.t = T0 + 120 * MIN;
    await tick(rig);
    expect(rig.state.state.forbiddenSince).toBeNull();
    expect(rig.state.lastRun.details.state).toBe('on');
    expect(rig.logs.filter((l) => l.includes('events_forbidden_cleared'))).toHaveLength(1);
    expect(await rig.runner.nextIntervalMs()).toBe(60_000);
  });

  it('401: a failed run, rethrown so the job trips the shared pause', async () => {
    const rig = makeRunner(new FakeConnector({ events: () => fakeSourceError('unauthorized') }));
    rig.state.value = initial(T0 - MIN);
    const out = await tick(rig);
    expect((out as { error: { status: number } }).error.status).toBe(401);
    expect(rig.state.lastRun.status).toBe('failed');
    expect(rig.state.state.forbiddenSince).toBeNull();
  });

  it('events.enabled = false: one skipped run (events_disabled) when the state changes, then nothing', async () => {
    const c = empty();
    const rig = makeRunner(c, {}, { ...ON, enabled: false });
    await tick(rig);
    expect(rig.state.lastRun).toMatchObject({ status: 'skipped', apiCalls: 0 });
    expect(rig.state.lastRun.details).toMatchObject({
      state: 'disabled',
      warnings: [{ code: 'events_disabled' }],
    });
    await tick(rig);
    await tick(rig);
    expect(rig.state.runs).toHaveLength(1);
    rig.settings.value = ON;
    await tick(rig);
    expect(rig.state.runs).toHaveLength(2);
    expect(c.eventReads.length).toBeGreaterThan(0);
  });

  it('outside prod without DATOMS_EVENTS_NONPROD (callsAllowed false): no events call, events_disabled', async () => {
    const c = empty();
    const rig = makeRunner(c, { callsAllowed: false, mode: 'live' });
    await tick(rig);
    expect(c.eventReads).toHaveLength(0);
    expect(rig.state.lastRun.details).toMatchObject({ state: 'disabled', mode: 'live' });
  });
});

describe('leader loss, the cursor and logging', () => {
  it('leader loss mid-window: pages written stay, readThrough does not move, nothing more is written', async () => {
    const ac = new AbortController();
    const c = new FakeConnector({
      events: () => [
        eventPage([fakeEvent({ externalId: 'p1', occurredAt: new Date(T0 - 2 * MIN) })]),
        eventPage([fakeEvent({ externalId: 'p2', occurredAt: new Date(T0 - 3 * MIN) })]),
      ],
    });
    const rig = makeRunner(c);
    rig.state.value = initial(T0 - MIN);
    const write = rig.store.writePage.bind(rig.store);
    rig.store.writePage = async (events) => {
      const r = await write(events);
      ac.abort();
      return r;
    };
    const out = await tick(rig, ac.signal);
    expect((out as { error: Error }).error.name).toBe('AbortError');
    expect(rig.store.rows.size).toBe(1);
    expect(rig.state.state.readThrough).toBe(iso(T0 - MIN));
    expect(rig.state.runs).toHaveLength(0);
  });

  it('a damaged or impossible cursor is replaced and warned (cursor_invalid)', async () => {
    const rig = makeRunner(empty());
    rig.state.value = 'damaged';
    await tick(rig);
    expect(rig.state.lastRun.details.warnings).toContainEqual({ code: 'cursor_invalid' });
    const r2 = makeRunner(empty());
    r2.state.value = initial(T0 + DAY); // a readThrough in the future
    await tick(r2);
    expect(r2.state.lastRun.details.warnings).toContainEqual({ code: 'cursor_invalid' });
    expect(Date.parse(r2.state.state.readThrough!)).toBeLessThanOrEqual(T0);
  });

  it('logs one line per change of status and warnings, counts only (never event text)', async () => {
    const secret = 'PRADO 3 left the geofence at 25.2, 55.3';
    const c = new FakeConnector({
      events: () => [
        eventPage([
          fakeEvent({ message: secret, ruleName: secret, occurredAt: new Date(T0 - 2 * MIN) }),
        ]),
      ],
    });
    const rig = makeRunner(c);
    rig.state.value = initial(T0 - MIN);
    for (let i = 0; i < 5; i++) {
      await tick(rig);
      rig.clock.t += MIN;
    }
    expect(rig.logs.filter((l) => l.includes('nexus.datoms.events_sync'))).toHaveLength(1);
    expect(rig.logs.join('\n')).not.toContain('PRADO');
    expect(JSON.stringify(rig.state.runs)).not.toContain('PRADO');
  });

  it('a store error fails the run with the SQLSTATE only', async () => {
    const rig = makeRunner(new FakeConnector({ events: () => [eventPage([fakeEvent()])] }));
    rig.state.value = initial(T0 - MIN);
    const err = Object.assign(new Error('events page write failed (SQLSTATE 23514, 1 events)'), {
      name: 'EventsStoreError',
    });
    rig.store.failWith = err;
    await tick(rig);
    expect(rig.state.lastRun.status).toBe('failed');
    expect(rig.state.lastRun.error).toContain('23514');
    expect(rig.state.state.readThrough).toBe(iso(T0 - MIN));
  });
});
