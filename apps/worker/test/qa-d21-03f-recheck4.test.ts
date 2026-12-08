import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventStep,
  type FakeEventsScript,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { MIN_SPAN_MS, parseEventsState, type EventsState } from '../src/events/events-state.js';
import { EventsStoreError } from '../src/events/events-store.js';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, tick, type RunnerRig } from './events-rig.js';

/**
 * QA of 53e306c (D21-03f security re-check 4 and the fixes of QA G1, G2): `parseEventsState` (a page walk that fails
 * the schema is dropped alone), the G2 stop path with a sweep due, the G1 mark at the backfill floor over a long run,
 * the Low-2 plausibility rules against what the runner really saves, and `order_mismatch` on a resumed walk.
 */

const SEC = 1_000;
const RT = T0 - MIN;

function state(readThrough: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    spanCutAt: null,
    sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    forwardWalk: null,
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(T0),
    ...over,
  };
}

const goodWalk = {
  kind: 'catchup',
  from: iso(RT - 30 * SEC),
  to: iso(RT + 30 * SEC),
  nextPage: 4,
  readTo: iso(RT + 30 * SEC),
};
const activeSweep = (walk: unknown) => ({
  lastFinishedAt: iso(T0 - 2 * HOUR),
  active: { from: iso(RT - 2 * HOUR), to: iso(RT - HOUR), upTo: iso(RT - HOUR), walk },
  lastTo: null,
  progressAt: null,
});
const goodSweepWalk = { from: iso(RT - HOUR - 10 * MIN), to: iso(RT - HOUR), nextPage: 3 };

const parsed = (v: unknown) => parseEventsState(JSON.parse(JSON.stringify(v)));
const dropped = (v: unknown): EventsState => {
  const out = parsed(v);
  expect(out).not.toBe('invalid');
  expect(typeof out === 'object' && out !== null && 'walksDropped' in out).toBe(true);
  return (out as { walksDropped: EventsState }).walksDropped;
};

describe('QA re-check 4: parseEventsState with partial damage', () => {
  it('a whole good cursor parses as is (both walks kept)', () => {
    const out = parsed(state(RT, { forwardWalk: goodWalk, sweep: activeSweep(goodSweepWalk) }));
    expect(out).toMatchObject({
      forwardWalk: goodWalk,
      sweep: { active: { walk: goodSweepWalk } },
    });
    expect('walksDropped' in (out as object)).toBe(false);
  });

  it('an old cursor (52a31d7) whose forward walk has no `kind` parses whole, kind catchup', () => {
    const old: Record<string, unknown> = { ...goodWalk };
    delete old.kind;
    const out = parsed(state(RT, { forwardWalk: old })) as EventsState;
    expect(out.forwardWalk).toEqual({ ...old, kind: 'catchup' });
  });

  it('an older cursor with no forwardWalk key and no sweep walk key parses whole', () => {
    const s = state(RT, {
      sweep: {
        lastFinishedAt: iso(T0 - 2 * HOUR),
        active: { from: iso(RT - 2 * HOUR), to: iso(RT - HOUR), upTo: iso(RT - HOUR) },
      },
    });
    delete s.forwardWalk;
    const out = parsed(s) as EventsState;
    expect(out.forwardWalk).toBeNull();
    expect(out.sweep.active?.walk).toBeNull();
  });

  it.each([
    ['nextPage 101', { ...goodWalk, nextPage: 101 }],
    ['kind sweep', { ...goodWalk, kind: 'sweep' }],
    ['a string', 'walk'],
    ['an array', [goodWalk]],
    ['readTo not a time', { ...goodWalk, readTo: 'soon' }],
  ])('a forward walk that is %s: dropped alone, the rest stands', (_, walk) => {
    const st = dropped(state(RT, { forwardWalk: walk, sweep: activeSweep(goodSweepWalk) }));
    expect(st.forwardWalk).toBeNull();
    expect(st.readThrough).toBe(iso(RT));
    // The sweep in progress stays, but its GOOD walk is dropped too (both walks go together; see below).
    expect(st.sweep.active).toMatchObject({ upTo: iso(RT - HOUR), walk: null });
  });

  it('a damaged SWEEP walk with a good forward walk: both walks go (the good forward walk too); sweep and mark stay', () => {
    const st = dropped(
      state(RT, { forwardWalk: goodWalk, sweep: activeSweep({ ...goodSweepWalk, nextPage: 0 }) }),
    );
    expect(st.sweep.active).toMatchObject({
      from: iso(RT - 2 * HOUR),
      upTo: iso(RT - HOUR),
      walk: null,
    });
    expect(st.readThrough).toBe(iso(RT));
    // Harmless (the forward window is planned again from the mark with its lookback), noted as a nit.
    expect(st.forwardWalk).toBeNull();
  });

  it('both walks damaged: both dropped, the rest stands', () => {
    const st = dropped(
      state(RT, {
        forwardWalk: { ...goodWalk, nextPage: 'x' },
        sweep: activeSweep({ ...goodSweepWalk, from: 7 }),
      }),
    );
    expect(st.forwardWalk).toBeNull();
    expect(st.sweep.active?.walk).toBeNull();
  });

  it.each([
    ['spanMs 0', { spanMs: 0 }],
    ['readThrough not a time', { readThrough: 'x' }],
    ['v 2', { v: 2 }],
    [
      'sweep.active.upTo not a time',
      {
        sweep: { ...activeSweep(goodSweepWalk), active: { ...activeSweep(null).active, upTo: 1 } },
      },
    ],
    ['sweep an array', { sweep: [] }],
    ['sweep.active an array', { sweep: { ...activeSweep(null), active: [] } }],
  ])('a bad walk plus %s: the whole cursor is replaced (invalid)', (_, over) => {
    expect(parsed(state(RT, { forwardWalk: { ...goodWalk, nextPage: 101 }, ...over }))).toBe(
      'invalid',
    );
  });

  it.each([null, 'x', 7, [], [state(RT)]])('%j: invalid', (raw) => {
    expect(parseEventsState(raw)).toBe('invalid');
  });

  it('a __proto__ key in the saved JSON pollutes nothing and is not kept', () => {
    const raw = JSON.parse(
      `{"__proto__":{"polluted":true},${JSON.stringify(state(RT, { forwardWalk: 5 })).slice(1)}`,
    ) as unknown;
    const st = dropped(raw);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(st)).not.toContain('__proto__');
    expect((st as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('QA re-check 4: the runner with a dropped walk', () => {
  it('a schema-bad forward walk AND an implausible sweep: one cursor_invalid warning, both dropped, the mark stays', async () => {
    const c = new FakeConnector({ events: () => [eventPage([])] });
    const r = makeRunner(c);
    r.state.value = state(RT, {
      forwardWalk: { ...goodWalk, nextPage: 101 },
      // `to` after readThrough: implausible.
      sweep: {
        ...activeSweep(null),
        active: { from: iso(RT - HOUR), to: iso(T0 + MIN), upTo: iso(T0), walk: null },
      },
    });
    await tick(r);
    const codes = r.state.lastRun.details.warnings.map((w) => w.code);
    expect(codes.filter((x) => x === 'cursor_invalid')).toHaveLength(1);
    expect(r.state.state.forwardWalk).toBeNull();
    expect(c.eventReads[0]!.window.from.getTime()).toBe(RT - 15 * MIN);
  });

  it('nextIntervalMs reads a cursor with a dropped walk: the 403 retry wait still applies', async () => {
    const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    r.state.value = state(RT, {
      forwardWalk: { ...goodWalk, nextPage: 101 },
      forbiddenSince: iso(T0 - 5 * MIN),
      lastForbiddenTryAt: iso(T0 - 5 * MIN),
      lastState: 'forbidden',
    });
    const wait = await r.runner.nextIntervalMs();
    expect(wait).toBe((ON.forbiddenRetryMinutes - 5) * MIN);
  });
});

/** DATOMS-like list (both ends inclusive, newest first then id descending, offset pages), only what exists by `now`. */
function listSource(
  events: { id: string; gen: number }[],
  now: () => number,
  pageSize = 1,
): FakeEventsScript {
  return (w) => {
    const from = w.from.getTime();
    const to = Math.min(w.to.getTime(), now());
    const rows = events
      .filter((e) => e.gen >= from && e.gen <= to)
      .sort((a, b) => b.gen - a.gen || (a.id < b.id ? 1 : -1));
    if (rows.length === 0) return [eventPage([])];
    const pages: FakeEventStep[] = [];
    for (let i = 0; i < rows.length; i += pageSize) {
      pages.push(
        eventPage(
          rows
            .slice(i, i + pageSize)
            .map((e) => fakeEvent({ externalId: e.id, occurredAt: new Date(e.gen) })),
        ),
      );
    }
    return pages;
  };
}
const storedIds = (r: RunnerRig) => new Set([...r.store.rows.values()].map((e) => e.externalId));
const tooSlow = () => new EventsStoreError(undefined, 1, 'too_slow');

describe('QA re-check 4: the G2 stop path with a sweep due', () => {
  const W_FROM = RT - 30 * SEC;
  const setup = () => {
    const events = Array.from({ length: 7 }, (_, i) => ({
      id: `s${i}`,
      gen: W_FROM + 5 * SEC + i * 5 * SEC,
    }));
    const ref: { rig?: RunnerRig } = {};
    const c = new FakeConnector({ events: listSource(events, () => ref.rig!.clock.t) });
    const r = makeRunner(c);
    ref.rig = r;
    // A walk in progress (pages 1-3 of [W_FROM, W_FROM + 1 min] were read) and a sweep due.
    r.state.value = state(RT, {
      spanMs: MIN_SPAN_MS,
      spanCutAt: iso(T0),
      forwardWalk: {
        kind: 'catchup',
        from: iso(W_FROM),
        to: iso(W_FROM + MIN),
        nextPage: 4,
        readTo: iso(W_FROM + MIN),
      },
      sweep: { lastFinishedAt: iso(T0 - 2 * HOUR), active: null, lastTo: null, progressAt: null },
    });
    return { c, r, events };
  };

  it('a rolled-back page of the resumed walk: no sweep call, no new window, the walk goes on from that page; then everything is stored', async () => {
    const { c, r } = setup();
    const write = r.store.writePage.bind(r.store);
    let n = 0;
    r.store.writePage = (page) => (++n === 2 ? Promise.reject(tooSlow()) : write(page));
    await tick(r);
    const run = r.state.lastRun;
    // The forward part has 2 calls (one is kept for the due sweep); page 4 stored, page 5 rolled back.
    expect(run.apiCalls).toBe(2);
    expect(run.details.windows.map((w) => w.kind)).toEqual(['catchup']);
    expect(run.details.warnings).toContainEqual({ code: 'store_too_slow', count: 1 });
    expect(r.state.state.forwardWalk).toMatchObject({ nextPage: 5 });
    expect(r.state.state.sweep.active).toBeNull();
    expect(c.eventReads).toHaveLength(1);
    r.store.writePage = write;
    for (let i = 0; i < 10; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    expect(c.eventReads[1]!.startPage).toBe(5);
    // Pages 4 to 7 of the walk (s3 .. s0; pages 1-3 were 'read' before this cursor was saved) are all stored.
    const stored = storedIds(r);
    expect(['s0', 's1', 's2', 's3'].filter((id) => !stored.has(id))).toEqual([]);
    expect(r.state.runs.filter((x) => x.status === 'failed')).toEqual([]);
  });

  it('a resumed walk that only ran out of calls does NOT starve the due sweep: the kept call goes to the sweep', async () => {
    const { r } = setup();
    await tick(r);
    const run = r.state.lastRun;
    expect(run.details.windows.map((w) => w.kind)).toEqual(['catchup', 'sweep']);
    expect(run.apiCalls).toBe(3);
    expect(r.state.state.forwardWalk).toMatchObject({ nextPage: 6 });
  });

  it('a rolled-back page of a normal (not resumed) window with a sweep due: no sweep call in that tick', async () => {
    const c = new FakeConnector({
      events: listSource([{ id: 'p', gen: RT - MIN }], () => Number.MAX_SAFE_INTEGER),
    });
    const r = makeRunner(c);
    r.state.value = state(RT, {
      sweep: { lastFinishedAt: iso(T0 - 2 * HOUR), active: null, lastTo: null, progressAt: null },
    });
    r.store.failWith = tooSlow();
    await tick(r);
    expect(r.state.lastRun.details.windows.map((w) => w.kind)).toEqual(['poll']);
    expect(r.state.state.readThrough).toBe(iso(RT));
    r.store.failWith = undefined;
    r.clock.t += MIN;
    await tick(r);
    expect(storedIds(r).has('p')).toBe(true);
  });

  it('order_mismatch on a resumed walk: incomplete, the mark stays, the window is planned again with its lookback', async () => {
    const events = Array.from({ length: 7 }, (_, i) => ({
      id: `o${i}`,
      gen: W_FROM + 5 * SEC + i * 5 * SEC,
    }));
    const base = listSource(events, () => Number.MAX_SAFE_INTEGER);
    const c = new FakeConnector({
      events: (w, call) => {
        const pages = base(w, call);
        if (call !== 1 || pages instanceof Error) return pages;
        const copy = [...pages];
        copy[4] = fakeSourceError('walk_incomplete', 'events.list', {
          reason: 'order_mismatch',
          attempts: 1,
        });
        return copy;
      },
    });
    const r = makeRunner(c);
    r.state.value = state(RT, {
      spanMs: MIN_SPAN_MS,
      spanCutAt: iso(T0),
      forwardWalk: {
        kind: 'catchup',
        from: iso(W_FROM),
        to: iso(W_FROM + MIN),
        nextPage: 4,
        readTo: iso(W_FROM + MIN),
      },
    });
    await tick(r);
    expect(r.state.lastRun.status).toBe('partial');
    expect(r.state.state.readThrough).toBe(iso(RT));
    expect(r.state.state.forwardWalk).toBeNull();
    for (let i = 0; i < 6; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    expect(c.eventReads[1]!.startPage).toBe(1);
    expect(c.eventReads[1]!.window.from.getTime()).toBe(RT - 30 * SEC);
    expect([...storedIds(r)].sort()).toEqual(events.map((e) => e.id).sort());
  });
});

describe('QA re-check 4: what the runner saves always passes its own checks (Low-1, Low-2), over long busy runs', () => {
  it.each([1, 3])(
    'max_calls_per_tick %i: busy minutes, a crowded instant, an 8-day outage: never cursor_invalid, never failed, every event in reach stored',
    async (max) => {
      const events: { id: string; gen: number }[] = [];
      // 8 days back: the backfill floor will move through a busy stretch (G1 / Low-1).
      for (let t = T0 - 7 * DAY - 10 * MIN; t < T0 - 7 * DAY + 20 * MIN; t += SEC) {
        events.push({ id: `floor-${t}`, gen: t });
      }
      // A busy minute (pages > a tick's calls at the 1-minute span: forward walks) and a crowded instant (sweep walk).
      for (let i = 0; i < 90; i++) events.push({ id: `busy-${i}`, gen: T0 + 30 * MIN + i * 600 });
      for (let i = 0; i < 45; i++) events.push({ id: `crowd-${i}`, gen: T0 + 50 * MIN });
      // Quiet: one every 7 minutes.
      for (let t = T0 - 7 * DAY + 30 * MIN; t < T0 + 6 * HOUR; t += 7 * MIN) {
        events.push({ id: `q-${t}`, gen: t });
      }
      const ref: { rig?: RunnerRig } = {};
      const c = new FakeConnector({ events: listSource(events, () => ref.rig!.clock.t, 10) });
      const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: max, sweepHours: 3 });
      ref.rig = r;
      // The job was off for 8 days.
      r.state.value = state(T0 - 8 * DAY, {
        sweep: { lastFinishedAt: iso(T0 - 8 * DAY), active: null, lastTo: null, progressAt: null },
        lastResolveAt: iso(T0 - 8 * DAY),
      });
      let ticks = 0;
      while (r.clock.t < T0 + 5 * HOUR) {
        await tick(r);
        r.clock.t += await r.runner.nextIntervalMs();
        if (++ticks % 50 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const codes = new Set(r.state.runs.flatMap((x) => x.details.warnings.map((w) => w.code)));
      expect(codes.has('cursor_invalid')).toBe(false);
      expect(r.state.runs.filter((x) => x.status === 'failed')).toEqual([]);
      expect(c.eventReads.some((x) => x.startPage > 1)).toBe(true);
      // The read mark never passes an unread event: every event inside the final backfill reach (after the floor at the
      // end; older ones may be gone with the moving floor, backfill_limited as documented) and up to the mark is stored.
      // At 1 call a tick the 7-day catch-up is still running at the end (about 1 window a minute, the sweep starved
      // meanwhile, as documented), so the mark, not the clock, bounds what must be stored.
      const end = Math.min(r.clock.t - 2 * MIN, Date.parse(r.state.state.readThrough!));
      const stored = storedIds(r);
      const due = events.filter((e) => e.gen <= end && e.gen >= r.clock.t - 7 * DAY + 10 * MIN);
      expect(due.filter((e) => !stored.has(e.id)).map((e) => e.id)).toEqual([]);
      // Past the floor stretch at both settings; caught up with the clock at 3 calls a tick.
      expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(T0 - 7 * DAY + 20 * MIN);
      if (max === 3) expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(T0 + 4 * HOUR);
      for (const x of r.state.runs) expect(x.apiCalls).toBeLessThanOrEqual(max + 1);
    },
    180_000,
  );
});
