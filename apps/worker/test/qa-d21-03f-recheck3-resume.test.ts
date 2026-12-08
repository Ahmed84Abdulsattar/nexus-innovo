import type { SourceEvent } from '@nexus/connectors-core';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventStep,
  type FakeEventsScript,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { MIN_SPAN_MS } from '../src/events/events-state.js';
import { EventsStoreError } from '../src/events/events-store.js';
import {
  DAY,
  HOUR,
  MIN,
  ON,
  T0,
  iso,
  makeRunner,
  steadySource,
  tick,
  type RunnerRig,
} from './events-rig.js';

/**
 * QA of D21-03f security re-check 3 (52a31d7): the resumable page cursor (M1, `forwardWalk`, `startPage`), the paged
 * sweep chunk (L1, `sweep.active.walk`), the page-100 limit, the damaged cursor, and the store's `too_slow` rollback
 * seen from the runner. Every test tries to lose an event or stall the job.
 */

const SEC = 1_000;

function state(readThrough: number, over: Record<string, unknown> = {}) {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    spanCutAt: null,
    // No sweep due for an hour, no resolve pass due: the forward part has every call.
    sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    forwardWalk: null,
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(T0),
    ...over,
  };
}

/** An event that occurred at `gen` and that DATOMS lists from `rec` on (recorded late when `rec` > `gen`). */
interface Ev {
  id: string;
  gen: number;
  rec: number;
}
const ev = (id: string, gen: number, rec = gen): Ev => ({ id, gen, rec });

/**
 * A DATOMS-like list over a MUTABLE array (tests add events between ticks): both ends inclusive, only what is recorded
 * by `now()`, newest first then id descending, offset pages of `pageSize`, one empty page for an empty window.
 */
function listSource(events: Ev[], now: () => number, pageSize = 1): FakeEventsScript {
  return (w) => {
    const from = w.from.getTime();
    const to = Math.min(w.to.getTime(), now());
    const rows = events
      .filter((e) => e.rec <= now() && e.gen >= from && e.gen <= to)
      .sort((a, b) => b.gen - a.gen || (a.id < b.id ? 1 : -1));
    if (rows.length === 0) return [eventPage([])];
    const pages: FakeEventStep[] = [];
    for (let i = 0; i < rows.length; i += pageSize) {
      pages.push(
        eventPage(
          rows.slice(i, i + pageSize).map((e) =>
            fakeEvent({
              externalId: e.id,
              occurredAt: new Date(e.gen),
              recordedAt: new Date(e.rec),
            }),
          ),
        ),
      );
    }
    return pages;
  };
}

const storedIds = (r: RunnerRig) => new Set([...r.store.rows.values()].map((e) => e.externalId));

const tooSlow = () => new EventsStoreError(undefined, 1, 'too_slow');

describe('QA re-check 3 M1: a forward walk resumed over ticks', () => {
  // At the 1-minute span the first window of a tick is [RT - 30 s, RT + 30 s] (the lookback is at most half the span).
  const RT = T0 - MIN;
  const W_FROM = RT - 30 * SEC;
  const W_TO = RT + 30 * SEC;

  it('a budget refusal in the middle of a resumed walk: it goes on from the page refused, nothing skipped, nothing failed', async () => {
    const events = Array.from({ length: 8 }, (_, i) => ev(`b${i}`, W_FROM + 5 * SEC + i * 5 * SEC));
    const ref: { rig?: RunnerRig } = {};
    const base = listSource(events, () => ref.rig!.clock.t);
    const c = new FakeConnector({
      events: (w, call) => {
        const pages = base(w, call);
        if (call !== 2 || pages instanceof Error) return pages;
        // The second read (the resume at page 4): page 5 is refused by the budget tracker, with no HTTP call.
        const copy = [...pages];
        copy[4] = fakeSourceError('budget_skipped', 'events.list', { attempts: 0 });
        return copy;
      },
    });
    const r = makeRunner(c);
    ref.rig = r;
    r.state.value = state(RT, { spanMs: MIN_SPAN_MS, spanCutAt: iso(T0) });

    await tick(r);
    expect(r.state.state.forwardWalk).toMatchObject({
      from: iso(W_FROM),
      to: iso(W_TO),
      nextPage: 4,
    });
    r.clock.t += MIN;
    await tick(r);
    // Page 4 read, page 5 refused: the walk goes on from page 5, the read mark has not moved.
    expect(r.state.state.forwardWalk).toMatchObject({ nextPage: 5 });
    expect(r.state.state.readThrough).toBe(iso(RT));
    expect(r.state.lastRun.status).toBe('partial');
    for (let i = 0; i < 3; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    expect(c.eventReads.slice(0, 4).map((x) => x.startPage)).toEqual([1, 4, 5, 8]);
    expect(r.state.runs.filter((x) => x.status === 'failed')).toEqual([]);
    expect([...storedIds(r)].sort()).toEqual(events.map((e) => e.id).sort());
    expect(r.state.state.forwardWalk).toBeNull();
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThanOrEqual(W_TO);
    for (const run of r.state.runs) expect(run.apiCalls).toBeLessThanOrEqual(3);
  });

  it('rows that arrive at the top, the middle and the bottom of the window between pages: every row is stored (a row may repeat, none is skipped)', async () => {
    // Six rows at first: pages 1-3 are read in tick 1.
    const events = Array.from({ length: 6 }, (_, i) => ev(`e${i}`, W_FROM + 5 * SEC + i * 5 * SEC));
    const ref: { rig?: RunnerRig } = {};
    const c = new FakeConnector({ events: listSource(events, () => ref.rig!.clock.t) });
    const r = makeRunner(c);
    ref.rig = r;
    r.state.value = state(RT, { spanMs: MIN_SPAN_MS, spanCutAt: iso(T0) });
    await tick(r);
    expect(r.state.state.forwardWalk).toMatchObject({ nextPage: 4 });
    // Before the next page: DATOMS records three late rows, one newer than every row read (it pushes the rest down a
    // place), one between two rows already read, one older than every row.
    const recorded = T0 + 30 * SEC;
    events.push(
      ev('top', W_TO - 2 * SEC, recorded),
      ev('mid', W_FROM + 27 * SEC, recorded),
      ev('bottom', W_FROM + 1 * SEC, recorded),
    );
    // Long enough for the walk to finish and a whole sweep (24 h, the default) to run.
    for (let i = 0; i < 150; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    expect(c.eventReads.some((x) => x.startPage > 1)).toBe(true);
    expect(r.state.runs.filter((x) => x.status === 'failed')).toEqual([]);
    expect([...storedIds(r)].sort()).toEqual(events.map((e) => e.id).sort());
    // Repeated rows were counted as already stored, never inserted twice.
    const inserted = r.state.runs.reduce((n, x) => n + x.details.inserted, 0);
    expect(inserted).toBe(r.store.rows.size);
  });

  /**
   * QA finding G2 (medium). A resumed walk whose page is rolled back (`store_too_slow`) is dropped, but the tick does
   * not stop: `onEnd` returns 'stop' and the 1a block ignores it, and no flag (failure, stopReason, incomplete) ends
   * the forward loop. The loop then plans the next window from `readThrough` WITHOUT the lookback (`firstOfTick` is
   * already false), so the unread, older part of the dropped window, `[walk.from, readThrough)`, is never read by the
   * forward part again. Only the sweep can find those events (none if `events.sweep_interval_minutes` is 0). Docs:
   * "the page is read again next tick" (docs/07 section 5, D21-events step 3).
   */
  const g2 = async () => {
    // s0..s6 at RT - 25 s .. RT + 5 s: pages 1-3 (s6, s5, s4) in tick 1, then page 4 (s3) and page 5 (s2) in tick 2.
    const events = Array.from({ length: 7 }, (_, i) => ev(`s${i}`, W_FROM + 5 * SEC + i * 5 * SEC));
    const ref: { rig?: RunnerRig } = {};
    const c = new FakeConnector({ events: listSource(events, () => ref.rig!.clock.t) });
    const r = makeRunner(c);
    ref.rig = r;
    r.state.value = state(RT, { spanMs: MIN_SPAN_MS, spanCutAt: iso(T0) });
    await tick(r);
    expect(r.state.state.forwardWalk).toMatchObject({ nextPage: 4 });
    // The second page written in tick 2 (page 5, s2) is rolled back.
    const write = r.store.writePage.bind(r.store);
    let n = 0;
    r.store.writePage = (page) => (++n === 2 ? Promise.reject(tooSlow()) : write(page));
    r.clock.t += MIN;
    await tick(r);
    const second = r.state.lastRun;
    r.store.writePage = write;
    // Five more ticks; no sweep is due in this time (the sweep is the only other reader of the window).
    for (let i = 0; i < 5; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    return { c, r, second, events };
  };

  it('QA finding G2, current behaviour: after a rolled-back page of a resumed walk the tick goes on from readThrough without the lookback, and the older rows of the dropped window are never read', async () => {
    const { c, r, second } = await g2();
    expect(second.status).toBe('partial');
    expect(second.details.warnings).toContainEqual({ code: 'store_too_slow', count: 1 });
    expect(r.logs.some((l) => l.includes('events_store_too_slow'))).toBe(true);
    // The tick did not stop: a third call, on a new window that starts AT the read mark, not before it.
    expect(second.apiCalls).toBe(3);
    expect(c.eventReads[2]!.window.from.getTime()).toBe(RT);
    expect(c.eventReads[2]!.startPage).toBe(1);
    // The read mark has passed the dropped window, and s0..s2 (before RT, on the pages not stored) are missing.
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(W_TO);
    const stored = storedIds(r);
    expect(['s0', 's1', 's2'].filter((id) => !stored.has(id))).toEqual(['s0', 's1', 's2']);
  });

  it.fails(
    'QA finding G2, SHOULD (fails until fixed): the tick stops at the rolled-back page and the window is read again, every row stored',
    async () => {
      const { r, second, events } = await g2();
      expect(second.apiCalls).toBe(2);
      expect([...storedIds(r)].sort()).toEqual(events.map((e) => e.id).sort());
    },
  );

  it('the resolve pass is rolled back (too_slow): partial with store_too_slow, not failed, retried in an hour', async () => {
    const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    r.state.value = state(RT, { lastResolveAt: iso(T0 - 2 * HOUR) });
    r.store.failResolveWith = tooSlow();
    await tick(r);
    expect(r.state.lastRun.status).toBe('partial');
    expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'store_too_slow', count: 1 });
    expect(r.state.state.lastResolveAt).toBe(iso(T0));
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(RT);
    r.store.failResolveWith = undefined;
    r.clock.t += MIN;
    await tick(r);
    expect(r.store.resolvePasses).toBe(1);
    expect(r.state.lastRun.status).toBe('ok');
  });

  it('a last page that needed a retry with no call left still completes the window (old QA F7)', async () => {
    const c = new FakeConnector({
      events: () => [
        eventPage([fakeEvent({ externalId: 'r1', occurredAt: new Date(RT) })], { attempts: 2 }),
        eventPage([fakeEvent({ externalId: 'r2', occurredAt: new Date(RT - SEC) })], {
          attempts: 2,
        }),
      ],
    });
    const r = makeRunner(c);
    r.state.value = state(RT);
    await tick(r);
    // 4 calls (one over the tick: paid back next tick), the window complete, the mark moved.
    expect(r.state.lastRun.apiCalls).toBe(4);
    expect(r.state.lastRun.details.windows).toEqual([
      expect.objectContaining({ kind: 'poll', pages: 2, complete: true }),
    ]);
    expect(r.state.state.readThrough).toBe(iso(T0));
    expect(r.state.lastRun.status).toBe('ok');
    r.clock.t += MIN;
    await tick(r);
    // The debt: this tick has 2 calls, not 3.
    expect(r.state.lastRun.apiCalls).toBeLessThanOrEqual(2);
  });
});

describe('QA re-check 3: the page-100 limit of a resumed walk', () => {
  const RT = T0 - MIN;
  const W_FROM = RT - 30 * SEC;
  const W_TO = RT + 30 * SEC;
  const pages =
    (n: number): FakeEventsScript =>
    () =>
      Array.from({ length: n }, (_, i) =>
        eventPage([fakeEvent({ externalId: `p${n - i}`, occurredAt: new Date(W_TO - i * 10) })]),
      );
  const walkAt = (nextPage: number) =>
    state(RT, {
      spanMs: MIN_SPAN_MS,
      spanCutAt: iso(T0),
      forwardWalk: { from: iso(W_FROM), to: iso(W_TO), nextPage, readTo: iso(W_TO) },
    });

  it('resumed at page 98 of a 100-page window: pages 98 to 100, complete, the mark moves', async () => {
    const c = new FakeConnector({ events: pages(100) });
    const r = makeRunner(c);
    r.state.value = walkAt(98);
    await tick(r);
    expect(c.eventReads[0]).toMatchObject({ startPage: 98, pages: 3 });
    expect(r.state.lastRun.details.windows[0]).toMatchObject({ complete: true, pages: 3 });
    expect(r.state.state.forwardWalk).toBeNull();
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThanOrEqual(W_TO);
  });

  it.each([
    [98, 3],
    [100, 1],
  ])(
    'resumed at page %i of a window with more than 100 pages: never asks for page 101, fails loudly, the mark stays',
    async (nextPage, read) => {
      const c = new FakeConnector({ events: pages(102) });
      const r = makeRunner(c);
      r.state.value = walkAt(nextPage);
      await tick(r);
      expect(c.eventReads[0]).toMatchObject({ startPage: nextPage, pages: read });
      expect(c.eventCalls).toBe(read);
      expect(r.state.lastRun.status).toBe('failed');
      expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'total_capped', count: 1 });
      expect(r.state.state.readThrough).toBe(iso(RT));
      expect(r.state.state.forwardWalk).toBeNull();
    },
  );

  it('a paged sweep chunk of 2 minutes or more that reaches page 100 is halved, never skipped', async () => {
    const X = T0 - 2 * HOUR;
    // 101 pages for a sweep window (ending at X or before) of 2 minutes or more, one empty page otherwise.
    const c = new FakeConnector({
      events: (w) =>
        w.to.getTime() <= X && w.to.getTime() - w.from.getTime() >= 2 * MIN
          ? Array.from({ length: 101 }, (_, i) =>
              eventPage([fakeEvent({ externalId: `x${i}`, occurredAt: new Date(w.to.getTime()) })]),
            )
          : [eventPage([])],
    });
    const r = makeRunner(c);
    r.state.value = state(T0 - MIN, {
      spanMs: 4 * MIN,
      spanCutAt: iso(T0),
      sweep: {
        lastFinishedAt: iso(T0 - 2 * HOUR),
        active: {
          from: iso(X - HOUR),
          to: iso(X),
          upTo: iso(X),
          walk: { from: iso(X - 4 * MIN), to: iso(X), nextPage: 99 },
        },
        lastTo: null,
        progressAt: null,
      },
    });
    await tick(r);
    expect(r.state.lastRun.details.warnings).not.toContainEqual(
      expect.objectContaining({ code: 'sweep_instant_skipped' }),
    );
    expect(r.state.state.sweep.active).toMatchObject({ upTo: iso(X), walk: null });
    expect(r.state.state.spanMs).toBe(2 * MIN);
  });
});

describe('QA re-check 3: a damaged forward cursor', () => {
  const RT = T0 - MIN;

  it.each([
    ['longer than 24 h', { from: iso(RT - 2 * DAY), to: iso(RT), nextPage: 2, readTo: iso(RT) }],
    [
      'ending after now',
      { from: iso(RT - MIN), to: iso(T0 + HOUR), nextPage: 2, readTo: iso(T0 + HOUR) },
    ],
    [
      'readTo outside the window',
      { from: iso(RT - MIN), to: iso(RT + MIN), nextPage: 2, readTo: iso(RT - HOUR) },
    ],
    [
      'not around the read mark',
      { from: iso(RT - HOUR), to: iso(RT - 30 * MIN), nextPage: 2, readTo: iso(RT - 30 * MIN) },
    ],
  ])('%s: dropped alone (cursor_invalid), the read mark and the sweep stay', async (_, walk) => {
    const c = new FakeConnector({ events: () => [eventPage([])] });
    const r = makeRunner(c);
    r.state.value = state(RT, { forwardWalk: walk });
    await tick(r);
    expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'cursor_invalid' });
    expect(r.state.state.forwardWalk).toBeNull();
    // The walk's window was never read: the first read is the normal poll from the mark.
    expect(c.eventReads[0]!.startPage).toBe(1);
    expect(c.eventReads[0]!.window.from.getTime()).toBe(RT - 15 * MIN);
    expect(r.state.state.sweep.lastFinishedAt).toBe(iso(T0));
  });

  it.each([
    ['nextPage 101', { nextPage: 101 }],
    ['nextPage 1', { nextPage: 1 }],
    ['nextPage 2.5', { nextPage: 2.5 }],
    ['no readTo', { readTo: undefined }],
  ])(
    '%s (fails the schema): the WHOLE cursor is replaced and the job catches up 7 days again (cursor_invalid)',
    async (_, over) => {
      const c = new FakeConnector({ events: () => [eventPage([])] });
      const r = makeRunner(c);
      const walk = {
        from: iso(RT - 30 * SEC),
        to: iso(RT + 30 * SEC),
        nextPage: 4,
        readTo: iso(RT),
      };
      r.state.value = state(RT, { forwardWalk: { ...walk, ...over } });
      await tick(r);
      expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'cursor_invalid' });
      // Not only the walk: the read mark is lost too, so the first window starts at now - backfill_days. Nothing is
      // lost (inserts are idempotent), but it costs the 7-day catch-up's calls (7 windows of 24 h at least).
      expect(c.eventReads[0]!.window.from.getTime()).toBe(T0 - ON.backfillDays * DAY);
    },
  );
});

describe('QA finding G1 (low): a forward walk at the backfill floor is rejected by its own plausibility check', () => {
  // The job was off (or forbidden) for more than `backfill_days`: the read mark is older than now - 7 d, so the
  // catch-up window starts at the floor, AFTER the mark. A window there with more pages than a tick has, at the
  // 1-minute span, becomes a forward walk whose `from` is after `readThrough`; `plausibleForwardWalk` demands
  // `from <= readThrough <= to`, so the next tick drops it as damaged and plans a new window at the new floor.
  const RT = T0 - 8 * DAY;
  const floorAt = (now: number) => now - ON.backfillDays * DAY;
  const setup = () => {
    // An event every 10 s: 7 one-event pages in each 1-minute window, more than 3 calls.
    const c = new FakeConnector({ events: steadySource(10 * SEC, 1) });
    const r = makeRunner(c);
    r.state.value = state(RT, { spanMs: MIN_SPAN_MS, spanCutAt: iso(T0) });
    return { c, r };
  };

  it('documents current behaviour: cursor_invalid on every tick, no page past 3 is ever read, the mark never reaches the floor', async () => {
    const { c, r } = setup();
    for (let i = 0; i < 20; i++) {
      await tick(r);
      r.clock.t += MIN;
    }
    expect(r.state.runs[0]!.details.warnings).toContainEqual({ code: 'backfill_limited' });
    expect(
      r.state.runs
        .slice(1)
        .every((x) => x.details.warnings.some((w) => w.code === 'cursor_invalid')),
    ).toBe(true);
    expect(c.eventReads.every((x) => x.startPage === 1)).toBe(true);
    expect(r.state.state.readThrough).toBe(iso(RT));
    // Each tick reads 3 of the 7 pages of a NEW minute (the floor moves with the clock): the 4 older events of every
    // minute at the floor are never read, and every run is partial.
    expect(r.state.runs.every((x) => x.status === 'partial')).toBe(true);
  });

  it.fails(
    'SHOULD: the walk at the floor is read on from page 4, completes, and the mark passes the floor (fails until fixed)',
    async () => {
      const { c, r } = setup();
      for (let i = 0; i < 20; i++) {
        await tick(r);
        r.clock.t += MIN;
      }
      expect(
        r.state.runs.some((x) => x.details.warnings.some((w) => w.code === 'cursor_invalid')),
      ).toBe(false);
      expect(c.eventReads.some((x) => x.startPage === 4)).toBe(true);
      expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(floorAt(T0));
    },
  );
});

describe('QA re-check 3 L1: a paged sweep chunk survives a budget refusal and a rolled-back page', () => {
  it('budget at page 4, then too_slow on page 3: the chunk is read on from its saved page, every event stored, the sweep ends', async () => {
    const X = T0 - 2 * HOUR;
    // Six events at the chunk's newest instant (no time progress: the chunk is paged), one older.
    const events: SourceEvent[] = [
      ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) =>
        fakeEvent({ externalId: id, occurredAt: new Date(X) }),
      ),
      fakeEvent({ externalId: 'older', occurredAt: new Date(X - 30 * MIN) }),
    ];
    let reads = 0;
    const c = new FakeConnector({
      events: (w) => {
        const from = w.from.getTime();
        const to = w.to.getTime();
        const rows = events
          .filter((e) => e.occurredAt.getTime() >= from && e.occurredAt.getTime() <= to)
          .sort(
            (a, b) =>
              b.occurredAt.getTime() - a.occurredAt.getTime() ||
              (a.externalId < b.externalId ? 1 : -1),
          );
        if (rows.length === 0) return [eventPage([])];
        const out: FakeEventStep[] = rows.map((e) => eventPage([e]));
        // The sweep's second read of the chunk (the resume at page 3): page 4 refused by the budget tracker.
        if (to - from > HOUR / 2 && ++reads === 2) {
          out[3] = fakeSourceError('budget_skipped', 'events.list', { attempts: 0 });
        }
        return out;
      },
    });
    const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: 3 });
    r.state.value = state(T0 - MIN, {
      sweep: {
        lastFinishedAt: iso(T0 - 2 * HOUR),
        active: { from: iso(X - HOUR), to: iso(X), upTo: iso(X), walk: null },
        lastTo: null,
        progressAt: null,
      },
    });
    // Tick 1: poll 1 call, sweep 2 pages at the instant X: paged from page 3.
    await tick(r);
    expect(r.state.state.sweep.active?.walk).toMatchObject({ nextPage: 3 });
    // Tick 2: page 3 read, page 4 refused: the walk stays at page 3 (read again; nothing skipped).
    r.clock.t += MIN;
    await tick(r);
    expect(r.state.state.sweep.active?.walk).toMatchObject({ nextPage: 3 });
    // Tick 3: the first page written is rolled back.
    const write = r.store.writePage.bind(r.store);
    let n = 0;
    r.store.writePage = (page) => (++n === 2 ? Promise.reject(tooSlow()) : write(page));
    r.clock.t += MIN;
    await tick(r);
    expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'store_too_slow', count: 1 });
    expect(r.state.state.sweep.active?.walk).toMatchObject({ nextPage: 3 });
    r.store.writePage = write;
    for (let i = 0; i < 6; i++) {
      r.clock.t += MIN;
      await tick(r);
    }
    expect(r.state.state.sweep.active).toBeNull();
    expect([...storedIds(r)].sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'older']);
    expect(r.state.runs.filter((x) => x.status === 'failed')).toEqual([]);
    expect(
      r.state.runs.some((x) => x.details.warnings.some((w) => w.code === 'sweep_instant_skipped')),
    ).toBe(false);
  });
});
