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
import {
  planZones,
  zoneExternalId,
  zoneInputHash,
  zonePointsOf,
  ZONE_POINTS_PER_MODEL_MAX,
  ZONES_PER_MODEL_MAX,
  type ZonePlan,
} from './bim-zone-plan.js';
import type { SyncNotShownItem } from '@nexus/shared';
import {
  BimZoneStore,
  type ZoneNotShownCounts,
  type ZoneNotShownReason,
  type ZoneSyncCursor,
  type ZoneSyncDone,
} from './bim-zone-store.js';

/**
 * The zone sync (P2-51, ADR 0026): the model's own rooms and areas become the zones of the site layout. Nobody
 * draws. An `afterVersions` step of `bim-source-sync`, and the LAST one: it reads the models, buildings and levels
 * that P2-50's `model-sync` step writes in the same run (`withZoneStep`).
 *
 * One run:
 *   1. retires the zones whose level, building, model or project is retired (index probes, then only the zones
 *      found; no outside call; Q538);
 *   2. for every model whose current version it has not read WITH THE SAME INPUTS (the live levels of the model's
 *      building, the building, the project's point, the distance limit: `zoneInputHash`), reads the rooms through
 *      the reader (one read, inside `run.call`, so the connector's request budget and the run's time apply) and
 *      writes that model's zones in one transaction;
 *   3. remembers what it read (`integration.cursor`), so a version is read once per set of inputs, whatever the
 *      number of users or runs (hard rule 4).
 *
 * NOT WIRED because of Q506: no zone reader exists (the Autodesk connector cannot list rooms). The rest of the job is
 * wired (Q706); `createBimSourceSyncSteps(connector, { zoneReader })` adds this step last, with `withZoneStep`, once a
 * reader exists.
 *
 * WHAT IS NOT SHOWN (Q704): the step returns `notShown[]` lines of kind `zone`, one per Nexus project and reason,
 * with a count and no name: rooms on no known level (`unknown_level`), outlines the shape check refused
 * (`geometry_invalid`), far from the project (`too_far_from_project`), or with no project point to measure from
 * (`no_project_point`). They are the counts of the read that stored each model's current zones (`done.n` in the
 * cursor), so the list is the whole current picture at every run, also when nothing was read. The other reasons
 * (a failed read, no room list, too many rooms) stay in the log lines.
 *
 * A read that fails, says "no room list" (`found: false`), or has too many rooms or outline positions changes
 * nothing and retires nothing, and that version is not read again for `ZONE_RETRY_MS` (a new version is read at
 * once). So is a read whose write fails. A budget refusal or the end of the run's time cuts the step with no
 * back-off; the rest is done at the next run. One model that fails never stops the others.
 */

export const BIM_ZONE_SYNC_STEP = 'zones';
/** `SPATIAL_MAX_SHAPE_DISTANCE_M` of `05` section 7.2a: farther than this from the project, no boundary. */
export const ZONE_MAX_DISTANCE_M_DEFAULT = 5000;
/** A version that gave nothing to store is read again after a day, as P2-39's `detail_tried_at`. */
export const ZONE_RETRY_MS = 24 * 60 * 60 * 1000;
/**
 * How long a room read may take, before any wait for the budget, when the reader does not say
 * (`ModelZoneReader.readTimeoutMs`). To be reviewed when a real reader is wired (Q644).
 */
export const ZONE_READ_TIMEOUT_MS_DEFAULT = 60_000;
/** A reader's own time limit is used between these bounds. */
const READ_TIMEOUT_MS_MIN = 1_000;
const READ_TIMEOUT_MS_MAX = 600_000;

/**
 * The step names it must run after, in the same run: P2-39's levels and plans step and P2-50's model sync. Names,
 * not imports, so this module does not depend on theirs.
 */
export const ZONE_STEP_RUNS_AFTER = ['levels-plans', 'model-sync'] as const;

/**
 * The `afterVersions` list with the zones step LAST, so it sees the models, buildings and levels written earlier in
 * the same run. A zones step already in the list is moved to the end.
 */
export function withZoneStep(
  afterVersions: readonly BimSourceSyncStep[],
  zones: BimSourceSyncStep,
): BimSourceSyncStep[] {
  return [...afterVersions.filter((step) => step.name !== zones.name), zones];
}

export interface ZoneSyncLogLine {
  event:
    | 'nexus.bim_zone.not_shown'
    | 'nexus.bim_zone.read_failed'
    | 'nexus.bim_zone.write_failed'
    | 'nexus.bim_zone.cursor_save_failed';
  /** `bim.model.id`. Never a name. Absent on a line that counts over the whole run. */
  modelId?: string;
  /** A fixed code, or an error's name. */
  reason: string;
  count?: number;
}

export interface BimZoneSyncOptions {
  reader: ModelZoneReader;
  maxDistanceM?: number;
  /** One line per model and reason, with counts and ids only. */
  log?: (line: ZoneSyncLogLine) => void;
}

/** The requests a read says it made: a whole number, 0 or more; anything else counts as one (P2-48b review N2). */
const attemptsOf = (attempts: unknown): number =>
  typeof attempts === 'number' && Number.isFinite(attempts) ? Math.max(0, Math.trunc(attempts)) : 1;

/** An error's name only: a message of a source or of the database can carry details. */
const errorName = (error: unknown): string =>
  error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(error.name) ? error.name : 'Error';

export class BimZoneSyncStep implements BimSourceSyncStep {
  readonly name = BIM_ZONE_SYNC_STEP;

  constructor(private readonly options: BimZoneSyncOptions) {}

  async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
    const { run } = context;
    const store = new BimZoneStore(context.db, context.sourceSystem, run.signal);
    const log = this.options.log ?? ((): void => undefined);
    const maxDistanceM = this.options.maxDistanceM ?? ZONE_MAX_DISTANCE_M_DEFAULT;
    const result: BimSourceStepResult = { read: 0, written: 0, calls: 0 };
    const at = context.startedAt;

    result.written += await store.retireOrphans(at);

    const { models, noBuilding } = await store.currentModels();
    // A model with no building yet has no levels: skipped, and counted once per run.
    if (noBuilding > 0)
      log({ event: 'nexus.bim_zone.not_shown', reason: 'no_building', count: noBuilding });
    // The live levels of every model's building, in one statement: they are part of every model's inputs.
    const levels = await store.levelsOfBuildings([...new Set(models.map((m) => m.buildingId))]);

    /** Outlines not stored because of where they are, counted over the whole run (Q643). */
    let tooFar = 0;
    let noPoint = 0;
    const cursor: ZoneSyncCursor = await store.loadCursor();
    const before = JSON.stringify(cursor);
    // A model that is gone is forgotten; if it comes back, it is read again.
    const live = new Set(models.map((m) => m.modelId));
    for (const part of [cursor.done, cursor.tried]) {
      for (const modelId of Object.keys(part)) if (!live.has(modelId)) delete part[modelId];
    }
    const ownTimeout = this.options.reader.readTimeoutMs;
    const readTimeoutMs =
      typeof ownTimeout === 'number' && Number.isFinite(ownTimeout)
        ? Math.min(READ_TIMEOUT_MS_MAX, Math.max(READ_TIMEOUT_MS_MIN, ownTimeout))
        : ZONE_READ_TIMEOUT_MS_DEFAULT;
    /** False while an error may be on its way out of the loop: a failed save must not hide it. */
    let finished = false;
    /** A failed save after a loop that finished: thrown once the step is over. */
    let saveFailed: { error: unknown } | undefined;
    const tried = (modelId: string, version: string): void => {
      cursor.tried[modelId] = { v: version, at: at.toISOString() };
    };

    try {
      for (const model of models) {
        const levelByGuid = levels.get(model.buildingId) ?? new Map<string, string>();
        const mark: ZoneSyncDone = {
          v: model.sourceVersionId,
          h: zoneInputHash({
            buildingId: model.buildingId,
            levelByGuid,
            ...(model.projectPoint ? { projectPoint: model.projectPoint } : {}),
            maxDistanceM,
          }),
        };
        const done = cursor.done[model.modelId];
        if (done?.v === mark.v && done.h === mark.h) continue;
        const last = cursor.tried[model.modelId];
        if (last?.v === mark.v && at.getTime() - Date.parse(last.at) < ZONE_RETRY_MS) continue;
        if (run.signal.aborted || run.timedOut) {
          result.cut = true;
          break;
        }

        let read: SourceModelZonesRead;
        try {
          read = await run.call(
            (signal) =>
              this.options.reader.readZones(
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
          // One model's read failed: the others go on, and this version is tried again after the back-off.
          result.calls = (result.calls ?? 0) + 1;
          log({
            event: 'nexus.bim_zone.read_failed',
            modelId: model.modelId,
            reason: errorName(error),
          });
          tried(model.modelId, mark.v);
          continue;
        }
        result.calls = (result.calls ?? 0) + attemptsOf(read.attempts);
        if (!read.found) {
          const reason = /^[a-z0-9_]{1,64}$/.test(read.reason) ? read.reason : 'no_room_list';
          log({ event: 'nexus.bim_zone.not_shown', modelId: model.modelId, reason });
          tried(model.modelId, mark.v);
          continue;
        }
        if (read.zones.length > ZONES_PER_MODEL_MAX) {
          log({
            event: 'nexus.bim_zone.not_shown',
            modelId: model.modelId,
            reason: 'too_many_rooms',
            count: read.zones.length,
          });
          tried(model.modelId, mark.v);
          continue;
        }
        const points = zonePointsOf(read.zones);
        if (points > ZONE_POINTS_PER_MODEL_MAX) {
          log({
            event: 'nexus.bim_zone.not_shown',
            modelId: model.modelId,
            reason: 'too_many_points',
            count: points,
          });
          tried(model.modelId, mark.v);
          continue;
        }
        result.read += read.zones.length;

        let plan: ZonePlan;
        try {
          const keys = read.zones
            .filter((z) => typeof z.externalId === 'string')
            .map((z) => zoneExternalId(model.sourceItemExternalId, z.externalId));
          plan = await planZones({
            model: {
              id: model.modelId,
              projectId: model.projectId,
              sourceItemExternalId: model.sourceItemExternalId,
            },
            levelByGuid,
            ...(model.projectPoint ? { projectPoint: model.projectPoint } : {}),
            maxDistanceM,
            zones: read.zones,
            invalidRows: read.invalidRows,
            stored: await store.storedZones(
              { id: model.modelId, projectId: model.projectId },
              keys,
            ),
          });
          result.written += await store.apply(plan, model.projectId, at);
        } catch (error) {
          // A cancelled run stops here. Anything else is this model's alone: the others go on.
          if (run.signal.aborted) throw error;
          log({
            event: 'nexus.bim_zone.write_failed',
            modelId: model.modelId,
            reason: errorName(error),
          });
          tried(model.modelId, mark.v);
          continue;
        }
        this.report(model.modelId, plan, read.invalidRows, log);
        tooFar += plan.counts.boundaryRefused.too_far_from_project ?? 0;
        noPoint += plan.counts.boundaryRefused.no_project_point ?? 0;
        const n = notShownCounts(plan);
        cursor.done[model.modelId] = { ...mark, ...(n ? { n } : {}) };
        delete cursor.tried[model.modelId];
      }
      finished = true;
    } finally {
      // Once per run: a model with a default location would put every room far away.
      if (tooFar > 0) {
        log({
          event: 'nexus.bim_zone.not_shown',
          reason: 'boundary_too_far_from_project',
          count: tooFar,
        });
      }
      if (noPoint > 0) {
        log({
          event: 'nexus.bim_zone.not_shown',
          reason: 'boundary_no_project_point',
          count: noPoint,
        });
      }
      // What was read is remembered even when the step is cut. Never after the run was cancelled.
      if (JSON.stringify(cursor) !== before && (!run.signal.aborted || run.timedOut)) {
        try {
          await new BimZoneStore(context.db, context.sourceSystem).saveCursor(cursor, at);
        } catch (error) {
          // Logged, and thrown only when nothing else is: the error that stopped the loop is the one that counts.
          log({ event: 'nexus.bim_zone.cursor_save_failed', reason: errorName(error) });
          if (finished) saveFailed = { error };
        }
      }
    }
    if (saveFailed) throw saveFailed.error;
    const notShown = notShownLines(models, cursor);
    return notShown.length > 0 ? { ...result, notShown } : result;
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
      // Where an outline is (too far, no project point) is counted over the whole run, in one line each.
      if (reason !== 'too_far_from_project' && reason !== 'no_project_point') {
        line(`boundary_${reason}`, count);
      }
    }
    if (counts.retireSkipped) line('retire_skipped', 1);
  }
}

/** What one read could not make a zone, or an outline of, by the reason of integration health (Q704). */
function notShownCounts(plan: ZonePlan): ZoneNotShownCounts | undefined {
  const counts: ZoneNotShownCounts = {};
  const add = (reason: ZoneNotShownReason, count: number): void => {
    if (count > 0) counts[reason] = (counts[reason] ?? 0) + count;
  };
  add('unknown_level', plan.counts.unknownLevel + plan.counts.noLevel);
  for (const [refusal, count] of Object.entries(plan.counts.boundaryRefused)) {
    add(
      refusal === 'too_far_from_project' || refusal === 'no_project_point'
        ? refusal
        : 'geometry_invalid',
      count ?? 0,
    );
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

/**
 * The step's `notShown[]` (Q704): for every live model whose CURRENT version's zones are stored, the counts of that
 * read, added up per Nexus project and reason. One line each, with a count and no name.
 */
function notShownLines(
  models: readonly { modelId: string; projectId: string; sourceVersionId: string }[],
  cursor: ZoneSyncCursor,
): SyncNotShownItem[] {
  const lines = new Map<string, SyncNotShownItem & { count: number }>();
  for (const model of models) {
    const done = cursor.done[model.modelId];
    if (done?.n === undefined || done.v !== model.sourceVersionId) continue;
    for (const [reason, count] of Object.entries(done.n) as [ZoneNotShownReason, number][]) {
      const key = `${model.projectId} ${reason}`;
      const line = lines.get(key);
      if (line) line.count += count;
      else lines.set(key, { kind: 'zone', projectId: model.projectId, name: null, reason, count });
    }
  }
  return [...lines.values()];
}
