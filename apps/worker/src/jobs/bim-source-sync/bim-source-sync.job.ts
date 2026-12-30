import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { BIM_SOURCE_SYNC_JOB, SYNC_WARNING_METRIC } from '@nexus/shared';
import { isolatedJob, type JobRunContext, type JobRunResult } from '../../common/job-runner.js';
import { DB } from '../../db/database.module.js';
import { Metrics } from '../../observability/metrics.js';
import { SchedulerService } from '../../scheduler/scheduler.service.js';
import { loadBimSourceSettings } from './bim-source-settings.js';
import {
  BIM_SOURCE_SYNC_STEPS,
  MODEL_SOURCE,
  type BimSourceSyncSteps,
  type ModelSource,
} from './bim-source-steps.js';
import { BimSourceStore } from './bim-source-store.js';
import {
  runBimSourceSync,
  type BimSourceSyncMemory,
  type BimSourceSyncOutcome,
} from './bim-source-sync.js';

/** The scheduler's name of the job (`job.bim-source-sync.max_run_seconds`). `sync_run.job` is `bim_source_sync`. */
export const BIM_SOURCE_SYNC_JOB_NAME = 'bim-source-sync';
/**
 * P2-OSS: the scheduler's name of the same job for the Forge bucket source (`OssBimSourceSyncJob`). Its own timer
 * and leader check; its `sync_run` rows carry `autodesk_oss`. The settings (`bim.source_*`) are shared.
 */
export const BIM_SOURCE_SYNC_OSS_JOB_NAME = 'bim-source-sync-oss';
const STEP_NAME = /^[a-z0-9_-]{1,64}$/;

/**
 * The model source catalogue sync (P2-28). It only wires things: the model source, the steps of other tasks, the
 * settings and the schedule. The rules are in `runBimSourceSync`.
 *
 * - **No connector, no job.** The job registers only when a model source (`MODEL_SOURCE`) AND its steps
 *   (`BIM_SOURCE_SYNC_STEPS`, `createBimSourceSyncSteps`) are provided (Q706). `jobs.module.ts` gives both only when
 *   the five `AUTODESK_*` variables are set; without them nothing runs and nothing calls outside. No setting and
 *   no environment variable can put a synthetic source here (ADR 0020 decision 15).
 * - **Isolated** (`isolatedJob`, docs/07b section 5): its own timer, no overlap, a timeout on every call, a maximum
 *   run time, and the scheduler's leader check before every run. It never delays the 60-second DATOMS poll.
 * - It runs once at start, then every `bim.source_poll_minutes`.
 * - **A deploy kill switch (Q717):** with `core.source_system.enabled` false for the source, a run is skipped before
 *   any call: one info line, no `sync_run` row. The five `AUTODESK_*` variables are the real gate; the migration
 *   `0038_autodesk_source_enabled` sets the source enabled.
 */
@Injectable()
export class BimSourceSyncJob implements OnModuleInit {
  private readonly logger = new Logger('BimSourceSync');
  private readonly memory: BimSourceSyncMemory = { budgetRestored: false };
  /** The scheduler's name of this instance (one instance per model source, P2-OSS). */
  protected readonly jobName: string = BIM_SOURCE_SYNC_JOB_NAME;

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly metrics: Metrics,
    private readonly scheduler: SchedulerService,
    @Optional() @Inject(MODEL_SOURCE) private readonly source?: ModelSource | null,
    @Optional() @Inject(BIM_SOURCE_SYNC_STEPS) private readonly steps?: BimSourceSyncSteps | null,
  ) {
    for (const step of [
      this.steps?.link,
      this.steps?.markTracked,
      ...(this.steps?.afterVersions ?? []),
    ]) {
      if (step && !STEP_NAME.test(step.name)) {
        throw new Error('bim-source-sync: a step name is lower case letters, digits, _ or -');
      }
    }
  }

  /** True when a model source and its steps are configured, so the job is on the schedule. */
  get enabled(): boolean {
    return (
      this.source !== undefined &&
      this.source !== null &&
      this.steps !== undefined &&
      this.steps !== null
    );
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log(
        this.source
          ? `${this.jobName} is not registered: the model source has no steps`
          : `${this.jobName} is not registered: no model source connector is configured`,
      );
      return;
    }
    this.scheduler.register(
      isolatedJob({
        name: this.jobName,
        runOnStart: true,
        intervalMs: async () => (await loadBimSourceSettings(this.db)).pollMinutes * 60_000,
        maxRunMs: async () => (await loadBimSourceSettings(this.db)).maxRunSeconds * 1000,
        run: async (ctx) => {
          await this.run(ctx);
        },
        onResult: (result) => this.onResult(result),
        onReportError: (message) => this.logger.warn(message),
      }),
    );
  }

  /** One run. null: the source is switched off in `core.source_system` (Q717), and nothing was called. */
  async run(ctx: JobRunContext): Promise<BimSourceSyncOutcome | null> {
    if (!this.source) throw new Error('bim-source-sync: no model source connector is configured');
    const sourceSystem = this.source.connector.sourceSystem;
    if (!(await new BimSourceStore(this.db, sourceSystem, ctx.signal).sourceEnabled())) {
      this.logger.log(
        `bim source sync skipped: the source system ${sourceSystem} is not enabled (core.source_system)`,
      );
      return null;
    }
    const outcome = await runBimSourceSync(
      {
        db: this.db,
        source: this.source,
        ...(this.steps ? { steps: this.steps } : {}),
        memory: this.memory,
        // The name of the error only: a message of a source or of the database can carry details.
        onError: (where, error) =>
          this.logger.warn(
            JSON.stringify({ event: 'nexus.bim_source.error', where, error: errorName(error) }),
          ),
      },
      ctx,
    );
    const { details } = outcome;
    this.logger.log(
      `bim source sync ${outcome.status}: projects ${details.projects.listed ? `listed ${details.projects.seen}` : 'not due'}, ` +
        `walks ${details.walks.done} of ${details.walks.due} (complete ${details.walks.complete}), ` +
        `items +${details.walks.inserted} ~${details.walks.updated} -${details.walks.retired}, ` +
        `versions of ${details.versions.read} of ${details.versions.files} files (+${details.versions.inserted}), ` +
        `calls ${details.calls}, warnings ${details.warnings.length}`,
    );
    for (const warning of details.warnings) {
      this.metrics.increment(SYNC_WARNING_METRIC, { code: warning.code, job: BIM_SOURCE_SYNC_JOB });
    }
    return outcome;
  }

  /**
   * A run that ended `completed` or `partial` wrote its own `sync_run` row. One that threw, or that ignored its
   * abort, is recorded here as failed, with cleaned text only. A cancelled or skipped tick writes nothing: after
   * the leader lock is lost this process must not write.
   */
  private async onResult(result: JobRunResult): Promise<void> {
    this.metrics.increment('nexus.job.run', { job: BIM_SOURCE_SYNC_JOB, status: result.status });
    if ((result.status !== 'failed' && result.status !== 'abandoned') || !this.source) return;
    const startedAt = new Date(result.startedAt);
    await new BimSourceStore(this.db, this.source.connector.sourceSystem).writeSyncRun({
      startedAt,
      finishedAt: new Date(result.startedAt + result.durationMs),
      status: 'failed',
      itemsRead: 0,
      itemsWritten: 0,
      apiCalls: 0,
      error: (result.error ?? 'failed').slice(0, 300),
    });
  }
}

/** An error's name only. */
function errorName(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(error.name)
    ? error.name
    : 'Error';
}

/** Injection token of the Forge bucket source (P2-OSS): null when `AUTODESK_OSS_BUCKETS` is not set. */
export const OSS_MODEL_SOURCE = Symbol('OSS_MODEL_SOURCE');
/** Injection token of the Forge bucket source's steps (with the model-translate step first). */
export const OSS_BIM_SOURCE_SYNC_STEPS = Symbol('OSS_BIM_SOURCE_SYNC_STEPS');

/**
 * P2-OSS: `bim-source-sync` for the Forge bucket source (`autodesk_oss`, ADR 0027): the same job and rules, its own
 * source, steps and schedule name. Not registered without `AUTODESK_OSS_BUCKETS`; skipped like Forma when
 * `core.source_system.enabled` is false for `autodesk_oss` (the kill switch, Q717).
 */
@Injectable()
export class OssBimSourceSyncJob extends BimSourceSyncJob {
  protected override readonly jobName: string = BIM_SOURCE_SYNC_OSS_JOB_NAME;

  constructor(
    @Inject(DB) db: Database,
    metrics: Metrics,
    scheduler: SchedulerService,
    @Optional() @Inject(OSS_MODEL_SOURCE) source?: ModelSource | null,
    @Optional() @Inject(OSS_BIM_SOURCE_SYNC_STEPS) steps?: BimSourceSyncSteps | null,
  ) {
    super(db, metrics, scheduler, source, steps);
  }
}
