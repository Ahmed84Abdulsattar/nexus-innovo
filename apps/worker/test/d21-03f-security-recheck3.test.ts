import type { SourceEvent } from '@nexus/connectors-core';
import { FakeConnector, eventPage, fakeEvent, type FakeEventsScript } from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { MIN_SPAN_MS } from '../src/events/events-state.js';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, tick, type RunnerRig } from './events-rig.js';

/**
 * D21-03f security re-check 3 of d2909d9: M1 (a minute with more events than a tick can read stalled the job), L1
 * (the sweep skipped such an instant), L2 (`upTo` before the sweep's `from`), L3 (with one call a tick the sweep took
 * turns while the forward part was behind), L4 (the skip is logged at error).
 */

/** DATOMS's page size. */
const PAGE = 1_000;

function state(readThrough: number, over: Record<string, unknown> = {}) {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    spanCutAt: null,
    sweep: { lastFinishedAt: iso(readThrough), active: null, lastTo: null, progressAt: null },
    forwardWalk: null,
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(readThrough),
    ...over,
  };
}

const at = (id: string, t: number): SourceEvent =>
  fakeEvent({ externalId: id, occurredAt: new Date(t), recordedAt: new Date(t) });

/**
 * A source over a fixed list, like DATOMS: both window ends inclusive, newest first (then id descending), pages of
 * `pageSize`, one empty page for an empty window, and only events that have occurred by `now()`.
 */
function listSource(
  events: readonly SourceEvent[],
  now: () => number,
  pageSize = PAGE,
): FakeEventsScript {
  const sorted = [...events].sort(
    (a, b) =>
      b.occurredAt.getTime() - a.occurredAt.getTime() || (a.externalId < b.externalId ? 1 : -1),
  );
  return (w) => {
    const from = w.from.getTime();
    const to = Math.min(w.to.getTime(), now());
    const rows = sorted.filter(
      (e) => e.occurredAt.getTime() >= from && e.occurredAt.getTime() <= to,
    );
    if (rows.length === 0) return [eventPage([])];
    const pages = [];
    for (let i = 0; i < rows.length; i += pageSize)
      pages.push(eventPage(rows.slice(i, i + pageSize)));
    return pages;
  };
}

async function runUntil(rig: RunnerRig, until: number): Promise<void> {
  while (rig.clock.t < until) {
    await tick(rig);
    rig.clock.t += await rig.runner.nextIntervalMs();
  }
}

describe('M1: a minute with more events than a tick can read is read page by page, never a stall', () => {
  it.each([
    [3, 2_500],
    [3, 5_000],
    [1, 2_500],
    [1, 5_000],
  ])(
    'max_calls_per_tick %i, %i events in one minute: every event stored once, readThrough moves past the minute',
    async (max, n) => {
      const busyFrom = T0 + 5 * MIN;
      const events: SourceEvent[] = [];
      for (let i = 0; i < n; i++)
        events.push(at(`busy-${i}`, busyFrom + Math.floor((i * MIN) / n)));
      // One event a minute around it.
      for (let t = T0 - 30 * MIN; t <= T0 + 90 * MIN; t += MIN)
        events.push(at(`quiet-${t}`, t + 7));
      const ref: { rig?: RunnerRig } = {};
      const c = new FakeConnector({ events: listSource(events, () => ref.rig!.clock.t) });
      const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: max });
      ref.rig = r;
      // A sweep is due, so with 3 calls the forward part has only 2 (the stall of the finding).
      r.state.value = state(T0 - MIN, {
        sweep: { lastFinishedAt: iso(T0 - 2 * HOUR), active: null, lastTo: null, progressAt: null },
      });
      await runUntil(r, T0 + 90 * MIN);

      // Never a failed run. When even half the minute is more pages than the forward part's calls (one call is
      // kept for the due sweep), a window was read on from a later page.
      expect(r.state.runs.filter((x) => x.status === 'failed')).toEqual([]);
      if (n / 2 > PAGE * Math.max(1, max - 1)) {
        expect(c.eventReads.some((x) => x.startPage > 1)).toBe(true);
      }
      // Every event that occurred by 2 minutes before the end is stored, exactly once.
      const end = r.clock.t - 2 * MIN;
      const due = events.filter((e) => e.occurredAt.getTime() <= end);
      const stored = new Set([...r.store.rows.values()].map((e) => e.externalId));
      expect(due.filter((e) => !stored.has(e.externalId)).map((e) => e.externalId)).toEqual([]);
      expect(r.store.rows.size).toBe(stored.size);
      const inserted = r.state.runs.reduce((s, x) => s + x.details.inserted, 0);
      expect(inserted).toBe(r.store.rows.size);
      // The read mark is far past the busy minute, and no window is left half read.
      expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(busyFrom + 30 * MIN);
      expect(r.state.state.forwardWalk).toBeNull();
      // Calls: never more than the tick's.
      for (const x of r.state.runs) expect(x.apiCalls).toBeLessThanOrEqual(max);
    },
    60_000,
  );

  it('the cursor keeps the fixed window, the next page and the smallest readTo; readThrough waits for the end', async () => {
    const X = T0 - 60 * 1000;
    const events = Array.from({ length: 2_500 }, (_, i) => at(`b${i}`, X + (i % 20)));
    const c = new FakeConnector({ events: listSource(events, () => Number.MAX_SAFE_INTEGER) });
    const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: 2 });
    r.state.value = state(T0 - MIN, {
      spanMs: MIN_SPAN_MS,
      sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    });
    await tick(r);
    const fw = r.state.state.forwardWalk!;
    // The poll window at the shortest span: [readThrough - 30 s, + 1 min].
    expect(fw).toMatchObject({ nextPage: 3, from: iso(T0 - 90_000), to: iso(T0 - 30_000) });
    expect(r.state.state.readThrough).toBe(iso(T0 - MIN));
    expect(r.state.lastRun.status).not.toBe('failed');
    r.clock.t += MIN;
    await tick(r);
    // Page 3 of the same window, then the read mark moves to its end and the poll goes on.
    expect(r.state.runs[1]!.details.windows[0]).toMatchObject({
      from: fw.from,
      to: fw.to,
      complete: true,
    });
    expect(c.eventReads.find((x) => x.startPage === 3)).toBeDefined();
    expect(r.state.state.forwardWalk).toBeNull();
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThanOrEqual(T0 - 30_000);
    expect(r.store.rows.size).toBe(2_500);
  });

  it('a capped page at the shortest window fails loudly (total_capped), the read mark stays', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()], { totalCapped: true })],
    });
    const r = makeRunner(c);
    r.state.value = state(T0 - MIN, {
      spanMs: MIN_SPAN_MS,
      sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    });
    await tick(r);
    expect(r.state.lastRun.status).toBe('failed');
    expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'total_capped', count: 1 });
    expect(r.state.state.readThrough).toBe(iso(T0 - MIN));
  });

  it('a damaged forward cursor is dropped alone (cursor_invalid), the read mark stays', async () => {
    const r = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    r.state.value = state(T0 - MIN, {
      sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
      forwardWalk: { from: iso(T0), to: iso(T0 - HOUR), nextPage: 2, readTo: iso(T0) },
    });
    await tick(r);
    expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'cursor_invalid' });
    expect(r.state.state.forwardWalk).toBeNull();
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThanOrEqual(T0 - MIN);
  });
});

describe('L1, L4: an instant with more events than the sweep can read', () => {
  const X = T0 - 2 * HOUR;
  const active = (from: number, to: number, upTo: number) => ({
    lastFinishedAt: iso(T0 - 3 * HOUR),
    active: { from: iso(from), to: iso(to), upTo: iso(upTo) },
    lastTo: null,
    progressAt: null,
  });

  it('1,500 events at one instant with 1 sweep call a tick: read page by page, nothing skipped', async () => {
    const crowd = Array.from({ length: 1_500 }, (_, i) => at(`i${String(i).padStart(4, '0')}`, X));
    const events = [...crowd, at('older', X - 30 * MIN)];
    const c = new FakeConnector({ events: listSource(events, () => Number.MAX_SAFE_INTEGER) });
    // 2 calls: the poll 1, the sweep 1.
    const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: 2 });
    r.state.value = state(T0 - MIN, { sweep: active(X - HOUR, X, X) });
    await tick(r);
    expect(r.state.state.sweep.active?.walk).toEqual({
      from: iso(X - HOUR),
      to: iso(X),
      nextPage: 2,
    });
    r.clock.t += MIN;
    await tick(r);
    expect(r.state.state.sweep.active).toBeNull();
    expect(r.state.runs.flatMap((x) => x.details.warnings.map((w) => w.code))).not.toContain(
      'sweep_instant_skipped',
    );
    const stored = new Set([...r.store.rows.values()].map((e) => e.externalId));
    expect(events.every((e) => stored.has(e.externalId))).toBe(true);
  });

  it('only a capped instant is skipped: sweep_instant_skipped, logged at error, the sweep goes on', async () => {
    const levels: { level: string; line: string }[] = [];
    const c = new FakeConnector({
      events: (w) =>
        w.from.getTime() === w.to.getTime()
          ? [eventPage([at('c1', w.to.getTime())], { totalCapped: true })]
          : [eventPage([])],
    });
    const r = makeRunner(
      c,
      {
        log: {
          log: (m) => levels.push({ level: 'log', line: m }),
          warn: (m) => levels.push({ level: 'warn', line: m }),
          error: (m) => levels.push({ level: 'error', line: m }),
        },
      },
      ON,
    );
    // What is left of the sweep is the one instant X - 1 h (QA F4's case).
    r.state.value = state(T0 - MIN, { sweep: active(X - HOUR, X, X - HOUR) });
    await tick(r);
    expect(r.state.lastRun.details.warnings).toContainEqual({
      code: 'sweep_instant_skipped',
      count: 1,
    });
    expect(r.state.state.sweep.active).toBeNull();
    expect(
      levels.filter((l) => l.line.includes('events_sweep_instant_skipped')).map((l) => l.level),
    ).toEqual(['error']);
  });
});

describe('L2: an event a little before the chunk never moves upTo before the sweep`s from', () => {
  it('upTo = max(oldest, chunk.from)', async () => {
    const X = T0 - 2 * HOUR;
    const c = new FakeConnector({
      // The source's event-time tolerance: one event 500 ms before the window; more pages follow.
      events: (w) =>
        w.to.getTime() > X
          ? [eventPage([])] // the poll
          : [
              eventPage([at('new', w.to.getTime()), at('early', w.from.getTime() - 500)]),
              eventPage([at('more', w.from.getTime())]),
            ],
    });
    const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: 2 });
    r.state.value = state(T0 - MIN, {
      sweep: {
        lastFinishedAt: iso(T0 - 3 * HOUR),
        active: { from: iso(X - HOUR), to: iso(X), upTo: iso(X) },
        lastTo: null,
        progressAt: null,
      },
    });
    await tick(r);
    expect(r.state.state.sweep.active).toMatchObject({ from: iso(X - HOUR), upTo: iso(X - HOUR) });
    r.clock.t += MIN;
    await tick(r);
    expect(r.state.lastRun.details.warnings).not.toContainEqual({ code: 'cursor_invalid' });
    // The instant left is read on page by page (no false progress at the same instant).
    expect(r.state.state.sweep.active?.walk).toMatchObject({ from: iso(X - HOUR), nextPage: 2 });
  });
});

describe('D21-04h Low-1: a page rolled back because its write transaction ran too long', () => {
  it('store_too_slow: the run is partial, the read mark stays, the next tick reads the page again', async () => {
    const ev = at('slow-1', T0 - 2 * MIN);
    const c = new FakeConnector({ events: listSource([ev], () => Number.MAX_SAFE_INTEGER) });
    const r = makeRunner(c);
    r.state.value = state(T0 - MIN, {
      sweep: { lastFinishedAt: iso(T0), active: null, lastTo: null, progressAt: null },
    });
    r.store.failWith = Object.assign(
      new Error('events write rolled back: transaction over the time limit'),
      {
        name: 'EventsStoreError',
        reason: 'too_slow',
      },
    );
    await tick(r);
    expect(r.state.lastRun.status).toBe('partial');
    expect(r.state.lastRun.details.warnings).toContainEqual({ code: 'store_too_slow', count: 1 });
    expect(r.state.state.readThrough).toBe(iso(T0 - MIN));
    expect(r.logs.some((l) => l.includes('events_store_too_slow'))).toBe(true);
    r.store.failWith = undefined;
    r.clock.t += MIN;
    await tick(r);
    expect(r.store.rows.size).toBe(1);
    expect(Date.parse(r.state.state.readThrough!)).toBeGreaterThan(T0 - MIN);
  });
});

describe('L3: with one call a tick the sweep waits while the forward part is behind', () => {
  it('a 3-hour backlog in 30-minute windows: only catch-up until the poll is reached, then turns', async () => {
    const quiet = Array.from({ length: 300 }, (_, i) => at(`q${i}`, T0 - 4 * HOUR + i * MIN));
    const c = new FakeConnector({ events: listSource(quiet, () => Number.MAX_SAFE_INTEGER, 100) });
    const r = makeRunner(c, {}, { ...ON, maxCallsPerTick: 1 });
    r.state.value = state(T0 - 3 * HOUR, {
      spanMs: 30 * MIN,
      spanCutAt: iso(T0),
      sweep: { lastFinishedAt: iso(T0 - 2 * HOUR), active: null, lastTo: null, progressAt: null },
    });
    const kinds: string[] = [];
    for (let i = 0; i < 24; i++) {
      await tick(r);
      kinds.push(r.state.lastRun.details.windows.map((w) => w.kind).join('+'));
      r.clock.t += MIN;
    }
    const firstPoll = kinds.indexOf('poll');
    expect(firstPoll).toBeGreaterThan(3);
    // Before the forward part reached the poll: no sweep at all.
    expect(kinds.slice(0, firstPoll).every((k) => k === 'catchup')).toBe(true);
    // Then the sweep takes its turn.
    expect(kinds[firstPoll + 1]).toBe('sweep');
  });
});
