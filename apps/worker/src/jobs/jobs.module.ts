import { Logger, Module } from '@nestjs/common';
import {
  createAutodeskShapeReader,
  ossBuildingNameOf,
  type AutodeskFormaConnector,
  OSS_MODEL_FILE_TYPES,
  type AutodeskOssConnector,
} from '@nexus/connectors-autodesk-forma';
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
import {
  AUTODESK_CONNECTOR,
  AUTODESK_OSS_CONNECTOR,
  AUTODESK_SHARED,
  autodeskModelSource,
  createWorkerAutodeskConnector,
  createWorkerAutodeskShared,
  createWorkerOssConnector,
  ossModelSource,
  type WorkerAutodeskShared,
} from './bim-source-sync/autodesk-model-source.js';
import { createBimSourceSyncSteps } from './bim-source-sync/bim-source-sync-steps.factory.js';
import {
  BimSourceSyncJob,
  OSS_BIM_SOURCE_SYNC_STEPS,
  OSS_MODEL_SOURCE,
  OssBimSourceSyncJob,
} from './bim-source-sync/bim-source-sync.job.js';
import {
  BIM_SOURCE_SYNC_STEPS,
  MODEL_SOURCE,
  type BimSourceSyncSteps,
  type ModelSource,
} from './bim-source-sync/bim-source-steps.js';
import { CatalogueSyncJob, SOURCE_CONNECTOR, SOURCE_MODE } from './catalogue-sync.job.js';
import { EventsSyncJob } from './events-sync.job.js';
import { LivePollJob } from './live-poll.job.js';
import { MaintenanceJob } from './maintenance.job.js';
import { ModuleFreshnessStep } from './module-freshness.step.js';
import { RollupJob } from './rollup.job.js';
import { WorkerConnector } from './worker-connector.js';

/** Messages from the DATOMS client go to the Nest logger (endpoint, status, credits; never the token). */
const connectorLogger = new Logger('DatomsClient');

/**
 * The production steps of `bim-source-sync` (createBimSourceSyncSteps), or none with no Autodesk source. P2-48c
 * (Q764): the shape fill gets the Autodesk shape reader ONLY when the source is configured AND
 * `AUTODESK_SHAPE_READER_ENABLED=true`. The setting stays false until the spike P2-41a has confirmed the transform to
 * WGS 84 (`shape-transform.ts` of the connector, Q681); with it false the list is the one of P2-INTEG-W.
 */
export function workerBimSourceSyncSteps(
  connector: AutodeskFormaConnector | null,
  config: WorkerConfig,
): BimSourceSyncSteps | null {
  if (!connector) return null;
  return createBimSourceSyncSteps(connector, {
    ...(config.autodeskShapeReaderEnabled === true
      ? { shapeReader: createAutodeskShapeReader(connector) }
      : {}),
    ...(config.spatialMaxShapeDistanceM !== undefined
      ? { shape: { maxDistanceM: config.spatialMaxShapeDistanceM } }
      : {}),
  });
}

/**
 * P2-OSS: the steps of `bim-source-sync` for the Forge bucket source (ADR 0027), or none without it. The same list
 * as Forma's, with the model-translate step first of `afterVersions` (`levels-plans` then reads only versions whose
 * conversion is ready), the building named by the key's folder (`ossBuildingNameOf`), and the shape fill on the same
 * switch as Forma's (`AUTODESK_SHAPE_READER_ENABLED`).
 */
export function workerOssBimSourceSyncSteps(
  connector: AutodeskOssConnector | null,
  config: WorkerConfig,
): BimSourceSyncSteps | null {
  if (!connector) return null;
  return createBimSourceSyncSteps(connector, {
    translate: { translator: connector.translator, listing: connector },
    // Review L7: Revit and IFC are models of this source (one per building: `several_models_for_building`).
    modelFileTypes: OSS_MODEL_FILE_TYPES,
    modelSync: { buildingName: (file) => ossBuildingNameOf(file.path) },
    ...(config.autodeskShapeReaderEnabled === true
      ? { shapeReader: createAutodeskShapeReader(connector) }
      : {}),
    ...(config.spatialMaxShapeDistanceM !== undefined
      ? { shape: { maxDistanceM: config.spatialMaxShapeDistanceM } }
      : {}),
  });
}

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
    // P2-28: the model source catalogue sync (Q706). The Autodesk connector is built only when the five AUTODESK_*
    // variables are set (config/env.ts; some but not all refuses the start-up). With none: no connector, no model
    // source, no steps, and the job is not registered, so nothing calls outside.
    // ONE sign-in client and ONE request budget for both Autodesk sources (P2-OSS, review M2): the conversion
    // order's scopes only with buckets set.
    {
      provide: AUTODESK_SHARED,
      inject: [WORKER_CONFIG],
      useFactory: (config: WorkerConfig): WorkerAutodeskShared | null =>
        createWorkerAutodeskShared(config.autodesk, config.autodeskOss !== undefined),
    },
    {
      provide: AUTODESK_CONNECTOR,
      inject: [WORKER_CONFIG, AUTODESK_SHARED],
      useFactory: (
        config: WorkerConfig,
        shared: WorkerAutodeskShared | null,
      ): AutodeskFormaConnector | null => createWorkerAutodeskConnector(config.autodesk, shared),
    },
    {
      provide: MODEL_SOURCE,
      inject: [AUTODESK_CONNECTOR],
      useFactory: (connector: AutodeskFormaConnector | null): ModelSource | null =>
        connector ? autodeskModelSource(connector) : null,
    },
    // The production steps in the order of one run (workerBimSourceSyncSteps). The shape fill only with
    // AUTODESK_SHAPE_READER_ENABLED=true (Q764); no room reader exists yet (Q506), so no zones step.
    {
      provide: BIM_SOURCE_SYNC_STEPS,
      inject: [AUTODESK_CONNECTOR, WORKER_CONFIG],
      useFactory: workerBimSourceSyncSteps,
    },
    BimSourceSyncJob,
    // P2-OSS: the Forge bucket source (ADR 0027). Only with AUTODESK_OSS_BUCKETS (and the five AUTODESK_*); without
    // it no connector, no source, no steps, and the job is not registered.
    {
      provide: AUTODESK_OSS_CONNECTOR,
      inject: [WORKER_CONFIG, AUTODESK_SHARED],
      useFactory: (
        config: WorkerConfig,
        shared: WorkerAutodeskShared | null,
      ): AutodeskOssConnector | null => createWorkerOssConnector(shared, config.autodeskOss),
    },
    {
      provide: OSS_MODEL_SOURCE,
      inject: [AUTODESK_OSS_CONNECTOR],
      useFactory: (connector: AutodeskOssConnector | null): ModelSource | null =>
        connector ? ossModelSource(connector) : null,
    },
    {
      provide: OSS_BIM_SOURCE_SYNC_STEPS,
      inject: [AUTODESK_OSS_CONNECTOR, WORKER_CONFIG],
      useFactory: workerOssBimSourceSyncSteps,
    },
    OssBimSourceSyncJob,
  ],
  exports: [
    CatalogueSyncJob,
    LivePollJob,
    AssetStateJob,
    MaintenanceJob,
    RollupJob,
    EventsSyncJob,
    BimSourceSyncJob,
    OssBimSourceSyncJob,
    SchedulerService,
  ],
})
export class JobsModule {}
