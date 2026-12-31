import type { BimSourceSyncWarning } from '@nexus/shared';
import { shortTx } from '../../db/tx.js';
import type {
  BimSourceStepContext,
  BimSourceStepResult,
  BimSourceSyncStep,
} from '../bim-source-sync/bim-source-steps.js';
import { linkSourceProjects, markModelFiles, type ProjectLinkResult } from './model-rules.js';

export const MODEL_LINK_TRACK_STEP_NAME = 'model-link-track';
export const MODEL_TRACK_STEP_NAME = 'model-track';

/** Most `source_project_ambiguous` warnings one run writes; the rest are one `source_project_ambiguous_more`. */
export const MAX_AMBIGUOUS_WARNINGS = 10;

function ambiguityWarnings(ambiguous: ProjectLinkResult['ambiguous']): BimSourceSyncWarning[] {
  const named: BimSourceSyncWarning[] = ambiguous
    .slice(0, MAX_AMBIGUOUS_WARNINGS)
    .map((a) => ({ code: 'source_project_ambiguous', kept: a.kept, others: a.others }));
  const rest = ambiguous.length - named.length;
  return rest > 0 ? [...named, { code: 'source_project_ambiguous_more', count: rest }] : named;
}

export interface ModelLinkTrackOptions {
  /** Told once per run what the step did. Counts only. */
  onSummary?: (
    summary: Omit<ProjectLinkResult, 'ambiguous'> & { tracked: number; ambiguous: number },
  ) => void;
  /** The file types that are models of this source (`markModelFiles`). Default `MODEL_FILE_TYPES`. */
  modelFileTypes?: readonly string[];
}

/**
 * P2-50: the `link` step of `bim-source-sync`. It runs after the project list and BEFORE the folder walks (Q701):
 * only a linked project is walked, so a project it links is walked in the same run. The files the walks then find
 * are marked by `createModelTrackStep` (the `markTracked` step), so they are polled, and read by the step of P2-39,
 * in the same run.
 *
 *   1. It links each source project to its Nexus project by the key of Q490 (`linkSourceProjects`). A second
 *      source project with the code of a project that is already fed is a warning, `source_project_ambiguous`.
 *   2. It marks the files to show by the rule of Q491 (`markModelFiles`). Nobody else marks a file.
 *
 * It reads and writes the catalogue only: no request, nothing per user. Both writes are in one short transaction,
 * so a file is never tracked for a project that was unlinked in the same run. A row that already says the same is
 * not written: the same run twice changes nothing.
 */
export function createModelLinkTrackStep(options: ModelLinkTrackOptions = {}): BimSourceSyncStep {
  return {
    name: MODEL_LINK_TRACK_STEP_NAME,
    async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
      const { db, run, sourceSystem } = context;
      const result = await shortTx(db, run.signal, async (trx) => {
        const links = await linkSourceProjects(trx, sourceSystem);
        const tracked = await markModelFiles(trx, sourceSystem, options.modelFileTypes);
        return { ...links, tracked };
      });
      options.onSummary?.({ ...result, ambiguous: result.ambiguous.length });
      return {
        read: 0,
        written: result.linked + result.unlinked + result.tracked,
        // A newcomer that reports the code of a project another source project feeds (review M2): one warning
        // each for the first `MAX_AMBIGUOUS_WARNINGS`, and one count for the rest (re-check L5).
        ...(result.ambiguous.length > 0 ? { warnings: ambiguityWarnings(result.ambiguous) } : {}),
      };
    },
  };
}

/**
 * P2-50: the `markTracked` step of `bim-source-sync`. It runs after the folder walks and before the version lists,
 * and marks, by the rule of Q491, the files the walks of this run found (`markModelFiles`; the links are those the
 * `link` step made earlier in the run). Catalogue only, no request; a row that already says the same is not written.
 */
export function createModelTrackStep(
  options: { modelFileTypes?: readonly string[] } = {},
): BimSourceSyncStep {
  return {
    name: MODEL_TRACK_STEP_NAME,
    async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
      const { db, run, sourceSystem } = context;
      const tracked = await shortTx(db, run.signal, (trx) =>
        markModelFiles(trx, sourceSystem, options.modelFileTypes),
      );
      return { read: 0, written: tracked };
    },
  };
}
