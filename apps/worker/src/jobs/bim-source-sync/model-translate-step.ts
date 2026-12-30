import type {
  ModelTranslationState,
  ModelTranslator,
  SourceModelListingNotShown,
  SourceModelListingReport,
  SourceModelProjectRef,
} from '@nexus/connectors-core';
import type { BimSourceVersionTranslateUpdate, DB } from '@nexus/db';
import type { SyncNotShownItem } from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { shortTx } from '../../db/tx.js';
import type {
  BimSourceStepContext,
  BimSourceStepResult,
  BimSourceSyncStep,
} from './bim-source-steps.js';

/**
 * P2-OSS: THE MODEL-TRANSLATE STEP of `bim-source-sync` (an `afterVersions` step, BEFORE `levels-plans`; ADR 0027).
 * Only for a source whose files are converted when somebody asks: the Forge buckets (`autodesk_oss`). Forma
 * converts by itself and has no such step.
 *
 * So that a model Innovo uploads is ALWAYS READY to view, for the newest live version of every tracked file of a
 * linked project, until its conversion is ready, it:
 *
 *   1. orders the conversion ONCE when the version is new and the object CHANGED (an earlier version of the same file
 *      is known): the earlier converted copy is of the old content, so the order replaces it (`replaceExisting`);
 *   2. otherwise reads where the conversion stands (a GET of the manifest) and:
 *        none           orders it (once);
 *        missing_format orders it, without replacing what exists (the viewer's format is added);
 *        in_progress    waits;
 *        failed         orders it again, replacing it, AT MOST ONCE A DAY; until then the line `translation_failed`
 *                       with Autodesk's own status says why the model is not shown;
 *        ready          marks the version ready, so `levels-plans` reads it (`onlyTranslated`), but only from a
 *                       read in a LATER run than the order, so the stale copy of an object written again is never
 *                       taken for its new content.
 *   An order the source refuses (a 4xx) is stored as `refused` with its HTTP status and tried again a day later.
 *   An order whose answer is not known (a 5xx, a timeout, the network) is counted as made: the next run reads the
 *   manifest, and a new order goes out only a day later. ORDERS ARE BOUNDED: never twice in a day for one version,
 *   and at most `MAX_ORDERS_PER_RUN` in one run.
 *
 * WHEN A VERSION IS LOOKED AT: when it was never looked at; at every run while it waits on an order of the last day
 * or is in its first day; else once a day. A ready version is never looked at again (a new upload is a new version).
 * Calls: one manifest read per version looked at, plus the orders; every one through the source's budget and
 * counted in the run's `calls`. Nothing depends on the number of users (hard rule 4).
 *
 * It writes only the four `translate_*` columns of `bim.source_version` (migration 0041), and gives the run the
 * lines of what it cannot show: the failed or refused conversions, and what the source's listing could not take
 * (keys that do not follow the layout, buckets that cannot be read; `SourceModelListingReport`).
 */

export const MODEL_TRANSLATE_STEP_NAME = 'model-translate';

/** A day: the least time between two orders for one version, and between two looks at a waiting one. */
export const TRANSLATE_RETRY_MS = 24 * 60 * 60 * 1000;

/** Most orders in one run, so a first activation with many files spreads over several runs. */
export const MAX_ORDERS_PER_RUN = 25;

const MAX_SOURCE_STATE = 100;

export interface ModelTranslateSummary {
  due: number;
  ordered: number;
  ready: number;
  waiting: number;
  failed: number;
  refused: number;
  /** Versions left for the next run (the order cap, the budget, the run's time). */
  left: number;
}

export interface ModelTranslateStepOptions {
  translator: ModelTranslator;
  /** What the source's last listing could not take: lines of the run's `notShown[]`. */
  listing?: SourceModelListingReport;
  onSummary?: (summary: ModelTranslateSummary) => void;
  onError?: (error: unknown) => void;
}

interface DueVersion {
  version_id: string;
  version_external_id: string;
  first_seen_at: Date;
  translate_requested_at: Date | null;
  translate_checked_at: Date | null;
  translate_result: string | null;
  changed: boolean;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
}

/** The newest live version of each tracked live file of a linked project, while it is not ready and is due. */
async function dueVersions(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
): Promise<DueVersion[]> {
  const dayAgo = new Date(at.getTime() - TRANSLATE_RETRY_MS);
  return (
    await sql<DueVersion>`
      SELECT v.id AS version_id, v.external_id AS version_external_id, v.first_seen_at,
             v.translate_requested_at, v.translate_checked_at, v.translate_result,
             EXISTS (SELECT 1 FROM bim.source_version o WHERE o.source_item_id = i.id AND o.id <> v.id) AS changed,
             p.external_id AS project_external_id, p.hub_external_id, p.region
        FROM bim.source_item i
        JOIN bim.source_project p ON p.id = i.source_project_id
        JOIN core.project np ON np.id = p.project_id AND np.retired_at IS NULL
        JOIN LATERAL (SELECT sv.id, sv.external_id, sv.first_seen_at, sv.translate_requested_at,
                             sv.translate_checked_at, sv.translate_result
                        FROM bim.source_version sv
                       WHERE sv.source_item_id = i.id AND sv.retired_at IS NULL
                       ORDER BY sv.version_no DESC, sv.external_id COLLATE "C" DESC LIMIT 1) v ON true
       WHERE p.source_system = ${sourceSystem}
         AND p.retired_at IS NULL AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked
         AND v.translate_result IS DISTINCT FROM 'ready'
         AND (v.translate_checked_at IS NULL
              OR v.translate_checked_at <= ${dayAgo}::timestamptz
              OR (v.translate_result IN ('requested', 'waiting')
                  AND (v.first_seen_at > ${dayAgo}::timestamptz
                       OR v.translate_requested_at > ${dayAgo}::timestamptz)))
       ORDER BY v.translate_checked_at NULLS FIRST, i.id`.execute(trx)
  ).rows;
}

/** The lines of the failed and refused conversions: the FULL current list, every run. */
async function failedLines(
  trx: Transaction<DB>,
  sourceSystem: string,
): Promise<SyncNotShownItem[]> {
  const rows = (
    await sql<{ project_id: string; name: string; source_state: string | null }>`
      SELECT p.project_id, i.name, v.translate_source_state AS source_state
        FROM bim.source_item i
        JOIN bim.source_project p ON p.id = i.source_project_id
        JOIN core.project np ON np.id = p.project_id AND np.retired_at IS NULL
        JOIN LATERAL (SELECT sv.translate_result, sv.translate_source_state
                        FROM bim.source_version sv
                       WHERE sv.source_item_id = i.id AND sv.retired_at IS NULL
                       ORDER BY sv.version_no DESC, sv.external_id COLLATE "C" DESC LIMIT 1) v ON true
       WHERE p.source_system = ${sourceSystem}
         AND p.retired_at IS NULL AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked
         AND v.translate_result IN ('failed', 'refused')
       ORDER BY p.project_id, i.name`.execute(trx)
  ).rows;
  return rows.map((row) => ({
    kind: 'model_version' as const,
    projectId: row.project_id,
    name: row.name,
    reason: 'translation_failed' as const,
    ...(row.source_state !== null ? { sourceState: row.source_state } : {}),
  }));
}

/** The listing's lines: a key that does not fit is a file line; a bucket that cannot be read, a hub line. */
export function listingLines(lines: readonly SourceModelListingNotShown[]): SyncNotShownItem[] {
  return lines.map((line) => ({
    kind: line.reason === 'bucket_not_readable' ? 'source_hub' : 'model_file',
    projectId: null,
    name: line.name,
    reason: line.reason,
  }));
}

/** A word the source said, if it fits the column; never a guess. */
const sourceWord = (value: string | undefined): string | null =>
  value !== undefined && /^[A-Za-z0-9_.-]+$/.test(value) && value.length <= MAX_SOURCE_STATE
    ? value
    : null;

const isBudgetRefusal = (error: unknown): boolean =>
  error instanceof Error && error.name === 'RequestBudgetExceededError';

/** The HTTP status of a refusal the source answered (a 4xx but 408 and 429), from the connector's fixed error. */
function refusalStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
    ? status
    : undefined;
}

export function createModelTranslateStep(options: ModelTranslateStepOptions): BimSourceSyncStep {
  const { translator } = options;
  return {
    name: MODEL_TRANSLATE_STEP_NAME,
    async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
      const { db, run, sourceSystem, startedAt } = context;
      const at = startedAt.getTime();
      const summary: ModelTranslateSummary = {
        due: 0,
        ordered: 0,
        ready: 0,
        waiting: 0,
        failed: 0,
        refused: 0,
        left: 0,
      };
      let calls = 0;
      let written = 0;
      let cut = false;

      const save = async (
        version: DueVersion,
        set: BimSourceVersionTranslateUpdate,
      ): Promise<void> => {
        await shortTx(db, run.signal, (trx) =>
          trx
            .updateTable('bim.source_version')
            .set({ ...set, translate_checked_at: startedAt })
            .where('id', '=', version.version_id)
            .execute(),
        );
        written += 1;
      };

      const due = await shortTx(db, run.signal, (trx) => dueVersions(trx, sourceSystem, startedAt));
      summary.due = due.length;
      for (const [index, version] of due.entries()) {
        if (run.signal.aborted) {
          cut = true;
          summary.left = due.length - index;
          break;
        }
        const ref: { externalId: string; project: SourceModelProjectRef } = {
          externalId: version.version_external_id,
          project: {
            externalId: version.project_external_id,
            hubExternalId: version.hub_external_id,
            ...(version.region !== null ? { region: version.region } : {}),
          },
        };
        const mayOrder =
          version.translate_requested_at === null ||
          version.translate_requested_at.getTime() <= at - TRANSLATE_RETRY_MS;
        const capReached = (): boolean => summary.ordered + summary.refused >= MAX_ORDERS_PER_RUN;

        /** One order, stored as made whatever its answer, so it is never sent twice in a day. */
        const order = async (replaceExisting: boolean): Promise<void> => {
          const callOptions = context.callOptions();
          try {
            const result = await run.call(
              (signal) => translator.startTranslation(ref, { replaceExisting, signal }),
              { timeoutMs: callOptions.timeoutMs },
            );
            calls += result.attempts;
            summary.ordered += 1;
            await save(version, {
              translate_requested_at: startedAt,
              translate_result: 'requested',
              translate_source_state: null,
            });
          } catch (error) {
            if (run.signal.aborted || isBudgetRefusal(error)) throw error;
            calls += 1;
            const status = refusalStatus(error);
            if (status !== undefined) {
              summary.refused += 1;
              await save(version, {
                translate_requested_at: startedAt,
                translate_result: 'refused',
                translate_source_state: `http_${status}`,
              });
              return;
            }
            // Not known whether the source took it: counted as made. The next run reads the manifest.
            options.onError?.(error);
            summary.ordered += 1;
            await save(version, {
              translate_requested_at: startedAt,
              translate_result: 'requested',
              translate_source_state: null,
            });
          }
        };

        try {
          // 1. A changed object: its converted copy is of the old content. Ordered again, replacing it, once.
          if (version.changed && version.translate_requested_at === null) {
            if (capReached()) {
              summary.left += 1;
              continue;
            }
            await order(true);
            continue;
          }
          // 2. Where the conversion stands (a read).
          const callOptions = context.callOptions();
          const state: ModelTranslationState = await run.call(
            (signal) => translator.translationState(ref, { signal }),
            { timeoutMs: callOptions.timeoutMs },
          );
          calls += state.attempts;
          switch (state.state) {
            case 'ready':
              summary.ready += 1;
              await save(version, { translate_result: 'ready', translate_source_state: null });
              break;
            case 'in_progress':
              summary.waiting += 1;
              await save(version, {
                translate_result: version.translate_requested_at === null ? 'waiting' : 'requested',
                translate_source_state: null,
              });
              break;
            case 'none':
            case 'missing_format':
              if (!mayOrder) {
                // Ordered in the last day and not there yet: the source may not have made its manifest. Waits.
                summary.waiting += 1;
                await save(version, {
                  translate_result: 'requested',
                  translate_source_state: null,
                });
              } else if (capReached()) {
                summary.left += 1;
              } else {
                await order(false);
              }
              break;
            case 'failed':
              if (mayOrder && !capReached()) {
                await order(true);
              } else {
                summary.failed += 1;
                await save(version, {
                  translate_result: 'failed',
                  translate_source_state: sourceWord(state.sourceState),
                });
              }
              break;
          }
        } catch (error) {
          if (run.signal.aborted || isBudgetRefusal(error)) {
            cut = true;
            summary.left = due.length - index;
            break;
          }
          // This version's read failed: it is looked at again later; the others go on.
          options.onError?.(error);
          try {
            await save(version, {});
          } catch (saveError) {
            if (run.signal.aborted) throw saveError;
            options.onError?.(saveError);
          }
        }
      }

      const notShown = [
        ...(await shortTx(db, run.signal, (trx) => failedLines(trx, sourceSystem))),
        ...listingLines(options.listing?.listingNotShown() ?? []),
      ];
      options.onSummary?.(summary);
      return {
        read: due.length,
        written,
        calls,
        notShown,
        ...(cut ? { cut: true } : {}),
      };
    },
  };
}
