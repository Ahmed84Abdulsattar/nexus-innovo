import { sanitizeErrorText } from '@nexus/connectors-core';
import { MAX_TIMER_MS, type ScheduledJob } from '../scheduler/scheduler.js';

/**
 * Job isolation for the phase 2 sources (ADR 0020 decision 14, docs/07b-other-sources.md section 5): one slow or
 * hanging source must never delay another job, above all the 60 s DATOMS poll.
 *
 * `isolatedJob(spec)` turns a job body into a `ScheduledJob` for the existing scheduler. The scheduler already
 * gives every job its own timer, the leader check before each run and the leader heartbeat while it runs; this
 * adds what a job that talks to a slow source needs:
 *
 * | Rule             | How                                                                                         |
 * |------------------|---------------------------------------------------------------------------------------------|
 * | Own schedule     | The job's own `intervalMs`, on its own scheduler timer. No job waits for another.           |
 * | No overlap       | A body that is still running is never started again, even after the runner gave up on it.   |
 * | Per-call timeout | `context.call(fn)` gives `fn` an `AbortSignal` and rejects at the timeout, whatever `fn` does. |
 * | Maximum run time | At the limit the run's signal aborts. The body keeps what is complete and returns: `partial`. |
 * | Never stuck      | A body that ignores the abort is abandoned after a grace time, so the scheduler is free again. |
 *
 * The DATOMS jobs (catalogue-sync, live-poll, asset-state, events-sync, rollup, maintenance) do not use this:
 * their behaviour is unchanged.
 *
 * What it cannot do: stop code that blocks the event loop (a long synchronous loop). Nothing in one Node process
 * can. Connectors do I/O only; anything heavy is done page by page with an `await` between pages.
 */

/** Default timeout of one outbound call (05 section 5.2). */
export const DEFAULT_CALL_TIMEOUT_MS = 10_000;
/** The suggested timeout of a file download (05 section 5.2). Pass it to `context.call`. */
export const DOWNLOAD_CALL_TIMEOUT_MS = 60_000;
/** How long a body gets to stop after its signal aborted, before the runner abandons it. */
export const DEFAULT_ABORT_GRACE_MS = 5_000;
/** The shortest maximum run time: a smaller setting is raised to this. */
export const MIN_MAX_RUN_MS = 1_000;

/**
 * How one tick ended.
 * - `completed`: the body returned within its time.
 * - `partial`: the maximum run time was reached and the body stopped. What it finished is kept; it goes on next tick.
 * - `cancelled`: the leader lock was lost or the worker is shutting down, and the body stopped.
 * - `failed`: the body threw.
 * - `abandoned`: the body did not stop within the grace time after its signal aborted. It may still be running.
 * - `skipped_overlap`: an abandoned body of an earlier tick is still running, so this tick did not start one. Once
 *   that has lasted three ticks in a row AND 5 minutes by default (`stuckAfterMs`) since the body was abandoned,
 *   the run also throws
 *   `JobStuckError`, so the scheduler logs an error: one time per stuck body, not on every tick.
 */
export type JobRunStatus =
  'completed' | 'partial' | 'cancelled' | 'failed' | 'abandoned' | 'skipped_overlap';

export interface JobRunResult {
  job: string;
  status: JobRunStatus;
  startedAt: number;
  durationMs: number;
  /** The limit this run had; absent when no body was started. */
  maxRunMs?: number;
  /** `skipped_overlap` only: how many ticks in a row were skipped, this one included. */
  consecutiveSkips?: number;
  /** Cleaned text (`sanitizeErrorText`): safe for a log line and for `sync_run.error`. */
  error?: string;
}

export interface JobCallOptions {
  /**
   * Default: the job's `callTimeoutMs`. When the run has less time left than this, the run's limit ends the call
   * (with `JobRunTimeoutError`), not a call timeout.
   */
  timeoutMs?: number;
}

export interface JobRunContext {
  /**
   * Aborts when the maximum run time is reached, when the leader lock is lost and at shutdown. Check it between
   * pages and batches, and pass it to anything that waits (`RequestBudget.acquire`, a database call).
   */
  readonly signal: AbortSignal;
  /**
   * Epoch ms at which the run's time ends. FOR DISPLAY ONLY (a log line, `sync_run.details`): the wall clock can
   * step. To decide how much time is left, use `remainingMs()`.
   */
  readonly deadlineAt: number;
  /** Milliseconds left of the run's time, 0 or more. */
  remainingMs(): number;
  /** True once the maximum run time was reached: stop, keep what is complete, record a partial run. */
  readonly timedOut: boolean;
  /**
   * One outbound call with a timeout. `fn` gets a signal that aborts at the timeout and whenever the run's signal
   * aborts; pass it to the connector. The returned promise ALWAYS settles by then: it rejects with
   * `JobCallTimeoutError`, or with the run's abort reason, even when `fn` ignores its signal.
   *
   * The timeout covers `fn` until its promise settles. Read a stream to its end INSIDE `fn` (a download and its
   * storing are one call, with the download timeout); a stream handed out of `fn` is no longer watched.
   */
  call<T>(fn: (signal: AbortSignal) => Promise<T>, options?: JobCallOptions): Promise<T>;
}

export interface IsolatedJobSpec {
  /** Stable name, for logs, `trigger` and `sync_run.job`. */
  name: string;
  /** Default false: the first run is one interval after start. */
  runOnStart?: boolean;
  /**
   * The job's own interval. Read after every run, so a changed setting applies to the next wait. A read that does
   * not answer within the call timeout fails, and the scheduler tries again in a minute.
   */
  intervalMs: () => number | Promise<number>;
  /**
   * The maximum run time (`<job>.max_run_seconds` x 1000). Read at the start of every run, within the call
   * timeout: a read that fails or hangs fails the run before any body starts.
   */
  maxRunMs: () => number | Promise<number>;
  /** Default timeout of `context.call`. Default 10 s. */
  callTimeoutMs?: number;
  /** Default 5 s. */
  abortGraceMs?: number;
  /**
   * How long an abandoned body must have gone on before the job is reported as stuck (`JobStuckError`), beside
   * the three skipped ticks in a row. Default 5 minutes: a job with a short interval is not called stuck for a
   * stop that is only slow.
   */
  stuckAfterMs?: number;
  /** As `ScheduledJob.minEarlyGapMs`. */
  minEarlyGapMs?: number;
  run: (context: JobRunContext) => Promise<void>;
  /**
   * Called once per tick with how it ended, `skipped_overlap` included, so the job can count it (a metric, a
   * `sync_run` row). Awaited for at most 5 s; an error in it is swallowed after `onReportError`.
   */
  onResult?: (result: JobRunResult) => void | Promise<void>;
  /** `onResult` threw or timed out. Message only. */
  onReportError?: (message: string) => void;
  /**
   * The clock, for tests. Default: `Date.now` for the times that are reported (`startedAt`, `deadlineAt`) and
   * `performance.now` for every length of time (what is left of the run, `durationMs`, how long a body has been
   * abandoned), so a step of the wall clock never shortens or stretches a run. When given, it is used for both.
   */
  now?: () => number;
}

/** One call ran longer than its timeout. Recognised by `name`. */
export class JobCallTimeoutError extends Error {
  override readonly name = 'JobCallTimeoutError';
  constructor(readonly timeoutMs: number) {
    super(`the call did not answer within ${timeoutMs} ms`);
  }
}

/** The run reached its maximum run time. The reason of the run's signal, and of calls cut by it. */
export class JobRunTimeoutError extends Error {
  override readonly name = 'JobRunTimeoutError';
  constructor(
    readonly job: string,
    readonly maxRunMs: number,
  ) {
    super(`${job}: the maximum run time of ${maxRunMs} ms was reached`);
  }
}

/** The run was stopped from outside: the leader lock was lost, or the worker is shutting down. */
export class JobCancelledError extends Error {
  override readonly name = 'JobCancelledError';
  constructor(readonly job: string) {
    super(`${job}: the run was cancelled (leader lock lost or shutdown)`);
  }
}

/** The body did not stop within the grace time after its signal aborted. Thrown to the scheduler, which logs it. */
export class JobAbandonedError extends Error {
  override readonly name = 'JobAbandonedError';
  constructor(
    readonly job: string,
    readonly stoppedBy: 'max_run_time' | 'cancelled',
  ) {
    super(`${job}: the run ignored its abort signal (${stoppedBy}) and was abandoned`);
  }
}

/**
 * An abandoned body is still running after three skipped ticks in a row and the stuck time (5 minutes by default):
 * the job is stuck. Thrown to the scheduler, which logs it at error level, ONCE per stuck body: the later ticks are
 * still skipped and counted (`skipped_overlap`), without another error line.
 */
export class JobStuckError extends Error {
  override readonly name = 'JobStuckError';
  constructor(
    readonly job: string,
    readonly consecutiveSkips: number,
  ) {
    super(`${job}: an abandoned run is still going, ${consecutiveSkips} ticks skipped in a row`);
  }
}

const REPORT_TIMEOUT_MS = 5_000;
/** Skipped ticks in a row from which the job can be reported as stuck. */
export const STUCK_AFTER_SKIPS = 3;
/** The shortest time since the body was abandoned before the job is reported as stuck. */
export const DEFAULT_STUCK_AFTER_MS = 5 * 60_000;

/**
 * A timer length within what `setTimeout` takes. A value that is not a finite number (NaN from a broken setting,
 * Infinity) is refused: silently turning it into the shortest or the longest time would hide the mistake.
 */
function clampTimer(ms: number, min: number, what: string): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError(`${what} is not a finite number of milliseconds`);
  }
  return Math.min(MAX_TIMER_MS, Math.max(min, Math.floor(ms)));
}

/** A timer as a promise that can be cleared. `unref` keeps a waiting timer from holding the process open. */
function timer(ms: number): { promise: Promise<void>; clear: () => void } {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => {
    handle = setTimeout(resolve, ms);
    handle.unref?.();
  });
  return { promise, clear: () => clearTimeout(handle) };
}

/** Resolves when the signal aborts (at once when it already has). `stop` removes the listener. */
function aborted(signal: AbortSignal): { promise: Promise<void>; stop: () => void } {
  let listener: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    listener = () => resolve();
    signal.addEventListener('abort', listener, { once: true });
  });
  return {
    promise,
    stop: () => {
      if (listener) signal.removeEventListener('abort', listener);
    },
  };
}

/**
 * Wraps a job body with the isolation rules. Register the result with `SchedulerService.register`, like any job.
 * The returned `run` resolves for `completed`, `partial`, `cancelled` and `skipped_overlap`, and throws for
 * `failed` (the body's own error), `abandoned` (`JobAbandonedError`) and, once per stuck body, the tick that finds
 * the job stuck (`JobStuckError`): the scheduler logs a thrown run as failed, at error level.
 */
export function isolatedJob(spec: IsolatedJobSpec): ScheduledJob {
  /** The wall clock: only for the times that are reported. */
  const now = spec.now ?? Date.now;
  /** A clock that never jumps: for every length of time. Not an epoch time. */
  const tick = spec.now ?? ((): number => performance.now());
  const callTimeoutMs = clampTimer(
    spec.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    1,
    'callTimeoutMs',
  );
  const abortGraceMs = clampTimer(spec.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS, 0, 'abortGraceMs');
  const stuckAfterMs = clampTimer(spec.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS, 0, 'stuckAfterMs');
  /**
   * The body of an abandoned run that has not settled yet. While it is set, no new body starts. It is state of
   * THIS process, kept for as long as the process lives: it starts empty after a restart (the old process and its
   * body are gone), but it is NOT cleared when the leader lock is lost. The body may still be running here, so if
   * this process becomes leader again its ticks are still skipped until the body really ends. Another instance
   * is kept out by the leader lock, not by this.
   */
  let zombie: Promise<void> | undefined;
  /** When the body was abandoned, on the `tick` clock. */
  let abandonedAt = 0;
  /** True once this abandoned body was reported as stuck: one error line per stuck body. */
  let stuckReported = false;
  /** Ticks in a row that found the abandoned body still running. */
  let consecutiveSkips = 0;

  const report = async (result: JobRunResult): Promise<void> => {
    if (!spec.onResult) return;
    const limit = timer(REPORT_TIMEOUT_MS);
    try {
      const reported = Promise.resolve().then(() => spec.onResult?.(result));
      reported.catch(() => {}); // a late rejection after the limit must not become an unhandled one
      const outcome = await Promise.race([
        reported.then(() => 'done' as const),
        limit.promise.then(() => 'timeout' as const),
      ]);
      if (outcome === 'timeout')
        spec.onReportError?.(`${spec.name}: onResult did not finish in 5 s`);
    } catch (error) {
      spec.onReportError?.(`${spec.name}: onResult failed: ${sanitizeErrorText(error)}`);
    } finally {
      limit.clear();
    }
  };

  const run = async (leaderSignal: AbortSignal): Promise<void> => {
    const startedAt = now();
    const startedTick = tick();
    if (zombie) {
      consecutiveSkips += 1;
      await report({
        job: spec.name,
        status: 'skipped_overlap',
        startedAt,
        durationMs: 0,
        consecutiveSkips,
      });
      // One or two skipped ticks, or a few minutes, are a slow stop. Both more ticks AND more time mean the job
      // is stuck: say so at error level (the scheduler logs a thrown run as an error), one time for this body.
      // Every later tick is still skipped and reported to `onResult`, so the count goes on without a log flood.
      if (
        !stuckReported &&
        consecutiveSkips >= STUCK_AFTER_SKIPS &&
        tick() - abandonedAt >= stuckAfterMs
      ) {
        stuckReported = true;
        throw new JobStuckError(spec.name, consecutiveSkips);
      }
      return;
    }
    consecutiveSkips = 0;

    if (leaderSignal.aborted) {
      await report({ job: spec.name, status: 'cancelled', startedAt, durationMs: 0 });
      return;
    }

    let maxRunMs: number;
    try {
      // Reading a setting is a call like any other: it may not hang the job.
      maxRunMs = clampTimer(
        await settle(() => spec.maxRunMs(), callTimeoutMs),
        MIN_MAX_RUN_MS,
        'maxRunMs',
      );
    } catch (error) {
      await report({
        job: spec.name,
        status: 'failed',
        startedAt,
        durationMs: Math.round(tick() - startedTick),
        error: sanitizeErrorText(error),
      });
      throw error;
    }

    // The limit may have been read from the database, and that takes time: the lock can be gone by now. No body
    // is started then.
    if (leaderSignal.aborted) {
      await report({
        job: spec.name,
        status: 'cancelled',
        startedAt,
        durationMs: Math.round(tick() - startedTick),
        maxRunMs,
      });
      return;
    }

    const controller = new AbortController();
    // The run's time starts HERE, after the limit was read (that read is awaited and can take time), and on the
    // same tick the limit timer below is armed. A deadline counted from `startedAt` would lie before that timer
    // fires, and a call cut to "what is left of the run" would end with a call timeout while the run goes on.
    const deadlineAt = now() + maxRunMs;
    // The same moment on the clock that never jumps: what is left of the run is counted on this one.
    const deadlineTick = tick() + maxRunMs;
    const limit = timer(maxRunMs);
    let timedOut = false;
    const onLeaderAbort = (): void => controller.abort(new JobCancelledError(spec.name));
    leaderSignal.addEventListener('abort', onLeaderAbort, { once: true });

    const context: JobRunContext = {
      signal: controller.signal,
      deadlineAt,
      remainingMs: () => Math.max(0, deadlineTick - tick()),
      get timedOut() {
        return timedOut;
      },
      // async: a bad `timeoutMs` rejects the call, it does not throw past the caller's `.catch`.
      call: async (fn, options) =>
        callWithTimeout(
          fn,
          controller.signal,
          options?.timeoutMs === undefined
            ? callTimeoutMs
            : clampTimer(options.timeoutMs, 1, 'timeoutMs'),
          () => deadlineTick - tick(),
        ),
    };

    // The body never rejects into the void: its outcome is kept as a value.
    type Settled = { ok: true } | { ok: false; error: unknown };
    const body: Promise<Settled> = Promise.resolve()
      .then(() => spec.run(context))
      .then(
        (): Settled => ({ ok: true }),
        (error: unknown): Settled => ({ ok: false, error }),
      );

    const stop = aborted(controller.signal);
    const result: JobRunResult = {
      job: spec.name,
      status: 'completed',
      startedAt,
      durationMs: 0,
      maxRunMs,
    };
    let failed = false;
    let toThrow: unknown;
    try {
      const first = await Promise.race([
        body,
        limit.promise.then(() => 'limit' as const),
        stop.promise.then(() => 'stopped' as const),
      ]);

      if (typeof first === 'object') {
        if (!first.ok) {
          result.status = 'failed';
          result.error = sanitizeErrorText(first.error);
          failed = true;
          toThrow = first.error;
        }
      } else {
        // The time is up, or the run was stopped from outside. Tell the body, then give it the grace time.
        const cause = first === 'limit' && !leaderSignal.aborted ? 'max_run_time' : 'cancelled';
        if (cause === 'max_run_time') {
          timedOut = true;
          controller.abort(new JobRunTimeoutError(spec.name, maxRunMs));
        } else if (!controller.signal.aborted) {
          controller.abort(new JobCancelledError(spec.name));
        }
        const grace = timer(abortGraceMs);
        const settled = await Promise.race([body, grace.promise.then(() => 'grace' as const)]);
        grace.clear();
        if (settled === 'grace') {
          result.status = 'abandoned';
          const abandoned = new JobAbandonedError(spec.name, cause);
          result.error = sanitizeErrorText(abandoned);
          failed = true;
          toThrow = abandoned;
          // No overlap, even now: the next ticks are skipped until this body really ends.
          const pending = body.then(() => {
            if (zombie === pending) zombie = undefined;
          });
          zombie = pending;
          abandonedAt = tick();
          stuckReported = false;
        } else {
          result.status = cause === 'max_run_time' ? 'partial' : 'cancelled';
          // A body that stops by throwing the abort reason is a normal stop; another error is worth a line.
          if (!settled.ok && settled.error !== controller.signal.reason) {
            result.error = sanitizeErrorText(settled.error);
          }
        }
      }
    } finally {
      limit.clear();
      stop.stop();
      leaderSignal.removeEventListener('abort', onLeaderAbort);
      // Whatever happened, nothing started by this run may go on calling the source.
      if (!controller.signal.aborted) controller.abort(new JobCancelledError(spec.name));
    }

    result.durationMs = Math.round(tick() - startedTick);
    await report(result);
    if (failed) throw toThrow;
  };

  return {
    name: spec.name,
    runOnStart: spec.runOnStart ?? false,
    // The scheduler waits for the interval before it sets the next timer: a read that hangs would end the schedule.
    intervalMs: () => settle(() => spec.intervalMs(), callTimeoutMs),
    run,
    ...(spec.minEarlyGapMs !== undefined ? { minEarlyGapMs: spec.minEarlyGapMs } : {}),
  };
}

/** The value of `read`, or a `JobCallTimeoutError` when it does not settle in time. For settings reads. */
async function settle<T>(read: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  const limit = timer(timeoutMs);
  const work = Promise.resolve().then(read);
  work.catch(() => {});
  try {
    return await Promise.race([
      work,
      limit.promise.then((): never => {
        throw new JobCallTimeoutError(timeoutMs);
      }),
    ]);
  } finally {
    limit.clear();
  }
}

/**
 * Runs `fn` with a signal that aborts at the timeout and when `runSignal` aborts. Settles by then even when `fn`
 * never does.
 *
 * When what is left of the run is not longer than the call's own timeout, NO call timer is armed: the run's limit
 * comes first, and the run's abort ends the call with `JobRunTimeoutError`. One clock decides, so a call is never
 * reported as "the source did not answer" when in truth the run's time was up.
 */
async function callWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  runSignal: AbortSignal,
  ms: number,
  remainingMs: () => number,
): Promise<T> {
  runSignal.throwIfAborted();
  const controller = new AbortController();
  // The placeholder never settles and holds no timer: it only keeps the race below the same shape. It cannot
  // leak, because the run's own limit timer (armed with `maxRunMs`, on the same clock that never jumps as
  // `remainingMs`) fires first and settles the race.
  const limit =
    remainingMs() > ms ? timer(ms) : { promise: new Promise<void>(() => {}), clear() {} };
  const stop = aborted(runSignal);
  const work = Promise.resolve().then(() => fn(controller.signal));
  work.catch(() => {}); // a rejection after the race was lost must not become an unhandled one
  try {
    return await Promise.race([
      work,
      limit.promise.then((): never => {
        throw new JobCallTimeoutError(ms);
      }),
      stop.promise.then((): never => {
        throw runSignal.reason instanceof Error ? runSignal.reason : new Error('aborted');
      }),
    ]);
  } catch (error) {
    controller.abort(error);
    throw error;
  } finally {
    limit.clear();
    stop.stop();
  }
}
