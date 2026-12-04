import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { datomsMode, type DatomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { DB } from '../db/database.module.js';
import {
  DEFAULT_ASSET_LIST_SECONDS,
  MIN_ASSET_LIST_SECONDS,
  loadAssetListSeconds,
  subsetForWrites,
} from '../poll/poll-settings.js';
import { WORKER_CONFIG, type WorkerConfig } from '../config/env.js';
import { isSharedAuthFailure } from '../poll/live-poller.js';
import { DatomsAuthGate } from './datoms-auth-gate.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';
import { runAssetStateSync } from '../state/asset-state.js';
import { CatalogueSyncJob, SOURCE_CONNECTOR, SOURCE_MODE } from './catalogue-sync.job.js';
import { WorkerConnector } from './worker-connector.js';

export const ASSET_STATE_JOB_NAME = 'asset-state';

/**
 * Status and location from the DATOMS Asset List (S3-03, ADR 0013), every
 * `poll.asset_list_interval_seconds` (60 s since D21-02, Q54) and soon after each catalogue sync. Leader only,
 * never overlapping. One list walk costs one request per 1,000 assets and no bulk credits; the Asset List
 * allows 60 requests per rolling minute per API key and organisation, and the budget tracker counts them in
 * their own window.
 *
 * Budget at 20,000 assets (20 pages a walk): walks start at least 60 s apart (the regular run comes one interval
 * after the last one FINISHED, and the run after a catalogue sync is an early run with a 60 s gap after the last
 * start), so the walks use about 20 of the 60 list requests a minute; the minute with the hourly catalogue walk
 * (20 more) peaks near 40, under the 90% wait line (54). Under the 0.1 share of local runs (cap 6) one walk a
 * minute fits up to 5,000 assets; a larger fleet waits or skips through the budget tracker, never over the cap.
 */
@Injectable()
export class AssetStateJob implements OnModuleInit {
  private readonly logger = new Logger('AssetState');

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(SOURCE_CONNECTOR) private readonly connector: WorkerConnector,
    private readonly scheduler: SchedulerService,
    catalogue: CatalogueSyncJob,
    @Optional() @Inject(SOURCE_MODE) private readonly mode: DatomsMode = datomsMode(process.env),
    @Optional() @Inject(WORKER_CONFIG) private readonly config?: WorkerConfig,
    @Optional() private readonly authGate?: DatomsAuthGate,
  ) {
    // Status and location are read once the catalogue knows the assets: an early run, at least
    // MIN_ASSET_LIST_SECONDS after the last start, so a regular walk that just ran is not repeated in the same
    // minute as the catalogue walk (both count against the 60 per minute list limit).
    catalogue.onCompleted(() => void this.scheduler.requestEarly(ASSET_STATE_JOB_NAME));
  }

  onModuleInit(): void {
    this.scheduler.register({
      name: ASSET_STATE_JOB_NAME,
      // The first run follows the first catalogue sync (onCompleted); the timer is only the cadence.
      runOnStart: false,
      minEarlyGapMs: MIN_ASSET_LIST_SECONDS * 1000,
      intervalMs: async () => {
        try {
          return (await loadAssetListSeconds(this.db)) * 1000;
        } catch {
          return DEFAULT_ASSET_LIST_SECONDS * 1000;
        }
      },
      run: async (signal) => {
        await this.run(signal);
      },
    });
  }

  async run(signal?: AbortSignal): Promise<void> {
    if (this.authGate?.paused) {
      this.logger.warn(
        'asset state skipped: DATOMS refused the credentials, waiting (shared pause)',
      );
      return;
    }
    await this.connector.refreshBudgetShare('asset_state');
    // Outside prod a live run only writes for the subset (L7).
    const subset = this.config
      ? await subsetForWrites(this.db, this.config.appEnv, this.mode)
      : null;
    let r;
    try {
      r = await runAssetStateSync({
        db: this.db,
        connector: this.connector,
        mode: this.mode,
        subset,
        onSettingInvalid: (setting) =>
          this.logger.warn(JSON.stringify({ event: 'nexus.sync.setting_invalid', setting })),
        onLabelsCapped: (n) =>
          this.logger.warn(
            JSON.stringify({
              event: 'nexus.sync.warning',
              job: 'asset_state',
              code: 'status_labels_capped',
              skipped: n,
            }),
          ),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (isSharedAuthFailure(error)) this.authGate?.trip();
      throw error;
    }
    this.logger.log(
      `asset state: seen ${r.details.seen}, status changed ${r.details.statusChanged}, ` +
        `location changed ${r.details.locationChanged}, new labels ${r.details.newStatusLabels}, ` +
        `unknown ${r.details.unknown}`,
    );
  }
}
