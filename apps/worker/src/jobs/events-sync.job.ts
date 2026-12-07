import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { datomsMode, type DatomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import { SYNC_WARNING_METRIC, type EventsSyncWarning } from '@nexus/shared';
import { WORKER_CONFIG, type WorkerConfig } from '../config/env.js';
import { DB } from '../db/database.module.js';
import { loadEventPrivacy } from '../events/event-resolver.js';
import { EventsRunner } from '../events/events-runner.js';
import { eventsCallsAllowed, loadEventsSettings } from '../events/events-settings.js';
import { EventsStateStore } from '../events/events-state.js';
import { EventsStore } from '../events/events-store.js';
import { Metrics } from '../observability/metrics.js';
import { isSharedAuthFailure } from '../poll/live-poller.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';
import { CatalogueSyncJob, SOURCE_CONNECTOR, SOURCE_MODE } from './catalogue-sync.job.js';
import { DatomsAuthGate } from './datoms-auth-gate.js';
import { WorkerConnector } from './worker-connector.js';

export const EVENTS_SYNC_JOB_NAME = 'events-sync';
const FALLBACK_INTERVAL_MS = 60_000;

/**
 * The events-sync job (ADR 0015, D21-03f): every `events.poll_interval_seconds` times the events budget slow-down
 * (`slowdownFactor('events')` only, never the bulk group), leader only, never overlapping (the scheduler guarantees
 * both). It only wires things; the rules are in `events/events-runner.ts`.
 *
 * - Uses the worker's ONE connector handle (`WorkerConnector`), shared with the other DATOMS jobs.
 * - A 401 (or a 403 from the Asset List or bulk endpoint) trips the shared `DatomsAuthGate`; an events 403 never does:
 *   it switches off only this job (`events_forbidden`), which tries again every `events.forbidden_retry_minutes`.
 * - Outside prod a live worker reads events only with `DATOMS_EVENTS_NONPROD=true` (logged once at boot).
 */
@Injectable()
export class EventsSyncJob implements OnModuleInit {
  private readonly logger = new Logger('EventsSync');
  readonly runner: EventsRunner;
  private readonly callsAllowed: boolean;
  private firstRunQueued = false;
  private lastInvalidKeys = '';
  private lastInvalidPrivacy = '';

  constructor(
    @Inject(DB) db: Database,
    @Inject(SOURCE_CONNECTOR) private readonly connector: WorkerConnector,
    private readonly metrics: Metrics,
    private readonly scheduler: SchedulerService,
    private readonly catalogue: CatalogueSyncJob,
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Optional() @Inject(SOURCE_MODE) private readonly mode: DatomsMode = datomsMode(process.env),
    @Optional() private readonly authGate?: DatomsAuthGate,
  ) {
    this.callsAllowed = eventsCallsAllowed(config.appEnv, mode, config.eventsNonProd);
    const state = new EventsStateStore(db);
    this.runner = new EventsRunner({
      connector,
      store: new EventsStore(db, connector.sourceSystem),
      state,
      settings: () =>
        loadEventsSettings(db, (keys) => {
          const k = keys.join(',');
          if (k === this.lastInvalidKeys) return;
          this.lastInvalidKeys = k;
          // Key names only: the stored values are never echoed.
          this.logger.warn(JSON.stringify({ event: 'nexus.events.settings_invalid', keys }));
        }),
      privacy: () =>
        loadEventPrivacy(db, (key) => {
          if (key === this.lastInvalidPrivacy) return;
          this.lastInvalidPrivacy = key;
          this.logger.warn(JSON.stringify({ event: 'nexus.events.privacy_invalid', setting: key }));
        }),
      now: () => state.now(),
      mode,
      callsAllowed: this.callsAllowed,
      slowdown: () => connector.slowdownFactor('events'),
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
    // Logged once at boot (D21-03d security re-check): whether this worker may read live events outside prod.
    this.logger.log(
      JSON.stringify({
        event: 'nexus.datoms.events_nonprod',
        appEnv: this.config.appEnv,
        mode: this.mode,
        optIn: this.config.eventsNonProd,
        callsAllowed: this.callsAllowed,
      }),
    );
    // The first run follows the first catalogue sync (events link to known assets); the timer is the fallback.
    this.catalogue.onCompleted(() => {
      if (this.firstRunQueued) return;
      this.firstRunQueued = true;
      void this.scheduler.runNow(EVENTS_SYNC_JOB_NAME);
    });
    this.scheduler.register({
      name: EVENTS_SYNC_JOB_NAME,
      runOnStart: false,
      intervalMs: () => this.intervalMs(),
      run: async (signal) => {
        await this.run(signal);
      },
    });
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.authGate?.paused) return; // a 401 in another DATOMS job: shared pause (L7)
    // budget.max_share is re-read at the start of EVERY tick (ADR 0005, docs/07 section 4 item 18).
    await this.connector.refreshBudgetShare('events_sync');
    try {
      await this.runner.run(signal);
    } catch (error) {
      if (isSharedAuthFailure(error)) {
        this.authGate?.trip();
        this.logger.error(
          'DATOMS refused the credentials (401): every DATOMS job pauses for 15 minutes; fix the key',
        );
        this.metrics.increment(SYNC_WARNING_METRIC, { code: 'datoms_auth', job: 'events_sync' });
        return; // already recorded in sync_run; not a scheduler failure
      }
      throw error;
    }
  }

  private async intervalMs(): Promise<number> {
    if (this.authGate?.paused) return Math.max(this.authGate.remainingMs, 1_000);
    try {
      return await this.runner.nextIntervalMs();
    } catch {
      return FALLBACK_INTERVAL_MS;
    }
  }

  /** Nexus operational warning, not a DATOMS event: a named log event and a metric (S8-02). Codes and counts only. */
  private onWarning(w: EventsSyncWarning): void {
    this.logger.warn(JSON.stringify({ event: SYNC_WARNING_METRIC, job: 'events_sync', ...w }));
    this.metrics.increment(SYNC_WARNING_METRIC, { code: w.code, job: 'events_sync' });
  }
}
