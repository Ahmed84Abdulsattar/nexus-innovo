import type { SourceEvent } from '@nexus/connectors-core';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventsScript,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { MIN_SPAN_MS } from '../src/events/events-state.js';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, tick } from './events-rig.js';

/**
 * D21-03f security re-check 4 of 52a31d7: Low-1 (a paged window at the backfill floor survives the next tick), Low-2
 * (the page cursors are checked as strictly as the runner makes them), Low-3 (a walk out of DATOMS's order never
 * moves the sweep's mark), and the store_too_slow nits.
 */

function state(readThrough: number, over: Record<string, unknown> = {}) {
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

const at = (id: string, t: number): SourceEvent =>
  fakeEvent({ externalId: id, occurredAt: new Date(t), recordedAt: new Date(t) });

/** Like DATOMS: both ends inclusive, newest first (then id descending), pages of `pageSize`. */
function listSource(events: readonly SourceEvent[], pageSize = 1_000): FakeEventsScript {
  const sorted = [...events].sort(
    (a, b) =>
      b.occurredAt.getTime() - a.occurredAt.getTime() || (a.externalId < b.externalId ? 1 : -1),
  );
  return (w) => {
    const rows = sorted.filter((e) => e.occurredAt >= w.from && e.occurredAt <= w.to);
    if (rows.length === 0) return [eventPage([])];
    const pages = [];
    for (let i = 0; i < rows.length; i += pageSize)
      pages.push(eventPage(rows.slice(i, i + pageSize)));
    return pages;
  };
}

/** The rig's fake connector. */
const fakeOf = (r: { runner: unknown }) =>
  (r.runner as { deps: { connector: FakeConnector } }).deps.connector;

const codes = (r: { details: { warnings: { code: string }[] } }) =>
  r.details.warnings.map((w) => w.code);

describe('Low-1: a window paged at the backfill floor resumes next tick', () => {
  it('readThrough 8 days old, 3,500 events in the floor minute, 3 calls a tick: resumes, no cursor_invalid', async () => {
    const floor = T0 - ON.backfillDays * DAY;
    const events = Array.from({ length: 3_500 }, (_, i) =>
      at(`f${String(i).padStart(4, '0')}`, floor + Math.floor((i * MIN) / 3_500)),
    );
    const c = new FakeConnector({ events: listSource(events) });
    const r = makeRunner(c);
    r.state.value = state(T0 - 8 * DAY, { spanMs: MIN_SPAN_MS, spanCutAt: iso(T0) });
    await tick(r);
    expect(codes(r.state.lastRun)).toContain('backfill_limited');
    // The mark moved up to the floor; the walk is saved around it.
    expect(r.state.state.readThrough).toBe(iso(floor));
    expect(r.state.state.forwardWalk).toMatchObject({
      from: iso(floor),
      to: iso(floor + MIN),
      nextPage: 4,
    });
    r.clock.t += MIN;
    await tick(r);
    expect(codes(r.state.lastRun)).not.toContain('cursor_invalid');
    expect(c.eventReads.some((x) => x.startPage === 4)).toBe(true);
    expect(r.state.runs[1]!.details.windows[0]).toMatchObject({
      from: iso(floor),
      to: iso(floor + MIN),
      complete: true,
    });
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThanOrEqual(floor + MIN);
    expect(r.store.rows.size).toBe(3_500);
  });
});

describe('Low-2: page cursors are checked as strictly as the runner makes them', () => {
  it.each([
    // The example of the finding: 23 h long, ends in the future.
    ['23 h, into the future', -MIN, 23 * HOUR],
    // Passes every other check (around the mark, not after now): only the length gives it away. Read from page 100,
    // it would complete at once and move readThrough 5 minutes on, past 99 pages never read.
    ['6 min, in the past', -MIN, 5 * MIN],
  ])(
    'a forward walk longer than the shortest window (%s) is dropped (cursor_invalid); readThrough never jumps',
    async (_label, fromOffset, toOffset) => {
      const rt = T0 - 10 * MIN;
      const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
      r.state.value = state(rt, {
        forwardWalk: {
          from: iso(rt + fromOffset),
          to: iso(rt + toOffset),
          nextPage: 100,
          readTo: iso(rt),
        },
      });
      await tick(r);
      expect(codes(r.state.lastRun)).toContain('cursor_invalid');
      expect(r.state.state.forwardWalk).toBeNull();
      // The window read is planned from the mark, never the edited one.
      expect(fakeOf(r).eventReads.every((x) => x.startPage === 1)).toBe(true);
      expect(Date.parse(r.state.state.readThrough!)).toBeLessThanOrEqual(T0);
    },
  );

  it('a sweep walk that does not end at upTo is dropped with the sweep in progress (cursor_invalid)', async () => {
    const X = T0 - 2 * HOUR;
    const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    r.state.value = state(T0 - MIN, {
      sweep: {
        lastFinishedAt: iso(T0),
        active: {
          from: iso(X - HOUR),
          to: iso(X),
          upTo: iso(X),
          walk: { from: iso(X - HOUR), to: iso(X - 30 * MIN), nextPage: 50 },
        },
        lastTo: null,
        progressAt: null,
      },
    });
    await tick(r);
    expect(codes(r.state.lastRun)).toContain('cursor_invalid');
    expect(r.state.state.sweep.active).toBeNull();
  });
});

describe('Low-3: a walk out of order never moves the sweep`s mark', () => {
  it('order_mismatch after a page: incomplete, upTo stays, read again next tick', async () => {
    const X = T0 - 2 * HOUR;
    const c = new FakeConnector({
      events: (w) =>
        w.to.getTime() > X
          ? [eventPage([])] // the poll
          : [
              eventPage([at('n', X), at('m', X - 10 * MIN)]),
              fakeSourceError('walk_incomplete', 'events.list', {
                reason: 'order_mismatch',
                attempts: 1,
              }),
            ],
    });
    const r = makeRunner(c);
    r.state.value = state(T0 - MIN, {
      sweep: {
        lastFinishedAt: iso(T0 - 3 * HOUR),
        active: { from: iso(X - HOUR), to: iso(X), upTo: iso(X) },
        lastTo: null,
        progressAt: null,
      },
    });
    await tick(r);
    expect(r.state.state.sweep.active).toMatchObject({ upTo: iso(X), walk: null });
    expect(r.state.lastRun.details.windows.find((w) => w.kind === 'sweep')).toMatchObject({
      complete: false,
    });
    expect(r.logs.some((l) => l.includes('events_window_incomplete'))).toBe(true);
  });
});

describe('store_too_slow nits: resume progress is kept; logged once', () => {
  const tooSlow = () =>
    Object.assign(new Error('events write rolled back: transaction over the time limit'), {
      name: 'EventsStoreError',
      reason: 'too_slow',
    });

  it('a resumed window whose page is rolled back goes on from THAT page next tick', async () => {
    const rt = T0 - MIN;
    const from = rt - 30_000;
    const events = Array.from({ length: 4_000 }, (_, i) =>
      at(`p${String(i).padStart(4, '0')}`, from + (i % 50)),
    );
    const c = new FakeConnector({ events: listSource(events) });
    const r = makeRunner(c);
    r.state.value = state(rt, {
      spanMs: MIN_SPAN_MS,
      spanCutAt: iso(T0),
      forwardWalk: { from: iso(from), to: iso(from + MIN), nextPage: 2, readTo: iso(from + MIN) },
    });
    const write = r.store.writePage.bind(r.store);
    let n = 0;
    r.store.writePage = (ev) => (++n === 2 ? Promise.reject(tooSlow()) : write(ev));
    await tick(r);
    // Page 2 stored, page 3 rolled back: the walk goes on from page 3.
    expect(codes(r.state.lastRun)).toContain('store_too_slow');
    expect(r.state.state.forwardWalk).toMatchObject({ from: iso(from), nextPage: 3 });
    expect(r.state.state.readThrough).toBe(iso(rt));
    r.clock.t += MIN;
    await tick(r);
    expect(c.eventReads.some((x) => x.startPage === 3)).toBe(true);
  });

  it('one error line while the rollbacks go on (logOnce)', async () => {
    const r = makeRunner(new FakeConnector({ events: listSource([at('s', T0 - 2 * MIN)]) }));
    r.state.value = state(T0 - MIN);
    r.store.failWith = tooSlow();
    for (let i = 0; i < 3; i++) {
      await tick(r);
      r.clock.t += MIN;
    }
    expect(r.state.runs.every((x) => codes(x).includes('store_too_slow'))).toBe(true);
    expect(r.logs.filter((l) => l.includes('nexus.datoms.events_store_too_slow'))).toHaveLength(1);
  });
});

describe('QA G2: a rolled-back page stops the tick, sweep included', () => {
  const tooSlow = () =>
    Object.assign(new Error('events write rolled back: transaction over the time limit'), {
      name: 'EventsStoreError',
      reason: 'too_slow',
    });

  it('the poll page is rolled back with a sweep due: no sweep call in that tick', async () => {
    const c = new FakeConnector({ events: listSource([at('p', T0 - 2 * MIN)]) });
    const r = makeRunner(c);
    // A sweep is due (the last one finished 2 days ago).
    r.state.value = state(T0 - MIN, {
      sweep: { lastFinishedAt: iso(T0 - 2 * DAY), active: null, lastTo: null, progressAt: null },
    });
    r.store.failWith = tooSlow();
    await tick(r);
    expect(codes(r.state.lastRun)).toContain('store_too_slow');
    expect(r.state.lastRun.details.windows.map((w) => w.kind)).toEqual(['poll']);
    expect(c.eventReads).toHaveLength(1);
    expect(r.state.state.sweep.active).toBeNull();
  });
});

describe('re-check 4: a page walk that fails the schema is dropped alone', () => {
  it('a sweep walk with nextPage 101: the sweep and the read mark stay, only the walk goes (cursor_invalid)', async () => {
    const X = T0 - 2 * HOUR;
    const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    r.state.value = state(T0 - MIN, {
      sweep: {
        lastFinishedAt: iso(T0),
        active: {
          from: iso(X - HOUR),
          to: iso(X),
          upTo: iso(X),
          walk: { from: iso(X - HOUR), to: iso(X), nextPage: 101 },
        },
        lastTo: null,
        progressAt: null,
      },
    });
    await tick(r);
    expect(codes(r.state.lastRun).filter((x) => x === 'cursor_invalid')).toHaveLength(1);
    // The sweep went on where it was: its chunk was read from page 1, never from the walk's page.
    const sweep = r.state.lastRun.details.windows.find((w) => w.kind === 'sweep');
    expect(sweep).toMatchObject({ to: iso(X), complete: true });
    expect(fakeOf(r).eventReads.every((x) => x.startPage === 1)).toBe(true);
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThanOrEqual(T0 - MIN);
  });

  it('a cursor that is damaged elsewhere is still replaced whole', async () => {
    const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    r.state.value = state(T0 - MIN, { spanMs: 'long' });
    await tick(r);
    expect(codes(r.state.lastRun)).toContain('cursor_invalid');
    expect(r.state.lastRun.details.windows[0]!.from).toBe(iso(T0 - ON.backfillDays * DAY));
  });
});

describe('re-check 4 nit: a resumed walk is labelled with its real kind', () => {
  it('a poll window paged at the floor shows as poll when it is resumed', async () => {
    // The window reaches now: a poll.
    const rt = T0 - 20_000;
    const events = Array.from({ length: 4_000 }, (_, i) =>
      at(`k${String(i).padStart(4, '0')}`, rt - 20_000 + (i % 50)),
    );
    const c = new FakeConnector({ events: listSource(events) });
    const r = makeRunner(c);
    r.state.value = state(rt, { spanMs: MIN_SPAN_MS, spanCutAt: iso(T0) });
    await tick(r);
    expect(r.state.lastRun.details.windows.map((w) => w.kind)).toEqual(['poll']);
    expect(r.state.state.forwardWalk).toMatchObject({ kind: 'poll', nextPage: 4 });
    r.clock.t += MIN;
    await tick(r);
    expect(r.state.lastRun.details.windows[0]!.kind).toBe('poll');
  });
});
