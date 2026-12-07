import type {
  ReadEventsOptions,
  SourceConnector,
  SourceEvent,
  SourceEventPage,
  SourceEventWindow,
} from '@nexus/connectors-core';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  type FakeEventStep,
} from '@nexus/testing';
import { describe, expect, it } from 'vitest';
import { EventsRunner } from '../src/events/events-runner.js';
import { DAY, HOUR, MIN, MemoryEventsState, MemoryEventsStore, ON, T0 } from './events-rig.js';

/**
 * QA (D21-03e/f, ADR 0015 section 2): "no lost events" over a long simulated run.
 *
 * A simulated DATOMS holds a ground truth of events, each with `generated_at` and `recorded_at` (late events up to
 * 20 h). It answers like the reference (docs/07 section 2.5): `from` and `to` inclusive on `generated_at`, newest
 * first (`generated_at`, then `id`), offset paging, a `to` after its own now clamped to now (`readTo`), only events
 * already recorded, and each page computed a little later than the one before, so events recorded during a walk
 * shift the pages (duplicates, never gaps, as with real offset paging). It is served through `FakeConnector`.
 *
 * Over the run it injects: 504s and own timeouts, `totalCapped`, incomplete walks after some pages (`pages_short`,
 * `window_mismatch`, `page_mismatch`), pages that needed a retry (2 attempts), 429 (rate limited and a long
 * Retry-After), budget refusals, 502 after the retries, a 403 period then recovery, a 401 (the driver applies the
 * shared 15-minute pause like the job), worker restarts, leader loss mid-walk (abort after a page was written) and
 * database clock steps (+30 min, -3 min, -10 min). The run ends with a clean day so the hourly sweep sees every late
 * event.
 *
 * Checked:
 * - after EVERY tick, `readThrough` never passed an unread range: every event recorded within the lookback of its
 *   time and recorded at or before `readThrough` is stored;
 * - at the end, every event DATOMS holds in the covered period is stored exactly once; nothing else is stored;
 * - calls: at most `max_calls_per_tick` + 1 real attempts per tick (the documented retry allowance), at most
 *   2 x max + 1 over two ticks of one runner (the debt rule), under 30 / 300 / 4,000 in every 5 min / 1 h / 24 h,
 *   and never more than one events request in flight.
 */

const PAGE = 50; // events per page in the simulation (DATOMS: 1,000)
const CAP = 600; // the simulated `total` cap (DATOMS: 100,000)
const PAGE_LATENCY_MS = 2_000;
const LOOKBACK_MS = ON.lookbackMinutes * MIN;

interface Truth {
  id: string;
  gen: number;
  rec: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Newest first: `generated_at` desc, then `id` desc (docs/07 section 2.5). */
const newestFirst = (a: Truth, b: Truth) =>
  b.gen - a.gen || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function makeTruth(rnd: () => number, from: number, to: number): Truth[] {
  const out: Truth[] = [];
  let n = 0;
  const delay = (): number => {
    const r = rnd();
    if (r < 0.6) return 0;
    if (r < 0.8) return 1_000 * (1 + Math.floor(rnd() * 120));
    if (r < 0.92) return 1_000 * (120 + Math.floor(rnd() * 720)); // 2 to 14 min
    if (r < 0.95) return LOOKBACK_MS; // exactly the lookback edge
    return MIN * (20 + Math.floor(rnd() * 1180)); // 20 min to 20 h: the sweep's job
  };
  for (let t = from; t < to; t += MIN) {
    // An event exactly on a whole minute every 5 minutes: the `to` of a poll window and the `from` of the next.
    if (Math.round(t / MIN) % 5 === 0) {
      const d = delay();
      out.push({ id: `b${n++}`, gen: t, rec: t + d });
    }
    if (rnd() < 0.5) {
      const g = t + 1_000 * Math.floor(rnd() * 60);
      out.push({ id: `r${n++}`, gen: g, rec: g + delay() });
    }
  }
  // A few instants with several events at the same time, so a page boundary falls inside one instant.
  for (let k = 0; k < 40; k++) {
    const g = from + Math.floor(rnd() * ((to - from) / MIN)) * MIN;
    for (let j = 0; j < 7; j++) out.push({ id: `s${n++}`, gen: g, rec: g });
  }
  return out;
}

/** Index of the first truth row (sorted by gen ascending) with gen >= t. */
function lowerBound(sorted: Truth[], t: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.gen < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function toEvent(t: Truth): SourceEvent {
  return fakeEvent({
    externalId: t.id,
    occurredAt: new Date(t.gen),
    recordedAt: new Date(t.rec),
    entityExternalId: '43512',
  });
}

type Fault =
  | 'none'
  | 'slow'
  | 'timeout'
  | 'rate'
  | 'retry_after'
  | 'budget'
  | 'server'
  | 'midwalk'
  | 'retry_page';

interface SimOptions {
  seed: number;
  chaosHours: number;
  cleanHours: number;
}

async function simulate(opts: SimOptions) {
  const rnd = mulberry32(opts.seed);
  const START = T0;
  const END = START + (opts.chaosHours + opts.cleanHours) * HOUR;
  const CHAOS_END = START + opts.chaosHours * HOUR;
  const truth = makeTruth(rnd, START - 7 * DAY, END).sort((a, b) => a.gen - b.gen);

  /** True (DATOMS) time and the database clock skew. */
  const clock = { t: START, skew: 0 };
  const forbidden = { from: START + 10 * HOUR, to: START + 12 * HOUR + 30 * MIN };
  const unauthorizedAt = START + 15 * HOUR;
  let unauthorizedSent = false;
  let calls = 0;
  const faultsSeen = new Map<Fault | 'capped' | 'clamped' | '403' | '401', number>();
  const seen = (k: Fault | 'capped' | 'clamped' | '403' | '401') =>
    faultsSeen.set(k, (faultsSeen.get(k) ?? 0) + 1);

  const pickFault = (): Fault => {
    if (clock.t >= CHAOS_END) return 'none';
    const r = rnd();
    if (r < 0.02) return 'slow';
    if (r < 0.03) return 'timeout';
    if (r < 0.045) return 'rate';
    if (r < 0.055) return 'retry_after';
    if (r < 0.075) return 'budget';
    if (r < 0.09) return 'server';
    if (r < 0.13) return 'midwalk';
    if (r < 0.18) return 'retry_page';
    return 'none';
  };

  const script = (window: SourceEventWindow): readonly FakeEventStep[] | Error => {
    calls++;
    const now = clock.t;
    if (now >= forbidden.from && now < forbidden.to) {
      seen('403');
      return fakeSourceError('forbidden');
    }
    if (!unauthorizedSent && now >= unauthorizedAt) {
      unauthorizedSent = true;
      seen('401');
      return fakeSourceError('unauthorized');
    }
    const fault = pickFault();
    switch (fault) {
      case 'slow':
        seen(fault);
        return fakeSourceError('window_too_slow');
      case 'timeout':
        seen(fault);
        return fakeSourceError('timed_out');
      case 'rate':
        seen(fault);
        return fakeSourceError('rate_limited');
      case 'retry_after':
        seen(fault);
        return fakeSourceError('retry_after_skip');
      case 'budget':
        seen(fault);
        return fakeSourceError('budget_skipped');
      case 'server':
        seen(fault);
        return fakeSourceError('server');
      default:
        break;
    }
    const from = window.from.getTime();
    const to = window.to.getTime();
    // DATOMS reads a `to` after its own now as now (docs/07 section 2.5): the walk's readTo.
    const readTo = Math.min(to, now);
    if (readTo < to) seen('clamped');
    const visibleAt = (at: number): Truth[] => {
      const lo = lowerBound(truth, from);
      const out: Truth[] = [];
      for (let i = lo; i < truth.length && truth[i]!.gen <= readTo; i++) {
        if (truth[i]!.rec <= at) out.push(truth[i]!);
      }
      return out.sort(newestFirst);
    };
    const first = visibleAt(now);
    if (first.length > CAP) {
      seen('capped');
      return [
        eventPage(first.slice(0, PAGE).map(toEvent), {
          totalCapped: true,
          readTo: new Date(readTo),
        }),
      ];
    }
    // Offset paging, each page a little later: the walk ends at the largest page count any page reported.
    const steps: FakeEventStep[] = [];
    let pagesReported = Math.max(1, Math.ceil(first.length / PAGE));
    for (let k = 0; k < pagesReported; k++) {
      const rows = k === 0 ? first : visibleAt(now + k * PAGE_LATENCY_MS);
      pagesReported = Math.max(pagesReported, Math.ceil(rows.length / PAGE));
      steps.push(
        eventPage(rows.slice(k * PAGE, (k + 1) * PAGE).map(toEvent), {
          readTo: new Date(readTo),
          attempts: fault === 'retry_page' && k === 0 ? 2 : 1,
        }),
      );
    }
    if (fault === 'retry_page') seen(fault);
    if (fault === 'midwalk' && steps.length >= 1) {
      seen(fault);
      const keep = Math.floor(rnd() * steps.length);
      const reasons = ['pages_short', 'window_mismatch', 'page_mismatch'];
      const reason = reasons[Math.floor(rnd() * reasons.length)]!;
      return [
        ...steps.slice(0, keep),
        fakeSourceError('walk_incomplete', 'events.list', { reason }),
      ];
    }
    return steps;
  };

  const fake = new FakeConnector({ events: script });
  let inFlight = 0;
  let maxInFlight = 0;
  const connector: Pick<SourceConnector, 'sourceSystem' | 'readEvents'> = {
    sourceSystem: 'datoms',
    readEvents: (window: SourceEventWindow, options?: ReadEventsOptions) => ({
      async *[Symbol.asyncIterator](): AsyncGenerator<SourceEventPage> {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          yield* fake.readEvents!(window, options);
        } finally {
          inFlight--;
        }
      },
    }),
  };

  const store = new MemoryEventsStore();
  const state = new MemoryEventsState();
  let abortAfterWrite = false;
  let controller = new AbortController();
  const write = store.writePage.bind(store);
  store.writePage = async (events) => {
    const r = await write(events);
    if (abortAfterWrite) {
      abortAfterWrite = false;
      controller.abort();
    }
    return r;
  };
  const logs: string[] = [];
  const newRunner = () =>
    new EventsRunner({
      connector,
      store,
      state,
      settings: () => Promise.resolve(ON),
      privacy: () => Promise.resolve({ reviewed: new Set(['18']), withheld: new Set(['67']) }),
      now: () => Promise.resolve(clock.t + clock.skew),
      mode: 'fixtures',
      callsAllowed: true,
      slowdown: () => Promise.resolve(1),
      requestEarlyCatalogue: () => undefined,
      onWarning: () => undefined,
      log: { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });

  let runner = newRunner();
  let runnerId = 0;
  const perTick: { t: number; calls: number; runner: number }[] = [];
  const restarts: number[] = [];
  let aborts = 0;
  let resets = 0;
  let ticks = 0;
  const violations: string[] = [];

  while (clock.t < END) {
    ticks++;
    // Everything here resolves on microtasks only: give the event loop a turn now and then, or vitest's worker RPC
    // times out ("Timeout calling onTaskUpdate") on a loaded machine.
    if (ticks % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    // Clock steps of the database clock (ADR 0015: `now` is the database clock).
    const h = (clock.t - START) / HOUR;
    clock.skew =
      h >= 5 && h < 5.5
        ? 30 * MIN
        : h >= 7 && h < 8
          ? -3 * MIN
          : h >= 20 && h < 20.5
            ? -10 * MIN
            : 0;
    // A restart now and then (a new runner over the same database), and a leader loss mid-walk.
    if (clock.t < CHAOS_END && rnd() < 0.004) {
      runner = newRunner();
      runnerId++;
      restarts.push(clock.t);
    }
    if (clock.t < CHAOS_END && rnd() < 0.01) abortAfterWrite = true;

    const before = fake.eventCalls;
    const runsBefore = state.runs.length;
    let error: unknown;
    try {
      await runner.run(controller.signal);
    } catch (e) {
      error = e;
    }
    perTick.push({ t: clock.t, calls: fake.eventCalls - before, runner: runnerId });
    if (
      state.runs.length > runsBefore &&
      state.lastRun.details.warnings.some((w) => w.code === 'cursor_invalid')
    ) {
      resets++;
    }

    let waitMs: number;
    if (controller.signal.aborted) {
      // Leader loss: the term ends; the next leader is a new runner over the same database.
      aborts++;
      abortAfterWrite = false;
      controller = new AbortController();
      runner = newRunner();
      runnerId++;
      waitMs = MIN;
    } else if ((error as { status?: number } | undefined)?.status === 401) {
      // What the job does: the shared 15-minute pause of every DATOMS job.
      waitMs = 15 * MIN;
    } else {
      waitMs = await runner.nextIntervalMs();
    }

    // Invariant after every tick: readThrough never passed an unread range.
    const rt = state.value && typeof state.value === 'object' ? state.state.readThrough : null;
    if (rt !== null) {
      const R = Date.parse(rt);
      const floor = clock.t + clock.skew - 6 * DAY;
      for (let i = lowerBound(truth, floor); i < truth.length && truth[i]!.gen <= R; i++) {
        const e = truth[i]!;
        if (
          e.rec - e.gen <= LOOKBACK_MS &&
          e.rec <= R &&
          !store.rows.has(`${e.id}\u0000${e.gen}`)
        ) {
          violations.push(
            `tick ${ticks} at ${new Date(clock.t).toISOString()}: ${e.id} (gen ${new Date(e.gen).toISOString()}, rec ${new Date(e.rec).toISOString()}) behind readThrough ${rt} but not stored`,
          );
          if (violations.length > 20) break;
        }
      }
    }
    clock.t += Math.max(1_000, waitMs);
  }

  return {
    truth,
    store,
    state,
    perTick,
    restarts,
    aborts,
    resets,
    ticks,
    violations,
    maxInFlight,
    faultsSeen,
    calls,
    START,
    END,
    logs,
  };
}

/** The most calls in any window of `spanMs` ending at a tick. */
function maxInWindow(perTick: { t: number; calls: number }[], spanMs: number): number {
  let best = 0;
  let sum = 0;
  let lo = 0;
  for (let hi = 0; hi < perTick.length; hi++) {
    sum += perTick[hi]!.calls;
    while (perTick[lo]!.t <= perTick[hi]!.t - spanMs) sum -= perTick[lo++]!.calls;
    best = Math.max(best, sum);
  }
  return best;
}

async function runAndCheck(seed: number): Promise<void> {
  const sim = await simulate({ seed, chaosHours: 36, cleanHours: 28 });

  // The run really exercised the failure paths.
  for (const k of [
    'slow',
    'timeout',
    'rate',
    'retry_after',
    'budget',
    'server',
    'midwalk',
    'retry_page',
    'capped',
    'clamped',
    '403',
    '401',
  ] as const) {
    expect(sim.faultsSeen.get(k) ?? 0, k).toBeGreaterThan(0);
  }
  expect(sim.aborts).toBeGreaterThan(0);
  expect(sim.restarts.length).toBeGreaterThan(0);
  expect(sim.resets).toBeGreaterThan(0); // the +30 min / -10 min clock steps replace the cursor (cursor_invalid)

  const m5 = maxInWindow(sim.perTick, 5 * MIN);
  const m60 = maxInWindow(sim.perTick, HOUR);
  const m24 = maxInWindow(sim.perTick, DAY);
  if (process.env.QA_SIM_DEBUG) {
    const last = sim.state.runs
      .slice(-400)
      .map(
        (r) =>
          `${r.startedAt.toISOString()} ${r.status} c${r.apiCalls} ${r.details.windows
            .map(
              (w) =>
                `${w.kind}:${w.from.slice(5, 16)}-${w.to.slice(5, 16)}:${w.pages}${w.complete ? '' : 'x'}`,
            )
            .join(' ')} ${r.details.warnings.map((w) => w.code).join(',')}`,
      );
    console.log(
      JSON.stringify({ seed, m5, m60, m24, ticks: sim.ticks, state: sim.state.state }),
      '\n' + last.join('\n'),
    );
  }

  // 1. readThrough never passed an unread range (checked after every tick).
  expect(sim.violations).toEqual([]);

  // 2. Every event DATOMS holds in the covered period is stored exactly once, and nothing else. The backfill floor
  // (now - backfill_days) moves on while the first catch-up retries, so events right at the first floor may fall
  // behind it (the documented backfill limit): the check starts 6 h after it. An event recorded within the lookback
  // is due 30 min before the end; a later one needs a sweep that started after it was recorded (3 h before the end).
  const expected = sim.truth.filter(
    (e) =>
      e.gen >= sim.START - 7 * DAY + 6 * HOUR &&
      e.rec <= sim.END - (e.rec - e.gen <= LOOKBACK_MS ? 30 * MIN : 3 * HOUR),
  );
  const missing = expected.filter((e) => !sim.store.rows.has(`${e.id}\u0000${e.gen}`));
  expect(
    missing.map(
      (e) => `${e.id} gen ${new Date(e.gen).toISOString()} delay ${(e.rec - e.gen) / MIN} min`,
    ),
  ).toEqual([]);
  const truthKeys = new Set(sim.truth.map((e) => `${e.id}\u0000${e.gen}`));
  expect([...sim.store.rows.keys()].filter((k) => !truthKeys.has(k))).toEqual([]);
  // One row per (id, time): the store map is keyed that way; the ids are unique in the truth.
  expect(new Set([...sim.store.rows.values()].map((e) => e.externalId)).size).toBe(
    sim.store.rows.size,
  );

  // 3. Calls: per tick at most max + 1 (one page retry), and the debt rule over two ticks of one runner.
  const max = ON.maxCallsPerTick;
  expect(Math.max(...sim.perTick.map((p) => p.calls))).toBeLessThanOrEqual(max + 1);
  for (let i = 1; i < sim.perTick.length; i++) {
    const a = sim.perTick[i - 1]!;
    const b = sim.perTick[i]!;
    if (a.runner === b.runner) expect(a.calls + b.calls).toBeLessThanOrEqual(2 * max + 1);
  }
  // DATOMS events caps (ADR 0015 section 2): 30 / 5 min, 300 / h, 4,000 / 24 h, kept under 90%.
  expect(m5).toBeLessThanOrEqual(27);
  expect(m60).toBeLessThanOrEqual(270);
  expect(m24).toBeLessThanOrEqual(3_600);
  // One events request at a time (Nexus uses 1 of the 2 DATOMS allows).
  expect(sim.maxInFlight).toBe(1);
  // Every recorded run's api_calls equals real attempts (no "one per page").
  expect(sim.state.runs.every((r) => r.apiCalls === r.details.calls)).toBe(true);
}

/** `QA_SIM_SEEDS=4,6,7` runs other seeds; `QA_SIM_DEBUG=1` prints the call maxima and the last 400 runs. */
const SEEDS = process.env.QA_SIM_SEEDS ? process.env.QA_SIM_SEEDS.split(',').map(Number) : [1, 5];

describe('QA D21-03f: no lost events over a long run with every failure DATOMS and the worker can have', () => {
  it.each(SEEDS)(
    'seed %i: every event DATOMS holds is stored exactly once; readThrough never passes an unread range; calls stay in budget',
    (seed) => runAndCheck(seed),
    180_000,
  );

  // QA finding F4 (qa-d21-03f-events-runner-findings.test.ts): with this seed a paced sweep's oldest event read is
  // at its own `from`, the sweep never finishes, and late events are lost. Remove `fails` once F4 is fixed.
  it.fails(
    'seed 3 (QA finding F4, fails until fixed): late events are lost after a sweep stops at its own `from`',
    () => runAndCheck(3),
    180_000,
  );
});
