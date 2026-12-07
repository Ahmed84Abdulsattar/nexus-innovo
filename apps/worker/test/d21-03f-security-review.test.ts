import { FakeConnector, eventPage, fakeEvent, fakeSourceError } from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { linkOf, siteLinkStood } from '../src/events/event-resolver.js';
import { nextForwardWindow } from '../src/events/events-windows.js';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, steadySource, tick } from './events-rig.js';

/** D21-03e/03f security review: M1, L2, L3, L4, L5, L6 and the nit on the run record (runner and planner). */

function caughtUp(readThrough: number) {
  return {
    v: 1,
    readThrough: iso(readThrough),
    spanMs: DAY,
    spanCutAt: null,
    sweep: { lastFinishedAt: iso(readThrough), active: null },
    forbiddenSince: null,
    lastForbiddenTryAt: null,
    lastState: 'on',
    lastResolveAt: iso(readThrough),
  };
}

describe('M1: a busy forward window never stalls readThrough', () => {
  // 3,500 events in 16 minutes, all the time (one every 274 ms), in pages of 1,000.
  const BUSY_STEP = 274;

  it.each([3, 1])(
    'max_calls_per_tick %i: readThrough keeps moving and gains on the clock; the shrinking ticks are not ok',
    async (max) => {
      const c = new FakeConnector({ events: steadySource(BUSY_STEP, 1000, max + 1) });
      const rig = makeRunner(c, {}, { ...ON, maxCallsPerTick: max });
      rig.state.value = caughtUp(T0 - MIN);
      const marks: number[] = [];
      for (let i = 0; i < 40; i++) {
        await tick(rig);
        expect(rig.state.lastRun.apiCalls).toBeLessThanOrEqual(max);
        marks.push(Date.parse(rig.state.state.readThrough!));
        rig.clock.t += MIN;
      }
      // Ticks that had to cut the window say so (window_shrunk, partial), never `ok`.
      const shrinking = rig.state.runs.filter((r) =>
        r.details.warnings.some((w) => w.code === 'window_shrunk'),
      );
      expect(shrinking.length).toBeGreaterThan(0);
      for (const r of shrinking) expect(r.status).toBe('partial');
      // Once the window fits, every tick moves the mark, by more than the minute the clock moved.
      const last = marks.slice(-10);
      for (let i = 1; i < last.length; i++) expect(last[i]!).toBeGreaterThan(last[i - 1]!);
      // Caught up within the 40 minutes (lag under 2 minutes).
      expect(rig.clock.t - MIN - marks.at(-1)!).toBeLessThan(2 * MIN);
    },
  );

  it('the planner: the lookback is at most half the span, so a cut window is really shorter', () => {
    const s = { lookbackMinutes: 15, backfillDays: 7 };
    const rt = T0 - HOUR;
    expect(nextForwardWindow(T0, rt, DAY, s, true)).toMatchObject({
      from: rt - 15 * MIN,
      to: rt - 15 * MIN + DAY > T0 ? T0 : rt - 15 * MIN + DAY,
    });
    const w = nextForwardWindow(T0, rt, 4 * MIN, s, true)!;
    expect([w.from, w.to]).toEqual([rt - 2 * MIN, rt + 2 * MIN]);
    // Never shorter than the minimum span, never past now.
    const tiny = nextForwardWindow(T0, rt, 1, s, true)!;
    expect(tiny.to - tiny.from).toBe(MIN);
    expect(tiny.to).toBeGreaterThan(rt);
  });
});

describe('L2: a complete walk whose last page used the last call is complete', () => {
  it('a retry on the last page does not turn the walk into a tick-budget stop', async () => {
    // Two pages, the second needed its retry: 3 calls in a 3-call tick, and the walk is complete.
    const c = new FakeConnector({
      events: () => [
        eventPage([fakeEvent({ occurredAt: new Date(T0 - 2 * MIN) })]),
        eventPage([], { attempts: 2 }),
      ],
    });
    const rig = makeRunner(c);
    rig.state.value = caughtUp(T0 - MIN);
    await tick(rig);
    expect(rig.state.lastRun.apiCalls).toBe(3);
    expect(rig.state.lastRun.details.windows).toEqual([
      expect.objectContaining({ kind: 'poll', pages: 2, complete: true }),
    ]);
    expect(rig.state.state.readThrough).toBe(iso(T0));
  });

  it('without `last`, the same pages stop as tick-budget (the next page could be a request)', async () => {
    const c = new FakeConnector({
      events: () => [
        eventPage([fakeEvent({ occurredAt: new Date(T0 - 2 * MIN) })]),
        eventPage([], { attempts: 2, last: false }),
        eventPage([]),
      ],
    });
    const rig = makeRunner(c);
    rig.state.value = caughtUp(T0 - MIN);
    await tick(rig);
    expect(rig.state.lastRun.details.windows[0]).toMatchObject({ complete: false });
    expect(rig.state.state.readThrough).toBe(iso(T0 - MIN));
  });
});

describe('L3: an impossible sweep in the cursor', () => {
  it.each([
    ['upTo before from', { from: -10, upTo: -20, to: -5 }],
    ['to after readThrough', { from: -10, upTo: -5, to: 5 }],
    ['longer than 168 h', { from: -200 * 60, upTo: -10, to: -5 }],
    [
      'older than DATOMS keeps (365 d)',
      { from: -365 * 24 * 60, upTo: -365 * 24 * 60 + 60, to: -365 * 24 * 60 + 120 },
    ],
  ])('%s: only the sweep in progress is dropped, with cursor_invalid', async (_l, m) => {
    const rt = T0 - MIN;
    const at = (minutes: number) => iso(rt + minutes * MIN);
    const rig = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    rig.state.value = {
      ...caughtUp(rt),
      sweep: {
        lastFinishedAt: iso(rt),
        active: { from: at(m.from), upTo: at(m.upTo), to: at(m.to) },
      },
    };
    await tick(rig);
    expect(rig.state.lastRun.details.warnings).toContainEqual({ code: 'cursor_invalid' });
    // The read mark is kept: the poll read from it (not from now - backfill_days).
    expect(rig.state.lastRun.details.windows[0]).toMatchObject({
      kind: 'poll',
      from: iso(rt - 15 * MIN),
    });
    expect(rig.state.state.sweep.active).toBeNull();
  });
});

describe('L4: a site event links only if it occurred while the active link stood', () => {
  const link = { projectId: 'p1', linkedAtMs: T0, retiredAtMs: T0 + DAY };
  it('siteLinkStood', () => {
    expect(siteLinkStood(link, T0 - 1)).toBe(false);
    expect(siteLinkStood(link, T0)).toBe(true);
    expect(siteLinkStood(link, T0 + DAY - 1)).toBe(true);
    expect(siteLinkStood(link, T0 + DAY)).toBe(false);
    expect(siteLinkStood({ ...link, retiredAtMs: null }, T0 + 400 * DAY)).toBe(true);
  });
  it('linkOf', () => {
    const resolved = { assets: new Map(), sites: new Map([['S1', link]]) };
    const ev = (t: number) =>
      fakeEvent({ entityType: 'site', entityExternalId: 'S1', occurredAt: new Date(t) });
    expect(linkOf(ev(T0 + HOUR), resolved)).toEqual({ kind: 'site', projectId: 'p1' });
    expect(linkOf(ev(T0 - HOUR), resolved)).toEqual({ kind: 'none' });
    expect(linkOf(ev(T0 + 2 * DAY), resolved)).toEqual({ kind: 'none' });
  });
});

describe('L5, L6 and the run record', () => {
  it('L5/N5: a store error counts no DATOMS call; any error with attempts counts them; an HTTP error without counts one', async () => {
    const rig = makeRunner(new FakeConnector({ events: () => [eventPage([fakeEvent()])] }));
    rig.state.value = caughtUp(T0 - MIN);
    rig.store.failWith = Object.assign(new Error('events page write failed (SQLSTATE 23514)'), {
      name: 'EventsStoreError',
    });
    await tick(rig);
    expect(rig.state.lastRun).toMatchObject({ status: 'failed', apiCalls: 1 });

    // N5: a too-large or unreadable page carries the attempts it took (the client's withAttempts), whatever its name.
    const tooLarge = Object.assign(new Error('DATOMS events page too large'), { attempts: 2 });
    Object.defineProperty(tooLarge, 'name', { value: 'DatomsResponseTooLargeError' });
    const r1 = makeRunner(new FakeConnector({ events: () => tooLarge }));
    r1.state.value = caughtUp(T0 - MIN);
    await tick(r1);
    expect(r1.state.lastRun).toMatchObject({ status: 'failed', apiCalls: 2 });
    // Not a whole number from 0 to 10: not trusted (0 for a non-HTTP error).
    const odd = Object.assign(new Error('odd'), { attempts: 99 });
    const r3 = makeRunner(new FakeConnector({ events: () => odd }));
    r3.state.value = caughtUp(T0 - MIN);
    await tick(r3);
    expect(r3.state.lastRun.apiCalls).toBe(0);

    const bare = fakeSourceError('server');
    delete (bare as { attempts?: number }).attempts;
    const r2 = makeRunner(new FakeConnector({ events: () => bare }));
    r2.state.value = caughtUp(T0 - MIN);
    await tick(r2);
    expect(r2.state.lastRun.apiCalls).toBe(1);
  });

  it('L6: a failing resolve pass is marked done for the hour (no retry every tick); `since` = now - backfill', async () => {
    const rig = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    rig.state.value = { ...caughtUp(T0 - MIN), lastResolveAt: iso(T0 - 2 * HOUR) };
    rig.store.failResolveWith = Object.assign(new Error('x'), { name: 'EventsStoreError' });
    await tick(rig);
    expect(rig.state.lastRun.status).toBe('failed');
    expect(rig.store.resolveSince).toEqual([new Date(T0 - 7 * DAY)]);
    expect(rig.state.state.lastResolveAt).toBe(iso(T0));
    for (let i = 0; i < 5; i++) {
      rig.clock.t += MIN;
      await tick(rig);
    }
    expect(rig.store.resolvePasses).toBe(1);
  });

  it('nit: a database error reading the partitions still writes a failed run', async () => {
    const rig = makeRunner(new FakeConnector({ events: () => [eventPage([])] }));
    rig.state.value = caughtUp(T0 - MIN);
    rig.store.failPartitionsWith = Object.assign(new Error('connection lost'), {
      name: 'Error',
    });
    const out = await tick(rig);
    expect('error' in out).toBe(true);
    expect(rig.state.lastRun).toMatchObject({ status: 'failed', apiCalls: 0 });
    expect(rig.state.state.readThrough).toBe(iso(T0 - MIN));
  });
});
