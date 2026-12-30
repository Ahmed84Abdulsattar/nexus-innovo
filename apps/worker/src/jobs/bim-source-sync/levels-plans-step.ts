import { randomUUID } from 'node:crypto';
import type {
  ModelVersionDetailReader,
  SourceModelLevel,
  SourceModelProjectRef,
  SourceModelVersionDetail,
} from '@nexus/connectors-core';
import type {
  BimSourceLevelWorkerInsert,
  BimSourceLevelWorkerUpdate,
  BimSourceViewWorkerInsert,
  BimSourceViewWorkerUpdate,
  DB,
} from '@nexus/db';
import { sql, type Transaction } from 'kysely';
import { DOWNLOAD_CALL_TIMEOUT_MS } from '../../common/job-runner.js';
import { shortTx } from '../../db/tx.js';
import type {
  BimSourceStepContext,
  BimSourceStepResult,
  BimSourceSyncStep,
} from './bim-source-steps.js';

/**
 * P2-39: THE LEVELS AND 2D PLANS STEP of `bim-source-sync` (an `afterVersions` step; ADR 0025 decision 4, ADR 0026).
 *
 * For every tracked file whose NEWEST version has not been read to the end yet, it asks the source what is inside
 * that version (`ModelVersionDetailReader.readVersionDetail`: what the source has already made of the file; nothing
 * is converted, ordered or downloaded) and writes the read copy:
 *
 *   - `bim.source_version.derivative_state`, as reported;
 *   - `bim.source_view`: the sheets and views;
 *   - `bim.source_level`: the levels, with `level_guid`, and elevation and height EXACTLY as reported (the unit only
 *     when the source states it);
 *   - `bim.source_level.plan_view_id`: the 2D view that THE MODEL'S DATA ties to the level;
 *   - `bim.floor_plan`: the link from the Nexus level to that view, once the level's `core.level` row exists.
 *
 * RULES
 *   - A PLAN IS TIED TO A LEVEL ONLY BY THE MODEL'S DATA (`SourceModelPlanTie`, a level guid on a viewport). Never by
 *     a name: the view "Floor Plan: Roof" is not the plan of the level "Roof" unless a viewport says so. A level
 *     with no tie has no plan (Q492).
 *   - A level is matched by its guid. A level the source gives no guid is matched by name, in order, and two levels
 *     with one name are two rows (Q460): a sync never fails on a name.
 *   - ONLY A COMPLETE READ RETIRES. A view or a level that the newest version no longer has is retired (never
 *     deleted) only when the read was complete: the version is converted and no row was dropped. A read that
 *     dropped a row writes what it read, retires nothing, clears no tie, and is tried again at the next run.
 *   - A CONVERTED VERSION WITH NO LEVEL DATA says nothing about the levels. While the file has live levels, such
 *     a read retires no level and takes no tie away, and the version is not done.
 *   - A VERSION THAT IS NOT DONE IS TRIED AGAIN AFTER A DAY (`DETAIL_RETRY_MS`), not at every run: a read that
 *     dropped a row, a read that failed, a file whose rows the database refused. Versions that were never tried
 *     go first. A new version that the source has not converted yet is asked about at every run for its first day.
 *     One file's failure, at the source or in the database, never stops the files after it.
 *   - A FAILURE KEEPS THE LAST GOOD ROWS (ADR 0026 decision 4). A read that fails, or a version the source has not
 *     converted yet, changes no view, level or plan: the rows of the last version that was read stay. Nothing is
 *     started at the source; the version waits.
 *   - A row that was retired (with its file, by the cascade of `bim-source-sync`, or because a version did not have
 *     it) and is listed again is made live again by `retired_at = NULL` on the SAME row (review N5).
 *   - THE NUMBER OF REQUESTS depends on the tracked files and their new versions only, never on users (rule 4): one
 *     read per file version that is not done, per run. A version that is done (`detail_read_at`) costs nothing.
 *     Every request goes through the connector's request budget; a refused request ends the step for this run
 *     (`cut`), and it goes on at the next run with the files that are left.
 *
 * THE SEAM WITH P2-50. This step never writes `core.level`: the Nexus level of a model level, and its
 * `model_level_guid`, are P2-50's (it upserts them when it makes a version current, from the rows written here). A
 * model level's Nexus level is found by its key, `core.level.external_id = <source item external id>:<level guid>`
 * with `source_system = 'bim'` (docs/06 section 3 item 24). Until that row exists the tie waits in
 * `bim.source_level.plan_view_id`; `linkFloorPlans` writes the `bim.floor_plan` link as soon as it does. The step
 * calls it at the end of every run (it asks the source nothing), and P2-50 may call it in its own transaction right
 * after it upserts the levels.
 */

export const LEVELS_PLANS_STEP_NAME = 'levels-plans';

/** What one run of the step did. Counts only. */
export interface LevelsPlansSummary {
  /** File versions that were due (the newest version of a tracked file, not read to the end yet). */
  due: number;
  /** Read to the end and written. */
  complete: number;
  /** Converted, and the read dropped a row: written, nothing retired, tried again. */
  partial: number;
  /** Not converted by the source yet (or its conversion failed): nothing written but the state. */
  waiting: number;
  /** The read failed: nothing written, the last good rows stay. */
  failed: number;
  /** A level that several 2D views are tied to in the same way: one was chosen by a fixed rule. */
  ambiguousPlans: number;
  /** Live model levels with a guid whose Nexus level (`core.level`) does not exist yet: P2-50 makes it. */
  levelsWithoutNexusLevel: number;
  plansLinked: number;
  plansRevived: number;
  plansRetired: number;
  cut: boolean;
}

export interface LevelsPlansStepOptions {
  /**
   * P2-OSS (ADR 0027): read only versions whose conversion the model-translate step found ready
   * (`translate_result = 'ready'`). For a source whose files Nexus orders converted (the Forge buckets): an object
   * written again keeps its id, so until the step has seen the NEW conversion finish, the manifest may still be the
   * one of the earlier content, and reading it would show the old model as the new version. Default false (Forma).
   */
  onlyTranslated?: boolean;
  /** Told once per run what the step did (for a log line). Counts only. */
  onSummary?: (summary: LevelsPlansSummary) => void;
  /** Told about a read that failed. The error's text is the connector's fixed text. */
  onError?: (error: unknown) => void;
}

interface DueVersion {
  item_id: string;
  version_id: string;
  version_external_id: string;
  derivative_state: string | null;
  first_seen_at: Date;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
}

interface StoredView {
  id: string;
  external_id: string;
  name: string;
  kind: string | null;
  dimension: string;
  last_seen_version_id: string;
  retired_at: Date | null;
}

interface StoredLevel {
  id: string;
  level_guid: string | null;
  name: string;
  elevation: string | null;
  elevation_unit: string | null;
  height: string | null;
  building_story: boolean | null;
  last_seen_version_id: string;
  plan_view_id: string | null;
  retired_at: Date | null;
}

/** The limits of the catalogue columns (migrations 0032): a row beyond them is dropped and counted, never cut. */
const MAX_TEXT = 500;
const MAX_STATE = 100;
const MAX_UNIT = 50;

/** Rows per INSERT statement, as in `bim-source-store.ts`: far below the 65,535 parameter limit. */
const INSERT_CHUNK = 500;
/**
 * A version whose read did not end complete (a dropped row, a failed read, no level data where levels are known, a
 * conversion that is still not there a day after the version was first seen) is read again after this long, not at
 * every run: a version that stays unreadable must not cost a request every few minutes (review L1, Q593).
 */
export const DETAIL_RETRY_MS = 24 * 60 * 60 * 1000;

function chunks<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

const fits = (value: string, max: number): boolean => value.length >= 1 && value.length <= max;

/** A numeric column (a string from the driver) against a reported number. No rounding on either side. */
const sameNumber = (stored: string | null, reported: number | undefined): boolean =>
  stored === null ? reported === undefined : reported !== undefined && Number(stored) === reported;

const isBudgetRefusal = (error: unknown): boolean =>
  error instanceof Error && error.name === 'RequestBudgetExceededError';

/** The budget refusal of a read that WAS waiting for room when its call ended (`RequestBudget.acquire`). */
const isAbortedBudgetWait = (error: unknown): boolean =>
  isBudgetRefusal(error) && (error as { waitAborted?: unknown }).waitAborted === true;

/**
 * The 2D view of each level, from the model's ties. A level tied to its own plan view (`via: 'view'`) takes that
 * one before a sheet that holds it. Several of the same kind: the one that is the plan today stays; otherwise the
 * first by the view's id, so two runs choose the same.
 */
function choosePlans(
  detail: SourceModelVersionDetail,
  viewIdOf: ReadonlyMap<string, string>,
  currentPlanOf: ReadonlyMap<string, string | null>,
): { plans: Map<string, string>; ambiguous: number } {
  const byLevel = new Map<string, { view: string[]; sheet: string[] }>();
  for (const tie of detail.planTies) {
    const viewId = viewIdOf.get(tie.viewExternalId);
    if (viewId === undefined) continue;
    const entry = byLevel.get(tie.levelGuid) ?? { view: [], sheet: [] };
    entry[tie.via].push(viewId);
    byLevel.set(tie.levelGuid, entry);
  }
  const plans = new Map<string, string>();
  let ambiguous = 0;
  for (const [levelGuid, entry] of byLevel) {
    const candidates = [...new Set(entry.view.length > 0 ? entry.view : entry.sheet)].sort();
    if (candidates.length === 0) continue;
    if (candidates.length > 1) ambiguous += 1;
    const current = currentPlanOf.get(levelGuid);
    plans.set(
      levelGuid,
      current !== undefined && current !== null && candidates.includes(current)
        ? current
        : candidates[0]!,
    );
  }
  return { plans, ambiguous };
}

/**
 * Writes one version's views, levels and ties, in the caller's transaction. Returns rows written and the count of
 * rows it had to drop (too long for a column).
 */
async function applyDetail(
  trx: Transaction<DB>,
  due: DueVersion,
  detail: SourceModelVersionDetail,
  at: Date,
): Promise<{ written: number; dropped: number; ambiguous: number; complete: boolean }> {
  let written = 0;
  let dropped = 0;

  // ---- the sheets and views ----------------------------------------------------------------------------------
  const storedViews = (
    await sql<StoredView>`
      SELECT id, external_id, name, kind, dimension, last_seen_version_id, retired_at
        FROM bim.source_view WHERE source_item_id = ${due.item_id}`.execute(trx)
  ).rows;
  const viewByExternal = new Map(storedViews.map((v) => [v.external_id, v]));
  const viewIdOf = new Map<string, string>();
  const viewInserts: BimSourceViewWorkerInsert[] = [];
  const listedViews = new Set<string>();
  /** Known rows that are listed and were last seen in an older version: moved on in one statement (below). */
  const seenViews: string[] = [];
  for (const view of detail.views) {
    if (!fits(view.externalId, MAX_TEXT) || !fits(view.name, MAX_TEXT)) {
      dropped += 1;
      continue;
    }
    const known = viewByExternal.get(view.externalId);
    if (!known) {
      const id = randomUUID();
      viewInserts.push({
        id,
        source_item_id: due.item_id,
        external_id: view.externalId,
        name: view.name,
        kind: view.kind ?? null,
        dimension: view.dimension,
        first_seen_version_id: due.version_id,
        last_seen_version_id: due.version_id,
      });
      viewIdOf.set(view.externalId, id);
      continue;
    }
    listedViews.add(known.id);
    viewIdOf.set(view.externalId, known.id);
    const set: BimSourceViewWorkerUpdate = {};
    if (known.name !== view.name) set.name = view.name;
    if (known.dimension !== view.dimension) set.dimension = view.dimension;
    // What the model says a view is. A read that dropped a row may have dropped the viewport that says it: such a
    // read never takes a kind away.
    const kind = view.kind ?? null;
    if (known.kind !== kind && (kind !== null || (detail.complete && detail.hasLevelData))) {
      set.kind = kind;
    }
    if (known.last_seen_version_id !== due.version_id) seenViews.push(known.id);
    if (known.retired_at !== null) set.retired_at = null;
    if (Object.keys(set).length === 0) continue;
    await trx.updateTable('bim.source_view').set(set).where('id', '=', known.id).execute();
    written += 1;
  }
  for (const rows of chunks(viewInserts, INSERT_CHUNK)) {
    await trx.insertInto('bim.source_view').values(rows).execute();
  }
  written += viewInserts.length;
  if (seenViews.length > 0) {
    await sql`UPDATE bim.source_view SET last_seen_version_id = ${due.version_id}::uuid
               WHERE id = ANY(${seenViews}::uuid[])`.execute(trx);
    written += seenViews.length;
  }

  // ---- the levels --------------------------------------------------------------------------------------------
  const storedLevels = (
    await sql<StoredLevel>`
      SELECT id, level_guid, name, elevation::text AS elevation, elevation_unit, height::text AS height,
             building_story, last_seen_version_id, plan_view_id, retired_at
        FROM bim.source_level WHERE source_item_id = ${due.item_id}
       ORDER BY created_at, id`.execute(trx)
  ).rows;
  const used = new Set<string>();
  const seenLevels: string[] = [];
  /** A live row first; else the row that was retired last: a level that comes back takes its own row. */
  const pick = (matches: (row: StoredLevel) => boolean): StoredLevel | undefined => {
    const free = storedLevels.filter((row) => !used.has(row.id) && matches(row));
    return (
      free.find((row) => row.retired_at === null) ??
      free.sort((a, b) => (b.retired_at?.getTime() ?? 0) - (a.retired_at?.getTime() ?? 0))[0]
    );
  };
  const matchOf = (level: SourceModelLevel): StoredLevel | undefined =>
    level.guid !== undefined
      ? pick((row) => row.level_guid === level.guid)
      : // No guid at the source: by name, in order. Two levels with one name are two rows.
        pick((row) => row.level_guid === null && row.name === level.name);

  const currentPlanOf = new Map<string, string | null>();
  for (const row of storedLevels) {
    if (row.level_guid !== null && row.retired_at === null) {
      currentPlanOf.set(row.level_guid, row.plan_view_id);
    }
  }
  const { plans, ambiguous } = choosePlans(detail, viewIdOf, currentPlanOf);
  const unit =
    detail.elevationUnit !== undefined && fits(detail.elevationUnit, MAX_UNIT)
      ? detail.elevationUnit
      : null;

  const levelInserts: BimSourceLevelWorkerInsert[] = [];
  for (const level of detail.levels) {
    if (!fits(level.name, MAX_TEXT) || (level.guid !== undefined && !fits(level.guid, MAX_TEXT))) {
      dropped += 1;
      continue;
    }
    const plan = level.guid !== undefined ? plans.get(level.guid) : undefined;
    const known = matchOf(level);
    if (!known) {
      levelInserts.push({
        id: randomUUID(),
        source_item_id: due.item_id,
        level_guid: level.guid ?? null,
        name: level.name,
        // As reported: the number's own text, no scale and no rounding.
        elevation: level.elevation !== undefined ? String(level.elevation) : null,
        elevation_unit: unit,
        height: level.height !== undefined ? String(level.height) : null,
        building_story: level.buildingStory ?? null,
        first_seen_version_id: due.version_id,
        last_seen_version_id: due.version_id,
        plan_view_id: plan ?? null,
      });
      continue;
    }
    used.add(known.id);
    const set: BimSourceLevelWorkerUpdate = {};
    if (known.name !== level.name) set.name = level.name;
    if (!sameNumber(known.elevation, level.elevation)) {
      set.elevation = level.elevation !== undefined ? String(level.elevation) : null;
    }
    if (!sameNumber(known.height, level.height)) {
      set.height = level.height !== undefined ? String(level.height) : null;
    }
    if (known.elevation_unit !== unit) set.elevation_unit = unit;
    const story = level.buildingStory ?? null;
    if (known.building_story !== story) set.building_story = story;
    if (known.last_seen_version_id !== due.version_id) seenLevels.push(known.id);
    if (known.retired_at !== null) set.retired_at = null;
    // A tie is set when the model gives one. It is taken away only by a complete read that gives none.
    const wantPlan = plan ?? null;
    if (known.plan_view_id !== wantPlan && (wantPlan !== null || detail.complete)) {
      // (Only a read WITH level data comes here: without it, no level is listed.)
      set.plan_view_id = wantPlan;
    }
    if (Object.keys(set).length === 0) continue;
    await trx.updateTable('bim.source_level').set(set).where('id', '=', known.id).execute();
    written += 1;
  }
  for (const rows of chunks(levelInserts, INSERT_CHUNK)) {
    await trx.insertInto('bim.source_level').values(rows).execute();
  }
  written += levelInserts.length;
  if (seenLevels.length > 0) {
    await sql`UPDATE bim.source_level SET last_seen_version_id = ${due.version_id}::uuid
               WHERE id = ANY(${seenLevels}::uuid[])`.execute(trx);
    written += seenLevels.length;
  }

  // ---- what the newest version no longer has: retired, only after a complete read ------------------------------
  const readToEnd = detail.complete && dropped === 0;
  // A converted version that carries NO LEVEL DATA says nothing about the levels (review H1): it is not "a model
  // with no levels". While the file has live levels, the level part of such a read is partial: no level is retired,
  // no tie is taken away, and the version is not done (it is tried again, with the back-off). A file that never had
  // a level (a drawing, a PDF) is complete without level data.
  const liveLevels = storedLevels.some((row) => row.retired_at === null);
  const levelsUnknown = !detail.hasLevelData && liveLevels;
  const complete = readToEnd && !levelsUnknown;
  if (readToEnd) {
    const goneLevels = detail.hasLevelData
      ? storedLevels
          .filter((row) => row.retired_at === null && !used.has(row.id))
          .map((row) => row.id)
      : [];
    if (goneLevels.length > 0) {
      await sql`UPDATE bim.source_level SET retired_at = ${at}::timestamptz, plan_view_id = NULL
                 WHERE id = ANY(${goneLevels}::uuid[])`.execute(trx);
      written += goneLevels.length;
    }
    const goneViews = storedViews
      .filter((row) => row.retired_at === null && !listedViews.has(row.id))
      .map((row) => row.id);
    if (goneViews.length > 0) {
      await sql`UPDATE bim.source_view SET retired_at = ${at}::timestamptz
                 WHERE id = ANY(${goneViews}::uuid[])`.execute(trx);
      written += goneViews.length;
    }
  }

  // ---- the version itself --------------------------------------------------------------------------------------
  const state = stateOf(detail);
  // A read that is not complete is marked as tried: it is read again after `DETAIL_RETRY_MS`, not at every run.
  await trx
    .updateTable('bim.source_version')
    .set({
      derivative_state: state,
      ...(complete ? { detail_read_at: at } : { detail_tried_at: at }),
    })
    .where('id', '=', due.version_id)
    .execute();
  written += 1;
  return { written, dropped, ambiguous, complete };
}

export interface FloorPlanLinkResult {
  linked: number;
  revived: number;
  retired: number;
  /** Live model levels with a guid whose `core.level` row does not exist yet (or is in another project). */
  levelsWithoutNexusLevel: number;
}

/**
 * THE SEAM (see the header): makes `bim.floor_plan` say what `bim.source_level.plan_view_id` says, for every level
 * of the source system whose Nexus level exists, or for one file only (`sourceItemId`). In the caller's transaction;
 * it asks the source nothing.
 *
 * - The Nexus level of a model level is the live `core.level` with `source_system = 'bim'` and
 *   `external_id = <source item external id>:<level guid>`, in a building of the Nexus project the file's source
 *   project feeds. No such level: nothing is linked, and the level is counted.
 * - One live link per level. A link whose view is no longer the level's plan (the plan moved, the level has no plan
 *   any more, the level or the view was retired) is RETIRED; the new one is inserted, or the same link that was
 *   retired before is made live again (`retired_at = NULL`). A link is never pointed at another view.
 * - Only links of files of this source system are touched.
 * - THE PLANS OF A FILE WAIT WITH ITS FLOORS (P2-50 review M1). While a file's model shows a version that is not
 *   the newest live version of the file, or that the catalogue has not read to the end, `bim.source_level` may hold
 *   what was read of ANOTHER version (P2-39 writes the newest version, also a partial read). The links of such a
 *   file are neither made nor taken away: they stay those of the version shown, like its `core.level` rows (the
 *   model sync leaves them alone too). A file with no model, or whose model shows nothing, is not held back.
 */
export async function linkFloorPlans(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
  sourceItemId?: string,
): Promise<FloorPlanLinkResult> {
  const only = sourceItemId ?? null;
  // What should be linked: (Nexus level, view), from live rows only. One definition, used by the three writes.
  const wanted = sql`
    WITH pending AS (
    SELECT i.id AS source_item_id
      FROM bim.source_item i
      JOIN bim.source_project p ON p.id = i.source_project_id
      JOIN bim.model m ON m.source_system = p.source_system AND m.external_id = i.external_id
                      AND m.project_id = p.project_id AND m.retired_at IS NULL
      JOIN bim.model_version mv ON mv.model_id = m.id AND mv.status = 'ready'
      LEFT JOIN LATERAL (SELECT n.external_id, n.detail_read_at
                           FROM bim.source_version n
                          WHERE n.source_item_id = i.id AND n.retired_at IS NULL
                          ORDER BY n.version_no DESC, n.external_id COLLATE "C" DESC LIMIT 1) n ON true
     WHERE p.source_system = ${sourceSystem}
       AND (${only}::uuid IS NULL OR i.id = ${only}::uuid)
       AND (n.external_id IS DISTINCT FROM mv.source_version_id OR n.detail_read_at IS NULL)),
    wanted_plan AS (
    SELECT DISTINCT ON (l.id) l.id AS level_id, b.project_id, sl.plan_view_id AS source_view_id, sl.source_item_id
      FROM bim.source_level sl
      JOIN bim.source_item i ON i.id = sl.source_item_id AND i.retired_at IS NULL
      JOIN bim.source_project p ON p.id = i.source_project_id AND p.retired_at IS NULL
      JOIN bim.source_view v ON v.id = sl.plan_view_id AND v.retired_at IS NULL AND v.dimension = '2d'
      JOIN core.level l ON l.source_system = 'bim' AND l.retired_at IS NULL
                       AND l.external_id = i.external_id || ':' || sl.level_guid
      JOIN core.building b ON b.id = l.building_id AND b.project_id = p.project_id
     WHERE p.source_system = ${sourceSystem}
       AND sl.retired_at IS NULL AND sl.level_guid IS NOT NULL
       AND (${only}::uuid IS NULL OR sl.source_item_id = ${only}::uuid)
       AND sl.source_item_id NOT IN (SELECT source_item_id FROM pending)
     ORDER BY l.id, sl.id)`;

  const retired = await sql`${wanted}
    UPDATE bim.floor_plan f SET retired_at = ${at}::timestamptz
     WHERE f.retired_at IS NULL
       AND (${only}::uuid IS NULL OR f.source_item_id = ${only}::uuid)
       AND f.source_item_id NOT IN (SELECT source_item_id FROM pending)
       AND EXISTS (SELECT 1 FROM bim.source_item i JOIN bim.source_project p ON p.id = i.source_project_id
                    WHERE i.id = f.source_item_id AND p.source_system = ${sourceSystem})
       AND NOT EXISTS (SELECT 1 FROM wanted_plan w
                        WHERE w.level_id = f.level_id AND w.source_view_id = f.source_view_id
                          AND w.source_item_id = f.source_item_id AND w.project_id = f.project_id)`.execute(
    trx,
  );

  // The same link that was retired before comes back on its own row (the newest of them).
  const revived = await sql`${wanted}
    UPDATE bim.floor_plan f SET retired_at = NULL
      FROM wanted_plan w
     WHERE f.level_id = w.level_id AND f.source_view_id = w.source_view_id
       AND f.source_item_id = w.source_item_id AND f.project_id = w.project_id
       AND f.retired_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM bim.floor_plan live WHERE live.level_id = w.level_id AND live.retired_at IS NULL)
       AND f.id = (SELECT o.id FROM bim.floor_plan o
                    WHERE o.level_id = w.level_id AND o.source_view_id = w.source_view_id
                      AND o.source_item_id = w.source_item_id AND o.project_id = w.project_id
                    ORDER BY o.created_at DESC, o.id DESC LIMIT 1)`.execute(trx);

  const linked = await sql`${wanted}
    INSERT INTO bim.floor_plan (id, project_id, level_id, source_view_id, source_item_id)
    SELECT gen_random_uuid(), w.project_id, w.level_id, w.source_view_id, w.source_item_id
      FROM wanted_plan w
     WHERE NOT EXISTS (SELECT 1 FROM bim.floor_plan live WHERE live.level_id = w.level_id AND live.retired_at IS NULL)`.execute(
    trx,
  );

  const waiting = await sql<{ n: number }>`
    SELECT count(*)::int AS n
      FROM bim.source_level sl
      JOIN bim.source_item i ON i.id = sl.source_item_id AND i.retired_at IS NULL
      JOIN bim.source_project p ON p.id = i.source_project_id AND p.retired_at IS NULL
     WHERE p.source_system = ${sourceSystem}
       AND sl.retired_at IS NULL AND sl.level_guid IS NOT NULL
       AND (${only}::uuid IS NULL OR sl.source_item_id = ${only}::uuid)
       AND NOT EXISTS (SELECT 1 FROM core.level l JOIN core.building b ON b.id = l.building_id
                        WHERE l.source_system = 'bim' AND l.retired_at IS NULL
                          AND l.external_id = i.external_id || ':' || sl.level_guid
                          AND b.project_id = p.project_id)`.execute(trx);
  return {
    linked: Number(linked.numAffectedRows ?? 0),
    revived: Number(revived.numAffectedRows ?? 0),
    retired: Number(retired.numAffectedRows ?? 0),
    levelsWithoutNexusLevel: waiting.rows[0]?.n ?? 0,
  };
}

/**
 * The file versions to read in this run: the newest live version of every live tracked file that is not read to
 * the end, and was not tried in the last `DETAIL_RETRY_MS`. Versions that were never tried come first (a new
 * version never waits behind one that keeps failing), then the one tried longest ago.
 */
async function dueVersions(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
  onlyTranslated: boolean,
): Promise<DueVersion[]> {
  const triedBefore = new Date(at.getTime() - DETAIL_RETRY_MS);
  return (
    await sql<DueVersion>`
      SELECT i.id AS item_id, v.id AS version_id, v.external_id AS version_external_id, v.derivative_state,
             v.first_seen_at, p.external_id AS project_external_id, p.hub_external_id, p.region
        FROM bim.source_item i
        JOIN bim.source_project p ON p.id = i.source_project_id
        JOIN LATERAL (SELECT sv.id, sv.external_id, sv.derivative_state, sv.detail_read_at, sv.detail_tried_at,
                             sv.first_seen_at, sv.translate_result
                        FROM bim.source_version sv
                       WHERE sv.source_item_id = i.id AND sv.retired_at IS NULL
                       ORDER BY sv.version_no DESC, sv.external_id COLLATE "C" DESC LIMIT 1) v ON true
       WHERE p.source_system = ${sourceSystem}
         AND p.retired_at IS NULL AND i.retired_at IS NULL AND i.tracked
         AND v.detail_read_at IS NULL
         ${onlyTranslated ? sql`AND v.translate_result = 'ready'` : sql``}
         AND (v.detail_tried_at IS NULL OR v.detail_tried_at <= ${triedBefore}::timestamptz)
       ORDER BY v.detail_tried_at NULLS FIRST, i.id`.execute(trx)
  ).rows;
}

const stateOf = (detail: SourceModelVersionDetail): string | null =>
  detail.derivativeState !== undefined && fits(detail.derivativeState, MAX_STATE)
    ? detail.derivativeState
    : null;

export function createLevelsPlansStep(
  reader: ModelVersionDetailReader,
  options: LevelsPlansStepOptions = {},
): BimSourceSyncStep {
  return {
    name: LEVELS_PLANS_STEP_NAME,
    async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
      const { db, run, sourceSystem, startedAt } = context;
      const summary: LevelsPlansSummary = {
        due: 0,
        complete: 0,
        partial: 0,
        waiting: 0,
        failed: 0,
        ambiguousPlans: 0,
        levelsWithoutNexusLevel: 0,
        plansLinked: 0,
        plansRevived: 0,
        plansRetired: 0,
        cut: false,
      };
      let read = 0;
      let written = 0;
      let calls = 0;

      /**
       * The version was tried and is not done: it is due again after `DETAIL_RETRY_MS`, or, with `dueAgainInMs`,
       * after that shorter time. Never throws.
       */
      const markTried = async (
        version: DueVersion,
        state?: string | null,
        dueAgainInMs: number = DETAIL_RETRY_MS,
      ): Promise<void> => {
        try {
          await shortTx(db, run.signal, (trx) =>
            trx
              .updateTable('bim.source_version')
              .set({
                // The to-do list takes a version tried `DETAIL_RETRY_MS` ago or earlier: a shorter wait is stored
                // as a time that much further back.
                detail_tried_at: new Date(startedAt.getTime() - DETAIL_RETRY_MS + dueAgainInMs),
                ...(state !== undefined ? { derivative_state: state } : {}),
              })
              .where('id', '=', version.version_id)
              .execute(),
          );
          written += 1;
        } catch (error) {
          if (!run.signal.aborted) options.onError?.(error);
        }
      };

      const due = await shortTx(db, run.signal, (trx) =>
        dueVersions(trx, sourceSystem, startedAt, options.onlyTranslated === true),
      );
      summary.due = due.length;
      for (const version of due) {
        if (run.signal.aborted) {
          summary.cut = true;
          break;
        }
        const project: SourceModelProjectRef = {
          externalId: version.project_external_id,
          hubExternalId: version.hub_external_id,
          ...(version.region !== null ? { region: version.region } : {}),
        };
        // One read is a manifest and, for a model, two reads of its level data: the download timeout, plus the
        // time the connector may wait for room in the budget (the job sets that wait from what the run has left).
        const callOptions = context.callOptions(DOWNLOAD_CALL_TIMEOUT_MS);
        let detail: SourceModelVersionDetail;
        // What the read itself ended with. The runner's `call` rejects AT the timeout, before the read has said why
        // it stopped; the read's own error is the exact signal (review R1).
        let readError: unknown;
        try {
          detail = await run.call(
            async (signal) => {
              try {
                return await reader.readVersionDetail(
                  { externalId: version.version_external_id, project },
                  { signal },
                );
              } catch (error) {
                readError = error;
                throw error;
              }
            },
            { timeoutMs: callOptions.timeoutMs },
          );
        } catch (error) {
          // At a timeout the call's signal has just aborted. A read that was waiting for room in the budget ends
          // with the budget's refusal at once (`RequestBudget.acquire`); one turn of the event loop lets it say so.
          // KEEP THE BUDGET'S ABORT PATH FREE OF TIMERS (review N2): from the aborted wait in `acquire` up to the
          // rejection of `readVersionDetail`, everything must settle in microtasks. A timer on that path (a retry
          // sleep, a delayed clean-up) would let this one turn pass first, and budget cuts would silently become
          // failures with a 24 hour back-off.
          if (readError === undefined && !run.signal.aborted) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          if (run.signal.aborted || isBudgetRefusal(error) || isBudgetRefusal(readError)) {
            // The budget or the run's time, not this file: the files that are left are read at the next run.
            summary.cut = true;
            // A read whose wait for room outlasted its call goes behind the versions never tried, for one poll
            // interval (review N1): it is due again at the next run, and it cannot be first at every run.
            if (
              !run.signal.aborted &&
              (isAbortedBudgetWait(error) || isAbortedBudgetWait(readError))
            ) {
              await markTried(version, undefined, context.settings.pollMinutes * 60_000);
            }
            break;
          }
          // Anything else is this file's own failure, a read that did not answer in time included: it is marked
          // as tried (so it cannot come first again at every run and hold up the files after it), and the next
          // file is read in this same run.
          // This file's read failed: its last good rows stay as they are, and the other files go on.
          summary.failed += 1;
          options.onError?.(error);
          await markTried(version);
          continue;
        }
        calls += detail.attempts;
        read += detail.views.length + detail.levels.length;

        // What the database does with one file must not stop the others (review M2).
        try {
          if (!detail.converted) {
            // Not converted by the source (or its conversion failed): nothing is started, the version waits. Only
            // the state is kept, as reported. A new version is asked about at every run; one that is still not
            // converted a day after it was first seen is asked about once a day.
            summary.waiting += 1;
            const state = stateOf(detail);
            const old = version.first_seen_at.getTime() <= startedAt.getTime() - DETAIL_RETRY_MS;
            if (old) await markTried(version, state);
            else if (state !== version.derivative_state) {
              await shortTx(db, run.signal, (trx) =>
                trx
                  .updateTable('bim.source_version')
                  .set({ derivative_state: state })
                  .where('id', '=', version.version_id)
                  .execute(),
              );
              written += 1;
            }
            continue;
          }
          const applied = await shortTx(db, run.signal, (trx) =>
            applyDetail(trx, version, detail, startedAt),
          );
          written += applied.written;
          summary.ambiguousPlans += applied.ambiguous;
          if (applied.complete) summary.complete += 1;
          else summary.partial += 1;
        } catch (error) {
          if (run.signal.aborted) throw error;
          summary.failed += 1;
          options.onError?.(error);
          await markTried(version);
        }
      }

      // The links, from what the catalogue says now. No request: it also links the levels that P2-50 has made since
      // the last run. Skipped only when the run itself is over.
      if (!run.signal.aborted) {
        const links = await shortTx(db, run.signal, (trx) =>
          linkFloorPlans(trx, sourceSystem, startedAt),
        );
        summary.plansLinked = links.linked;
        summary.plansRevived = links.revived;
        summary.plansRetired = links.retired;
        summary.levelsWithoutNexusLevel = links.levelsWithoutNexusLevel;
        written += links.linked + links.revived + links.retired;
      }
      options.onSummary?.(summary);
      return { read, written, calls, ...(summary.cut ? { cut: true } : {}) };
    },
  };
}
