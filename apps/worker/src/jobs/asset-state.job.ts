import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { datomsMode, type DatomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { DB } from '../db/database.module.js';
import { loadAssetListSeconds, subsetForWrites } from '../poll/poll-settings.js';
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
 * `poll.asset_list_interval_seconds` (300 s) and right after each catalogue sync. Leader only, never
 * overlapping. One list walk costs one request per 1,000 assets and no bulk credits; the Asset List
 * allows 60 requests per rolling minute per API key and organisation, and the budget tracker counts them in
 * their own window.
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
    // Status and location are read once the catalogue knows the assets.
    catalogue.onCompleted(() => void this.scheduler.runNow(ASSET_STATE_JOB_NAME));
  }

  onModuleInit(): void {
    this.scheduler.register({
      name: ASSET_STATE_JOB_NAME,
      // The first run follows the first catalogue sync (onCompleted); the timer is only the cadence.
      runOnStart: false,
      intervalMs: async () => {
        try {
          return (await loadAssetListSeconds(this.db)) * 1000;
        } catch {
          return 300_000;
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
