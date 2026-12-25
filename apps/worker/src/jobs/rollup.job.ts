import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { SYNC_WARNING_METRIC, type RollupDetails, type RollupWarning } from '@nexus/shared';
import { DB } from '../db/database.module.js';
import { shortTx } from '../db/tx.js';
import { Metrics } from '../observability/metrics.js';
import { DEFAULT_POLL_SECONDS } from '../poll/poll-settings.js';
import { loadRollupSettings, runRollupTick, safeRollupError } from '../rollup/rollup-runner.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';
import { LivePollJob } from './live-poll.job.js';

export const ROLLUP_JOB_NAME = 'rollup';

/**
 * The rollup job (S4-01, ADR 0007): once at start-up (catch-up after a restart), then every poll interval,
 * leader only and never overlapping (the scheduler guarantees both). Each tick refreshes the CLOSED 5-minute
 * buckets that are due, the closed hours and Dubai days built from them, and the closed buckets that got a
 * late packet. About once an hour it also looks for late packets no poll listed (Q57). It only wires things; the
 * rules are in `rollup/rollup-runner.ts`. A tick that did nothing writes no `sync_run` row.
 */
@Injectable()
export class RollupJob implements OnModuleInit {
  private readonly logger = new Logger('Rollup');

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly metrics: Metrics,
    private readonly scheduler: SchedulerService,
    @Optional() private readonly poll?: LivePollJob,
  ) {}

  onModuleInit(): void {
    this.scheduler.register({
      name: ROLLUP_JOB_NAME,
      runOnStart: true,
      intervalMs: async () => {
        try {
          return (await loadRollupSettings(this.db)).intervalSeconds * 1000;
        } catch {
          return DEFAULT_POLL_SECONDS * 1000;
        }
      },
      run: async (signal) => {
        await this.run(signal);
      },
    });
  }

  async run(signal: AbortSignal, now?: () => number): Promise<RollupDetails | null> {
    const startedAt = new Date(now ? now() : Date.now());
    let details: RollupDetails | undefined;
    try {
      const result = await runRollupTick(
        {
          db: this.db,
          ...(now ? { now } : {}),
          ...(this.poll ? { pollStartedAt: () => this.poll!.poller.inFlightSince } : {}),
          onWarning: (w) => this.onWarning(w),
        },
        signal,
      );
      details = result.details;
      if (result.idle) return null;
      await this.record(startedAt, now, signal, {
        status: details.warnings.length > 0 ? 'partial' : 'ok',
        details,
        itemsWritten: result.itemsWritten,
        lagSeconds: result.lagSeconds,
      });
      this.logger.log(
        `rollup ${details.warnings.length > 0 ? 'partial' : 'ok'}: buckets ${details.buckets} ` +
          `(+${details.lateBuckets} late, ${details.repairBuckets ?? 0} found by the repair), ` +
          `hours ${details.hours}, days ${details.days}, ` +
          `rows ${result.itemsWritten}, pending late ${details.pendingLate}, ` +
          `${details.budgetReached ? 'budget reached, ' : ''}${details.durationMs} ms`,
      );
      return details;
    } catch (error) {
      // The leader lock was lost: no further write, the next leader goes on from the saved place.
      if (signal.aborted) throw error;
      await this.record(startedAt, now, signal, {
        status: 'failed',
        details: undefined,
        itemsWritten: 0,
        lagSeconds: null,
        error: { message: safeRollupError(error) },
      }).catch(() => undefined);
      throw error;
    }
  }

  private async record(
    startedAt: Date,
    now: (() => number) | undefined,
    signal: AbortSignal,
    run: {
      status: 'ok' | 'partial' | 'failed';
      details: RollupDetails | undefined;
      itemsWritten: number;
      lagSeconds: number | null;
      error?: { message: string };
    },
  ): Promise<void> {
    await shortTx(this.db, signal, (trx) =>
      trx
        .insertInto('integration.sync_run')
        .values({
          source_system: 'nexus',
          job: 'rollup',
          started_at: startedAt,
          finished_at: new Date(now ? now() : Date.now()),
          status: run.status,
          items_read: 0,
          items_written: run.itemsWritten,
          lag_seconds: run.lagSeconds,
          details: run.details ? JSON.stringify(run.details) : null,
          error: run.error ? JSON.stringify(run.error) : null,
        })
        .execute(),
    );
  }

  /** Nexus operational warning, not a DATOMS alert: a named log event and a metric (S8-02). */
  private onWarning(w: RollupWarning): void {
    this.logger.warn(JSON.stringify({ event: SYNC_WARNING_METRIC, job: 'rollup', ...w }));
    this.metrics.increment(SYNC_WARNING_METRIC, { code: w.code, job: 'rollup' });
  }
}
