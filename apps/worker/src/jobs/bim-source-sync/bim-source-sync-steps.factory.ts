import type {
  ModelSourceConnector,
  ModelVersionDetailReader,
  ModelViewableRefSource,
  ModelZoneReader,
} from '@nexus/connectors-core';
import {
  createModelLinkTrackStep,
  createModelTrackStep,
  type ModelLinkTrackOptions,
} from '../bim-model-sync/link-track-step.js';
import { createModelSyncStep, type ModelSyncOptions } from '../bim-model-sync/model-sync-step.js';
import {
  BimZoneSyncStep,
  withZoneStep,
  type BimZoneSyncOptions,
} from '../bim-zone-sync/bim-zone-sync.step.js';
import type { BimSourceSyncStep, BimSourceSyncSteps } from './bim-source-steps.js';
import { createLevelsPlansStep, type LevelsPlansStepOptions } from './levels-plans-step.js';

/**
 * What the steps read through: the model source's connector, which lists the catalogue, reads a version's levels
 * and views (P2-39) and gives a viewer reference (P2-50). The Autodesk connector is all three.
 */
export type BimSourceStepsConnector = ModelSourceConnector &
  ModelVersionDetailReader &
  ModelViewableRefSource;

export interface BimSourceSyncStepsOptions {
  /**
   * P2-51: the reader of a model's rooms. Given: the zones step runs, LAST. Not given: no zones step (no reader
   * exists yet: the Autodesk connector cannot list rooms, Q506).
   */
  zoneReader?: ModelZoneReader;
  /** The zones step's other options (the distance limit, its log). */
  zones?: Omit<BimZoneSyncOptions, 'reader'>;
  linkTrack?: ModelLinkTrackOptions;
  levelsPlans?: LevelsPlansStepOptions;
  modelSync?: ModelSyncOptions;
  /** Where the model sync gets a viewer reference. Default: the connector. */
  viewableRefs?: ModelViewableRefSource;
}

/**
 * THE PRODUCTION LIST OF STEPS of `bim-source-sync` (P2-INTEG-W, Q706), in the order one run needs them
 * (`bim-source-steps.ts`):
 *
 *   link           `model-link-track`  P2-50: links source projects by their code, before the walks (Q701)
 *   markTracked    `model-track`       P2-50: marks the files the walks found
 *   afterVersions  `levels-plans`      P2-39: manifest state, 2D views and levels of new versions
 *                  `model-sync`        P2-50: models, versions, buildings, levels, plan links
 *                  `zones`             P2-51: LAST, only with a room reader (`withZoneStep`)
 *
 * `jobs.module.ts` gives this to `BIM_SOURCE_SYNC_STEPS`, and the tests run the same list. TO ADD A STEP after the
 * model sync (P2-48b's building shape step, for example), put it in `afterModelSync` below: the zones step stays
 * last whatever is added.
 */
export function createBimSourceSyncSteps(
  connector: BimSourceStepsConnector,
  options: BimSourceSyncStepsOptions = {},
): BimSourceSyncSteps {
  const afterModelSync: BimSourceSyncStep[] = [];
  const afterVersions: BimSourceSyncStep[] = [
    createLevelsPlansStep(connector, options.levelsPlans),
    createModelSyncStep(options.viewableRefs ?? connector, options.modelSync),
    ...afterModelSync,
  ];
  return {
    link: createModelLinkTrackStep(options.linkTrack),
    markTracked: createModelTrackStep(),
    afterVersions: options.zoneReader
      ? withZoneStep(
          afterVersions,
          new BimZoneSyncStep({ ...options.zones, reader: options.zoneReader }),
        )
      : afterVersions,
  };
}
