import {
  RequestBudgetExceededError,
  type ModelZoneReader,
  type SourceModelZonesRead,
} from '@nexus/connectors-core';
import type {
  BimSourceStepContext,
  BimSourceStepResult,
  BimSourceSyncStep,
} from '../bim-source-sync/bim-source-steps.js';
import { planZones, zoneExternalId, ZONES_PER_MODEL_MAX, type ZonePlan } from './bim-zone-plan.js';
import { BimZoneStore } from './bim-zone-store.js';

/**
 * The zone sync (P2-51, ADR 0026): the model's own rooms and areas become the zones of the site layout. Nobody
 * draws. A step of `bim-source-sync`, after the version lists (`afterVersions`), and after the steps that make the
 * model, its current version and its levels.
 *
 * One run:
 *   1. retires the zones whose level or building is retired (no outside call);
 *   2. for every model whose CURRENT version it has not read yet, reads the rooms through the reader (one read
 *      per model version, inside `run.call`, so the connector's request budget and the run's time apply) and
 *      writes that model's zones in one transaction;
 *   3. remembers the version it read (`integration.cursor`), so a version is read once whatever the number of
 *      users or runs (hard rule 4).
 *
 * NOT WIRED: no reader exists (the Autodesk connector cannot list rooms, Q506) and the keys are not there (Q527).
 * `jobs.module.ts` gives the step to `BIM_SOURCE_SYNC_STEPS` when a reader is provided.
 *
 * A read that says "no room list" (`found: false`) changes nothing and is asked again at the next run. A read
 * that fails is asked again too. A budget refusal or the end of the run's time cuts the step; the rest is done at
 * the next run.
 */

export const BIM_ZONE_SYNC_STEP = 'zones';
/** `SPATIAL_MAX_SHAPE_DISTANCE_M` of `05` section 7.2a: farther than this from the project, no boundary. */
export const ZONE_MAX_DISTANCE_M_DEFAULT = 5000;
/** How long a room read may take. */
const READ_TIMEOUT_MS = 60_000;

export interface ZoneSyncLogLine {
  event: 'nexus.bim_zone.not_shown' | 'nexus.bim_zone.read_failed';
  /** `bim.model.id`. Never a name. Absent on a line that counts over the whole run. */
  modelId?: string;
  /** A fixed code. */
  reason: string;
  count?: number;
}

export interface BimZoneSyncOptions {
  reader: ModelZoneReader;
  /** Tells the connector how long a request may wait for room in the budget (as `ModelSource.setBudgetWait`). */
  setBudgetWait?: (maxWaitMs: number) => void;
  maxDistanceM?: number;
  /** One line per model and reason, with counts and ids only. */
  log?: (line: ZoneSyncLogLine) => void;
}

/** An error's name only: a message of a source can carry details. */
const errorName = (error: unknown): string =>
  error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(error.name) ? error.name : 'Error';

export class BimZoneSyncStep implements BimSourceSyncStep {
  readonly name = BIM_ZONE_SYNC_STEP;

  constructor(private readonly options: BimZoneSyncOptions) {}

  async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
    const { run } = context;
    const store = new BimZoneStore(context.db, context.sourceSystem, run.signal);
    const log = this.options.log ?? ((): void => undefined);
    const result: BimSourceStepResult = { read: 0, written: 0, calls: 0 };

    result.written += await store.retireOrphans(context.startedAt);

    const { models, noBuilding } = await store.currentModels();
    // A model with no building yet has no levels: skipped, and counted once per run.
    if (noBuilding > 0)
      log({ event: 'nexus.bim_zone.not_shown', reason: 'no_building', count: noBuilding });
    /** Outlines not stored because they are too far from their project, over the whole run. */
    let tooFar = 0;
    const cursor = await store.loadCursor();
    const before = JSON.stringify(cursor);
    // A model that is gone is forgotten; if it comes back, its version is read again.
    const live = new Set(models.map((m) => m.modelId));
    for (const modelId of Object.keys(cursor)) if (!live.has(modelId)) delete cursor[modelId];

    try {
      for (const model of models) {
        if (cursor[model.modelId] === model.sourceVersionId) continue;
        if (run.signal.aborted || run.timedOut) {
          result.cut = true;
          break;
        }
        this.options.setBudgetWait?.(Math.max(0, Math.min(60_000, run.remainingMs() - 1000)));

        let read: SourceModelZonesRead;
        try {
          read = await run.call(
            (signal) =>
              this.options.reader.readZones(
                { externalId: model.sourceVersionId, project: model.project },
                { signal },
              ),
            { timeoutMs: READ_TIMEOUT_MS },
          );
        } catch (error) {
          if (error instanceof RequestBudgetExceededError || run.signal.aborted) {
            result.cut = true;
            break;
          }
          // One model's read failed: the others go on, and this one is asked again at the next run.
          result.calls = (result.calls ?? 0) + 1;
          log({
            event: 'nexus.bim_zone.read_failed',
            modelId: model.modelId,
            reason: errorName(error),
          });
          continue;
        }
        result.calls = (result.calls ?? 0) + (read.attempts ?? 1);
        if (!read.found) {
          const reason = /^[a-z0-9_]{1,64}$/.test(read.reason) ? read.reason : 'no_room_list';
          log({ event: 'nexus.bim_zone.not_shown', modelId: model.modelId, reason });
          continue;
        }
        if (read.zones.length > ZONES_PER_MODEL_MAX) {
          log({
            event: 'nexus.bim_zone.not_shown',
            modelId: model.modelId,
            reason: 'too_many_rooms',
            count: read.zones.length,
          });
          continue;
        }
        result.read += read.zones.length;

        const keys = read.zones
          .filter((z) => typeof z.externalId === 'string')
          .map((z) => zoneExternalId(model.sourceItemExternalId, z.externalId));
        const plan = planZones({
          model: {
            id: model.modelId,
            projectId: model.projectId,
            sourceItemExternalId: model.sourceItemExternalId,
          },
          levelByGuid: await store.levelsByGuid(model.buildingId),
          ...(model.projectPoint ? { projectPoint: model.projectPoint } : {}),
          maxDistanceM: this.options.maxDistanceM ?? ZONE_MAX_DISTANCE_M_DEFAULT,
          zones: read.zones,
          invalidRows: read.invalidRows,
          stored: await store.storedZones({ id: model.modelId, projectId: model.projectId }, keys),
        });
        result.written += await store.apply(plan, model.projectId, context.startedAt);
        this.report(model.modelId, plan, read.invalidRows, log);
        tooFar += plan.counts.boundaryRefused.too_far_from_project ?? 0;
        cursor[model.modelId] = model.sourceVersionId;
      }
    } finally {
      // Once per run: a model with a default location would put every room far away.
      if (tooFar > 0) {
        log({
          event: 'nexus.bim_zone.not_shown',
          reason: 'boundary_too_far_from_project',
          count: tooFar,
        });
      }
      // What was read is remembered even when the step is cut. Never after the run was cancelled.
      if (JSON.stringify(cursor) !== before && (!run.signal.aborted || run.timedOut)) {
        await new BimZoneStore(context.db, context.sourceSystem).saveCursor(
          cursor,
          context.startedAt,
        );
      }
    }
    return result;
  }

  /** One line per reason: why a room of this model is not a zone, or has no outline. Counts only. */
  private report(
    modelId: string,
    plan: ZonePlan,
    invalidRows: number,
    log: (line: ZoneSyncLogLine) => void,
  ): void {
    const { counts } = plan;
    const line = (reason: string, count: number): void => {
      if (count > 0) log({ event: 'nexus.bim_zone.not_shown', modelId, reason, count });
    };
    line('unknown_level', counts.unknownLevel);
    line('no_level', counts.noLevel);
    line('invalid_rows', counts.invalid + invalidRows);
    line('other_project', counts.otherProject);
    for (const [reason, count] of Object.entries(counts.boundaryRefused)) {
      // The distance is counted over the whole run, in one line.
      if (reason !== 'too_far_from_project') line(`boundary_${reason}`, count);
    }
    if (counts.retireSkipped) line('retire_skipped', 1);
  }
}
