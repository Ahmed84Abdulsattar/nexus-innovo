import type { ConnectorCallOptions } from './connector-health.js';
import type { SourceModelProjectRef } from './model-source-connector.js';

/**
 * THE ONE WRITE-LIKE CALL OF PHASE 2 (P2-OSS, ADR 0027): ask a model source to convert one file version for its
 * viewer, when the source has not done it by itself. Only the Forge bucket source has it (`autodesk_oss`): a file
 * that Innovo uploads to a bucket is converted only when somebody asks, and Nexus asks once per version so the model
 * is always ready to view (Ahmed, 2026-12-30).
 *
 * It is NOT part of `ModelSourceConnector`, which stays read-only (its contract refuses a method named like a write).
 * A source that can convert gives the worker a SEPARATE object of this interface, and only the worker's
 * `model-translate` step holds it. It changes no stored file of the source: it orders a converted copy and nothing
 * else (no upload, no move, no delete of an object).
 */

/** What one request did. Fixed words only, never a vendor message. */
export type ModelTranslationOutcome =
  /** The source took the job: the converted copy is being made. */
  | 'accepted'
  /** The source says the converted copy already exists: nothing new is made. */
  | 'exists';

export interface ModelTranslationResult {
  outcome: ModelTranslationOutcome;
  /** HTTP requests the call took (a refused token and its retry included). */
  attempts: number;
}

export interface StartModelTranslationOptions extends ConnectorCallOptions {
  /**
   * True: the source drops its earlier converted copy of this file first. Needed when the stored file changed under
   * the same name (a bucket object written again keeps its id), or when the earlier conversion failed; otherwise the
   * source answers that the copy exists and converts nothing.
   */
  replaceExisting?: boolean;
}

/**
 * Where the source's converted copy of one file version stands, as the source reports it (a READ):
 * - `none`: there is no converted copy and no job (never converted);
 * - `ready`: the viewer's copy exists and is finished;
 * - `missing_format`: a finished copy exists, but not in the viewer's format (another format was ordered);
 * - `in_progress`: a job is running;
 * - `failed`: the last job failed, or timed out.
 * `sourceState` is the source's own status word, when it gave one (shown as text, never interpreted).
 */
export type ModelTranslationStateWord =
  'none' | 'ready' | 'missing_format' | 'in_progress' | 'failed';

export interface ModelTranslationState {
  state: ModelTranslationStateWord;
  sourceState?: string;
  attempts: number;
}

export interface ModelTranslator {
  /** Reads where the converted copy of one file version stands. A read: nothing is ordered. */
  translationState(
    version: { externalId: string; project: SourceModelProjectRef },
    options?: ConnectorCallOptions,
  ): Promise<ModelTranslationState>;
  /**
   * Orders the conversion of one file version. Never retried inside: one call is one order. A refusal throws (the
   * connector's own error, with a fixed code); a budget refusal throws `RequestBudgetExceededError`.
   */
  startTranslation(
    version: { externalId: string; project: SourceModelProjectRef },
    options?: StartModelTranslationOptions,
  ): Promise<ModelTranslationResult>;
}

/**
 * A line of what a source's listing could not take, for integration health (P2-OSS): an object whose name does not
 * follow the upload rules, or a store (bucket) that could not be read. The source's own name, and a fixed reason.
 */
export interface SourceModelListingNotShown {
  /** The object's name (its key), or the store's name. */
  name: string;
  reason:
    | 'object_key_no_job_number'
    | 'object_key_not_in_layout'
    | 'object_key_not_scopable'
    | 'several_models_for_building'
    | 'bucket_not_readable';
}

/**
 * A source that remembers, from its last project list, what it could not list and why (P2-OSS). Asks the source
 * nothing: it is what the last `listProjects` that reached its end saw. Empty before the first one.
 */
export interface SourceModelListingReport {
  listingNotShown(): readonly SourceModelListingNotShown[];
}
