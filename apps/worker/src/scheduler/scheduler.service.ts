import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { LeaderElection } from '../leader/leader-election.js';
import { LEADER } from '../leader/leader.module.js';
import { WorkerHeartbeat } from '../observability/heartbeat.js';
import { Metrics } from '../observability/metrics.js';
import { Scheduler, type ScheduledJob } from './scheduler.js';

/**
 * Nest wrapper around `Scheduler`: jobs register in `onModuleInit`, the schedule starts once every
 * module is up (with the heartbeat line of the worker), and before shutdown (so before the database pool closes) it stops, waits for a running job and gives the leader lock back.
 */
@Injectable()
export class SchedulerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly scheduler: Scheduler;
  private readonly heartbeat: WorkerHeartbeat;

  constructor(
    @Inject(LEADER) private readonly leader: LeaderElection,
    metrics: Metrics,
  ) {
    const logger = new Logger('Scheduler');
    this.scheduler = new Scheduler({
      ensureLeader: () => this.leader.ensureLeader(),
      leaderSignal: () => this.leader.signal,
      // While a job runs, prove every 15 s that the lock session is alive (L3).
      heartbeat: () => this.leader.ensureLeader(),
      logger: {
        log: (m) => logger.log(m),
        warn: (m) => logger.warn(m),
        error: (m) => logger.error(m),
      },
    });
    // The worker's health signal: one line a minute with the leader state (Q292).
    this.heartbeat = new WorkerHeartbeat({
      metrics,
      isLeader: () => this.leader.isLeader,
      runningJobs: () => this.scheduler.runningJobs(),
    });
  }

  register(job: ScheduledJob): void {
    this.scheduler.register(job);
  }

  requestEarly(name: string): ReturnType<Scheduler['requestEarly']> {
    return this.scheduler.requestEarly(name);
  }

  runNow(name: string): ReturnType<Scheduler['runNow']> {
    return this.scheduler.runNow(name);
  }

  onApplicationBootstrap(): void {
    this.scheduler.start();
    this.heartbeat.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.scheduler.stop();
    await this.scheduler.idle();
    await this.leader.release();
    // A last line with leader false, so the log shows a clean stop and not a silent one.
    this.heartbeat.stop();
    this.heartbeat.beat();
  }
}
