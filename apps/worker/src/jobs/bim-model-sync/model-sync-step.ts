import { randomUUID } from 'node:crypto';
import type { ModelViewableRefSource, SourceModelProjectRef } from '@nexus/connectors-core';
import type { DB } from '@nexus/db';
import { MODULE_FEED_KINDS, type ModuleKey, type SyncNotShownItem } from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { shortTx } from '../../db/tx.js';
import type {
  BimSourceStepContext,
  BimSourceStepResult,
  BimSourceSyncStep,
} from '../bim-source-sync/bim-source-steps.js';
import { linkFloorPlans } from '../bim-source-sync/levels-plans-step.js';
import { metresPerUnit } from './model-rules.js';

/**
 * P2-50: THE MODEL SYNC, an `afterVersions` step of `bim-source-sync` that runs after the levels and plans step of
 * P2-39 (ADR 0026 decisions 5 to 7). It reads ONLY THE CATALOGUE (`bim.source_*`) and writes the model registry and
 * the spatial rows. It asks the source nothing, so it costs no request and nothing depends on users.
 *
 * For every tracked file of a linked project (the rules of Q490 and Q491 are applied before, in `model-link-track`):
 *
 *   - MODEL. One `bim.model` (kind `building`), keyed by the source system and the file's id at the source.
 *   - VERSION. The newest live version of the file that the source has converted and that the catalogue has read
 *     to the end (`bim.source_version.detail_read_at`) becomes the model's current version: a `bim.model_version`
 *     row is inserted (`syncing`) and made `ready` in the same transaction, and the version that was current is
 *     `superseded`. A version that is not converted yet WAITS: no row, nothing is started, and the version before
 *     it stays current.
 *   - BUILDING AND LEVELS, in that same transaction: `core.building` (source system `bim`, the file's id) and one
 *     `core.level` per level of the catalogue that has a guid, keyed `<file id at the source>:<level guid>`, with
 *     `model_level_guid`. `elevation_m` (with `elevation_source = 'model'`) and `height_m` are written only when
 *     the source states the unit and the value fits; otherwise the stored values are left alone. Levels that the
 *     catalogue no longer has are retired. Then `linkFloorPlans` ties each level to its 2D view (P2-39's seam).
 *   - GONE. A file that is retired in the catalogue (the catalogue retires only after N complete reads without it),
 *     that is no longer tracked, or whose project is no longer linked: its model, its building and its levels are
 *     retired (`retired_at`), never deleted. Its versions are left as they are, so everything comes back when the
 *     file does. A single version that the source no longer lists is `retired`, and the newest one left becomes
 *     current again (`superseded` to `ready`, with a new `ready_at`).
 *   - BACK AGAIN (review N5). A row that was retired and is wanted again is made live on the SAME row: the model,
 *     the building, the level (`retired_at = NULL`), and a version (`retired` to `syncing` to `ready`).
 *   - `core.project_module`: the `site_layout` row of a project that has a current model version, so the module is
 *     listed; retired when it has none.
 *   - `notShown[]`: the full list of what is not shown and why, for integration health.
 *
 * WHAT THE DATABASE HOLDS IT TO (docs/06 section 3 items 21 and 22): the current version is the model's one `ready`
 * version; `retired_at` is set exactly when a version is `retired`; a model's building has the source system `bim`.
 *
 * One file is one short transaction, and a file whose rows the database refuses does not stop the others. Rows that
 * already say the same are not written: the same run twice changes nothing.
 */

export const MODEL_SYNC_STEP_NAME = 'model-sync';

const SITE_LAYOUT = 'site_layout' satisfies ModuleKey;
/** The source system of rows that come from a model (`core.building`, `core.level`; docs/06 section 3). */
const BIM = 'bim';
const MODEL_KIND = 'building';
const DELIVERY = 'aps_viewable';
const MAX_MODEL_NAME = 300;

export interface ModelSyncSummary {
  /** Tracked files of linked projects. */
  files: number;
  modelsInserted: number;
  modelsRevived: number;
  modelsRetired: number;
  /** Versions made current in this run. */
  versionsMadeCurrent: number;
  versionsRetired: number;
  levelsInserted: number;
  levelsUpdated: number;
  levelsRevived: number;
  levelsRetired: number;
  plansLinked: number;
  plansRetired: number;
  /** Files whose rows the database refused; the others went on. */
  failed: number;
  notShown: number;
}

export interface ModelSyncOptions {
  onSummary?: (summary: ModelSyncSummary) => void;
  onError?: (error: unknown) => void;
}

interface FileRow {
  item_id: string;
  external_id: string;
  name: string;
  project_id: string;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
}

interface SourceVersionRow {
  external_id: string;
  version_no: number;
  read: boolean;
  retired: boolean;
}

interface ModelVersionRow {
  id: string;
  source_version_id: string;
  status: 'syncing' | 'ready' | 'failed' | 'superseded' | 'retired';
}

interface SourceLevelRow {
  level_guid: string;
  name: string;
  elevation: string | null;
  height: string | null;
  elevation_unit: string | null;
}

interface LevelRow {
  id: string;
  external_id: string;
  name: string;
  elevation_m: string | null;
  elevation_source: string | null;
  height_m: string | null;
  sort_order: number;
  model_level_guid: string | null;
  retired_at: Date | null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const count = (result: { numAffectedRows?: bigint }): number => Number(result.numAffectedRows ?? 0);

/** The tracked live files of the live source projects that feed a live Nexus project. */
async function filesToShow(trx: Transaction<DB>, sourceSystem: string): Promise<FileRow[]> {
  return (
    await sql<FileRow>`
      SELECT i.id AS item_id, i.external_id, i.name, sp.project_id,
             sp.external_id AS project_external_id, sp.hub_external_id, sp.region
        FROM bim.source_item i
        JOIN bim.source_project sp ON sp.id = i.source_project_id
        JOIN core.project p ON p.id = sp.project_id AND p.retired_at IS NULL
       WHERE sp.source_system = ${sourceSystem} AND sp.retired_at IS NULL
         AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked
       ORDER BY i.id`.execute(trx)
  ).rows;
}

/** One file: its model, its versions, and (with a current version) its building, levels and plans. */
async function syncFile(
  trx: Transaction<DB>,
  file: FileRow,
  sourceSystem: string,
  refs: ModelViewableRefSource,
  at: Date,
  summary: ModelSyncSummary,
): Promise<number> {
  let written = 0;
  const name = file.name.slice(0, MAX_MODEL_NAME);

  // ---- the model ---------------------------------------------------------------------------------------------
  const known = (
    await sql<{
      id: string;
      project_id: string;
      building_id: string | null;
      name: string;
      retired_at: Date | null;
    }>`SELECT id, project_id, building_id, name, retired_at FROM bim.model
        WHERE source_system = ${sourceSystem} AND external_id = ${file.external_id}`.execute(trx)
  ).rows[0];
  // A model belongs to one Nexus project for good (its key is the file, and the project is part of every row
  // below it). A file whose source project now feeds ANOTHER Nexus project is not shown there: Q609.
  if (known && known.project_id !== file.project_id) return 0;
  let modelId: string;
  let buildingId = known?.building_id ?? null;
  if (!known) {
    modelId = randomUUID();
    await trx
      .insertInto('bim.model')
      .values({
        id: modelId,
        project_id: file.project_id,
        building_id: null,
        kind: MODEL_KIND,
        name,
        source_system: sourceSystem,
        external_id: file.external_id,
      })
      .execute();
    summary.modelsInserted += 1;
    written += 1;
  } else {
    modelId = known.id;
    if (known.retired_at !== null || known.name !== name) {
      await trx
        .updateTable('bim.model')
        .set({ name, retired_at: null })
        .where('id', '=', modelId)
        .execute();
      if (known.retired_at !== null) summary.modelsRevived += 1;
      written += 1;
    }
  }

  // ---- the versions ------------------------------------------------------------------------------------------
  const sourceVersions = (
    await sql<SourceVersionRow>`
      SELECT external_id, version_no, detail_read_at IS NOT NULL AS read, retired_at IS NOT NULL AS retired
        FROM bim.source_version WHERE source_item_id = ${file.item_id}
       ORDER BY version_no DESC`.execute(trx)
  ).rows;
  const modelVersions = (
    await sql<ModelVersionRow>`
      SELECT id, source_version_id, status FROM bim.model_version WHERE model_id = ${modelId}`.execute(
      trx,
    )
  ).rows;
  const liveAtSource = new Set(sourceVersions.filter((v) => !v.retired).map((v) => v.external_id));

  // A version the source no longer lists (the catalogue retired it after its N complete reads) is retired here.
  for (const version of modelVersions) {
    if (version.status === 'retired' || liveAtSource.has(version.source_version_id)) continue;
    await trx
      .updateTable('bim.model_version')
      .set({ status: 'retired', retired_at: at })
      .where('id', '=', version.id)
      .execute();
    version.status = 'retired';
    summary.versionsRetired += 1;
    written += 1;
  }

  // The version to show: the newest live one that the source has converted and the catalogue has read to the end.
  const wanted = sourceVersions.find((v) => !v.retired && v.read);
  let current = modelVersions.find((v) => v.status === 'ready');
  if (wanted && current?.source_version_id !== wanted.external_id) {
    let row = modelVersions.find((v) => v.source_version_id === wanted.external_id);
    if (!row) {
      const project: SourceModelProjectRef = {
        externalId: file.project_external_id,
        hubExternalId: file.hub_external_id,
        ...(file.region !== null ? { region: file.region } : {}),
      };
      // Where a viewer finds it: worked out by the connector, no request. None: this version cannot be shown.
      const ref = refs.viewableRef({ externalId: wanted.external_id, project });
      if (ref) {
        const id = randomUUID();
        await trx
          .insertInto('bim.model_version')
          .values({
            id,
            model_id: modelId,
            project_id: file.project_id,
            version_no: wanted.version_no,
            source_version_id: wanted.external_id,
            delivery: DELIVERY,
            provider_ref: JSON.stringify({ urn: ref.urn, region: ref.region }),
          })
          .execute();
        row = { id, source_version_id: wanted.external_id, status: 'syncing' };
        written += 1;
      }
    } else if (row.status === 'retired' || row.status === 'failed') {
      // Listed again (N5), or failed before: the same row goes through `syncing` again.
      await trx
        .updateTable('bim.model_version')
        .set({ status: 'syncing', retired_at: null, failure_reason: null })
        .where('id', '=', row.id)
        .execute();
      row.status = 'syncing';
      written += 1;
    }
    if (row) {
      if (current) {
        await trx
          .updateTable('bim.model_version')
          .set({ status: 'superseded' })
          .where('id', '=', current.id)
          .execute();
        written += 1;
      }
      // `ready_at` says when THIS version became the current one, also when it becomes current a second time.
      await trx
        .updateTable('bim.model_version')
        .set({ status: 'ready', ready_at: at })
        .where('id', '=', row.id)
        .execute();
      current = row;
      summary.versionsMadeCurrent += 1;
      written += 1;
    }
  }
  if (!current) return written;

  // ---- the building ------------------------------------------------------------------------------------------
  const building = (
    await sql<{ id: string; project_id: string; name: string; retired_at: Date | null }>`
      SELECT id, project_id, name, retired_at FROM core.building
       WHERE source_system = ${BIM} AND external_id = ${file.external_id}`.execute(trx)
  ).rows[0];
  if (building && building.project_id !== file.project_id) return written;
  if (!building) {
    buildingId = randomUUID();
    await trx
      .insertInto('core.building')
      .values({
        id: buildingId,
        project_id: file.project_id,
        name: file.name,
        source_system: BIM,
        external_id: file.external_id,
      })
      .execute();
    written += 1;
  } else {
    buildingId = building.id;
    if (building.retired_at !== null || building.name !== file.name) {
      await trx
        .updateTable('core.building')
        .set({ name: file.name, retired_at: null })
        .where('id', '=', buildingId)
        .execute();
      written += 1;
    }
  }
  if (known?.building_id !== buildingId) {
    await trx
      .updateTable('bim.model')
      .set({ building_id: buildingId })
      .where('id', '=', modelId)
      .execute();
    written += 1;
  }

  // ---- the levels --------------------------------------------------------------------------------------------
  const sourceLevels = (
    await sql<SourceLevelRow>`
      SELECT level_guid, name, elevation::text AS elevation, height::text AS height, elevation_unit
        FROM bim.source_level sl
       WHERE source_item_id = ${file.item_id} AND retired_at IS NULL AND level_guid IS NOT NULL
       -- By the NUMBER: the bare name would be the text alias of the select list, sorted by the locale.
       ORDER BY sl.elevation NULLS LAST, name COLLATE "C", level_guid COLLATE "C"`.execute(trx)
  ).rows;
  const levels = (
    await sql<LevelRow>`
      SELECT id, external_id, name, elevation_m::text AS elevation_m, elevation_source,
             height_m::text AS height_m, sort_order, model_level_guid, retired_at
        FROM core.level WHERE building_id = ${buildingId} AND source_system = ${BIM}`.execute(trx)
  ).rows;
  const levelByKey = new Map(levels.map((l) => [l.external_id, l]));
  const wantedKeys = new Set<string>();
  for (const [index, level] of sourceLevels.entries()) {
    const key = `${file.external_id}:${level.level_guid}`;
    wantedKeys.add(key);
    // A model value is written only when the source states the unit, and only when it fits the column.
    const metres = metresPerUnit(level.elevation_unit);
    const elevation =
      metres !== undefined && level.elevation !== null
        ? round2(Number(level.elevation) * metres)
        : undefined;
    const height =
      metres !== undefined && level.height !== null
        ? round2(Number(level.height) * metres)
        : undefined;
    const elevationFits = elevation !== undefined && Math.abs(elevation) < 1_000_000;
    const heightFits = height !== undefined && height > 0 && height <= 100;
    const stored = levelByKey.get(key);
    if (!stored) {
      await trx
        .insertInto('core.level')
        .values({
          id: randomUUID(),
          building_id: buildingId,
          name: level.name,
          sort_order: index,
          source_system: BIM,
          external_id: key,
          model_level_guid: level.level_guid,
          ...(elevationFits ? { elevation_m: String(elevation), elevation_source: 'model' } : {}),
          ...(heightFits ? { height_m: String(height) } : {}),
        })
        .execute();
      summary.levelsInserted += 1;
      written += 1;
      continue;
    }
    const set: Record<string, unknown> = {};
    if (stored.name !== level.name) set.name = level.name;
    if (stored.sort_order !== index) set.sort_order = index;
    if (stored.model_level_guid !== level.level_guid) set.model_level_guid = level.level_guid;
    // Where the version gives no value with a known unit, the stored value and its source are left alone.
    if (
      elevationFits &&
      (stored.elevation_m === null ||
        Number(stored.elevation_m) !== elevation ||
        stored.elevation_source !== 'model')
    ) {
      set.elevation_m = String(elevation);
      set.elevation_source = 'model';
    }
    if (heightFits && (stored.height_m === null || Number(stored.height_m) !== height)) {
      set.height_m = String(height);
    }
    if (stored.retired_at !== null) set.retired_at = null;
    if (Object.keys(set).length === 0) continue;
    await trx.updateTable('core.level').set(set).where('id', '=', stored.id).execute();
    if (stored.retired_at !== null) summary.levelsRevived += 1;
    else summary.levelsUpdated += 1;
    written += 1;
  }
  const gone = levels
    .filter((l) => l.retired_at === null && !wantedKeys.has(l.external_id))
    .map((l) => l.id);
  if (gone.length > 0) {
    await sql`UPDATE core.level SET retired_at = ${at}::timestamptz WHERE id = ANY(${gone}::uuid[])`.execute(
      trx,
    );
    summary.levelsRetired += gone.length;
    written += gone.length;
  }

  // ---- the plans (the seam of P2-39): in this transaction, so a level and its plan appear together -------------
  const links = await linkFloorPlans(trx, sourceSystem, at, file.item_id);
  summary.plansLinked += links.linked + links.revived;
  summary.plansRetired += links.retired;
  return written + links.linked + links.revived + links.retired;
}

/**
 * Retires the model, the building and the levels of every file that is no longer shown: retired in the catalogue,
 * no longer tracked, or in a project that is no longer linked (or retired). The versions are left as they are.
 */
async function retireGone(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
  summary: ModelSyncSummary,
): Promise<number> {
  const gone = (
    await sql<{ id: string; building_id: string | null }>`
      UPDATE bim.model m
         SET retired_at = ${at}::timestamptz
       WHERE m.source_system = ${sourceSystem} AND m.retired_at IS NULL
         AND NOT EXISTS (
               SELECT 1
                 FROM bim.source_item i
                 JOIN bim.source_project sp ON sp.id = i.source_project_id
                 JOIN core.project p ON p.id = sp.project_id AND p.retired_at IS NULL
                WHERE sp.source_system = m.source_system AND sp.retired_at IS NULL
                  AND sp.project_id = m.project_id
                  AND i.external_id = m.external_id
                  AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked)
      RETURNING m.id, m.building_id`.execute(trx)
  ).rows;
  if (gone.length === 0) return 0;
  summary.modelsRetired += gone.length;
  const buildings = gone.flatMap((m) => (m.building_id === null ? [] : [m.building_id]));
  let written = gone.length;
  if (buildings.length > 0) {
    const levels = await sql`
      UPDATE core.level SET retired_at = ${at}::timestamptz
       WHERE building_id = ANY(${buildings}::uuid[]) AND source_system = ${BIM} AND retired_at IS NULL`.execute(
      trx,
    );
    summary.levelsRetired += count(levels);
    const retired = await sql`
      UPDATE core.building SET retired_at = ${at}::timestamptz
       WHERE id = ANY(${buildings}::uuid[]) AND source_system = ${BIM} AND retired_at IS NULL`.execute(
      trx,
    );
    written += count(levels) + count(retired);
  }
  // The plan links of the levels that were just retired.
  const links = await linkFloorPlans(trx, sourceSystem, at);
  summary.plansRetired += links.retired;
  return written + links.retired;
}

/**
 * The `site_layout` row of `core.project_module` for this source: there while the project has a live model with a
 * current version, retired when it has none (never deleted; it comes back on the same row). `last_data_at` is when
 * the newest of those versions became current; `last_checked_at` is when the source project was last walked.
 */
async function writeModuleRows(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
): Promise<number> {
  const upserted = await sql`
    INSERT INTO core.project_module AS pm
           (project_id, module_key, source_system, feed_kind, last_data_at, last_checked_at)
    SELECT m.project_id, ${SITE_LAYOUT}, ${sourceSystem}, ${MODULE_FEED_KINDS[SITE_LAYOUT]},
           max(v.ready_at),
           (SELECT max(sp.last_walk_at) FROM bim.source_project sp
             WHERE sp.project_id = m.project_id AND sp.source_system = ${sourceSystem}
               AND sp.retired_at IS NULL)
      FROM bim.model m
      JOIN bim.model_version v ON v.model_id = m.id AND v.status = 'ready'
     WHERE m.source_system = ${sourceSystem} AND m.retired_at IS NULL
     GROUP BY m.project_id
    ON CONFLICT (project_id, module_key, source_system) DO UPDATE
       SET last_data_at = EXCLUDED.last_data_at,
           last_checked_at = EXCLUDED.last_checked_at,
           retired_at = NULL
     WHERE (pm.last_data_at, pm.last_checked_at, pm.retired_at)
           IS DISTINCT FROM (EXCLUDED.last_data_at, EXCLUDED.last_checked_at, NULL::timestamptz)`.execute(
    trx,
  );
  const retired = await sql`
    UPDATE core.project_module pm
       SET retired_at = ${at}::timestamptz
     WHERE pm.module_key = ${SITE_LAYOUT} AND pm.source_system = ${sourceSystem} AND pm.retired_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM bim.model m
                         JOIN bim.model_version v ON v.model_id = m.id AND v.status = 'ready'
                        WHERE m.project_id = pm.project_id AND m.source_system = ${sourceSystem}
                          AND m.retired_at IS NULL)`.execute(trx);
  return count(upserted) + count(retired);
}

/**
 * What is not shown, and why: the FULL list as the catalogue and the registry stand now, so the newest run alone is
 * the whole picture. Names are the source's own. The job puts it in a fixed order and cuts it to its limit.
 */
async function readNotShown(
  trx: Transaction<DB>,
  sourceSystem: string,
): Promise<SyncNotShownItem[]> {
  const out: SyncNotShownItem[] = [];
  // 1. Source projects that feed no Nexus project: no project has their code, or the code names two.
  const projects = await sql<{ name: string; several: boolean }>`
    SELECT sp.name,
           ((SELECT count(*) FROM core.project p WHERE p.retired_at IS NULL AND p.code = sp.job_number) > 1
            OR (SELECT count(*) FROM bim.source_project o
                 WHERE o.source_system = sp.source_system AND o.retired_at IS NULL
                   AND o.job_number = sp.job_number) > 1) AS several
      FROM bim.source_project sp
     WHERE sp.source_system = ${sourceSystem} AND sp.retired_at IS NULL AND sp.project_id IS NULL`.execute(
    trx,
  );
  for (const row of projects.rows) {
    out.push({
      kind: 'source_project',
      projectId: null,
      name: row.name,
      reason: row.several ? 'several_project_code_matches' : 'no_project_code_match',
    });
  }
  // 2. Tracked files whose newest version is not shown yet: the source has not finished its viewable, or the
  //    catalogue has not read it to the end. (The version before it, if any, is still shown.)
  const waiting = await sql<{ project_id: string; name: string }>`
    SELECT sp.project_id, i.name
      FROM bim.source_item i
      JOIN bim.source_project sp ON sp.id = i.source_project_id
      JOIN core.project p ON p.id = sp.project_id AND p.retired_at IS NULL
     WHERE sp.source_system = ${sourceSystem} AND sp.retired_at IS NULL
       AND i.retired_at IS NULL AND i.kind = 'file' AND i.tracked
       AND NOT EXISTS (
             SELECT 1 FROM bim.model m
               JOIN bim.model_version v ON v.model_id = m.id AND v.status = 'ready'
               JOIN bim.source_version sv ON sv.source_item_id = i.id AND sv.external_id = v.source_version_id
              WHERE m.source_system = sp.source_system AND m.external_id = i.external_id
                AND m.retired_at IS NULL AND sv.retired_at IS NULL
                AND sv.version_no = (SELECT max(n.version_no) FROM bim.source_version n
                                      WHERE n.source_item_id = i.id AND n.retired_at IS NULL))`.execute(
    trx,
  );
  for (const row of waiting.rows) {
    out.push({
      kind: 'model_version',
      projectId: row.project_id,
      name: row.name,
      reason: 'viewable_not_finished',
    });
  }
  // 3. Shown models with a level whose elevation has no known unit: the floor has no height on the map.
  const units = await sql<{ project_id: string; name: string; units: (string | null)[] }>`
    SELECT m.project_id, i.name, array_agg(DISTINCT sl.elevation_unit) AS units
      FROM bim.model m
      JOIN bim.source_project sp ON sp.source_system = m.source_system AND sp.project_id = m.project_id
                                AND sp.retired_at IS NULL
      JOIN bim.source_item i ON i.source_project_id = sp.id AND i.external_id = m.external_id
                            AND i.retired_at IS NULL
      JOIN bim.source_level sl ON sl.source_item_id = i.id AND sl.retired_at IS NULL
                              AND sl.level_guid IS NOT NULL AND sl.elevation IS NOT NULL
     WHERE m.source_system = ${sourceSystem} AND m.retired_at IS NULL AND m.building_id IS NOT NULL
     GROUP BY m.project_id, m.id, i.name`.execute(trx);
  for (const row of units.rows) {
    if (row.units.every((unit) => metresPerUnit(unit) !== undefined)) continue;
    out.push({
      kind: 'model_file',
      projectId: row.project_id,
      name: row.name,
      reason: 'level_unit_unknown',
    });
  }
  // 4. Floors of shown models with no 2D view tied to them by the model's own data.
  const floors = await sql<{ project_id: string; name: string }>`
    SELECT m.project_id, l.name
      FROM bim.model m
      JOIN core.level l ON l.building_id = m.building_id AND l.source_system = ${BIM} AND l.retired_at IS NULL
     WHERE m.source_system = ${sourceSystem} AND m.retired_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM bim.floor_plan f WHERE f.level_id = l.id AND f.retired_at IS NULL)`.execute(
    trx,
  );
  for (const row of floors.rows) {
    out.push({
      kind: 'floor_plan',
      projectId: row.project_id,
      name: row.name,
      reason: 'no_view_for_level',
    });
  }
  return out;
}

export function createModelSyncStep(
  refs: ModelViewableRefSource,
  options: ModelSyncOptions = {},
): BimSourceSyncStep {
  return {
    name: MODEL_SYNC_STEP_NAME,
    async run(context: BimSourceStepContext): Promise<BimSourceStepResult> {
      const { db, run, sourceSystem, startedAt } = context;
      const summary: ModelSyncSummary = {
        files: 0,
        modelsInserted: 0,
        modelsRevived: 0,
        modelsRetired: 0,
        versionsMadeCurrent: 0,
        versionsRetired: 0,
        levelsInserted: 0,
        levelsUpdated: 0,
        levelsRevived: 0,
        levelsRetired: 0,
        plansLinked: 0,
        plansRetired: 0,
        failed: 0,
        notShown: 0,
      };
      let written = 0;

      const files = await shortTx(db, run.signal, (trx) => filesToShow(trx, sourceSystem));
      summary.files = files.length;
      for (const file of files) {
        if (run.signal.aborted) return { read: files.length, written, cut: true };
        try {
          written += await shortTx(db, run.signal, (trx) =>
            syncFile(trx, file, sourceSystem, refs, startedAt, summary),
          );
        } catch (error) {
          // One file's rows were refused: its transaction is rolled back, what it showed before stays, and the
          // files after it go on.
          if (run.signal.aborted) throw error;
          summary.failed += 1;
          options.onError?.(error);
        }
      }
      written += await shortTx(db, run.signal, (trx) =>
        retireGone(trx, sourceSystem, startedAt, summary),
      );
      written += await shortTx(db, run.signal, (trx) =>
        writeModuleRows(trx, sourceSystem, startedAt),
      );
      const notShown = await shortTx(db, run.signal, (trx) => readNotShown(trx, sourceSystem));
      summary.notShown = notShown.length;
      options.onSummary?.(summary);
      return { read: files.length, written, notShown };
    },
  };
}
