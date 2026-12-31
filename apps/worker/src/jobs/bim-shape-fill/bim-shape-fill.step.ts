import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  RequestBudgetExceededError,
  type ModelShapeReader,
  type SourceModelShapeRead,
} from '@nexus/connectors-core';
import {
  cleanPolygonGeometry,
  ZONE_BOUNDARY_MAX_POINTS,
  type ProjectPlace,
  type SyncNotShownItem,
} from '@nexus/shared';
import type {
  BimSourceStepContext,
  BimSourceStepResult,
  BimSourceSyncStep,
} from '../bim-source-sync/bim-source-steps.js';
import { planShape, shapeInputHash, type ShapeLevel, type ShapePlan } from './bim-shape-plan.js';
import {
  BimShapeStore,
  type ShapeFillCursor,
  type ShapeFillDone,
  type ShapeModel,
} from './bim-shape-store.js';

/**
 * THE SHAPE FILL (P2-48b, ADR 0026; `05` section 7.2a): each building of a model gets its light shape for the maps,
 * its outline and its height, from the CURRENT model version, by itself. Nobody draws or types anything, and there
 * is no route that changes a shape. An `afterVersions` step of `bim-source-sync`, right after P2-50's
 * `model-sync` (`withShapeStep`), so a version made current in a run is read in the same run.
 *
 * One run, for every model with a current version and a live building:
 *   1. a model whose stored levels are not those of the version shown yet waits (P2-50 review M1): no read;
 *   2. a version already read WITH THE SAME INPUTS (`shapeInputHash`: the levels, the building, the project's point
 *      and boundary, the distance limit) is not read again; nor one whose last read gave nothing, before
 *      `SHAPE_RETRY_MS`. So a version costs one read, whatever the number of users or runs (hard rule 4);
 *   3. otherwise ONE read through the reader, inside `run.call` with `context.callOptions` (the connector's request
 *      budget and the run's time apply), then the plan (`planShape`) and, when the plan says so, ONE statement that
 *      writes the whole unit (`BimShapeStore.writeUnit`);
 *   4. `notShown[]`: the step's FULL current list, one `building_shape` line per building whose current outline
 *      is not on the map, with the reason.
 *
 * NOT WIRED (Q678): no reader exists. The Autodesk connector's raw reads are there (`readOutline`,
 * `readGeoreference`), but how they place a building is for the spike to prove (P2-41a, Q504, Q505, Q681), and the
 * keys are not there (Q527). The production factory takes the reader: `createBimSourceSyncSteps(connector,
 * { shapeReader })` puts this step right after the model sync once one is given (Q706); `jobs.module.ts` gives the
 * factory's list to `BIM_SOURCE_SYNC_STEPS`.
 *
 * A read that fails, or for which the source cannot answer yet (`found: false`), writes nothing and keeps the
 * stored shape; that version is not read again for `SHAPE_RETRY_MS` (a new version is read at once). So is a read
 * whose write fails. A budget refusal or the end of the run's time cuts the step with no back-off; the rest is done
 * at the next run. One model that fails never stops the others. The step asks the source only through the reader:
 * it starts no conversion and downloads no model file (Q493).
 */

export const BIM_SHAPE_FILL_STEP = 'shape-fill';
/** `SPATIAL_MAX_SHAPE_DISTANCE_M` of `05` section 7.2a, when the worker's configuration does not set it. */
export const SHAPE_MAX_DISTANCE_M_DEFAULT = 5000;
/** A version that gave nothing to write is read again after a day, as P2-51's `ZONE_RETRY_MS`. */
export const SHAPE_RETRY_MS = 24 * 60 * 60 * 1000;
/** How long one shape read may take, before any wait for the budget, when the reader does not say (Q683). */
export const SHAPE_READ_TIMEOUT_MS_DEFAULT = 60_000;
const READ_TIMEOUT_MS_MIN = 1_000;
const READ_TIMEOUT_MS_MAX = 600_000;

/** The step it must run after, in the same run: P2-50's model sync. A name, not an import. */
export const SHAPE_STEP_RUNS_AFTER = ['model-sync'] as const;

/**
 * The `afterVersions` list with the shape step right after P2-50's `model-sync` (so a version made current is read
 * in the same run, and before P2-51's zones, which must stay last). Without a `model-sync` step, at the end. A shape
 * step already in the list is moved.
 */
export function withShapeStep(
  afterVersions: readonly BimSourceSyncStep[],
  shape: BimSourceSyncStep,
): BimSourceSyncStep[] {
  const rest = afterVersions.filter((step) => step.name !== shape.name);
  const at = rest.findIndex((step) => step.name === SHAPE_STEP_RUNS_AFTER[0]);
  if (at < 0) return [...rest, shape];
  return [...rest.slice(0, at + 1), shape, ...rest.slice(at + 1)];
}

export interface ShapeFillLogLine {
  event:
    | 'nexus.bim_shape.not_shown'
    | 'nexus.bim_shape.read_failed'
    | 'nexus.bim_shape.write_failed'
    | 'nexus.bim_shape.simplified'
    | 'nexus.bim_shape.height_not_stored'
    | 'nexus.bim_shape.cursor_save_failed';
  /** `bim.model.id`. Never a name. Absent on a line that counts over the whole run. */
  modelId?: string;
  /** A fixed code, or an error's name. */
  reason: string;
  count?: number;
  /** For `simplified`: the positions before. */
  from?: number;
  /** For `not_shown`: why the geometry was refused, a fixed code of `cleanBuildingFootprint`. */
  detail?: string;
  /** For `not_shown`: true when an older version's outline stays on the map. */
  kept?: boolean;
}

export interface BimShapeFillOptions {
  reader: ModelShapeReader;
  /** `SPATIAL_MAX_SHAPE_DISTANCE_M` of the worker's configuration. */
  maxDistanceM?: number;
  /** One line per model and reason, with counts and ids only. */
  log?: (line: ShapeFillLogLine) => void;
}

/** The requests a read says it made: a whole number, 0 or more; anything else counts as one (N2). */
export const attemptsOf = (attempts: unknown): number =>
  typeof attempts === 'number' && Number.isFinite(attempts) ? Math.max(0, Math.trunc(attempts)) : 1;

/** An error's name only: a message of a source or of the database can carry details. */
const errorName = (error: unknown): string =>
  error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(error.name) ? error.name : 'Error';

/** A project's boundary, checked as an outline is; one that is not clean geometry counts as none (Q682). */
function placeOf(model: ShapeModel): { place: ProjectPlace; boundaryUnusable: boolean } {
  const point = model.projectPoint ? { point: model.projectPoint } : {};
  if (model.projectBoundary === null || model.projectBoundary === undefined) {
    return { place: point, boundaryUnusable: false };
  }
  const clean = cleanPolygonGeometry(model.projectBoundary, {
    maxPoints: ZONE_BOUNDARY_MAX_POINTS,
    maxBytes: Number.POSITIVE_INFINITY,
  });
  return clean.ok
    ? { place: { ...point, boundary: clean.boundary }, boundaryUnusable: false }
    : { place: point, boundaryUnusable: true };
}

export class BimShapeFillStep implements BimSourceSyncStep {
  readonly name = BIM_SHAPE_FILL_STEP;

  constructor(private readonly options: BimShapeFillOptions) {}

  async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
    const { run } = context;
    const store = new BimShapeStore(context.db, context.sourceSystem, run.signal);
    const log = this.options.log ?? ((): void => undefined);
    const maxDistanceM = this.options.maxDistanceM ?? SHAPE_MAX_DISTANCE_M_DEFAULT;
    const result: BimSourceStepResult = { read: 0, written: 0, calls: 0 };
    const at = context.startedAt;

    const { models, noBuilding, levelsPending } = await store.currentModels();
    if (noBuilding > 0) {
      log({ event: 'nexus.bim_shape.not_shown', reason: 'no_building', count: noBuilding });
    }
    if (levelsPending.length > 0) {
      log({
        event: 'nexus.bim_shape.not_shown',
        reason: 'levels_pending',
        count: levelsPending.length,
      });
    }
    const levels = await store.levelsOfBuildings([...new Set(models.map((m) => m.buildingId))]);

    const cursor: ShapeFillCursor = await store.loadCursor();
    const before = JSON.stringify(cursor);
    // A model that is gone is forgotten; if it comes back, it is read again.
    const live = new Set([...models, ...levelsPending].map((m) => m.modelId));
    for (const part of [cursor.done, cursor.tried, cursor.why]) {
      for (const modelId of Object.keys(part)) if (!live.has(modelId)) delete part[modelId];
    }
    const ownTimeout = this.options.reader.readTimeoutMs;
    const readTimeoutMs =
      typeof ownTimeout === 'number' && Number.isFinite(ownTimeout)
        ? Math.min(READ_TIMEOUT_MS_MAX, Math.max(READ_TIMEOUT_MS_MIN, ownTimeout))
        : SHAPE_READ_TIMEOUT_MS_DEFAULT;
    let boundaryUnusable = 0;
    const places = new Map<string, { place: ProjectPlace; boundaryUnusable: boolean }>();
    let finished = false;
    let saveFailed: { error: unknown } | undefined;
    const tried = (modelId: string, version: string): void => {
      cursor.tried[modelId] = { v: version, at: at.toISOString() };
    };

    try {
      for (const model of models) {
        const ownLevels: ShapeLevel[] = levels.get(model.buildingId) ?? [];
        // The hash of the inputs, with the stored state the last result rested on: an older version's outline
        // kept in the row (and whether that version is retired), or none (re-check L1).
        const hashWith = (kept: { versionId: string; retired: boolean } | null): string =>
          shapeInputHash({
            buildingId: model.buildingId,
            levels: ownLevels,
            ...(model.projectPoint ? { projectPoint: model.projectPoint } : {}),
            projectBoundary: model.projectBoundary,
            maxDistanceM,
            kept,
          });
        const storedOther =
          model.stored.hasFootprint &&
          model.stored.versionId !== null &&
          model.stored.versionId !== model.versionId
            ? { versionId: model.stored.versionId, retired: model.stored.versionRetired }
            : null;
        const mark: ShapeFillDone = { v: model.sourceVersionId, h: hashWith(storedOther) };
        const done = cursor.done[model.modelId];
        if (done?.v === mark.v && done.h === mark.h) continue;
        const last = cursor.tried[model.modelId];
        if (last?.v === mark.v && at.getTime() - Date.parse(last.at) < SHAPE_RETRY_MS) continue;
        if (run.signal.aborted || run.timedOut) {
          result.cut = true;
          break;
        }

        let read: SourceModelShapeRead;
        try {
          read = await run.call(
            (signal) =>
              this.options.reader.readShape(
                { externalId: model.sourceVersionId, project: model.project },
                { signal },
              ),
            context.callOptions(readTimeoutMs),
          );
        } catch (error) {
          // The budget or the run's time: no back-off, the rest is read at the next run.
          if (error instanceof RequestBudgetExceededError || run.signal.aborted) {
            result.cut = true;
            break;
          }
          result.calls = (result.calls ?? 0) + 1;
          log({
            event: 'nexus.bim_shape.read_failed',
            modelId: model.modelId,
            reason: errorName(error),
          });
          // The stored shape stays; the version is tried again after the back-off.
          this.whyNot(cursor, model, mark.v);
          tried(model.modelId, mark.v);
          continue;
        }
        result.calls = (result.calls ?? 0) + attemptsOf(read.attempts);
        if (!read.found) {
          const reason = /^[a-z0-9_]{1,64}$/.test(read.reason) ? read.reason : 'not_exposed';
          log({ event: 'nexus.bim_shape.not_shown', modelId: model.modelId, reason });
          this.whyNot(cursor, model, mark.v);
          tried(model.modelId, mark.v);
          continue;
        }
        result.read += 1;

        // The project's boundary is checked once per project and run (N1).
        let placed = places.get(model.projectId);
        if (placed === undefined) {
          placed = placeOf(model);
          places.set(model.projectId, placed);
          if (placed.boundaryUnusable) boundaryUnusable += 1;
        }
        const { place } = placed;
        let plan: ShapePlan;
        try {
          plan = planShape({
            read,
            versionId: model.versionId,
            levels: ownLevels,
            project: place,
            maxDistanceM,
            stored: {
              hasFootprint: model.stored.hasFootprint,
              versionId: model.stored.versionId,
              versionRetired: model.stored.versionRetired,
            },
          });
          if (plan.unit) result.written += await store.writeUnit(model, plan.unit, at);
        } catch (error) {
          if (run.signal.aborted) throw error;
          log({
            event: 'nexus.bim_shape.write_failed',
            modelId: model.modelId,
            reason: errorName(error),
          });
          tried(model.modelId, mark.v);
          continue;
        }
        this.report(model.modelId, plan, log);
        if (plan.notShown === null) delete cursor.why[model.modelId];
        else cursor.why[model.modelId] = plan.notShown;
        // Written: the row now holds this version's unit, so the next run's hash has no kept outline in it.
        cursor.done[model.modelId] = plan.unit === null ? mark : { v: mark.v, h: hashWith(null) };
        delete cursor.tried[model.modelId];
        // A large outline is checked synchronously: give the worker's other jobs a turn between models.
        await nextTurn();
      }
      finished = true;
    } finally {
      if (boundaryUnusable > 0) {
        log({
          event: 'nexus.bim_shape.not_shown',
          reason: 'project_boundary_unusable',
          count: boundaryUnusable,
        });
      }
      // What was read is remembered even when the step is cut. Never after the run was cancelled.
      if (JSON.stringify(cursor) !== before && (!run.signal.aborted || run.timedOut)) {
        try {
          await new BimShapeStore(context.db, context.sourceSystem).saveCursor(cursor, at);
        } catch (error) {
          log({ event: 'nexus.bim_shape.cursor_save_failed', reason: errorName(error) });
          if (finished) saveFailed = { error };
        }
      }
    }
    if (saveFailed) throw saveFailed.error;
    result.notShown = notShownOf([...models, ...levelsPending], cursor);
    return result;
  }

  /**
   * A read that gave nothing: the outline on the map (if any) is an older version's, or there is none. The line
   * says `outline_not_readable` until a read of the version succeeds. A reason from a read of THIS version (the
   * same version read again for new inputs) stands; one of an earlier version is not shown for this one (N3).
   */
  private whyNot(cursor: ShapeFillCursor, model: ShapeModel, version: string): void {
    const sameVersion = cursor.done[model.modelId]?.v === version;
    const known = cursor.why[model.modelId];
    cursor.why[model.modelId] = sameVersion && known !== undefined ? known : 'outline_not_readable';
  }

  /** The log lines of one plan. Counts and fixed codes only. */
  private report(modelId: string, plan: ShapePlan, log: (line: ShapeFillLogLine) => void): void {
    if (plan.simplified) {
      log({
        event: 'nexus.bim_shape.simplified',
        modelId,
        reason: 'outline_simplified',
        from: plan.simplified.from,
        count: plan.simplified.to,
      });
    }
    if (plan.heightHeld) {
      log({ event: 'nexus.bim_shape.height_not_stored', modelId, reason: plan.heightHeld });
    }
    if (plan.notShown !== null) {
      log({
        event: 'nexus.bim_shape.not_shown',
        modelId,
        reason: plan.notShown,
        ...(plan.refused ? { detail: plan.refused } : {}),
        // An older version's outline stays on the map, whole.
        ...(plan.unit === null ? { kept: true } : {}),
      });
    }
  }
}

/**
 * The shape-fill step, self-contained: the steps' factory of `bim-source-sync` places it after `model-sync`, beside
 * the zones (`SHAPE_STEP_RUNS_AFTER`). Called only when the worker has the Autodesk source AND
 * `AUTODESK_SHAPE_READER_ENABLED=true` (`workerBimSourceSyncSteps` in `jobs.module.ts`; default false, Q764), with the
 * Autodesk reader of P2-48c (Q678, Q681).
 */
export function createShapeFillStep(options: BimShapeFillOptions): BimSourceSyncStep {
  return new BimShapeFillStep(options);
}

/**
 * The step's FULL current list for `notShown[]`: one `building_shape` line per live building whose current outline
 * is not on the map, with the reason of its last read, or else the stored reason. The job sorts and cuts the lists.
 */
export function notShownOf(
  models: readonly ShapeModel[],
  cursor: Pick<ShapeFillCursor, 'why'>,
): SyncNotShownItem[] {
  const lines: SyncNotShownItem[] = [];
  for (const model of models) {
    const reason =
      cursor.why[model.modelId] ?? (model.stored.hasFootprint ? null : model.stored.reason);
    if (reason === null || reason === undefined) continue;
    lines.push({
      kind: 'building_shape',
      projectId: model.projectId,
      name: model.buildingName.slice(0, 300),
      reason,
    });
  }
  return lines;
}
