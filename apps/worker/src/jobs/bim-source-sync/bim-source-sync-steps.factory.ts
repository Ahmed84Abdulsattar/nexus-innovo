import type {
  ModelShapeReader,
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
  createShapeFillStep,
  type BimShapeFillOptions,
} from '../bim-shape-fill/bim-shape-fill.step.js';
import {
  BimZoneSyncStep,
  withZoneStep,
  type BimZoneSyncOptions,
} from '../bim-zone-sync/bim-zone-sync.step.js';
import type { BimSourceSyncStep, BimSourceSyncSteps } from './bim-source-steps.js';
import { createLevelsPlansStep, type LevelsPlansStepOptions } from './levels-plans-step.js';
import {
  createModelTranslateStep,
  type ModelTranslateStepOptions,
} from './model-translate-step.js';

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
  /**
   * P2-48b: the reader of a building's outline and height in a model. Given: the shape fill runs right after the
   * model sync (`withShapeStep`). Not given: no shape step (no reader exists yet, Q678, Q681).
   */
  shapeReader?: ModelShapeReader;
  /** The shape step's other options (`SPATIAL_MAX_SHAPE_DISTANCE_M`, its log). */
  shape?: Omit<BimShapeFillOptions, 'reader'>;
  linkTrack?: ModelLinkTrackOptions;
  levelsPlans?: LevelsPlansStepOptions;
  modelSync?: ModelSyncOptions;
  /** Where the model sync gets a viewer reference. Default: the connector. */
  viewableRefs?: ModelViewableRefSource;
  /**
   * P2-OSS (ADR 0027): the source's translator, for a source whose files Nexus orders converted (the Forge
   * buckets). Given: the model-translate step runs FIRST of `afterVersions`, and `levels-plans` reads only versions
   * it found ready (`onlyTranslated`). Not given (Forma): neither.
   */
  translate?: ModelTranslateStepOptions;
  /**
   * P2-OSS review L7: the file types that are models of this source (`markTracked`). Default `MODEL_FILE_TYPES`
   * (Revit, Q491); the Forge bucket source gives Revit and IFC.
   */
  modelFileTypes?: readonly string[];
}

/**
 * THE PRODUCTION LIST OF STEPS of `bim-source-sync` (P2-INTEG-W, Q706), in the order one run needs them
 * (`bim-source-steps.ts`):
 *
 *   link           `model-link-track`  P2-50: links source projects by their code, before the walks (Q701)
 *   markTracked    `model-track`       P2-50: marks the files the walks found
 *   afterVersions  `model-translate`   P2-OSS: only with a translator (the Forge buckets): orders the conversion
 *                                      of a new version once, and says when it is ready (ADR 0027)
 *                  `levels-plans`      P2-39: manifest state, 2D views and levels of new versions
 *                  `model-sync`        P2-50: models, versions, buildings, levels, plan links
 *                  `shape-fill`        P2-48b: right after the model sync, only with a shape reader
 *                  `zones`             P2-51: LAST, only with a room reader (`withZoneStep`)
 *
 * `jobs.module.ts` gives this to `BIM_SOURCE_SYNC_STEPS`, and the tests run the same list. A step after the model
 * sync goes into `afterModelSync` below (P2-48b's shape fill is there); the zones step stays last whatever is added.
 */
export function createBimSourceSyncSteps(
  connector: BimSourceStepsConnector,
  options: BimSourceSyncStepsOptions = {},
): BimSourceSyncSteps {
  // The steps right after `model-sync`: P2-48b's shape fill first (its SHAPE_STEP_RUNS_AFTER; a test checks the
  // list against its withShapeStep), only with a shape reader (none exists yet, Q681).
  const afterModelSync: BimSourceSyncStep[] = [
    ...(options.shapeReader
      ? [createShapeFillStep({ ...options.shape, reader: options.shapeReader })]
      : []),
  ];
  const afterVersions: BimSourceSyncStep[] = [
    ...(options.translate ? [createModelTranslateStep(options.translate)] : []),
    createLevelsPlansStep(connector, {
      ...options.levelsPlans,
      ...(options.translate ? { onlyTranslated: true } : {}),
    }),
    createModelSyncStep(options.viewableRefs ?? connector, options.modelSync),
    ...afterModelSync,
  ];
  return {
    link: createModelLinkTrackStep({
      ...options.linkTrack,
      ...(options.modelFileTypes ? { modelFileTypes: options.modelFileTypes } : {}),
    }),
    markTracked: createModelTrackStep(
      options.modelFileTypes ? { modelFileTypes: options.modelFileTypes } : {},
    ),
    afterVersions: options.zoneReader
      ? withZoneStep(
          afterVersions,
          new BimZoneSyncStep({ ...options.zones, reader: options.zoneReader }),
        )
      : afterVersions,
  };
}
