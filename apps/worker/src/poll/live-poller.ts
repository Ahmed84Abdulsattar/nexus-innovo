import type { SourceConnector, SourceReadingBatch } from '@nexus/connectors-core';
import { sanitizeErrorText } from '@nexus/connectors-core';
import { redactReading } from '@nexus/connectors-datoms';
import type { Database } from '@nexus/db';
import type { LivePollDetails, LivePollWarning } from '@nexus/shared';
import {
  bucketStartMs,
  isClosedBucket,
  isDue,
  isNewer,
  isTooFarInFuture,
  typeIntervalMs,
} from './poll-rules.js';
import { shortTx } from '../db/tx.js';
import { assertLiveScope, loadPollSettings } from './poll-settings.js';
import type { Accepted, KnownAsset, PollStore } from './poll-store.js';

export interface PollLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface LivePollerDeps {
  db: Database;
  store: PollStore;
  /** Only the interface (CLAUDE.md): no DATOMS knowledge here. */
  connector: Pick<SourceConnector, 'sourceSystem' | 'readLatest'>;
  mode: 'live' | 'fixtures';
  appEnv: 'local' | 'dev' | 'prod';
  /** Called with the number of known assets every tick, so the credit unit follows the fleet. */
  fleetSize?: (n: number) => void;
  /** The budget slow-down in force: 1, 2 or 5. */
  slowdown: () => Promise<1 | 2 | 5>;
  /** Bulk calls and credits since the last call (the `ApiCallLog`). */
  usage: () => { bulkCalls: number; bulkCredits: number };
  /** Unknown ids were seen: the job asks for an early catalogue sync (the scheduler allows one per 5 min). */
  requestEarlyCatalogue: (unknownIds: number) => void;
  onWarning: (warning: LivePollWarning) => void;
  log: PollLogger;
  now?: () => number;
}

export type PollOutcome = 'ok' | 'partial' | 'skipped' | 'failed';

export interface PollResult {
  status: PollOutcome;
  details: LivePollDetails;
  itemsRead: number;
  itemsWritten: number;
  lagSeconds: number | null;
}

/** Errors are recognised by name: the worker never imports the client package (CLAUDE.md rule 2). */
function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}
export function isBudgetSkip(error: unknown): boolean {
  return errorName(error) === 'BudgetSkippedError';
}
export function isAuthFailure(error: unknown): boolean {
  return errorName(error) === 'DatomsApiError' && (error as { kind?: unknown }).kind === 'auth';
}
/**
 * An auth failure that trips the shared 15-minute pause of every DATOMS job (`DatomsAuthGate`): a 401, or a 403
 * from the Asset List or the bulk endpoint. A 403 from an endpoint that needs its own key permission (the client
 * marks it `authScope: 'endpoint'`; List Sites, Customer Events) disables only that feature and never stops the
 * poll or the catalogue.
 */
export function isSharedAuthFailure(error: unknown): boolean {
  return isAuthFailure(error) && (error as { authScope?: unknown }).authScope !== 'endpoint';
}
export function isAbort(error: unknown): boolean {
  return errorName(error) === 'AbortError';
}

const emptyDetails = (mode: 'live' | 'fixtures'): LivePollDetails => ({
  job: 'live_poll',
  requestMode: 'none',
  requested: 0,
  rows: 0,
  written: 0,
  unchanged: 0,
  rejectedFuture: 0,
  unknownIds: 0,
  retiredSkipped: 0,
  noData: 0,
  invalid: 0,
  historySkipped: 0,
  emptySkipped: 0,
  newParameters: 0,
  newAssetParameters: 0,
  oldestTsWritten: null,
  lateBuckets: [],
  slowdown: 1,
  durationMs: 0,
  warnings: [],
  mode,
});

/**
 * One live poll tick (docs/07 section 4 and 5):
 *   settings -> subset guard -> known assets -> which asset types are due (ADR 0006, then the
 *   adaptive slow-down) -> fleet mode when every asset is due, otherwise id mode -> per page:
 *   classify, write -> `sync_run`.
 * It reads through the `SourceConnector` interface only and owns no timers: the scheduler runs it
 * (leader only, never overlapping) and passes the leader-term `signal`.
 */
export class LivePoller {
  /** When each asset type group was last asked for (epoch ms); a group is due after its interval. */
  private readonly lastPolled = new Map<string, number>();
  private parameterFlood = 0;
  private readonly now: () => number;
  private runningSince: number | undefined;
  /**
   * Closed buckets that got a packet in the CURRENT tick so far. Kept on the instance so a tick that fails
   * half way still records the buckets of the pages it already wrote (the rollup job needs them).
   */
  private lateAcc = new Set<number>();
  private lateTruncated = 0;

  constructor(private readonly deps: LivePollerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The polling interval in seconds right now, for the scheduler (setting, times the slow-down). */
  async nextIntervalSeconds(): Promise<number> {
    const settings = await loadPollSettings(this.deps.db);
    return settings.intervalSeconds * (await this.deps.slowdown());
  }

  /**
   * When the tick that is running right now started (epoch ms), or undefined between ticks. The rollup job
   * treats a 5-minute bucket as closed only for polls that started after it closed (ADR 0007).
   */
  get inFlightSince(): number | undefined {
    return this.runningSince;
  }

  /** Runs one tick and records it in `integration.sync_run`. Throws only on abort. */
  async run(signal: AbortSignal): Promise<PollResult> {
    this.runningSince = this.now();
    this.lateAcc = new Set<number>();
    this.lateTruncated = 0;
    try {
      return await this.runOnce(signal);
    } finally {
      this.runningSince = undefined;
    }
  }

  private async runOnce(signal: AbortSignal): Promise<PollResult> {
    const startedAt = new Date(this.now());
    let result: PollResult;
    let failure: unknown;
    try {
      result = await this.tick(signal);
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw error;
      failure = error;
      const budget = isBudgetSkip(error);
      const details = emptyDetails(this.deps.mode);
      details.lateBuckets = this.lateList(details.warnings);
      // The only warning a failed tick can carry (late_truncated): logged and counted like any other.
      for (const w of details.warnings) this.deps.onWarning(w);
      if (budget) details.skipped = 'budget';
      else if (isAuthFailure(error)) details.skipped = 'auth';
      result = {
        status: budget ? 'skipped' : 'failed',
        details,
        itemsRead: 0,
        itemsWritten: 0,
        lagSeconds: null,
      };
    }
    result.details.durationMs = Math.max(0, this.now() - startedAt.getTime());
    const usage = this.deps.usage();
    try {
      await shortTx(this.deps.db, undefined, (trx) =>
        trx
          .insertInto('integration.sync_run')
          .values({
            source_system: this.deps.connector.sourceSystem,
            job: 'live_poll',
            started_at: startedAt,
            finished_at: new Date(this.now()),
            status: result.status,
            items_read: result.itemsRead,
            items_written: result.itemsWritten,
            api_calls: usage.bulkCalls,
            credits_used: usage.bulkCredits,
            lag_seconds: result.lagSeconds,
            details: JSON.stringify(result.details),
            error: failure ? JSON.stringify({ message: sanitizeErrorText(failure) }) : null,
          })
          .execute(),
      );
    } catch (error) {
      this.deps.log.error(`could not write the live_poll sync_run: ${sanitizeErrorText(error)}`);
    }
    if (failure !== undefined && result.status === 'failed') throw failure;
    return result;
  }

  /** The oldest 100 late buckets as ISO strings; the rest is counted in `lateTruncated`. */
  private lateList(warnings?: LivePollWarning[]): string[] {
    const sorted = [...this.lateAcc].sort((a, b) => a - b);
    this.lateTruncated = Math.max(0, sorted.length - 100);
    if (warnings && this.lateTruncated > 0) {
      warnings.push({ code: 'late_truncated', count: this.lateTruncated });
    }
    return sorted.slice(0, 100).map((b) => new Date(b).toISOString());
  }

  private async tick(signal: AbortSignal): Promise<PollResult> {
    const { db, store, connector, log } = this.deps;
    const startedMs = this.now();
    const settings = await loadPollSettings(db, (setting) =>
      log.warn(JSON.stringify({ event: 'nexus.poll.setting_invalid', setting })),
    );
    // L5: outside prod a live poll needs a subset list, checked in the database at every tick.
    assertLiveScope(this.deps.appEnv, this.deps.mode, settings.subset);
    store.beginTick();
    this.parameterFlood = 0;
    const slowdown = await this.deps.slowdown();
    const details = emptyDetails(this.deps.mode);
    details.slowdown = slowdown;
    const result = (
      status: PollOutcome,
      itemsRead = 0,
      itemsWritten = 0,
      lag: number | null = null,
    ): PollResult => ({
      status,
      details,
      itemsRead,
      itemsWritten,
      lagSeconds: lag,
    });

    const { active, retired } = await store.loadAssets();
    this.deps.fleetSize?.(active.size);

    // Scope: the configured subset (id mode, non-prod) or every known asset.
    let candidates: KnownAsset[];
    let unknownIds = 0;
    if (settings.subset) {
      candidates = [];
      for (const id of settings.subset) {
        const asset = active.get(id);
        if (asset) candidates.push(asset);
        else if (!retired.has(id)) unknownIds++;
      }
    } else {
      candidates = [...active.values()];
    }
    if (candidates.length === 0) {
      details.skipped = 'no_assets';
      details.unknownIds = unknownIds;
      this.finish(details, unknownIds);
      for (const w of details.warnings) this.deps.onWarning(w);
      return result(unknownIds > 0 ? 'partial' : 'skipped');
    }

    // Due groups (ADR 0006: per-type interval, else the default, then the slow-down).
    const dueGroup = new Map<string, boolean>();
    const due: string[] = [];
    for (const asset of candidates) {
      const key = asset.assetTypeId ?? '-';
      let isGroupDue = dueGroup.get(key);
      if (isGroupDue === undefined) {
        const seconds = asset.assetTypeId ? settings.typeIntervals.get(asset.assetTypeId) : null;
        isGroupDue = isDue(
          this.lastPolled.get(key),
          typeIntervalMs(seconds, settings.intervalSeconds, slowdown),
          startedMs,
        );
        dueGroup.set(key, isGroupDue);
      }
      if (isGroupDue) due.push(asset.externalId);
    }
    if (due.length === 0) {
      details.skipped = 'nothing_due';
      return result('skipped');
    }
    const allDue = settings.subset === null && due.length === active.size;
    details.requestMode = allDue ? 'fleet' : 'ids';
    details.requested = due.length;

    const [latest, range] = await Promise.all([
      store.loadLatestTimes(),
      store.loadPartitionRange(),
    ]);
    const graceMs = settings.closeGraceIntervals * settings.intervalSeconds * 1000;
    const lateBuckets = this.lateAcc;
    const unknown = new Set<string>();
    let oldestTs: number | undefined;
    let newestTs: number | undefined;
    let rejectedFuture = 0;
    const futureSamples: string[] = [];
    let parameterFlood = 0;

    const scope = allDue
      ? ({ mode: 'fleet', expectedCount: active.size } as const)
      : ({ mode: 'ids', externalIds: due } as const);
    for await (const batch of connector.readLatest(scope, { signal })) {
      signal.throwIfAborted();
      // One reading per asset in a page: the newest ts wins (a duplicate id would fail the upsert, M1).
      const best = new Map<string, Accepted>();
      this.countBatch(details, batch);
      for (const reading of batch.readings) {
        const asset = active.get(reading.externalAssetId);
        if (!asset) {
          if (retired.has(reading.externalAssetId)) details.retiredSkipped++;
          else unknown.add(reading.externalAssetId);
          continue;
        }
        details.rows++;
        const tsMs = reading.ts.getTime();
        newestTs = newestTs === undefined ? tsMs : Math.max(newestTs, tsMs);
        if (isTooFarInFuture(reading.ts, startedMs)) {
          rejectedFuture++;
          if (futureSamples.length < 3) futureSamples.push(reading.externalAssetId);
          continue;
        }
        if (!isNewer(reading.ts, latest.get(asset.id))) {
          details.unchanged++;
          continue;
        }
        // Location privacy (Q55, Q71): position keys reach the database only for a reviewed, not withheld category.
        const safe = redactReading(
          settings.location.reviewedCategoryIds,
          settings.location.withheldCategoryIds,
          asset.sourceTypeId,
          reading,
        );
        const prev = best.get(asset.id);
        if (!prev || tsMs > prev.reading.ts.getTime()) best.set(asset.id, { asset, reading: safe });
      }
      const accepted = [...best.values()];
      if (accepted.length === 0) continue;
      const written = await store.writeBatch(accepted, range, signal);
      parameterFlood += written.parameterFlood;
      details.written += written.latest;
      details.historySkipped += written.historySkipped;
      details.emptySkipped = (details.emptySkipped ?? 0) + written.emptySkipped;
      details.newParameters += written.newParameters;
      details.newAssetParameters += written.newAssetParameters;
      for (const { asset, reading } of accepted) {
        latest.set(asset.id, reading.ts.getTime());
        const tsMs = reading.ts.getTime();
        oldestTs = oldestTs === undefined ? tsMs : Math.min(oldestTs, tsMs);
        const bucket = bucketStartMs(tsMs);
        if (isClosedBucket(bucket, startedMs, graceMs)) lateBuckets.add(bucket);
      }
    }

    details.rejectedFuture = rejectedFuture;
    if (rejectedFuture > 0) {
      // One summary line per tick, with a few sample ids (L10).
      log.warn(
        JSON.stringify({
          event: 'nexus.poll.future_ts',
          count: rejectedFuture,
          sampleExternalIds: futureSamples,
        }),
      );
    }
    this.parameterFlood = parameterFlood;
    details.unknownIds = unknownIds + unknown.size;
    details.oldestTsWritten = oldestTs === undefined ? null : new Date(oldestTs).toISOString();
    details.lateBuckets = this.lateList();
    for (const key of dueGroup.keys()) if (dueGroup.get(key)) this.lastPolled.set(key, startedMs);

    // The only UPDATE of the bookkeeping tables, at most daily.
    await store.touchDaily(this.now(), signal);

    this.finish(details, details.unknownIds);
    const duration = this.now() - startedMs;
    if (duration > settings.intervalSeconds * 1000) {
      details.warnings.push({ code: 'slow_poll', durationMs: duration });
    }
    for (const w of details.warnings) this.deps.onWarning(w);
    const lag =
      newestTs === undefined ? null : Math.max(0, Math.round((this.now() - newestTs) / 1000));
    return result(
      details.warnings.length > 0 ? 'partial' : 'ok',
      details.rows,
      details.written,
      lag,
    );
  }

  private countBatch(details: LivePollDetails, batch: SourceReadingBatch): void {
    details.noData += batch.noData.length;
    details.invalid += batch.invalid.length + (batch.rejectedRows ?? 0);
  }

  /** Builds the warnings that depend on counts, and asks for the early catalogue sync. */
  private finish(details: LivePollDetails, unknownIds: number): void {
    details.warnings = [];
    if (details.rejectedFuture > 0) {
      details.warnings.push({ code: 'future_ts', count: details.rejectedFuture });
    }
    if (details.invalid > 0)
      details.warnings.push({ code: 'invalid_rows', count: details.invalid });
    if (this.lateTruncated > 0) {
      details.warnings.push({ code: 'late_truncated', count: this.lateTruncated });
    }
    if (details.historySkipped > 0) {
      details.warnings.push({ code: 'history_skipped', count: details.historySkipped });
    }
    if (this.parameterFlood > 0) {
      details.warnings.push({ code: 'parameter_flood', count: this.parameterFlood });
    }
    if (unknownIds > 0) {
      details.warnings.push({ code: 'unknown_ids', count: unknownIds });
      // Skipped rows, an early catalogue sync (at most once per 5 minutes, the scheduler's gap).
      this.deps.requestEarlyCatalogue(unknownIds);
    }
  }
}
