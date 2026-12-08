/**
 * QA of the N2 storm test change in 52a31d7 (`sweep_hours` 2 -> 3 at one call a tick): how late may DATOMS record an
 * event and the job still find it? The sweep re-reads `[readThrough - sweep_hours, readThrough]` newest first, and the
 * next sweep starts an interval after the last one FINISHED. An instant swept before its late event was recorded is
 * read again only if the next sweep still reaches it, so the real bound is about `sweep_hours - sweep_interval - the
 * sweep's own duration` (the duration grows when a storm cuts the span, and at one call a tick), not `sweep_hours`.
 */
import { FakeConnector, eventPage, fakeEvent, type FakeEventsScript } from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { DAY, HOUR, MIN, ON, T0, iso, makeRunner, tick, type RunnerRig } from './events-rig.js';

function caughtUp(readThrough: number) {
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
  };
}

/**
 * A copy of the source of the N2 test (d21-03f-security-recheck.test.ts): a steady flow whose density changes over
 * time, newest first in pages, plus LATE events (`late-{t}`, one every `late.every` in `[late.from, late.to]`, listed
 * from `t + late.delay` on).
 */
function timedSource(opts: {
  now: () => number;
  stepAt: (t: number) => number;
  pageSize: number;
  maxPages: number;
  late: { every: number; from: number; to: number; delay: number };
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
    for (
      let t = Math.ceil(Math.max(from, l.from) / l.every) * l.every;
      t <= Math.min(to, l.to);
      t += l.every
    ) {
      if (opts.now() >= t + l.delay) times.push({ t: t + 7, id: `late-${t}` });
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

/** Runs the N2 storm (T0 + 30 min to T0 + 5 h) and returns the late events never stored. */
async function lateMissing(opts: {
  max: number;
  sweepHours: number;
  delay: number;
  hours: number;
}): Promise<string[]> {
  const ref: { rig?: RunnerRig } = {};
  const stormFrom = T0 + 30 * MIN;
  const stormTo = T0 + 5 * HOUR;
  const late = { every: 5 * MIN, from: stormFrom, to: stormTo, delay: opts.delay };
  const source = timedSource({
    now: () => ref.rig!.clock.t,
    // 15 events a minute in the storm (the N2 test's storm), one every 10 minutes otherwise.
    stepAt: (t) => (t >= stormFrom && t <= stormTo ? 4_000 : 10 * MIN),
    pageSize: 100,
    maxPages: 50,
    late,
  });
  const r = makeRunner(
    new FakeConnector({ events: source }),
    {},
    { ...ON, maxCallsPerTick: opts.max, sweepHours: opts.sweepHours },
  );
  ref.rig = r;
  r.state.value = caughtUp(T0 - MIN);
  let ticks = 0;
  while (r.clock.t < T0 + opts.hours * HOUR) {
    await tick(r);
    r.clock.t += await r.runner.nextIntervalMs();
    // Let the test worker's RPC run (a microtask-only loop starves it).
    if (++ticks % 50 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const stored = new Set([...r.store.rows.values()].map((e) => e.externalId));
  const missing: string[] = [];
  for (let t = Math.ceil(late.from / late.every) * late.every; t <= late.to; t += late.every) {
    if (!stored.has(`late-${t}`)) missing.push(iso(t));
  }
  return missing;
}

describe('QA re-check 3: how late an event may be recorded and still be found (the N2 storm test change)', () => {
  it('one call a tick, sweep_hours 2: some events recorded only 25 min late in the storm are missed (why the N2 test moved to 3 h)', async () => {
    const missing = await lateMissing({ max: 1, sweepHours: 2, delay: 25 * MIN, hours: 10 });
    // 25 minutes is far below sweep_hours (2 h), yet some are missed: each was in a stretch swept before it was
    // recorded, and the next sweep (an hour after the last one FINISHED, from readThrough - 2 h) started after it.
    expect(missing.length).toBeGreaterThan(0);
  }, 120_000);

  it.each([
    [3, 2],
    [1, 3],
  ])(
    'max_calls_per_tick %i, sweep_hours %i: events recorded 25 min late in the storm are all found',
    async (max, sweepHours) => {
      expect(await lateMissing({ max, sweepHours, delay: 25 * MIN, hours: 10 })).toEqual([]);
    },
    120_000,
  );

  it.each([
    [3, 6],
    [3, 20],
    [1, 20],
  ])(
    'the production sweep (24 h, hourly), max_calls_per_tick %i: events recorded %i h late in the storm are all found',
    async (max, delayHours) => {
      expect(
        await lateMissing({ max, sweepHours: 24, delay: delayHours * HOUR, hours: 30 }),
      ).toEqual([]);
    },
    300_000,
  );
});
