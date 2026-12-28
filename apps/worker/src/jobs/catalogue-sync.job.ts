import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { runCatalogueSync } from '@nexus/connectors-core';
import { datomsMode, type DatomsMode } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import {
  SYNC_WARNING_METRIC,
  type CatalogueSyncDetails,
  type CatalogueWarning,
} from '@nexus/shared';
import { KyselyCatalogueRepository } from '../catalogue/kysely-catalogue.repository.js';
import { loadCatalogueSettings } from '../catalogue/catalogue-settings.js';
import { DB } from '../db/database.module.js';
import { Metrics } from '../observability/metrics.js';
import { WorkerConnector } from './worker-connector.js';
import { WORKER_CONFIG, type WorkerConfig } from '../config/env.js';
import { assertLiveScope, loadSubset } from '../poll/poll-settings.js';
import { DatomsAuthGate } from './datoms-auth-gate.js';
import { ModuleFreshnessStep } from './module-freshness.step.js';
import { isSharedAuthFailure } from '../poll/live-poller.js';
import { scopeConnector } from './scoped-connector.js';
import { SchedulerService } from '../scheduler/scheduler.service.js';

/** Injection token of the source connector (the worker only ever sees the interface). */
export const SOURCE_CONNECTOR = Symbol('SOURCE_CONNECTOR');

export const SOURCE_MODE = Symbol('SOURCE_MODE');

export const CATALOGUE_JOB_NAME = 'catalogue-sync';
/** Early runs (unknown ids seen by the poll) are at least this far apart (docs/07 section 5). */
export const CATALOGUE_EARLY_GAP_MS = 5 * 60_000;
const FALLBACK_INTERVAL_MS = 60 * 60_000;

/**
 * The catalogue sync job (docs/07 section 5): on start, then every `catalogue.interval_minutes`
 * (hourly), plus early when the poll sees ids the catalogue does not know (at most once per 5 min).
 * It only wires things: the connector, the Kysely repository, the settings and the schedule. The
 * rules live in `runCatalogueSync` (packages/connectors/core).
 */
@Injectable()
export class CatalogueSyncJob implements OnModuleInit {
  private readonly logger = new Logger('CatalogueSync');
  private readonly repo: KyselyCatalogueRepository;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(SOURCE_CONNECTOR) private readonly connector: WorkerConnector,
    private readonly metrics: Metrics,
    private readonly scheduler: SchedulerService,
    @Optional() @Inject(SOURCE_MODE) private readonly mode: DatomsMode = datomsMode(process.env),
    @Optional() @Inject(WORKER_CONFIG) private readonly config?: WorkerConfig,
    @Optional() private readonly authGate?: DatomsAuthGate,
    @Optional() private readonly freshness?: ModuleFreshnessStep,
  ) {
    this.repo = new KyselyCatalogueRepository(db);
  }

  onModuleInit(): void {
    this.scheduler.register({
      name: CATALOGUE_JOB_NAME,
      runOnStart: true,
      minEarlyGapMs: CATALOGUE_EARLY_GAP_MS,
      intervalMs: () => this.intervalMs(),
      run: async (signal) => {
        await this.run(signal);
      },
    });
  }

  private readonly completed: (() => void)[] = [];

  /** Called after every successful run (the asset-state job reads status and location right after the catalogue). */
  onCompleted(listener: () => void): void {
    this.completed.push(listener);
  }

  /** For the live poll (S3-03): call when bulk rows named assets that are not in the catalogue. */
  requestEarlyRun(unknownIds: number): void {
    const result = this.scheduler.requestEarly(CATALOGUE_JOB_NAME);
    this.logger.log(`early catalogue sync requested (${unknownIds} unknown ids): ${result}`);
  }

  async run(signal?: AbortSignal): Promise<CatalogueSyncDetails> {
    try {
      return await this.sync(signal);
    } finally {
      // The module-freshness step (P2-03), after every run, also a refused or failed one: assets were added, moved
      // or retired, so a project may gain or lose a module. The sync reads no telemetry, so no source counts as
      // checked and `last_checked_at` is left alone. The step never throws.
      await this.freshness?.runAfter('catalogue_sync', {
        checkedSource: null,
        ...(signal ? { signal } : {}),
      });
    }
  }

  private async sync(signal?: AbortSignal): Promise<CatalogueSyncDetails> {
    // budget.max_share is re-read at the start of EVERY job (ADR 0005).
    if (this.authGate?.paused) {
      this.logger.warn(
        'catalogue sync skipped: DATOMS refused the credentials, waiting (shared pause)',
      );
      return Promise.reject(new Error('DATOMS credentials refused: all DATOMS jobs are paused'));
    }
    await this.connector.refreshBudgetShare('catalogue_sync');
    const settings = await loadCatalogueSettings(
      this.db,
      (v) => this.warnInterval(v),
      (keys) =>
        this.logger.warn(
          // Key names only: the stored value is not echoed. The safe default is used instead.
          JSON.stringify({ event: 'nexus.linking.settings_invalid', keys }),
        ),
      (keys) =>
        this.logger.warn(
          // Key names only. An invalid catalogue.sites_enabled reads as false (no site list call).
          JSON.stringify({ event: 'nexus.catalogue.sites_settings_invalid', keys }),
        ),
    );
    // Outside prod a live run only sees the subset (L7, ADR 0005). A live run without a config is treated as non-prod
    // (fail closed). Without a subset list it refuses to run, like the live poll (assertLiveScope): an unscoped walk
    // would be complete and could retire assets and sites of the real organisation (D21-06e security review M1).
    const nonProdLive = this.mode === 'live' && this.config?.appEnv !== 'prod';
    const subset = nonProdLive ? await loadSubset(this.db) : null;
    if (nonProdLive && subset === null) {
      // Recorded like any failed run (integration health shows it), then refused: nothing is read or written.
      const at = new Date();
      await this.repo.writeSyncRun(this.connector.sourceSystem, {
        job: 'catalogue_sync',
        startedAt: at,
        finishedAt: at,
        status: 'failed',
        itemsRead: 0,
        itemsWritten: 0,
        error: { message: 'live run outside prod without poll.subset_external_ids: refused' },
      });
      assertLiveScope(this.config?.appEnv ?? 'dev', this.mode, subset, 'catalogue sync');
    }
    // Belt and braces: in a non-prod live run the connector is ALWAYS scoped (an empty list keeps nothing and is
    // forced incomplete), never the unscoped one.
    const connector = nonProdLive ? scopeConnector(this.connector, subset ?? []) : this.connector;
    let details: CatalogueSyncDetails;
    try {
      ({ details } = await runCatalogueSync({
        connector,
        repo: signal ? this.repo.withSignal(signal) : this.repo,
        settings: settings.retire,
        mode: this.mode,
        ...(signal ? { signal } : {}),
        onWarning: (w) => this.onWarning(w),
      }));
    } catch (error) {
      if (isSharedAuthFailure(error)) this.authGate?.trip();
      throw error;
    }
    this.logger.log(
      `catalogue sync done: seen ${details.seen} of ${details.total ?? 'unknown'}, complete=${details.complete}, ` +
        `inserted ${details.inserted}, updated ${details.updated}, retired ${details.retired}, ` +
        (details.sites
          ? `sites ${details.sites.state} (listed ${details.sites.listed}, inserted ${details.sites.inserted}, ` +
            `updated ${details.sites.updated}, retired ${details.sites.retired}), `
          : '') +
        (details.linking
          ? `links retired ${details.linking.linksRetired ?? 0}, projects retired ${details.linking.projectsRetired ?? 0}, `
          : '') +
        `warnings ${details.warnings.length}`,
    );
    if (details.sites) await this.noteSitesState(details.sites.state);
    for (const listener of this.completed) listener();
    return details;
  }

  /**
   * The site step's state is kept in `integration.cursor` (`datoms` / `catalogue_sites`) and written only when it
   * changes, so `nexus.datoms.sites_forbidden` is logged once per change (a key without the sites permission would
   * otherwise log every hour). The `sites_forbidden` warning itself is still in every run's details and metric.
   * Bookkeeping only: a failure here is logged and never fails the run.
   */
  private async noteSitesState(state: string): Promise<void> {
    const sys = this.connector.sourceSystem;
    try {
      const before = await this.repo.loadSitesState(sys);
      if (before === state) return;
      await this.repo.saveSitesState(sys, state, new Date());
      if (state === 'forbidden') {
        this.logger.warn(
          JSON.stringify({
            event: 'nexus.datoms.sites_forbidden',
            // A fixed text: nothing from the response.
            detail:
              'DATOMS refused the site list (403): the key lacks the sites read permission (Q77). ' +
              'Sites come from the asset list; nothing is retired.',
          }),
        );
      } else if (before === 'forbidden') {
        this.logger.log(JSON.stringify({ event: 'nexus.datoms.sites_forbidden_cleared', state }));
      }
    } catch (error) {
      this.logger.warn(
        JSON.stringify({ event: 'nexus.catalogue.sites_state_unsaved', error: errorName(error) }),
      );
    }
  }

  private warnInterval(configured: unknown): void {
    this.logger.warn(
      JSON.stringify({
        event: 'nexus.catalogue.interval_invalid',
        setting: 'catalogue.interval_minutes',
        // A number only: the stored value is not echoed.
        configuredType: typeof configured,
        usedMinutes: 60,
      }),
    );
  }

  private async intervalMs(): Promise<number> {
    try {
      return (await loadCatalogueSettings(this.db, (v) => this.warnInterval(v))).intervalMs;
    } catch {
      return FALLBACK_INTERVAL_MS;
    }
  }

  /**
   * Nexus operational warning, not a DATOMS alert: a named log event and a metric (the S8-02 alert
   * rules use them). It is also stored in sync_run.details.warnings by the sync itself.
   */
  private onWarning(w: CatalogueWarning): void {
    // `sites_forbidden` repeats every run while the key lacks the permission: it is counted every run, and logged
    // once per state change (`noteSitesState`).
    if (w.code !== 'sites_forbidden') {
      this.logger.warn(JSON.stringify({ event: SYNC_WARNING_METRIC, job: 'catalogue_sync', ...w }));
    }
    this.metrics.increment(SYNC_WARNING_METRIC, { code: w.code, job: 'catalogue_sync' });
  }
}

/** An error's name only (a database error's message can carry connection details). */
function errorName(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(error.name)
    ? error.name
    : 'Error';
}
