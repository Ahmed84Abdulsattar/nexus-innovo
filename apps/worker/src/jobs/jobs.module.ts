import { Logger, Module } from '@nestjs/common';
import { createDatomsConnector, datomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { SYNC_WARNING_METRIC } from '@nexus/shared';
import { ApiCallLog, CursorPageSizeStore } from '../budget/api-call-store.js';
import { WORKER_CONFIG, type WorkerConfig } from '../config/env.js';
import { DB } from '../db/database.module.js';
import { LoggingMetrics, Metrics } from '../observability/metrics.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';
import { DatomsAuthGate } from './datoms-auth-gate.js';
import { AssetStateJob } from './asset-state.job.js';
import { BimSourceSyncJob } from './bim-source-sync/bim-source-sync.job.js';
import { MODEL_SOURCE } from './bim-source-sync/bim-source-steps.js';
import { CatalogueSyncJob, SOURCE_CONNECTOR, SOURCE_MODE } from './catalogue-sync.job.js';
import { EventsSyncJob } from './events-sync.job.js';
import { LivePollJob } from './live-poll.job.js';
import { MaintenanceJob } from './maintenance.job.js';
import { ModuleFreshnessStep } from './module-freshness.step.js';
import { RollupJob } from './rollup.job.js';
import { WorkerConnector } from './worker-connector.js';

/** Messages from the DATOMS client go to the Nest logger (endpoint, status, credits; never the token). */
const connectorLogger = new Logger('DatomsClient');

@Module({
  providers: [
    { provide: Metrics, useClass: LoggingMetrics },
    SchedulerService,
    { provide: DatomsAuthGate, useFactory: (): DatomsAuthGate => new DatomsAuthGate() },
    { provide: SOURCE_MODE, useFactory: () => datomsMode(process.env) },
    // Every DATOMS call is written to integration.api_call and read back at start (L3).
    {
      provide: ApiCallLog,
      inject: [DB],
      useFactory: (db: Database): ApiCallLog => new ApiCallLog(db),
    },
    {
      provide: SOURCE_CONNECTOR,
      inject: [DB, Metrics, WORKER_CONFIG, ApiCallLog],
      useFactory: (
        db: Database,
        metrics: Metrics,
        config: WorkerConfig,
        calls: ApiCallLog,
      ): WorkerConnector =>
        // Built on first use, with the share read from core.setting at the start of each job (ADR 0005).
        new WorkerConnector(
          async () =>
            (
              await db
                .selectFrom('core.setting')
                .select('value')
                .where('key', '=', 'budget.max_share')
                .executeTakeFirst()
            )?.value,
          (maxShare) => {
            const handle = createDatomsConnector({
              env: process.env,
              maxShare,
              // The ceiling is applied inside the budget tracker too, not only when the setting is read.
              maxShareCeiling: config.maxShareCeiling,
              // Q5: the contract allowance, validated at start-up (config/env.ts); undefined = no monthly bound.
              ...(config.monthlyCreditAllowance !== undefined
                ? { monthlyAllowance: config.monthlyCreditAllowance }
                : {}),
              callStore: calls,
              pageSizes: new CursorPageSizeStore(db),
              log: {
                info: (m, f) => connectorLogger.log(f ? `${m} ${JSON.stringify(f)}` : m),
                warn: (m, f) => connectorLogger.warn(f ? `${m} ${JSON.stringify(f)}` : m),
                error: (m, f) => connectorLogger.error(f ? `${m} ${JSON.stringify(f)}` : m),
              },
            });
            new Logger('Connector').log(`DATOMS connector ready (${handle.mode})`);
            return handle;
          },
          new Logger('Connector'),
          config.maxShareCeiling,
          (setting, ceiling, job) => {
            new Logger('Connector').warn(
              JSON.stringify({ event: 'nexus.datoms.budget_share_clamped', setting, ceiling, job }),
            );
            metrics.increment(SYNC_WARNING_METRIC, { code: 'budget_share_clamped', job });
          },
        ),
    },
    ModuleFreshnessStep,
    CatalogueSyncJob,
    LivePollJob,
    AssetStateJob,
    MaintenanceJob,
    RollupJob,
    EventsSyncJob,
    // P2-28: the model source catalogue sync. No model source is wired yet (the connector of P2-29 needs the
    // AUTODESK_* service account, and its factory fails start-up without one), so the
    // job does not register and nothing calls outside. Wiring it is replacing this provider with the connector's
    // factory (connector and request budget); the steps of P2-50 and P2-39 are given with BIM_SOURCE_SYNC_STEPS.
    // P2-51's zones step, once a room reader exists, goes LAST in afterVersions: withZoneStep(afterVersions, zones).
    // P2-48b's shape fill, once a shape reader exists (Q678, Q681), goes right after model-sync, beside the zones:
    // createShapeFillStep({ reader, maxDistanceM: config.spatialMaxShapeDistanceM }), slotted into the steps' factory.
    { provide: MODEL_SOURCE, useValue: null },
    BimSourceSyncJob,
  ],
  exports: [
    CatalogueSyncJob,
    LivePollJob,
    AssetStateJob,
    MaintenanceJob,
    RollupJob,
    EventsSyncJob,
    BimSourceSyncJob,
    SchedulerService,
  ],
})
export class JobsModule {}
