import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RETRY_AFTER_MS,
  MAX_RETRY_AFTER_MS,
  MIN_PAUSE_MS,
  RequestBudget,
  RequestBudgetExceededError,
  parseRetryAfter,
} from '../src/request-budget.js';

const T0 = Date.parse('2026-01-10T08:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A budget on a hand-moved clock. */
function rig<C extends string>(
  classes: Record<C, { perMinute?: number; perDay?: number }>,
  share?: number,
) {
  let now = T0;
  const budget = new RequestBudget<C>({
    classes,
    ...(share !== undefined ? { share } : {}),
    now: () => now,
  });
  return {
    budget,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    take: (cls: C, n: number): number => {
      let allowed = 0;
      for (let i = 0; i < n; i++) if (budget.tryAcquire(cls).allowed) allowed += 1;
      return allowed;
    },
  };
}

describe('RequestBudget: per-minute rate', () => {
  it('allows the rate and refuses the next request with the time room appears', () => {
    const r = rig({ api: { perMinute: 3 } });
    expect(r.take('api', 3)).toBe(3);
    const refused = r.budget.tryAcquire('api');
    expect(refused).toEqual({
      allowed: false,
      reason: 'per_minute',
      retryAtMs: T0 + MINUTE,
      waitMs: MINUTE,
    });
  });

  it('is a sliding window: room returns as each request turns 60 s old', () => {
    const r = rig({ api: { perMinute: 2 } });
    expect(r.budget.tryAcquire('api').allowed).toBe(true); // at 0 s
    r.advance(20_000);
    expect(r.budget.tryAcquire('api').allowed).toBe(true); // at 20 s
    r.advance(39_999);
    expect(r.budget.check('api')).toMatchObject({ allowed: false, waitMs: 1 });
    r.advance(1);
    expect(r.budget.tryAcquire('api').allowed).toBe(true); // the first one left the window
    expect(r.budget.check('api')).toMatchObject({ allowed: false, retryAtMs: T0 + 80_000 });
  });

  it('check counts nothing', () => {
    const r = rig({ api: { perMinute: 1 } });
    for (let i = 0; i < 5; i++) expect(r.budget.check('api').allowed).toBe(true);
    expect(r.budget.usage('api').lastMinute).toBe(0);
    expect(r.take('api', 2)).toBe(1);
  });

  it('a refused request is not counted', () => {
    const r = rig({ api: { perMinute: 2 } });
    expect(r.take('api', 10)).toBe(2);
    expect(r.budget.usage('api')).toMatchObject({ lastMinute: 2, lastDay: 2 });
  });
});

describe('RequestBudget: daily limit', () => {
  it('refuses once the day is used, although the minute has room', () => {
    const r = rig({ api: { perMinute: 10, perDay: 25 } });
    let taken = 0;
    for (let minute = 0; minute < 5; minute++) {
      taken += r.take('api', 10);
      r.advance(MINUTE);
    }
    expect(taken).toBe(25);
    const refused = r.budget.check('api');
    expect(refused).toMatchObject({ allowed: false, reason: 'per_day' });
    expect(r.budget.usage('api')).toMatchObject({ lastMinute: 0, lastDay: 25, perDay: 25 });
  });

  it('stays refused for 24 hours and then gives the room back, oldest minute first', () => {
    const r = rig({ api: { perDay: 4 } });
    expect(r.take('api', 2)).toBe(2); // minute 0
    r.advance(HOUR);
    expect(r.take('api', 5)).toBe(2); // minute 60: the day is used
    const refused = r.budget.check('api');
    // Room appears when minute 0 has fully left the 24 h window (counted on the safe side: its end).
    expect(refused).toMatchObject({
      allowed: false,
      reason: 'per_day',
      retryAtMs: T0 + DAY + MINUTE,
    });
    r.advance(DAY - HOUR); // exactly 24 h after the first requests
    expect(r.budget.check('api').allowed).toBe(false);
    r.advance(MINUTE);
    expect(r.take('api', 5)).toBe(2);
    expect(r.budget.check('api')).toMatchObject({
      reason: 'per_day',
      retryAtMs: T0 + HOUR + DAY + MINUTE,
    });
  });

  it('never allows more than the limit in any 24 hours, whatever the rhythm', () => {
    const r = rig({ api: { perMinute: 7, perDay: 100 } });
    const times: number[] = [];
    for (let step = 0; step < 3 * 24 * 60; step++) {
      // An uneven rhythm: bursts of up to 9 a minute, with gaps.
      const want = step % 13 === 0 ? 0 : (step % 9) + 1;
      for (let i = 0; i < want; i++) if (r.budget.tryAcquire('api').allowed) times.push(r.now());
      r.advance(MINUTE);
    }
    expect(times.length).toBeGreaterThan(250);
    let worstDay = 0;
    let worstMinute = 0;
    let dayStart = 0;
    let minuteStart = 0;
    times.forEach((t, i) => {
      while (times[dayStart]! <= t - DAY) dayStart++;
      while (times[minuteStart]! <= t - MINUTE) minuteStart++;
      worstDay = Math.max(worstDay, i - dayStart + 1);
      worstMinute = Math.max(worstMinute, i - minuteStart + 1);
    });
    expect(worstDay).toBeLessThanOrEqual(100);
    expect(worstMinute).toBeLessThanOrEqual(7);
  });
});

describe('RequestBudget: endpoint classes', () => {
  const classes = {
    projects: { perMinute: 50 },
    folders: { perMinute: 300 },
    versions: { perMinute: 800, perDay: 1000 },
  };

  it('each class has its own limits and its own count', () => {
    const r = rig(classes);
    expect(r.take('projects', 60)).toBe(50);
    // A used-up class does not touch the others.
    expect(r.take('folders', 310)).toBe(300);
    expect(r.take('versions', 10)).toBe(10);
    expect(r.budget.usage('projects')).toMatchObject({ lastMinute: 50, perMinute: 50 });
    expect(r.budget.usage('folders')).toMatchObject({ lastMinute: 300, perMinute: 300 });
    expect(r.budget.usage('versions')).toMatchObject({
      lastMinute: 10,
      perMinute: 800,
      perDay: 1000,
    });
    expect(r.budget.classNames).toEqual(['projects', 'folders', 'versions']);
  });

  it('the share is applied to every limit of every class', () => {
    const r = rig(classes, 0.5);
    expect(r.take('projects', 60)).toBe(25);
    expect(r.take('folders', 310)).toBe(150);
    expect(r.take('versions', 900)).toBe(400);
    r.advance(MINUTE);
    expect(r.take('versions', 900)).toBe(100); // the daily 1000 x 0.5 = 500
    expect(r.budget.check('versions')).toMatchObject({ allowed: false, reason: 'per_day' });
  });

  it('a small share rounds down, and never below one request', () => {
    const r = rig({ a: { perMinute: 50 }, b: { perMinute: 3 } }, 0.1);
    expect(r.take('a', 10)).toBe(5);
    expect(r.take('b', 10)).toBe(1);
  });

  it('a changed share applies to the next request and keeps what was used', () => {
    const r = rig({ api: { perMinute: 10 } });
    expect(r.take('api', 4)).toBe(4);
    r.budget.setShare(0.5);
    expect(r.take('api', 10)).toBe(1);
    r.budget.setShare(0.2);
    expect(r.budget.check('api').allowed).toBe(false);
    expect(r.budget.share).toBe(0.2);
  });

  it('a class without limits is never refused by a count', () => {
    const r = rig({ free: {} });
    expect(r.take('free', 5000)).toBe(5000);
    expect(r.budget.usage('free')).toEqual({ lastMinute: 5000, lastDay: 5000 });
  });

  it('refuses an unknown class, a bad limit and a bad share', () => {
    const r = rig({ api: { perMinute: 1 } });
    expect(() => r.budget.tryAcquire('other' as 'api')).toThrow(RangeError);
    expect(() => new RequestBudget({ classes: {} })).toThrow(RangeError);
    expect(() => new RequestBudget({ classes: { a: { perMinute: 0 } } })).toThrow(RangeError);
    expect(() => new RequestBudget({ classes: { a: { perDay: 1.5 } } })).toThrow(RangeError);
    for (const share of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new RequestBudget({ classes: { a: {} }, share })).toThrow(RangeError);
    }
  });
});

describe('RequestBudget: 429 with Retry-After', () => {
  it('pauses every class by default: a 429 may be for the whole key (Q383)', () => {
    const r = rig({ projects: {}, folders: {}, versions: {} });
    expect(r.budget.noteRateLimited('folders', '30')).toBe(T0 + 30_000);
    for (const cls of ['projects', 'folders', 'versions'] as const) {
      expect(r.budget.check(cls), cls).toMatchObject({
        allowed: false,
        reason: 'retry_after',
        retryAtMs: T0 + 30_000,
      });
    }
    r.advance(30_000);
    for (const cls of r.budget.classNames) expect(r.budget.tryAcquire(cls).allowed).toBe(true);
  });

  it('with scope class it pauses only that class, for the seconds the header says, although the counts have room', () => {
    const r = rig({ folders: { perMinute: 300 }, versions: { perMinute: 800 } });
    expect(r.budget.noteRateLimited('folders', '30', { scope: 'class' })).toBe(T0 + 30_000);
    expect(r.budget.tryAcquire('folders')).toEqual({
      allowed: false,
      reason: 'retry_after',
      retryAtMs: T0 + 30_000,
      waitMs: 30_000,
    });
    expect(r.budget.usage('folders')).toMatchObject({ lastMinute: 0, pausedUntilMs: T0 + 30_000 });
    // Another class goes on.
    expect(r.budget.tryAcquire('versions').allowed).toBe(true);
    r.advance(29_999);
    expect(r.budget.check('folders').allowed).toBe(false);
    r.advance(1);
    expect(r.budget.tryAcquire('folders').allowed).toBe(true);
    expect(r.budget.usage('folders').pausedUntilMs).toBeUndefined();
  });

  it('reads an HTTP date', () => {
    const r = rig({ api: {} });
    const until = r.budget.noteRateLimited('api', new Date(T0 + 90_000).toUTCString());
    expect(until).toBe(T0 + 90_000);
    expect(r.budget.check('api')).toMatchObject({ reason: 'retry_after', waitMs: 90_000 });
  });

  it('uses the default pause when the header is missing or unusable', () => {
    for (const header of [undefined, null, '', 'soon', '-5', '1.5', 'x'.repeat(200)]) {
      const r = rig({ api: {} });
      expect(r.budget.noteRateLimited('api', header), String(header)).toBe(
        T0 + DEFAULT_RETRY_AFTER_MS,
      );
    }
  });

  it('caps an absurd value at 24 hours', () => {
    const r = rig({ api: {} });
    expect(r.budget.noteRateLimited('api', '999999999')).toBe(T0 + MAX_RETRY_AFTER_MS);
    expect(r.budget.noteRateLimited('api', 'Fri, 01 Jan 2100 00:00:00 GMT')).toBe(
      T0 + MAX_RETRY_AFTER_MS,
    );
  });

  it('a later, shorter Retry-After never shortens a running pause', () => {
    const r = rig({ api: {} });
    r.budget.noteRateLimited('api', '120');
    expect(r.budget.noteRateLimited('api', '5')).toBe(T0 + 120_000);
    expect(r.budget.noteRateLimited('api', '300')).toBe(T0 + 300_000);
  });

  it('a Retry-After of 0 or a past date still pauses for the minimum of one second (S4)', () => {
    for (const header of [
      '0',
      0,
      new Date(T0 - 60_000).toUTCString(),
      new Date(T0).toUTCString(),
    ]) {
      const r = rig({ a: {}, b: {} });
      expect(r.budget.noteRateLimited('a', header), String(header)).toBe(T0 + MIN_PAUSE_MS);
      expect(r.budget.check('a')).toMatchObject({
        allowed: false,
        reason: 'retry_after',
        waitMs: 1_000,
      });
      expect(r.budget.check('b').allowed).toBe(false);
      r.advance(999);
      expect(r.budget.check('a').allowed).toBe(false);
      r.advance(1);
      expect(r.budget.check('a').allowed).toBe(true);
    }
    expect(MIN_PAUSE_MS).toBe(1_000);
  });

  it('a pause of one class and a pause of all keep the longer end for each class', () => {
    const r = rig({ a: {}, b: {} });
    r.budget.noteRateLimited('a', 120, { scope: 'class' });
    expect(r.budget.noteRateLimited('b', 10)).toBe(T0 + 10_000);
    expect(r.budget.check('a')).toMatchObject({ retryAtMs: T0 + 120_000 });
    expect(r.budget.check('b')).toMatchObject({ reason: 'retry_after', retryAtMs: T0 + 10_000 });
  });

  it('parseRetryAfter: seconds, dates, and nothing else', () => {
    expect(parseRetryAfter('0', T0)).toBe(0);
    expect(parseRetryAfter(' 7 ', T0)).toBe(7000);
    expect(parseRetryAfter(2.5, T0)).toBe(2500);
    expect(parseRetryAfter(new Date(T0 - 5000).toUTCString(), T0)).toBe(0);
    expect(parseRetryAfter(new Date(T0 + 5000).toUTCString(), T0)).toBe(5000);
    for (const bad of [undefined, null, '', 'abc', '-1', '1e3', '12 34', Number.NaN, -1]) {
      expect(parseRetryAfter(bad, T0), String(bad)).toBeUndefined();
    }
  });
});

describe('RequestBudget: acquire (waiting)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('throws at once by default, with the class, the reason and the retry time', async () => {
    const budget = new RequestBudget({ classes: { api: { perMinute: 1 } } });
    await budget.acquire('api');
    const error = await budget.acquire('api').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RequestBudgetExceededError);
    expect(error).toMatchObject({
      name: 'RequestBudgetExceededError',
      endpointClass: 'api',
      reason: 'per_minute',
      retryAtMs: T0 + MINUTE,
    });
  });

  it('waits for room when the wait fits maxWaitMs, then counts the request', async () => {
    const budget = new RequestBudget({ classes: { api: { perMinute: 1 } } });
    await budget.acquire('api');
    let done = false;
    const waiting = budget.acquire('api', { maxWaitMs: MINUTE }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toBe(true);
    expect(budget.usage('api').lastMinute).toBe(1);
  });

  it('waits out a Retry-After pause, and does not wait for one that is too long', async () => {
    const budget = new RequestBudget({ classes: { api: {} } });
    budget.noteRateLimited('api', '20');
    const waiting = budget.acquire('api', { maxWaitMs: 30_000 });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(waiting).resolves.toBeUndefined();

    budget.noteRateLimited('api', '3600');
    await expect(budget.acquire('api', { maxWaitMs: 30_000 })).rejects.toMatchObject({
      name: 'RequestBudgetExceededError',
      reason: 'retry_after',
    });
  });

  it('never waits for a used-up day', async () => {
    const budget = new RequestBudget({ classes: { api: { perDay: 1 } } });
    await budget.acquire('api');
    await expect(budget.acquire('api', { maxWaitMs: HOUR })).rejects.toMatchObject({
      reason: 'per_day',
    });
  });

  it('stops waiting when the signal aborts: a budget refusal with the abort as its cause, and nothing is counted', async () => {
    const budget = new RequestBudget({ classes: { api: { perMinute: 1 } } });
    await budget.acquire('api');
    const controller = new AbortController();
    const waiting = budget.acquire('api', { maxWaitMs: MINUTE, signal: controller.signal });
    const settled = waiting.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort(new Error('run time limit'));
    // The request was stopped by the budget, not by the source: the caller can tell the two apart.
    expect(await settled).toMatchObject({
      name: 'RequestBudgetExceededError',
      waitAborted: true,
      reason: 'per_minute',
      cause: { message: 'run time limit' },
    });
    expect(budget.usage('api').lastMinute).toBe(1);
    // An already aborted signal: nothing is counted either.
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(budget.acquire('api', { signal: controller.signal })).rejects.toThrow(
      'run time limit',
    );
    expect(budget.usage('api').lastMinute).toBe(0);
  });

  it('two waiters do not both take the one free place', async () => {
    const budget = new RequestBudget({ classes: { api: { perMinute: 1 } } });
    await budget.acquire('api');
    const results: string[] = [];
    const wait = (label: string): Promise<void> =>
      budget.acquire('api', { maxWaitMs: MINUTE }).then(
        () => void results.push(`${label}:ok`),
        (e: Error) => void results.push(`${label}:${e.name}`),
      );
    const both = Promise.all([wait('a'), wait('b')]);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await both;
    expect(results.sort()).toEqual(['a:ok', 'b:RequestBudgetExceededError']);
    expect(budget.usage('api').lastMinute).toBe(1);
  });
});

describe('RequestBudget: snapshot and restore (a restart must not forget the day)', () => {
  it('a restored budget still refuses a used-up day and a running pause', () => {
    const r = rig({ api: { perMinute: 5, perDay: 8 }, other: { perMinute: 5 } });
    expect(r.take('api', 5)).toBe(5);
    r.advance(MINUTE);
    expect(r.take('api', 5)).toBe(3);
    r.budget.noteRateLimited('other', '600', { scope: 'class' });
    const saved = JSON.parse(JSON.stringify(r.budget.snapshot())) as ReturnType<
      typeof r.budget.snapshot
    >;

    r.advance(5 * MINUTE); // the restart took five minutes
    const fresh = new RequestBudget({
      classes: { api: { perMinute: 5, perDay: 8 }, other: { perMinute: 5 } },
      now: r.now,
    });
    expect(fresh.restore(saved)).toBe(true);
    expect(fresh.check('api')).toMatchObject({ allowed: false, reason: 'per_day' });
    expect(fresh.usage('api')).toMatchObject({ lastDay: 8 });
    expect(fresh.check('other')).toMatchObject({ allowed: false, reason: 'retry_after' });
  });

  it('counts the last minute on the safe side after a quick restart', () => {
    const r = rig({ api: { perMinute: 5 } });
    expect(r.take('api', 5)).toBe(5);
    const saved = r.budget.snapshot();
    r.advance(10_000);
    const fresh = new RequestBudget({ classes: { api: { perMinute: 5 } }, now: r.now });
    fresh.restore(saved);
    expect(fresh.check('api').allowed).toBe(false);
    r.advance(2 * MINUTE);
    expect(fresh.check('api').allowed).toBe(true);
  });

  it('ignores a broken or hostile snapshot', () => {
    const fresh = () => rig({ api: { perMinute: 5, perDay: 50 } });
    const bad = [
      null,
      'text',
      { classes: null },
      { classes: { api: null, unknown: { minuteCounts: [[T0, 5]] } } },
      { classes: { api: { minuteCounts: 'x', pausedUntilMs: 'y' } } },
      {
        classes: {
          api: { minuteCounts: [[T0 + 1, 5], [T0, -1], [T0, 1.5], ['a', 1], 7, [T0 + DAY, 3]] },
        },
      },
    ];
    for (const snapshot of bad) {
      const r = fresh();
      r.budget.restore(snapshot as never);
      expect(r.budget.usage('api'), JSON.stringify(snapshot)).toMatchObject({
        lastMinute: 0,
        lastDay: 0,
      });
      expect(r.budget.check('api').allowed).toBe(true);
    }
    // A pause from stored data is bounded like a header.
    const r = fresh();
    r.budget.restore({
      takenAtMs: T0,
      classes: { api: { minuteCounts: [], pausedUntilMs: T0 + 900 * DAY } },
    });
    expect(r.budget.usage('api').pausedUntilMs).toBe(T0 + MAX_RETRY_AFTER_MS);
  });

  const M0 = T0 - (T0 % MINUTE);
  type Counts = Record<string, [number, number][]>;
  const snap = (classes: Counts, pauses: Record<string, number> = {}) => ({
    takenAtMs: T0,
    classes: Object.fromEntries(
      Object.entries(classes).map(([name, minuteCounts]) => [
        name,
        {
          minuteCounts,
          ...(pauses[name] !== undefined ? { pausedUntilMs: pauses[name] } : {}),
        },
      ]),
    ),
  });
  const two = () => rig({ data: { perMinute: 500, perDay: 100 }, derivative: { perDay: 100 } });
  // A FULL snapshot (every class) as it was stored in each class's row: one written early, one later.
  const stale = snap({ data: [[M0 - 2 * MINUTE, 3]], derivative: [[M0 - 2 * MINUTE, 2]] });
  const fresh = snap({
    data: [
      [M0 - 2 * MINUTE, 3],
      [M0 - MINUTE, 4],
    ],
    derivative: [
      [M0 - 2 * MINUTE, 5],
      [M0 - MINUTE, 4],
    ],
  });

  it('an empty snapshot, unknown classes and junk return false and change nothing: a good one still follows', () => {
    const r = two();
    const junk = [
      { takenAtMs: T0, classes: {} },
      { takenAtMs: T0, classes: { other: { minuteCounts: [[M0, 4]] } } },
      { takenAtMs: T0, classes: { data: null } },
      { takenAtMs: T0, classes: { data: {} } },
      { takenAtMs: T0, classes: { data: { minuteCounts: [] } } },
      { takenAtMs: T0, classes: { data: { minuteCounts: 'x', pausedUntilMs: 'y' } } },
      // Entries that are not counts.
      { takenAtMs: T0, classes: { data: { minuteCounts: [['x', 'y']] } } },
      // A pause that is not in the future.
      { takenAtMs: T0, classes: { derivative: { pausedUntilMs: 0 } } },
      { takenAtMs: T0, classes: { derivative: { pausedUntilMs: T0 } } },
      // Minutes all in the future (past the clock skew), or already out of the 24 hours.
      {
        takenAtMs: T0,
        classes: {
          data: {
            minuteCounts: [
              [M0 + 5 * MINUTE, 9],
              [M0 + DAY, 9],
            ],
          },
        },
      },
      { takenAtMs: T0, classes: { data: { minuteCounts: [[M0 - 2 * DAY, 9]] } } },
    ];
    for (const snapshot of junk) {
      expect(r.budget.restore(snapshot as never), JSON.stringify(snapshot)).toBe(false);
    }
    expect(r.budget.usage('data')).toMatchObject({ lastDay: 0, lastMinute: 0 });
    expect(r.budget.usage('derivative').lastDay).toBe(0);
    expect(r.budget.usage('derivative').pausedUntilMs).toBeUndefined();
    // Junk locked nothing: the real snapshot is taken in full, for both classes.
    expect(r.budget.restore(fresh)).toBe(true);
    expect(r.budget.usage('data').lastDay).toBe(7);
    expect(r.budget.usage('derivative').lastDay).toBe(9);
  });

  it('a stale full snapshot then a fresher one gives the fresher counts (S-1a)', () => {
    const r = two();
    expect(r.budget.restore(stale)).toBe(true);
    expect(r.budget.usage('data').lastDay).toBe(3);
    expect(r.budget.usage('derivative').lastDay).toBe(2);
    expect(r.budget.restore(fresh)).toBe(true);
    expect(r.budget.usage('data').lastDay).toBe(7);
    expect(r.budget.usage('derivative').lastDay).toBe(9);
  });

  it('the fresher snapshot first, then the stale one: the same result', () => {
    const r = two();
    expect(r.budget.restore(fresh)).toBe(true);
    expect(r.budget.restore(stale)).toBe(true);
    expect(r.budget.usage('data').lastDay).toBe(7);
    expect(r.budget.usage('derivative').lastDay).toBe(9);
  });

  it('the same snapshot twice, or many times, counts once (N3)', () => {
    const r = two();
    for (let i = 0; i < 4; i++) expect(r.budget.restore(fresh)).toBe(true);
    // The minute before this one ended 1 ms ago: its 4 requests are still inside the last 60 s, once.
    expect(r.budget.usage('data')).toMatchObject({ lastDay: 7, lastMinute: 4 });
    expect(r.budget.usage('derivative').lastDay).toBe(9);
    // The minute window too: a minute still inside the last 60 s is rebuilt once, not once per restore.
    const q = two();
    const recent = snap({ data: [[M0, 6]] });
    for (let i = 0; i < 3; i++) q.budget.restore(recent);
    expect(q.budget.usage('data')).toMatchObject({ lastDay: 6, lastMinute: 6 });
    q.budget.restore(snap({ data: [[M0, 8]] }));
    expect(q.budget.usage('data')).toMatchObject({ lastDay: 8, lastMinute: 8 });
  });

  it('snapshots of one class each are merged one by one', () => {
    const r = two();
    expect(r.budget.restore(snap({ data: [[M0 - MINUTE, 4]] }))).toBe(true);
    expect(r.budget.restore(snap({ derivative: [[M0 - MINUTE, 6]] }))).toBe(true);
    expect(r.budget.usage('data').lastDay).toBe(4);
    expect(r.budget.usage('derivative').lastDay).toBe(6);
  });

  it('requests counted live stay on top of what is restored, whenever the snapshot comes', () => {
    const r = two();
    // Two live requests in the current minute, before any snapshot was read.
    expect(r.take('data', 2)).toBe(2);
    // The snapshot knows 5 requests of this same minute (from before the restart) and 3 of an older one.
    const saved = snap({
      data: [
        [M0 - 10 * MINUTE, 3],
        [M0, 5],
      ],
    });
    expect(r.budget.restore(saved)).toBe(true);
    expect(r.budget.usage('data')).toMatchObject({ lastDay: 10, lastMinute: 7 });
    // More live requests, then the snapshot again and a stale one: only the live ones are added.
    expect(r.take('data', 4)).toBe(4);
    expect(r.budget.restore(saved)).toBe(true);
    expect(r.budget.restore(snap({ data: [[M0, 1]] }))).toBe(true);
    expect(r.budget.usage('data')).toMatchObject({ lastDay: 14, lastMinute: 11 });
    // A fresher snapshot of the old process raises the restored part only.
    expect(r.budget.restore(snap({ data: [[M0, 6]] }))).toBe(true);
    expect(r.budget.usage('data')).toMatchObject({ lastDay: 15, lastMinute: 12 });
    // The day limit sees the sum.
    expect(r.take('data', 100)).toBe(85);
    expect(r.budget.check('data')).toMatchObject({ allowed: false, reason: 'per_day' });
  });

  it('a budget skips its own snapshot: storing and reading back never counts live requests twice', () => {
    const r = rig({ api: { perMinute: 500, perDay: 100 } });
    expect(r.take('api', 10)).toBe(10);
    // Five store-and-restore cycles in one process. Merged, the count would grow to 20, 30, 40, 50, 60.
    for (let cycle = 0; cycle < 5; cycle++) {
      const own = JSON.parse(JSON.stringify(r.budget.snapshot())) as ReturnType<
        typeof r.budget.snapshot
      >;
      expect(typeof own.budgetId).toBe('string');
      expect(r.budget.restore(own), `cycle ${cycle}`).toBe(false);
      expect(r.budget.usage('api'), `cycle ${cycle}`).toMatchObject({
        lastDay: 10,
        lastMinute: 10,
      });
    }
    // Two budgets never share an id, and a snapshot with no id (the old format) is still merged.
    const other = rig({ api: { perDay: 100 } });
    expect(other.budget.snapshot().budgetId).not.toBe(r.budget.snapshot().budgetId);
    const full = r.budget.snapshot();
    const oldFormat = { takenAtMs: full.takenAtMs, classes: full.classes };
    expect(other.budget.restore(oldFormat)).toBe(true);
    expect(other.budget.usage('api').lastDay).toBe(10);
  });

  it('a restart chain: B restores A, works, stores and reads its own snapshot back, and reads 13, not 16', () => {
    const classes = { api: { perMinute: 500, perDay: 100 } };
    const a = rig(classes);
    expect(a.take('api', 10)).toBe(10);
    const fromA = a.budget.snapshot();

    const b = rig(classes);
    expect(b.budget.restore(fromA)).toBe(true);
    expect(b.take('api', 3)).toBe(3);
    expect(b.budget.usage('api').lastDay).toBe(13);
    const fromB = b.budget.snapshot();
    expect(fromB.classes['api']?.minuteCounts).toEqual([[M0, 13]]);
    // B reads back both rows (the one A left and its own): its own is skipped, A's adds nothing new.
    expect(b.budget.restore(fromB)).toBe(false);
    expect(b.budget.restore(fromA)).toBe(true);
    expect(b.budget.usage('api').lastDay).toBe(13);

    // The next process takes both rows, in any order, and also reads 13.
    for (const rows of [
      [fromA, fromB],
      [fromB, fromA],
    ]) {
      const c = rig(classes);
      for (const row of rows) expect(c.budget.restore(row)).toBe(true);
      expect(c.budget.usage('api').lastDay).toBe(13);
    }
  });

  it('the minute window is topped up when the per-minute limit grew between two restores (a changed share)', () => {
    const r = rig({ api: { perMinute: 10 } }, 0.5);
    const saved = snap({ api: [[M0, 9]] });
    // Share 0.5: the limit is 5, so 5 of the 9 requests are placed in the window.
    expect(r.budget.restore(saved)).toBe(true);
    expect(r.budget.usage('api')).toMatchObject({ lastDay: 9, lastMinute: 5 });
    // Share 1: the limit is 10. The same snapshot adds the 4 that were left out, and only those.
    r.budget.setShare(1);
    expect(r.budget.restore(saved)).toBe(true);
    expect(r.budget.usage('api')).toMatchObject({ lastDay: 9, lastMinute: 9 });
    expect(r.budget.restore(saved)).toBe(true);
    expect(r.budget.usage('api')).toMatchObject({ lastDay: 9, lastMinute: 9 });
    expect(r.take('api', 5)).toBe(1);
  });

  it('what was restored leaves with the 24 hours: a restore after the edge starts from nothing', () => {
    const r = rig({ api: { perDay: 100 } });
    const restoredMinutes = (): number[] => [
      ...(r.budget as unknown as { states: Map<string, { restored: Map<number, unknown> }> }).states
        .get('api')!
        .restored.keys(),
    ];
    const old = M0 - 23 * HOUR;
    expect(
      r.budget.restore(
        snap({
          api: [
            [old, 5],
            [M0, 2],
          ],
        }),
      ),
    ).toBe(true);
    expect(r.budget.usage('api').lastDay).toBe(7);
    expect(restoredMinutes()).toEqual([old, M0]);

    // One hour and one minute later the old minute's END is 24 hours old: it has left the window.
    r.advance(HOUR + MINUTE);
    expect(r.budget.usage('api').lastDay).toBe(2);
    expect(restoredMinutes()).toEqual([M0]);
    // A snapshot that still names the old minute, even with a higher count, brings nothing of it back, and what
    // is remembered of it is gone: the newer minute is merged as before.
    expect(
      r.budget.restore(
        snap({
          api: [
            [old, 8],
            [M0, 3],
          ],
        }),
      ),
    ).toBe(true);
    expect(r.budget.usage('api').lastDay).toBe(3);
    expect(restoredMinutes()).toEqual([M0]);
    expect(r.budget.restore(snap({ api: [[old, 8]] }))).toBe(false);

    // Past the edge of the newer minute too: nothing is left, in the counts or in the memory of restores.
    r.advance(DAY);
    expect(r.budget.usage('api').lastDay).toBe(0);
    expect(restoredMinutes()).toEqual([]);
  });

  it('a pause takes the latest future end, in any order, and a future pause alone is a usable snapshot', () => {
    const r = two();
    const until = (ms: number) => snap({ derivative: [] }, { derivative: ms });
    expect(r.budget.restore(until(T0 + 5 * MINUTE))).toBe(true);
    expect(r.budget.restore(until(T0 + 9 * MINUTE))).toBe(true);
    expect(r.budget.restore(until(T0 + 2 * MINUTE))).toBe(true);
    expect(r.budget.restore(until(T0 - MINUTE))).toBe(false);
    expect(r.budget.usage('derivative').pausedUntilMs).toBe(T0 + 9 * MINUTE);
    expect(r.budget.usage('data').pausedUntilMs).toBeUndefined();
  });

  it('accepts a minute up to one minute in the future (clock skew), and nothing later (S4)', () => {
    const count = (minute: number): number => {
      const r = rig({ api: { perDay: 100 } });
      r.budget.restore({ takenAtMs: T0, classes: { api: { minuteCounts: [[minute, 7]] } } });
      return r.budget.usage('api').lastDay;
    };
    expect(count(T0)).toBe(7);
    expect(count(T0 + MINUTE)).toBe(7);
    expect(count(T0 + 2 * MINUTE)).toBe(0);
    // The skewed minute still counts toward the day, and leaves the window like any other.
    const r = rig({ api: { perDay: 7 } });
    r.budget.restore({ takenAtMs: T0, classes: { api: { minuteCounts: [[T0 + MINUTE, 7]] } } });
    expect(r.budget.check('api')).toMatchObject({ allowed: false, reason: 'per_day' });
    r.advance(DAY + 2 * MINUTE);
    expect(r.budget.check('api').allowed).toBe(true);
  });

  it('a huge stored count costs no memory and no time', () => {
    const r = rig({ limited: { perMinute: 5 }, free: {} });
    const minute = T0 - (T0 % MINUTE);
    const huge = Number.MAX_SAFE_INTEGER;
    r.budget.restore({
      takenAtMs: T0,
      classes: {
        limited: { minuteCounts: [[minute, huge]] },
        free: { minuteCounts: [[minute, huge]] },
      },
    });
    expect(r.budget.usage('limited').lastMinute).toBe(5);
    expect(r.budget.check('limited').allowed).toBe(false);
    expect(r.budget.check('free').allowed).toBe(true);
  });
});
