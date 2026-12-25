import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { SYNC_WARNING_METRIC, type ModuleKey } from '@nexus/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import { DB } from '../db/database.module.js';
import { shortTx } from '../db/tx.js';
import { Metrics } from '../observability/metrics.js';
import { FUTURE_TOLERANCE_MS } from '../poll/poll-rules.js';
import { DEFAULT_POLL_SECONDS } from '../poll/poll-settings.js';

export const MODULE_FRESHNESS_STEP_NAME = 'module-freshness';

/** The two modules this step keeps: the ones whose data is the stored DATOMS telemetry (05 section 7.1). */
const EQUIPMENT = 'equipment' satisfies ModuleKey;
const ENERGY = 'energy' satisfies ModuleKey;

/** `poll.interval_seconds`, with the bounds of the live poll (`poll-settings.ts`). */
const intervalSchema = z.number().int().min(60).max(3600);

export interface ModuleFreshnessOptions {
  /**
   * True when the run that called the step read the source to its end (a live poll with status `ok`). Only then
   * `last_checked_at` moves: it says when Nexus last read the source, not when this step last ran.
   */
  sourceRead: boolean;
  signal?: AbortSignal;
}

export interface ModuleFreshnessResult {
  /** Rows added or updated: one per project, module and source that has assets now. */
  written: number;
  /** Rows retired: the project has no such asset left (or it, or the source, is no longer in use). */
  retired: number;
  pollIntervalSeconds: number;
}

/**
 * The freshness step (P2-03; 05 sections 7.1, 8.4 and 9.4; docs/06 section 3 item 20): keeps the `equipment` and
 * `energy` rows of `core.project_module`, the read model behind the blinking pin and the tab list. It stores a
 * time, never a judgement: the API decides stale and live when it reads.
 *
 * ONE set-based statement per run, never a loop per project. It calls no source: it reads only what the poll and
 * the catalogue sync already stored, so it costs no DATOMS call and no credit.
 *
 * The rules it shares with the backfill of migration 0026 (Q375, Q377):
 *   1. `equipment` = the project has a physical asset that is not retired (ADR 0009; energy assets are physical
 *      assets too). `energy` = it has one whose asset type has category `energy`. Site-level records never count.
 *      Only projects that are not retired and source systems that are enabled. One row per project, module and
 *      source system of those assets. A row whose project has no such asset left is retired (`retired_at`), never
 *      deleted, and comes back (same `connected_at`) when an asset does.
 *   2. A reading counts only when the asset's open project period owns it (taken since the period started, or the
 *      period is the asset's first), so a project never shows the time of a reading an asset sent elsewhere.
 *   3. `poll_interval_seconds` = the longest poll interval among the assets behind the row (the asset type's own,
 *      else `poll.interval_seconds`; ADR 0006). The longest, so the project is never "not live" while one of its
 *      assets still counts as fresh by its own ADR 0013 rule.
 *   4. `last_data_at` is a device time and only moves forward (`GREATEST`), so a time too far in the future must
 *      never reach it: the poll refuses such a reading (`isTooFarInFuture`), and the statement leaves out a
 *      stored time beyond the same tolerance as well.
 * `telemetry.latest_packet` is read (one row per asset); `telemetry.packet` is not.
 */
export async function runModuleFreshness(
  db: Database,
  options: ModuleFreshnessOptions,
): Promise<ModuleFreshnessResult> {
  const setting = await db
    .selectFrom('core.setting')
    .select('value')
    .where('key', '=', 'poll.interval_seconds')
    .executeTakeFirst();
  const parsed = intervalSchema.safeParse(setting?.value);
  const pollIntervalSeconds = parsed.success ? parsed.data : DEFAULT_POLL_SECONDS;
  const toleranceSeconds = FUTURE_TOLERANCE_MS / 1000;

  const result = await shortTx(db, options.signal, (trx) =>
    sql<{ written: number; retired: number }>`
      WITH placed AS (
        SELECT a.project_id, a.source_system,
               coalesce(t.category = 'energy', false) AS is_energy,
               coalesce(t.poll_interval_seconds, ${pollIntervalSeconds}::int) AS interval_seconds,
               (SELECT lp.ts
                  FROM telemetry.latest_packet lp
                  JOIN core.asset_project_period cur
                    ON cur.asset_id = lp.asset_id AND cur.valid_to IS NULL AND cur.project_id = a.project_id
                 WHERE lp.asset_id = a.id
                   AND lp.ts <= now() + make_interval(secs => ${toleranceSeconds}::double precision)
                   AND (lp.ts >= cur.valid_from
                        OR NOT EXISTS (SELECT 1 FROM core.asset_project_period old
                                        WHERE old.asset_id = a.id AND old.valid_to IS NOT NULL))) AS owned_ts
          FROM core.asset a
          JOIN core.project p       ON p.id = a.project_id AND p.retired_at IS NULL
          JOIN core.source_system s ON s.code = a.source_system AND s.enabled
          LEFT JOIN core.asset_type t ON t.id = a.asset_type_id
         WHERE a.retired_at IS NULL AND a.kind = 'physical'
      ),
      wanted AS (
        SELECT pl.project_id, m.module_key, pl.source_system,
               max(pl.owned_ts) AS last_data_at,
               max(pl.interval_seconds)::int AS poll_interval_seconds
          FROM placed pl
          CROSS JOIN (VALUES (${EQUIPMENT}::text), (${ENERGY}::text)) AS m(module_key)
         WHERE m.module_key = ${EQUIPMENT} OR pl.is_energy
         GROUP BY pl.project_id, m.module_key, pl.source_system
      ),
      written AS (
        INSERT INTO core.project_module
               (project_id, module_key, source_system, feed_kind, poll_interval_seconds, last_data_at, last_checked_at)
        SELECT w.project_id, w.module_key, w.source_system, 'live', w.poll_interval_seconds, w.last_data_at,
               CASE WHEN ${options.sourceRead}::boolean THEN now() END
          FROM wanted w
         -- One fixed order, so two runs that ever met would lock the rows in the same order.
         ORDER BY w.project_id, w.module_key, w.source_system
        ON CONFLICT (project_id, module_key, source_system) DO UPDATE
           SET last_data_at = GREATEST(core.project_module.last_data_at, EXCLUDED.last_data_at),
               poll_interval_seconds = EXCLUDED.poll_interval_seconds,
               last_checked_at = coalesce(EXCLUDED.last_checked_at, core.project_module.last_checked_at),
               retired_at = NULL
        RETURNING 1
      ),
      retired AS (
        UPDATE core.project_module m
           SET retired_at = now()
         WHERE m.module_key IN (${EQUIPMENT}, ${ENERGY})
           AND m.retired_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM wanted w
                            WHERE w.project_id = m.project_id AND w.module_key = m.module_key
                              AND w.source_system = m.source_system)
        RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM written) AS written, (SELECT count(*)::int FROM retired) AS retired
    `.execute(trx),
  );
  const row = result.rows[0];
  return { written: row?.written ?? 0, retired: row?.retired ?? 0, pollIntervalSeconds };
}

/**
 * Runs the step after a poll or a catalogue sync. It never fails the job that called it: the poll's data is
 * already stored, and the next run writes the same rows again. A failure is a named log event and a metric.
 */
@Injectable()
export class ModuleFreshnessStep {
  private readonly logger = new Logger('ModuleFreshness');
  /**
   * The poll and the catalogue sync are two jobs of this one process and may overlap: their runs of the step go
   * one after the other. (No database lock: only the leader runs jobs, and the leader holds the one advisory lock.)
   */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly metrics: Metrics,
  ) {}

  runAfter(
    job: 'live_poll' | 'catalogue_sync',
    options: ModuleFreshnessOptions,
  ): Promise<ModuleFreshnessResult | null> {
    const next = this.tail.then(() => this.runOne(job, options));
    this.tail = next; // runOne never rejects
    return next;
  }

  private async runOne(
    job: 'live_poll' | 'catalogue_sync',
    options: ModuleFreshnessOptions,
  ): Promise<ModuleFreshnessResult | null> {
    if (options.signal?.aborted) return null; // the leader lock is lost: no further write starts
    try {
      const result = await runModuleFreshness(this.db, options);
      if (result.retired > 0) {
        this.logger.log(
          JSON.stringify({ event: 'nexus.modules.rows_retired', job, retired: result.retired }),
        );
      }
      return result;
    } catch (error) {
      if (options.signal?.aborted) return null;
      this.logger.warn(
        JSON.stringify({
          event: 'nexus.modules.freshness_failed',
          job,
          // The error's name only: a database error's message can carry connection details.
          error:
            error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(error.name)
              ? error.name
              : 'Error',
        }),
      );
      this.metrics.increment(SYNC_WARNING_METRIC, { code: 'module_freshness_failed', job });
      return null;
    }
  }
}
