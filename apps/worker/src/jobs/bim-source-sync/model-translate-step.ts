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
 * linked project, until its conversion is ready:
 *
 *   1. A CHANGED object (an earlier version of the same file is known): its converted copy is of the old content,
 *      so its manifest says nothing about the new one. It is ordered again, replacing the copy (`replaceExisting`),
 *      and the manifest is read ONLY after an order the source TOOK (`ordered`, a 2xx). While the order is refused
 *      or its answer unknown, the order is sent again (with the waits below) and the manifest is never read as the
 *      truth (review H1), so the old content is never stored under the new version.
 *   2. Otherwise it reads where the conversion stands (a GET of the manifest) and:
 *        none           orders it;
 *        missing_format orders it (the viewer's format is added; replacing only for a changed object);
 *        in_progress    waits;
 *        failed         orders it again, replacing it, when the wait allows; until then the line
 *                       `translation_failed` with Autodesk's own status says why the model is not shown;
 *        ready          marks the version ready, so `levels-plans` reads it (`onlyTranslated`), but only from a
 *                       read in a LATER run than the order (an order and a read are never in one run).
 *
 * THE ANSWER OF AN ORDER is stored as it came: `ordered` (a 2xx, even when its body could not be read), `refused`
 * (a 4xx, with `http_<status>`),
 * `unconfirmed` (a 5xx, a 408, a timeout, the network: not known whether the source took it). A 429 stops this run's
 * orders (tried again next run). An error with no answer that is not the transport's (a refused scope, a region
 * Autodesk does not list, a version id that is not a bucket file's) sent nothing: it is reported and not counted
 * (review L2).
 *
 * ORDERS ARE BOUNDED (review M1): one order per version, then again only after a failure, a refusal, an unknown
 * answer or a copy that never came, at the earliest 1, 2 and 4 days after the order before
 * (`TRANSLATE_RETRY_WAITS_MS`), so at most `MAX_TRANSLATE_TRIES` orders for one version. After the last one a
 * failed, refused or unanswered conversion keeps its `translation_failed` line and is not ordered again: only a new
 * upload (a new version) starts again. And at most `MAX_ORDERS_PER_RUN` orders in one run.
 *
 * WHEN A VERSION IS LOOKED AT: when it was never looked at; at every run in its first day while nothing is known of
 * it (review L3), and while it waits on an order of the last day or is in its first day; else once a day. A ready
 * version, and one given up, are never looked at again.
 * Calls: one manifest read per version looked at, plus the orders; every one through the source's budget and
 * counted in the run's `calls`. Nothing depends on the number of users (hard rule 4).
 *
 * It writes only the five `translate_*` columns of `bim.source_version` (migration 0041), and gives the run the
 * lines of what it cannot show: the failed, refused and given-up conversions, and what the source's listing could not
 * take (keys that do not follow the layout, buckets that cannot be read; `SourceModelListingReport`).
 */

export const MODEL_TRANSLATE_STEP_NAME = 'model-translate';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A day: the least time between two looks at a waiting version. */
export const TRANSLATE_RETRY_MS = DAY_MS;

/** The least wait after the 1st, 2nd and 3rd order of a version before the next one (review M1). */
export const TRANSLATE_RETRY_WAITS_MS: readonly number[] = [DAY_MS, 2 * DAY_MS, 4 * DAY_MS];

/** The most orders for one version: the first, and one after each wait. */
export const MAX_TRANSLATE_TRIES = TRANSLATE_RETRY_WAITS_MS.length + 1;

/** Most orders in one run, so a first activation with many files spreads over several runs. */
export const MAX_ORDERS_PER_RUN = 25;

const MAX_SOURCE_STATE = 100;

type TranslateResult = NonNullable<BimSourceVersionTranslateUpdate['translate_result']>;

export interface ModelTranslateSummary {
  due: number;
  /** Orders the source took (a 2xx). */
  ordered: number;
  /** Orders with no known answer (a 5xx, a 408, a timeout, the network). */
  unconfirmed: number;
  /** Orders the source refused (a 4xx). */
  refused: number;
  ready: number;
  waiting: number;
  failed: number;
  /** Versions left for the next run (the order cap, the budget, a 429, the run's time). */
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
  translate_result: TranslateResult | null;
  translate_tries: number;
  changed: boolean;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
}

/**
 * The newest live version of each tracked live file of a linked project, while it is not ready, not given up, and
 * is due.
 */
async function dueVersions(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
): Promise<DueVersion[]> {
  const dayAgo = new Date(at.getTime() - TRANSLATE_RETRY_MS);
  return (
    await sql<DueVersion>`
      SELECT v.id AS version_id, v.external_id AS version_external_id, v.first_seen_at,
             v.translate_requested_at, v.translate_checked_at, v.translate_result, v.translate_tries,
             v.changed, p.external_id AS project_external_id, p.hub_external_id, p.region
        FROM bim.source_item i
        JOIN bim.source_project p ON p.id = i.source_project_id
        JOIN core.project np ON np.id = p.project_id AND np.retired_at IS NULL
        JOIN LATERAL (SELECT sv.id, sv.external_id, sv.first_seen_at, sv.translate_requested_at,
                             sv.translate_checked_at, sv.translate_result, sv.translate_tries,
                             EXISTS (SELECT 1 FROM bim.source_version o
                                      WHERE o.source_item_id = i.id AND o.id <> sv.id) AS changed
                        FROM bim.source_version sv
                       WHERE sv.source_item_id = i.id AND sv.retired_at IS NULL
                       ORDER BY sv.version_no DESC, sv.external_id COLLATE "C" DESC LIMIT 1) v ON true
       WHERE p.source_system = ${sourceSystem}
         AND p.retired_at IS NULL AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked
         AND v.translate_result IS DISTINCT FROM 'ready'
         AND NOT (v.translate_tries >= ${MAX_TRANSLATE_TRIES}
                  AND (v.translate_result IN ('failed', 'refused')
                       OR (v.changed AND v.translate_result = 'unconfirmed')))
         AND (v.translate_checked_at IS NULL
              OR v.translate_checked_at <= ${dayAgo}::timestamptz
              OR (v.translate_result IS NULL AND v.first_seen_at > ${dayAgo}::timestamptz)
              OR (v.translate_result IN ('ordered', 'unconfirmed', 'waiting')
                  AND (v.first_seen_at > ${dayAgo}::timestamptz
                       OR v.translate_requested_at > ${dayAgo}::timestamptz)))
       ORDER BY v.translate_checked_at NULLS FIRST, i.id`.execute(trx)
  ).rows;
}

/**
 * The lines of the failed, refused and given-up conversions: the FULL current list, every run. An unknown answer is
 * a line only once the last order is spent (before, it is still being tried).
 */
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
        JOIN LATERAL (SELECT sv.translate_result, sv.translate_source_state, sv.translate_tries
                        FROM bim.source_version sv
                       WHERE sv.source_item_id = i.id AND sv.retired_at IS NULL
                       ORDER BY sv.version_no DESC, sv.external_id COLLATE "C" DESC LIMIT 1) v ON true
       WHERE p.source_system = ${sourceSystem}
         AND p.retired_at IS NULL AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked
         AND (v.translate_result IN ('failed', 'refused')
              OR (v.translate_result = 'unconfirmed' AND v.translate_tries >= ${MAX_TRANSLATE_TRIES}))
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

/**
 * When the next order of a version may go out (epoch ms): at once when it was never ordered; after the wait that
 * follows its last order; never once `MAX_TRANSLATE_TRIES` orders went out.
 */
export function nextOrderAt(version: {
  translate_requested_at: Date | null;
  translate_tries: number;
}): number {
  if (version.translate_requested_at === null) return Number.NEGATIVE_INFINITY;
  if (version.translate_tries >= MAX_TRANSLATE_TRIES) return Number.POSITIVE_INFINITY;
  const wait = TRANSLATE_RETRY_WAITS_MS[Math.max(0, version.translate_tries - 1)] ?? DAY_MS;
  return version.translate_requested_at.getTime() + wait;
}

/** The last order is spent and its last wait is over: nothing more is sent for this version. */
function gaveUp(
  version: { translate_requested_at: Date | null; translate_tries: number },
  at: number,
): boolean {
  const lastWait = TRANSLATE_RETRY_WAITS_MS[TRANSLATE_RETRY_WAITS_MS.length - 1] ?? DAY_MS;
  return (
    version.translate_requested_at !== null &&
    version.translate_tries >= MAX_TRANSLATE_TRIES &&
    at >= version.translate_requested_at.getTime() + lastWait
  );
}

/** A word the source said, if it fits the column; never a guess. */
const sourceWord = (value: string | undefined): string | null =>
  value !== undefined && /^[A-Za-z0-9_.-]+$/.test(value) && value.length <= MAX_SOURCE_STATE
    ? value
    : null;

const isBudgetRefusal = (error: unknown): boolean =>
  error instanceof Error && error.name === 'RequestBudgetExceededError';

const fieldOf = (error: unknown, name: 'status' | 'code' | 'attempts'): unknown =>
  error instanceof Error ? (error as unknown as Record<string, unknown>)[name] : undefined;

const statusOf = (error: unknown): number | undefined => {
  const status = fieldOf(error, 'status');
  return typeof status === 'number' ? status : undefined;
};

const codeOf = (error: unknown): string | undefined => {
  const code = fieldOf(error, 'code');
  return typeof code === 'string' ? code : undefined;
};

/** The source said "too many": nothing was taken. This run orders no more; the version is tried next run. */
const isRateLimited = (error: unknown): boolean =>
  statusOf(error) === 429 || codeOf(error) === 'rate_limited';

/** The HTTP status of a refusal the source answered (a 4xx but 408 and 429), from the connector's fixed error. */
function refusalStatus(error: unknown): number | undefined {
  const status = statusOf(error);
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429
    ? status
    : undefined;
}

/** The source answered 2xx, whatever went wrong after (a body too slow, or not JSON): it took the order. */
function isTakenAnswer(error: unknown): boolean {
  const status = statusOf(error);
  return status !== undefined && status >= 200 && status < 300;
}

/**
 * The order went out and no answer says whether the source took it: by the transport's code first (a timeout, the
 * network, a 5xx, an answer that could not be read), else by a 5xx or 408 status. An `invalid_answer` with no
 * status was raised before anything was sent (an address that is not Autodesk's): not this.
 */
function isUnconfirmed(error: unknown): boolean {
  const code = codeOf(error);
  const status = statusOf(error);
  if (code === 'server' || code === 'timeout' || code === 'unreachable') return true;
  if (code === 'invalid_answer') return status !== undefined;
  return status !== undefined && (status >= 500 || status === 408);
}

/** The endpoint class a connector error names (`token` for the token exchange). */
const endpointClassOf = (error: unknown): string | undefined => {
  if (!(error instanceof Error)) return undefined;
  const value = (error as unknown as Record<string, unknown>)['endpointClass'];
  return typeof value === 'string' ? value : undefined;
};

/** How many requests a failed call sent, when the connector's error says; one otherwise. */
const attemptsOf = (error: unknown): number => {
  const attempts = fieldOf(error, 'attempts');
  return typeof attempts === 'number' && attempts >= 0 ? attempts : 1;
};

/** Thrown inside the loop to stop this run's orders after a 429; the loop treats it as a cut. */
class StopOrders extends Error {
  override readonly name = 'StopOrders';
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
        unconfirmed: 0,
        refused: 0,
        ready: 0,
        waiting: 0,
        failed: 0,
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
      const ordersSent = (): number => summary.ordered + summary.unconfirmed + summary.refused;
      const capReached = (): boolean => ordersSent() >= MAX_ORDERS_PER_RUN;
      for (const [index, version] of due.entries()) {
        if (run.signal.aborted) {
          cut = true;
          summary.left += due.length - index;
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
        const mayOrder = at >= nextOrderAt(version);

        /** One order, stored with its answer as it came, so it is never sent again before its wait. */
        const order = async (replaceExisting: boolean): Promise<void> => {
          const callOptions = context.callOptions();
          const sent = {
            translate_requested_at: startedAt,
            translate_tries: version.translate_tries + 1,
          };
          try {
            const result = await run.call(
              (signal) => translator.startTranslation(ref, { replaceExisting, signal }),
              { timeoutMs: callOptions.timeoutMs },
            );
            calls += result.attempts;
            summary.ordered += 1;
            await save(version, {
              ...sent,
              translate_result: 'ordered',
              translate_source_state: null,
            });
          } catch (error) {
            if (run.signal.aborted || isBudgetRefusal(error)) throw error;
            if (isRateLimited(error)) {
              calls += attemptsOf(error);
              throw new StopOrders();
            }
            // THE TOKEN EXCHANGE before the order (its own endpoint class, `token`): when it fails, the order was
            // never sent. Not an order and not a try; the exchange is counted by the sign-in client's own token
            // budget, not in this run's `calls` (as for a read). The version is looked at again later.
            if (endpointClassOf(error) === 'token') {
              options.onError?.(error);
              await save(version, {});
              return;
            }
            // Review re-check: the source ANSWERED 2xx (it took the order) but its body could not be read in time
            // or as JSON. It is an order the source took: `ordered`, one more try, never sent again for it.
            if (isTakenAnswer(error)) {
              calls += attemptsOf(error);
              summary.ordered += 1;
              options.onError?.(error);
              await save(version, {
                ...sent,
                translate_result: 'ordered',
                translate_source_state: null,
              });
              return;
            }
            const status = refusalStatus(error);
            if (status !== undefined) {
              calls += attemptsOf(error);
              summary.refused += 1;
              await save(version, {
                ...sent,
                translate_result: 'refused',
                translate_source_state: `http_${status}`,
              });
              return;
            }
            if (isUnconfirmed(error)) {
              // Not known whether the source took it: stored as such, and sent again after its wait.
              calls += attemptsOf(error);
              summary.unconfirmed += 1;
              options.onError?.(error);
              await save(version, {
                ...sent,
                translate_result: 'unconfirmed',
                translate_source_state: null,
              });
              return;
            }
            // Review L2: nothing went out (a refused scope, a region not listed, not a bucket file). Not an order,
            // not a call; the version is looked at again later.
            options.onError?.(error);
            await save(version, {});
          }
        };

        try {
          // 1. A changed object without an order the source took: its manifest is the OLD content's (review H1).
          if (version.changed && version.translate_result !== 'ordered') {
            if (!mayOrder) {
              // Waiting out the wait after a refused, unanswered or failed order: no call, nothing read.
              if (version.translate_result === 'failed') summary.failed += 1;
              else summary.waiting += 1;
              await save(version, {});
              continue;
            }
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
              // A job is running: an order of ours whose answer was unknown was taken after all.
              summary.waiting += 1;
              await save(version, {
                translate_result:
                  version.translate_result === 'ordered' ||
                  version.translate_result === 'unconfirmed'
                    ? 'ordered'
                    : 'waiting',
                translate_source_state: null,
              });
              break;
            case 'none':
            case 'missing_format':
              if (!mayOrder && gaveUp(version, at)) {
                // The last order is spent and its copy never came: said as failed, and not looked at again.
                summary.failed += 1;
                await save(version, { translate_result: 'failed', translate_source_state: null });
              } else if (!mayOrder) {
                // Ordered and not there yet (the source may not have made its manifest), or waiting out a wait.
                summary.waiting += 1;
                await save(version, {});
              } else if (capReached()) {
                summary.left += 1;
              } else {
                await order(version.changed);
              }
              break;
            case 'failed':
              if (mayOrder && !capReached()) {
                await order(true);
              } else {
                if (mayOrder) summary.left += 1;
                summary.failed += 1;
                await save(version, {
                  translate_result: 'failed',
                  translate_source_state: sourceWord(state.sourceState),
                });
              }
              break;
          }
        } catch (error) {
          if (run.signal.aborted || isBudgetRefusal(error) || error instanceof StopOrders) {
            cut = true;
            summary.left += due.length - index;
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
