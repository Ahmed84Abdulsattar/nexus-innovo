import type { Metrics } from './metrics.js';

/** The name of the heartbeat line (the alert rule searches for it; infra alert-signals.test.mjs checks it). */
export const WORKER_HEARTBEAT_METRIC = 'nexus.worker.heartbeat';
/** One line a minute: small in the log, and an alert window of 10 minutes sees about ten of them. */
export const WORKER_HEARTBEAT_MS = 60_000;

export interface HeartbeatOptions {
  metrics: Metrics;
  /** True while this process holds the leader lock (as of its last check; every job run checks it). */
  isLeader: () => boolean;
  /** Names of the jobs that are running right now. */
  runningJobs: () => string[];
  intervalMs?: number;
  now?: () => number;
}

/**
 * The health signal of the worker (Q292). The worker has no HTTP address, so it says "I am alive" in its log:
 * `{"metric":"nexus.worker.heartbeat","value":1,"leader":"true","running":1,"uptimeSeconds":120}` once a
 * minute, from the first second on.
 *
 * - No line for some minutes: the process is down or its event loop is stuck.
 * - Lines with `"leader":"false"` only: workers run, but none holds the leader lock, so nothing is synced.
 * - `running` stays above 0 with the same uptime growing: a job hangs.
 * The line holds no job data, ids or addresses.
 */
export class WorkerHeartbeat {
  private timer: ReturnType<typeof setInterval> | undefined;
  private startedAt: number;
  private readonly now: () => number;

  constructor(private readonly options: HeartbeatOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.startedAt = this.now();
    this.beat();
    this.timer = setInterval(() => this.beat(), this.options.intervalMs ?? WORKER_HEARTBEAT_MS);
    // The scheduler's own timers keep the process alive; the heartbeat must not hold a stopping one.
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Never throws: a heartbeat problem must not touch the jobs. */
  beat(): void {
    try {
      this.options.metrics.increment(WORKER_HEARTBEAT_METRIC, {
        leader: this.options.isLeader() ? 'true' : 'false',
        running: this.options.runningJobs().length,
        uptimeSeconds: Math.max(0, Math.round((this.now() - this.startedAt) / 1000)),
      });
    } catch {
      /* the next beat tries again */
    }
  }
}
