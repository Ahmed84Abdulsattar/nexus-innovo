import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ABORT_GRACE_MS,
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_STUCK_AFTER_MS,
  JobAbandonedError,
  JobCallTimeoutError,
  JobCancelledError,
  JobRunTimeoutError,
  JobStuckError,
  isolatedJob,
  type IsolatedJobSpec,
  type JobRunContext,
  type JobRunResult,
} from '../src/common/job-runner.js';
import { Scheduler } from '../src/scheduler/scheduler.js';

/**
 * P2-04 job isolation (ADR 0020 decision 14): own schedule, no overlap, a timeout per call, a maximum run time, and
 * a job that hangs never delays another job, above all the 60 s DATOMS poll.
 */

const MINUTE = 60_000;
const never = <T>(): Promise<T> => new Promise<T>(() => {});
/** A wait that ends early, with the reason, when the signal aborts: a well-behaved source call. */
const waitOrAbort = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason as Error);
    });
  });

function rig(spec: Partial<IsolatedJobSpec> & Pick<IsolatedJobSpec, 'run'>) {
  const results: JobRunResult[] = [];
  const job = isolatedJob({
    name: 'slow-source',
    intervalMs: () => 15 * MINUTE,
    maxRunMs: () => 5 * MINUTE,
    onResult: (r) => void results.push(r),
    ...spec,
  });
  return { job, results, statuses: () => results.map((r) => r.status) };
}

function scheduler() {
  const errors: string[] = [];
  const warnings: string[] = [];
  const leader = new AbortController();
  const s = new Scheduler({
    ensureLeader: () => Promise.resolve(true),
    leaderSignal: () => leader.signal,
    logger: { log() {}, warn: (m) => warnings.push(m), error: (m) => errors.push(m) },
  });
  return { s, errors, warnings, leader };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('isolatedJob with the scheduler: a hanging job delays nobody', () => {
  it('the 60 s poll keeps its rhythm while another job hangs for ever', async () => {
    const { s, errors } = scheduler();
    const pollRuns: number[] = [];
    const t0 = Date.now();
    // The DATOMS poll as it is registered today: a plain ScheduledJob, not touched by the runner.
    s.register({
      name: 'live-poll',
      runOnStart: true,
      intervalMs: () => MINUTE,
      run: () => {
        pollRuns.push(Date.now() - t0);
        return Promise.resolve();
      },
    });
    let bodies = 0;
    const hanging = rig({
      runOnStart: true,
      // A source that never answers and ignores the abort signal: the worst case.
      run: () => {
        bodies += 1;
        return never();
      },
    });
    s.register(hanging.job);
    s.start();

    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    s.stop();

    // Every minute, on the minute, for the whole hour: 61 runs with the one at start.
    expect(pollRuns).toHaveLength(61);
    expect(pollRuns).toEqual(Array.from({ length: 61 }, (_, i) => i * MINUTE));

    // The hanging body was started once and never again (no overlap, even after it was abandoned).
    expect(bodies).toBe(1);
    expect(hanging.statuses()[0]).toBe('abandoned');
    expect(hanging.results[0]).toMatchObject({
      durationMs: 5 * MINUTE + DEFAULT_ABORT_GRACE_MS,
      maxRunMs: 5 * MINUTE,
    });
    expect(
      hanging
        .statuses()
        .slice(1)
        .every((status) => status === 'skipped_overlap'),
    ).toBe(true);
    // Its own schedule went on: a tick every 15 minutes after the abandoned run ended, each one counted.
    expect(hanging.statuses().slice(1)).toHaveLength(3);
    // The scheduler logged the abandoned run as failed, then the third skipped tick in a row as a stuck job
    // (error level), and nothing about the poll.
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('slow-source: run failed: JobAbandonedError');
    expect(errors[1]).toContain('slow-source: run failed: JobStuckError');
  });

  it('a stuck job logs exactly one "run failed" line for being stuck, however long it stays stuck (N-d)', async () => {
    const { s, errors } = scheduler();
    let bodies = 0;
    const hanging = rig({
      runOnStart: true,
      // A short interval: many ticks find the abandoned body.
      intervalMs: () => MINUTE,
      maxRunMs: () => 10_000,
      run: () => {
        bodies += 1;
        return never();
      },
    });
    s.register(hanging.job);
    s.start();
    await vi.advanceTimersByTimeAsync(4 * 60 * MINUTE);
    s.stop();

    expect(bodies).toBe(1);
    const skipped = hanging.statuses().slice(1);
    expect(skipped.length).toBeGreaterThan(200);
    expect(skipped.every((status) => status === 'skipped_overlap')).toBe(true);
    // Two error lines in four hours: the abandoned run, and ONE line for the stuck job.
    expect(errors.filter((line) => line.includes('run failed'))).toEqual([
      expect.stringContaining('slow-source: run failed: JobAbandonedError'),
      expect.stringContaining('slow-source: run failed: JobStuckError'),
    ]);
    expect(errors).toHaveLength(2);
    // It came with the first tick that was five minutes after the body was abandoned, not with the third skip.
    const stuckAt = hanging.results.findIndex((r) => (r.consecutiveSkips ?? 0) >= 5);
    expect(errors[1]).toMatch(/[5-6] ticks skipped in a row/);
    expect(stuckAt).toBeGreaterThan(0);
  });

  it('two isolated jobs: one hanging in a call, the other runs on its own schedule', async () => {
    const { s } = scheduler();
    const stuck = rig({
      name: 'stuck',
      runOnStart: true,
      maxRunMs: () => 10 * MINUTE,
      intervalMs: () => 60 * MINUTE,
      run: (ctx) => ctx.call(() => never(), { timeoutMs: 20 * MINUTE }),
    });
    const starts: number[] = [];
    const t0 = Date.now();
    const healthy = rig({
      name: 'healthy',
      runOnStart: true,
      intervalMs: () => 5 * MINUTE,
      run: async (ctx) => {
        starts.push(Date.now() - t0);
        await ctx.call((signal) => waitOrAbort(2_000, signal));
      },
    });
    s.register(stuck.job);
    s.register(healthy.job);
    s.start();
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    s.stop();

    // Next run = one interval after the previous one FINISHED (2 s each), as for every scheduled job.
    expect(starts).toEqual([
      0,
      5 * MINUTE + 2_000,
      10 * MINUTE + 4_000,
      15 * MINUTE + 6_000,
      20 * MINUTE + 8_000,
    ]);
    expect(healthy.statuses()).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    // The stuck call was cut by the run's limit, the body ended with that: a partial run, not an abandoned one.
    expect(stuck.statuses()).toEqual(['partial']);
    expect(stuck.results[0]?.durationMs).toBe(10 * MINUTE);
  });

  it('losing the leader lock stops a run at once', async () => {
    const { s, leader } = scheduler();
    let reason: unknown;
    const job = rig({
      runOnStart: true,
      run: async (ctx) => {
        try {
          await ctx.call((signal) => waitOrAbort(8_000, signal));
          await ctx.call((signal) => waitOrAbort(8_000, signal));
        } catch (error) {
          reason = error;
          throw error;
        }
      },
    });
    s.register(job.job);
    s.start();
    await vi.advanceTimersByTimeAsync(3_000);
    leader.abort();
    await vi.advanceTimersByTimeAsync(0);
    s.stop();
    expect(reason).toBeInstanceOf(JobCancelledError);
    expect(job.results).toEqual([
      expect.objectContaining({ status: 'cancelled', durationMs: 3_000 }),
    ]);
    expect(job.results[0]?.error).toBeUndefined();
  });
});

describe('isolatedJob: maximum run time', () => {
  const alive = new AbortController().signal;

  it('a run within its time is completed, and its signal is closed afterwards', async () => {
    let seen: JobRunContext | undefined;
    const { job, results } = rig({
      run: async (ctx) => {
        seen = ctx;
        await waitOrAbort(30_000, ctx.signal);
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen?.remainingMs()).toBe(5 * MINUTE - 10_000);
    expect(seen?.timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    await running;
    expect(results).toEqual([
      {
        job: 'slow-source',
        status: 'completed',
        startedAt: Date.parse('2026-12-22T08:00:00Z'),
        durationMs: 30_000,
        maxRunMs: 5 * MINUTE,
      },
    ]);
    // Nothing the body left behind can call the source after the run.
    expect(seen?.signal.aborted).toBe(true);
  });

  it('at the limit the signal aborts; a body that stops and keeps its work is a partial run', async () => {
    const done: number[] = [];
    let timedOutSeen = false;
    const { job, results } = rig({
      maxRunMs: () => 60_000,
      run: async (ctx) => {
        // 100 pages of 1 s each, checked between pages: the shape of every sync job.
        for (let page = 0; page < 100; page++) {
          if (ctx.signal.aborted) break;
          await ctx
            .call((signal) => waitOrAbort(1_000, signal))
            .then(
              () => void done.push(page),
              () => {},
            );
        }
        timedOutSeen = ctx.timedOut;
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(60_000);
    await running; // resolves: a partial run is not a failure
    expect(done.length).toBeGreaterThanOrEqual(59);
    expect(done.length).toBeLessThanOrEqual(60);
    expect(timedOutSeen).toBe(true);
    expect(results).toEqual([
      expect.objectContaining({ status: 'partial', durationMs: 60_000, maxRunMs: 60_000 }),
    ]);
    expect(results[0]?.error).toBeUndefined();
  });

  it('the abort reason is a JobRunTimeoutError, and a body that throws it is still a partial run', async () => {
    let reason: unknown;
    const { job, results } = rig({
      maxRunMs: () => 60_000,
      run: async (ctx) => {
        await waitOrAbort(10 * MINUTE, ctx.signal).catch((error: unknown) => {
          reason = error;
          throw error;
        });
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(running).resolves.toBeUndefined();
    expect(reason).toBeInstanceOf(JobRunTimeoutError);
    expect(reason).toMatchObject({
      name: 'JobRunTimeoutError',
      job: 'slow-source',
      maxRunMs: 60_000,
    });
    expect(results[0]).toMatchObject({ status: 'partial' });
    expect(results[0]?.error).toBeUndefined();
  });

  it('a body that ignores the abort is abandoned after the grace time, and the run throws', async () => {
    const { job, results } = rig({
      maxRunMs: () => 60_000,
      abortGraceMs: 2_000,
      run: () => never(),
    });
    const running = job.run(alive).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(61_999);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const error = await running;
    expect(error).toBeInstanceOf(JobAbandonedError);
    expect(error).toMatchObject({ job: 'slow-source', stoppedBy: 'max_run_time' });
    expect(results).toEqual([
      expect.objectContaining({ status: 'abandoned', durationMs: 62_000, maxRunMs: 60_000 }),
    ]);
  });

  it('the limit is read at every run, a tiny setting is raised to one second, a non-finite one fails the run', async () => {
    let limit = 0;
    const { job, results } = rig({
      maxRunMs: () => limit,
      run: (ctx) => waitOrAbort(MINUTE, ctx.signal),
    });
    for (const value of [0, -5, 0.4]) {
      limit = value;
      const running = job.run(alive);
      await vi.advanceTimersByTimeAsync(1_000);
      await running;
    }
    limit = 90_000;
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await running;
    expect(results.map((r) => [r.status, r.maxRunMs])).toEqual([
      ['partial', 1_000],
      ['partial', 1_000],
      ['partial', 1_000],
      ['completed', 90_000],
    ]);

    // NaN or Infinity is a broken setting: the run fails before any body starts, it is not guessed into a time.
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      limit = value;
      await expect(job.run(alive)).rejects.toThrow(RangeError);
    }
    expect(results.slice(4).map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(() =>
      isolatedJob({
        name: 'bad',
        intervalMs: () => MINUTE,
        maxRunMs: () => MINUTE,
        callTimeoutMs: Number.NaN,
        run: () => Promise.resolve(),
      }),
    ).toThrow(RangeError);
  });

  it('the run time starts after the limit was read: a call that hangs past the limit ends a partial run (S1)', async () => {
    let callError: unknown;
    const { job, results } = rig({
      // The limit comes from a setting that takes 50 ms to read.
      maxRunMs: () => new Promise<number>((resolve) => setTimeout(() => resolve(10_000), 50)),
      callTimeoutMs: 10_000,
      run: async (ctx) => {
        // The whole run's time is free for this call: remainingMs must not already be short of it.
        expect(ctx.remainingMs()).toBe(10_000);
        await ctx
          .call(() => never())
          .catch((error: unknown) => {
            callError = error;
            throw error;
          });
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(10_050);
    await expect(running).resolves.toBeUndefined();
    // The run's limit ended the call, not a call timeout a few milliseconds before it.
    expect(callError).toBeInstanceOf(JobRunTimeoutError);
    expect(results).toEqual([
      expect.objectContaining({ status: 'partial', durationMs: 10_050, maxRunMs: 10_000 }),
    ]);
    expect(results[0]?.error).toBeUndefined();
  });

  it('a call with less run time left than its timeout is ended by the run limit, a shorter call by its own timeout', async () => {
    const errors: unknown[] = [];
    const { job } = rig({
      maxRunMs: () => 30_000,
      run: async (ctx) => {
        await ctx.call(() => never(), { timeoutMs: 5_000 }).catch((e: unknown) => errors.push(e));
        await ctx.call(() => never(), { timeoutMs: 25_000 }).catch((e: unknown) => errors.push(e));
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    expect(errors.map((e) => (e as Error).name)).toEqual([
      'JobCallTimeoutError',
      'JobRunTimeoutError',
    ]);
  });

  it('a failing body is failed, with cleaned error text, and the run throws the error itself', async () => {
    const boom = new Error('GET https://source.invalid/v1/x?token=abc123456789 failed');
    const { job, results } = rig({ run: () => Promise.reject(boom) });
    await expect(job.run(alive)).rejects.toBe(boom);
    expect(results[0]).toMatchObject({ status: 'failed' });
    expect(results[0]?.error).not.toContain('source.invalid');
    expect(results[0]?.error).not.toContain('abc123456789');
    // A body that throws synchronously is the same.
    const sync = rig({
      run: () => {
        throw new TypeError('bad');
      },
    });
    await expect(sync.job.run(alive)).rejects.toThrow('bad');
    expect(sync.statuses()).toEqual(['failed']);
  });

  it('a limit that cannot be read fails the run before any body starts', async () => {
    let bodies = 0;
    const { job, results } = rig({
      maxRunMs: () => Promise.reject(new Error('settings unavailable')),
      run: () => {
        bodies += 1;
        return Promise.resolve();
      },
    });
    await expect(job.run(alive)).rejects.toThrow('settings unavailable');
    expect(bodies).toBe(0);
    expect(results[0]).toMatchObject({ status: 'failed' });
  });

  it('a settings read that hangs does not hang the job: the limit fails the run, the interval is retried', async () => {
    let bodies = 0;
    const { job, results } = rig({
      intervalMs: () => never<number>(),
      maxRunMs: () => never<number>(),
      callTimeoutMs: 4_000,
      run: () => {
        bodies += 1;
        return Promise.resolve();
      },
    });
    const running = job.run(alive).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await running).toBeInstanceOf(JobCallTimeoutError);
    expect(bodies).toBe(0);
    expect(results).toEqual([expect.objectContaining({ status: 'failed', durationMs: 4_000 })]);

    // On the real scheduler: the hanging interval read is logged and the job is tried again a minute later.
    const { s, errors } = scheduler();
    s.register(job);
    s.start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(errors).toEqual([
      'slow-source: cannot read the interval, retrying in 1 minute: JobCallTimeoutError: the call did not answer within 4000 ms',
    ]);
    await vi.advanceTimersByTimeAsync(MINUTE + 4_000);
    s.stop();
    expect(results).toHaveLength(2);
  });

  it('does not start a body when the leader signal is already aborted', async () => {
    const gone = new AbortController();
    gone.abort();
    let bodies = 0;
    const { job, statuses } = rig({
      run: () => {
        bodies += 1;
        return Promise.resolve();
      },
    });
    await job.run(gone.signal);
    expect(bodies).toBe(0);
    expect(statuses()).toEqual(['cancelled']);
  });

  it('does not start a body when the leader lock is lost while the limit is read (N-1)', async () => {
    const leader = new AbortController();
    let bodies = 0;
    const { job, results } = rig({
      // The limit comes from the database and takes 2 s; the lock goes after 1 s.
      maxRunMs: () => new Promise<number>((resolve) => setTimeout(() => resolve(30_000), 2_000)),
      run: () => {
        bodies += 1;
        return Promise.resolve();
      },
    });
    const running = job.run(leader.signal);
    await vi.advanceTimersByTimeAsync(1_000);
    leader.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(running).resolves.toBeUndefined();
    expect(bodies).toBe(0);
    expect(results).toEqual([
      expect.objectContaining({ status: 'cancelled', durationMs: 2_000, maxRunMs: 30_000 }),
    ]);
    // Nothing is left behind: no limit timer, and the next tick is a normal run.
    expect(vi.getTimerCount()).toBe(0);
    const next = job.run(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2_000);
    await next;
    expect(bodies).toBe(1);
    expect(results[1]).toMatchObject({ status: 'completed' });
  });

  it('counts the time left of the run on a clock that does not jump with the wall clock (N-3)', async () => {
    const left: number[] = [];
    const { job, results } = rig({
      maxRunMs: () => 30_000,
      run: async (ctx) => {
        left.push(ctx.remainingMs());
        await waitOrAbort(10_000, ctx.signal);
        // The wall clock is set one hour ahead (NTP, a resumed VM): the run has still used 10 s only.
        vi.setSystemTime(Date.now() + 60 * MINUTE);
        left.push(ctx.remainingMs());
        // A call with a timeout shorter than what is left still gets its own timeout, not the run's end.
        await ctx
          .call(() => never(), { timeoutMs: 5_000 })
          .catch((e: unknown) => {
            left.push(e instanceof JobCallTimeoutError ? -1 : -2);
          });
      },
    });
    const running = job.run(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(15_000);
    await running;
    expect(left).toEqual([30_000, 20_000, -1]);
    expect(results).toEqual([expect.objectContaining({ status: 'completed', durationMs: 15_000 })]);
  });
});

describe('isolatedJob: no overlap', () => {
  const alive = new AbortController().signal;

  it('an abandoned body blocks new runs until it really ends, then the job runs again', async () => {
    let release: (() => void) | undefined;
    let bodies = 0;
    const { job, statuses, results } = rig({
      maxRunMs: () => 10_000,
      abortGraceMs: 1_000,
      run: () => {
        bodies += 1;
        // The first body ignores its signal and ends only when the test lets it; later ones are quick.
        return bodies === 1
          ? new Promise<void>((resolve) => (release = resolve))
          : Promise.resolve();
      },
    });
    const first = job.run(alive).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await first).toBeInstanceOf(JobAbandonedError);

    await job.run(alive);
    await job.run(alive);
    expect(bodies).toBe(1);
    expect(statuses()).toEqual(['abandoned', 'skipped_overlap', 'skipped_overlap']);
    expect(results.slice(1).map((r) => r.consecutiveSkips)).toEqual([1, 2]);

    release?.();
    await vi.advanceTimersByTimeAsync(0);
    await job.run(alive);
    expect(bodies).toBe(2);
    expect(statuses()).toEqual(['abandoned', 'skipped_overlap', 'skipped_overlap', 'completed']);
  });

  /** A job whose first body ignores its signal until `release()`; it is abandoned 11 s after the first tick. */
  async function abandonedRig(spec: Partial<IsolatedJobSpec> = {}) {
    let release: (() => void) | undefined;
    let bodies = 0;
    const r = rig({
      maxRunMs: () => 10_000,
      abortGraceMs: 1_000,
      run: () => {
        bodies += 1;
        return bodies === 1
          ? new Promise<void>((resolve) => (release = resolve))
          : Promise.resolve();
      },
      ...spec,
    });
    const first = r.job.run(alive).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await first).toBeInstanceOf(JobAbandonedError);
    return { ...r, release: () => release?.() };
  }

  it('a stuck job needs three skipped ticks in a row AND five minutes since it was abandoned (S6, N-2)', async () => {
    const { job, results, release } = await abandonedRig();
    expect(DEFAULT_STUCK_AFTER_MS).toBe(5 * MINUTE);

    // Five quick ticks (a job with a short interval): many skips, but the stop is only seconds old.
    for (let i = 0; i < 5; i++) await expect(job.run(alive)).resolves.toBeUndefined();
    // One millisecond before the five minutes: still not stuck.
    await vi.advanceTimersByTimeAsync(DEFAULT_STUCK_AFTER_MS - 1);
    await expect(job.run(alive)).resolves.toBeUndefined();
    // Five minutes after the body was abandoned: stuck.
    await vi.advanceTimersByTimeAsync(1);
    const stuck = await job.run(alive).catch((e: unknown) => e);
    expect(stuck).toBeInstanceOf(JobStuckError);
    expect(stuck).toMatchObject({ name: 'JobStuckError', job: 'slow-source', consecutiveSkips: 7 });
    // Every tick was counted, the quiet ones too.
    expect(results.slice(1).map((r) => [r.status, r.consecutiveSkips])).toEqual(
      Array.from({ length: 7 }, (_, i) => ['skipped_overlap', i + 1]),
    );

    // The body ends: the job runs again and the count starts from nothing.
    release();
    await vi.advanceTimersByTimeAsync(0);
    await expect(job.run(alive)).resolves.toBeUndefined();
    expect(results[results.length - 1]).toMatchObject({ status: 'completed' });
    expect(results[results.length - 1]?.consecutiveSkips).toBeUndefined();
  });

  it('time alone is not enough: a long wait with fewer than three skipped ticks is not stuck (N-2)', async () => {
    const { job } = await abandonedRig();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    await expect(job.run(alive)).resolves.toBeUndefined();
    await expect(job.run(alive)).resolves.toBeUndefined();
    await expect(job.run(alive)).rejects.toMatchObject({ consecutiveSkips: 3 });
  });

  it('reports a stuck body once, not on every tick; a new stuck body is reported again (N-2)', async () => {
    let release: (() => void) | undefined;
    let hang = true;
    const { job, results } = rig({
      maxRunMs: () => 10_000,
      abortGraceMs: 1_000,
      stuckAfterMs: 2 * MINUTE,
      run: () => (hang ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve()),
    });
    const abandon = async (): Promise<void> => {
      const run = job.run(alive).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await run).toBeInstanceOf(JobAbandonedError);
    };
    /** Ten ticks, one a minute. Returns the numbers of the ticks that threw. */
    const ticks = async (): Promise<number[]> => {
      const thrown: number[] = [];
      for (let i = 1; i <= 10; i++) {
        await vi.advanceTimersByTimeAsync(MINUTE);
        const error = await job.run(alive).then(
          () => undefined,
          (e: unknown) => e,
        );
        if (error !== undefined) {
          expect(error).toBeInstanceOf(JobStuckError);
          thrown.push(i);
        }
      }
      return thrown;
    };

    await abandon();
    // Tick 2 is two minutes old but only the second skip; tick 3 has both. After it: silence.
    expect(await ticks()).toEqual([3]);
    // The skipped ticks are still counted, all ten of them.
    expect(results.slice(1).map((r) => [r.status, r.consecutiveSkips])).toEqual(
      Array.from({ length: 10 }, (_, i) => ['skipped_overlap', i + 1]),
    );

    // The body ends, a run completes, and the next body hangs again: a new stuck body, a new report.
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    hang = false;
    await expect(job.run(alive)).resolves.toBeUndefined();
    hang = true;
    await abandon();
    expect(await ticks()).toEqual([3]);
  });

  it('the scheduler never starts a second body while one runs (a tick and an early request)', async () => {
    const { s, warnings } = scheduler();
    let running = 0;
    let most = 0;
    const { job, statuses } = rig({
      name: 'long',
      runOnStart: true,
      intervalMs: () => MINUTE,
      maxRunMs: () => 10 * MINUTE,
      minEarlyGapMs: 1_000,
      run: async (ctx) => {
        running += 1;
        most = Math.max(most, running);
        await waitOrAbort(3 * MINUTE, ctx.signal);
        running -= 1;
      },
    });
    s.register(job);
    s.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await s.runNow('long')).toBe('skipped_overlap');
    expect(s.requestEarly('long')).toBe('running');
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    s.stop();
    expect(most).toBe(1);
    expect(statuses().every((status) => status === 'completed')).toBe(true);
    // Every tick that found the body running was skipped by the scheduler, and said so.
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(new Set(warnings)).toEqual(
      new Set(['long: previous run still in progress, skipping this tick']),
    );
  });
});

describe('isolatedJob: per-call timeout', () => {
  const alive = new AbortController().signal;
  /** Runs one body to its end and returns what it returned. */
  async function inRun<T>(
    body: (ctx: JobRunContext) => Promise<T>,
    spec: Partial<IsolatedJobSpec> = {},
    advanceMs = 0,
  ): Promise<T> {
    let out: T | undefined;
    const { job } = rig({
      ...spec,
      run: async (ctx) => {
        out = await body(ctx);
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(advanceMs);
    await running;
    return out as T;
  }

  it('returns the value of a call that answers in time', async () => {
    const value = await inRun((ctx) => ctx.call(() => Promise.resolve(42)));
    expect(value).toBe(42);
  });

  it('rejects at the default 10 s, aborts the call signal, and the job goes on', async () => {
    let callSignal: AbortSignal | undefined;
    const outcome = await inRun(
      async (ctx) => {
        const error = await ctx
          .call((signal) => {
            callSignal = signal;
            return never();
          })
          .catch((e: unknown) => e);
        // The run itself is not over: the next call works.
        const next = await ctx.call(() => Promise.resolve('next'));
        return { error, next, runAborted: ctx.signal.aborted };
      },
      {},
      DEFAULT_CALL_TIMEOUT_MS,
    );
    expect(outcome.error).toBeInstanceOf(JobCallTimeoutError);
    expect(outcome.error).toMatchObject({ name: 'JobCallTimeoutError', timeoutMs: 10_000 });
    expect(outcome.next).toBe('next');
    expect(outcome.runAborted).toBe(false);
    expect(callSignal?.aborted).toBe(true);
    expect(callSignal?.reason).toBeInstanceOf(JobCallTimeoutError);
  });

  it('takes a timeout per call (60 s for a download) and a default per job', async () => {
    const times = await inRun(
      async (ctx) => {
        const t0 = Date.now();
        await ctx.call(() => never()).catch(() => {});
        const afterDefault = Date.now() - t0;
        await ctx.call(() => never(), { timeoutMs: 60_000 }).catch(() => {});
        return [afterDefault, Date.now() - t0];
      },
      { callTimeoutMs: 3_000 },
      63_000,
    );
    expect(times).toEqual([3_000, 63_000]);
  });

  it('a call is never longer than what is left of the run', async () => {
    const { job, results } = rig({
      maxRunMs: () => 30_000,
      run: async (ctx) => {
        await waitOrAbort(25_000, ctx.signal);
        await ctx.call(() => never(), { timeoutMs: 60_000 });
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    expect(results).toEqual([expect.objectContaining({ status: 'partial', durationMs: 30_000 })]);
  });

  it('a call does not start once the run was stopped', async () => {
    let started = 0;
    const { job } = rig({
      maxRunMs: () => 1_000,
      run: async (ctx) => {
        await waitOrAbort(5_000, ctx.signal).catch(() => {});
        await ctx.call(() => {
          started += 1;
          return Promise.resolve();
        });
      },
    });
    const running = job.run(alive);
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(started).toBe(0);
  });

  it('a call that fails after its timeout does not become an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await inRun(
        (ctx) =>
          ctx
            .call(
              (signal) =>
                new Promise((_, reject) =>
                  signal.addEventListener('abort', () =>
                    setTimeout(() => reject(new Error('late')), 50),
                  ),
                ),
              { timeoutMs: 1_000 },
            )
            .catch(() => {}),
        {},
        1_000,
      );
      await vi.advanceTimersByTimeAsync(100);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('isolatedJob: reporting', () => {
  const alive = new AbortController().signal;

  it('a failing or hanging onResult never breaks or holds the job', async () => {
    const messages: string[] = [];
    const failing = isolatedJob({
      name: 'j',
      intervalMs: () => MINUTE,
      maxRunMs: () => MINUTE,
      run: () => Promise.resolve(),
      onResult: () => {
        throw new Error('sync_run insert failed');
      },
      onReportError: (m) => messages.push(m),
    });
    await expect(failing.run(alive)).resolves.toBeUndefined();

    const hanging = isolatedJob({
      name: 'k',
      intervalMs: () => MINUTE,
      maxRunMs: () => MINUTE,
      run: () => Promise.resolve(),
      onResult: () => never(),
      onReportError: (m) => messages.push(m),
    });
    const running = hanging.run(alive);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(running).resolves.toBeUndefined();
    expect(messages).toEqual([
      'j: onResult failed: Error: sync_run insert failed',
      'k: onResult did not finish in 5 s',
    ]);
  });

  it('keeps the schedule fields of the spec', async () => {
    const job = isolatedJob({
      name: 'x',
      runOnStart: true,
      intervalMs: () => 7,
      maxRunMs: () => MINUTE,
      minEarlyGapMs: 9,
      run: () => Promise.resolve(),
    });
    expect(job).toMatchObject({ name: 'x', runOnStart: true, minEarlyGapMs: 9 });
    await expect(job.intervalMs()).resolves.toBe(7);
    const plain = isolatedJob({
      name: 'y',
      intervalMs: () => 7,
      maxRunMs: () => MINUTE,
      run: () => Promise.resolve(),
    });
    expect(plain.runOnStart).toBe(false);
    expect('minEarlyGapMs' in plain).toBe(false);
  });
});
