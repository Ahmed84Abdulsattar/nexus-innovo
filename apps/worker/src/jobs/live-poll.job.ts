import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { datomsMode, type DatomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { SYNC_WARNING_METRIC, type LivePollWarning } from '@nexus/shared';
import { ApiCallLog } from '../budget/api-call-store.js';
import { WORKER_CONFIG, type WorkerConfig } from '../config/env.js';
import { DB } from '../db/database.module.js';
import { Metrics } from '../observability/metrics.js';
import { LivePoller, isSharedAuthFailure } from '../poll/live-poller.js';
import { DEFAULT_POLL_SECONDS } from '../poll/poll-settings.js';
import { PollStore } from '../poll/poll-store.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';
import { DatomsAuthGate } from './datoms-auth-gate.js';
import { CatalogueSyncJob, SOURCE_CONNECTOR, SOURCE_MODE } from './catalogue-sync.job.js';
import { ModuleFreshnessStep } from './module-freshness.step.js';
import { WorkerConnector } from './worker-connector.js';

export const LIVE_POLL_JOB_NAME = 'live-poll';

/**
 * The live poll job (S3-03): every `poll.interval_seconds` (60 s) times the budget slow-down, leader
 * only, never overlapping (the scheduler guarantees both). It only wires things; the rules are in
 * `poll/live-poller.ts`. The scheduler's per-term `signal` aborts a running tick when the lock is lost.
 */
@Injectable()
export class LivePollJob implements OnModuleInit {
  private readonly logger = new Logger('LivePoll');
  readonly poller: LivePoller;
  private firstPollQueued = false;

  constructor(
    @Inject(DB) db: Database,
    @Inject(SOURCE_CONNECTOR) private readonly connector: WorkerConnector,
    private readonly metrics: Metrics,
    private readonly scheduler: SchedulerService,
    private readonly catalogue: CatalogueSyncJob,
    @Inject(WORKER_CONFIG) config: WorkerConfig,
    private readonly calls: ApiCallLog,
    @Optional() @Inject(SOURCE_MODE) mode: DatomsMode = datomsMode(process.env),
    @Optional() private readonly authGate?: DatomsAuthGate,
    @Optional() private readonly freshness?: ModuleFreshnessStep,
  ) {
    this.poller = new LivePoller({
      db,
      store: new PollStore(db, connector.sourceSystem),
      connector,
      mode,
      appEnv: config.appEnv,
      // The bulk group only: events usage must never slow the live poll (D21-03b security review M4).
      slowdown: () => connector.slowdownFactor('bulk'),
      fleetSize: (n) => connector.setFleetSize(n),
      usage: () => {
        const u = this.calls.drain();
        return { bulkCalls: u.bulkCalls, bulkCredits: u.bulkCredits };
      },
      requestEarlyCatalogue: (n) => this.catalogue.requestEarlyRun(n),
      onWarning: (w) => this.onWarning(w),
      log: {
        log: (m) => this.logger.log(m),
        warn: (m) => this.logger.warn(m),
        error: (m) => this.logger.error(m),
      },
    });
  }

  onModuleInit(): void {
    this.catalogue.onCompleted(() => {
      if (this.firstPollQueued) return;
      this.firstPollQueued = true;
      void this.scheduler.runNow(LIVE_POLL_JOB_NAME);
    });
    this.scheduler.register({
      name: LIVE_POLL_JOB_NAME,
      // The first poll follows the first catalogue sync (it needs the assets); the timer is the fallback.
      runOnStart: false,
      intervalMs: () => this.intervalMs(),
      run: async (signal) => {
        await this.run(signal);
      },
    });
  }

  async run(signal: AbortSignal): Promise<void> {
    // The source this tick read to its end; null until a poll ends `ok`.
    const read: { source: string | null } = { source: null };
    try {
      await this.poll(signal, read);
    } finally {
      // The module-freshness step (P2-03): one statement over what is stored, after EVERY tick, also one that was
      // paused, skipped or failed (an asset an admin moved still changes which modules a project has). It calls no
      // source and never throws.
      await this.freshness?.runAfter('live_poll', { checkedSource: read.source, signal });
    }
  }

  private async poll(signal: AbortSignal, read: { source: string | null }): Promise<void> {
    if (this.authGate?.paused) return; // another DATOMS job was refused: shared pause (L7)
    // budget.max_share is re-read at the start of EVERY tick (ADR 0005, L4).
    await this.connector.refreshBudgetShare('live_poll');
    try {
      const result = await this.poller.run(signal);
      this.authGate?.clear();
      const d = result.details;
      this.logger.log(
        `poll ${result.status}: mode ${d.requestMode}, requested ${d.requested}, rows ${d.rows}, ` +
          `written ${d.written}, unchanged ${d.unchanged}, unknown ${d.unknownIds}, ` +
          `slowdown x${d.slowdown}, ${d.durationMs} ms`,
      );
      if (result.status === 'ok') read.source = this.connector.sourceSystem;
    } catch (error) {
      if (isSharedAuthFailure(error)) {
        this.authGate?.trip();
        this.logger.error(
          'DATOMS refused the credentials (401/403): polling pauses for 15 minutes; fix the key',
        );
        this.metrics.increment(SYNC_WARNING_METRIC, { code: 'datoms_auth', job: 'live_poll' });
        return; // already recorded in sync_run; not a scheduler failure
      }
      throw error;
    }
  }

  private async intervalMs(): Promise<number> {
    if (this.authGate?.paused) return Math.max(this.authGate.remainingMs, 1_000);
    try {
      return (await this.poller.nextIntervalSeconds()) * 1000;
    } catch {
      return DEFAULT_POLL_SECONDS * 1000;
    }
  }

  /** Nexus operational warning, not a DATOMS alert: a named log event and a metric (S8-02). */
  private onWarning(w: LivePollWarning): void {
    this.logger.warn(JSON.stringify({ event: SYNC_WARNING_METRIC, job: 'live_poll', ...w }));
    this.metrics.increment(SYNC_WARNING_METRIC, { code: w.code, job: 'live_poll' });
  }
}
