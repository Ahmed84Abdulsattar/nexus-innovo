import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { datomsMode, type DatomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { DB } from '../db/database.module.js';
import { loadAssetListSeconds } from '../poll/poll-settings.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';
import { runAssetStateSync } from '../state/asset-state.js';
import { CatalogueSyncJob, SOURCE_CONNECTOR, SOURCE_MODE } from './catalogue-sync.job.js';
import { WorkerConnector } from './worker-connector.js';

export const ASSET_STATE_JOB_NAME = 'asset-state';

/**
 * Status and location from the DATOMS Asset List (S3-03, ADR 0013), every
 * `poll.asset_list_interval_seconds` (300 s) and right after each catalogue sync. Leader only, never
 * overlapping. One list walk costs one request per 1,000 assets and no bulk credits; the Asset List
 * allows 60 requests per 60 s per IP and the budget tracker counts them in their own window.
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
    await this.connector.refreshBudgetShare('asset_state');
    const r = await runAssetStateSync({
      db: this.db,
      connector: this.connector,
      mode: this.mode,
      ...(signal ? { signal } : {}),
    });
    this.logger.log(
      `asset state: seen ${r.details.seen}, status changed ${r.details.statusChanged}, ` +
        `location changed ${r.details.locationChanged}, new labels ${r.details.newStatusLabels}, ` +
        `unknown ${r.details.unknown}`,
    );
  }
}
