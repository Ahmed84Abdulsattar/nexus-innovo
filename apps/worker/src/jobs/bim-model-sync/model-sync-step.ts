import { randomUUID } from 'node:crypto';
import type { ModelViewableRefSource, SourceModelProjectRef } from '@nexus/connectors-core';
import type { DB } from '@nexus/db';
import {
  MODULE_FEED_KINDS,
  type BimSourceSyncWarning,
  type ModuleKey,
  type SyncNotShownItem,
  type SyncNotShownReason,
} from '@nexus/shared';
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
 *   - VERSION. The live versions of the file are taken newest first (`version_no DESC, external_id DESC`, review
 *     L1). The first one that the catalogue has read to the end (`bim.source_version.detail_read_at`, Q604), or that
 *     was the current version before (`superseded` or `ready`, Q612), is the version to show. A new one gets a
 *     `bim.model_version` row (`syncing`) and is made `ready` in the same transaction; the version that was current
 *     is `superseded`. A version that is not converted yet WAITS: no row, nothing is started, and the version before
 *     it stays current. So when the source takes the newest version away, the one before is current again at once,
 *     and its floors come back when P2-39 has read it again (Q612; the catalogue clears `detail_read_at` of the file
 *     when a version leaves, P2-39 L2).
 *   - BUILDING, in that same transaction: `core.building` (source system `bim`, the file's id).
 *   - LEVELS AND PLANS, in that same transaction, ONLY WHEN THEY ARE THOSE OF THE VERSION SHOWN (review M1): the
 *     current version is the newest live version of the file and the catalogue has read it to the end. Only then is
 *     `bim.source_level` the copy of the version the viewer opens (P2-39 writes what it read of the NEWEST version,
 *     also a partial read). One `core.level` per level of the catalogue that has a guid, keyed
 *     `<file id at the source>:<level guid>`, with `model_level_guid`. `elevation_m` (with
 *     `elevation_source = 'model'`) and `height_m` are written only when the source states the unit and the value
 *     fits; otherwise the stored values are left alone. Levels that the catalogue no longer has are retired. Then
 *     `linkFloorPlans` ties each level to its 2D view (P2-39's seam, which also leaves the plans of such a file
 *     alone). Otherwise the levels and plans stay as they are and the run says `levels_pending_newer_version`.
 *   - NO VERSION TO SHOW (review L3). When the model has no current version any more (its current one was retired
 *     and no other can be shown), its building and levels are retired in the same transaction, and so are their
 *     plans. They come back on the same rows when a version is current again.
 *   - GONE. A file that is retired in the catalogue (the catalogue retires only after N complete reads without it),
 *     that is no longer tracked, or whose project is no longer linked: its model, its building and its levels are
 *     retired (`retired_at`), never deleted. Its versions are left as they are (Q608), so everything comes back when
 *     the file does. A single version that the source no longer lists is `retired`.
 *   - BACK AGAIN (review N5). A row that was retired and is wanted again is made live on the SAME row: the model,
 *     the building, the level (`retired_at = NULL`), and a version (`retired` to `syncing` to `ready`).
 *   - `core.project_module`: the `site_layout` row of a project that has a current model version, so the module is
 *     listed; retired when it has none.
 *   - `notShown[]`: the full list of what is not shown and why, for integration health.
 *
 * WHAT THE DATABASE HOLDS IT TO (docs/06 section 3 items 21 and 22): the current version is the model's one `ready`
 * version; `retired_at` is set exactly when a version is `retired`; a model's building has the source system `bim`;
 * a model's version number is unique (so two live source versions with one number never make two rows, L1).
 *
 * One file is one short transaction, and a file whose rows the database refuses does not stop the others (its
 * counts and lines are taken only when its transaction commits, M3). Such a file is tried again after
 * `MODEL_SYNC_RETRY_MS`, not at every run (`bim.source_item.model_sync_failed_at`, L4), and the run says
 * `model_files_failed`. Rows that already say the same are not written: the same run twice changes nothing.
 */

export const MODEL_SYNC_STEP_NAME = 'model-sync';

/** A file the model sync failed on is tried again after this long (review L4), like P2-39's `DETAIL_RETRY_MS`. */
export const MODEL_SYNC_RETRY_MS = 24 * 60 * 60 * 1000;

const SITE_LAYOUT = 'site_layout' satisfies ModuleKey;
/** The source system of rows that come from a model (`core.building`, `core.level`; docs/06 section 3). */
const BIM = 'bim';
const MODEL_KIND = 'building';
const DELIVERY = 'aps_viewable';
/** The longest model and building name the worker writes (review N2); the source allows 500. */
const MAX_MODEL_NAME = 300;

/** What the rows of files did. Counted per file and added only when its transaction has committed. */
interface ModelSyncCounts {
  modelsInserted: number;
  modelsRevived: number;
  modelsRetired: number;
  /** Versions made current in this run. */
  versionsMadeCurrent: number;
  versionsRetired: number;
  buildingsRetired: number;
  buildingsRevived: number;
  levelsInserted: number;
  levelsUpdated: number;
  levelsRevived: number;
  levelsRetired: number;
  plansLinked: number;
  plansRetired: number;
}

export interface ModelSyncSummary extends ModelSyncCounts {
  /** Tracked files of linked projects. */
  files: number;
  /** Files whose rows the database refused in this run; the others went on. */
  failed: number;
  /** Files that failed in an earlier run and wait for `MODEL_SYNC_RETRY_MS`: not tried in this run. */
  backedOff: number;
  notShown: number;
}

export interface ModelSyncOptions {
  /**
   * P2-OSS: the building's name of a file, by the source's own rule (the Forge bucket source: the folder below the
   * job number, else the file name without its extension; `ossBuildingNameOf`). Undefined, or not given: the
   * file's name, as for Forma (P2-50). The model keeps the file's name either way.
   */
  buildingName?: (file: { name: string; path: string }) => string | undefined;
  onSummary?: (summary: ModelSyncSummary) => void;
  onError?: (error: unknown) => void;
}

interface FileRow {
  item_id: string;
  external_id: string;
  name: string;
  path: string;
  project_id: string;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
  failed_at: Date | null;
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
  version_no: number;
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

/** What one file's transaction did: kept only when it commits. */
interface FileResult {
  written: number;
  counts: ModelSyncCounts;
  notShown: SyncNotShownItem[];
}

const emptyCounts = (): ModelSyncCounts => ({
  modelsInserted: 0,
  modelsRevived: 0,
  modelsRetired: 0,
  versionsMadeCurrent: 0,
  versionsRetired: 0,
  buildingsRetired: 0,
  buildingsRevived: 0,
  levelsInserted: 0,
  levelsUpdated: 0,
  levelsRevived: 0,
  levelsRetired: 0,
  plansLinked: 0,
  plansRetired: 0,
});

function addCounts(into: ModelSyncCounts, from: ModelSyncCounts): void {
  for (const key of Object.keys(from) as (keyof ModelSyncCounts)[]) into[key] += from[key];
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const count = (result: { numAffectedRows?: bigint }): number => Number(result.numAffectedRows ?? 0);

/**
 * The Nexus key of a model level: the file's id at the source, `:`, the level's guid (docs/06 section 3 item 24).
 * The file id may itself hold `:` (an Autodesk item id is a urn), so the key is only ever BUILT, never split: it is
 * unique because the file id is unique per source and the guid is unique inside one file (review N3).
 */
export const modelLevelKey = (fileExternalId: string, levelGuid: string): string =>
  `${fileExternalId}:${levelGuid}`;

/** The tracked live files of the live source projects that feed a live Nexus project. */
async function filesToShow(trx: Transaction<DB>, sourceSystem: string): Promise<FileRow[]> {
  return (
    await sql<FileRow>`
      SELECT i.id AS item_id, i.external_id, i.name, i.path, sp.project_id,
             sp.external_id AS project_external_id, sp.hub_external_id, sp.region,
             i.model_sync_failed_at AS failed_at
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
  buildingNameOf?: ModelSyncOptions['buildingName'],
): Promise<FileResult> {
  const c = emptyCounts();
  const reasons = new Map<SyncNotShownReason, SyncNotShownItem>();
  /** One line per reason and file: the file's own name, as the source gives it. */
  const say = (kind: SyncNotShownItem['kind'], reason: SyncNotShownReason): void => {
    if (!reasons.has(reason))
      reasons.set(reason, { kind, projectId: file.project_id, name: file.name, reason });
  };
  let written = 0;
  const done = (): FileResult => ({ written, counts: c, notShown: [...reasons.values()] });
  const name = file.name.slice(0, MAX_MODEL_NAME);
  const buildingName = (buildingNameOf?.({ name: file.name, path: file.path }) ?? file.name).slice(
    0,
    MAX_MODEL_NAME,
  );

  // A good sync of a file that failed before ends its back-off (L4).
  if (file.failed_at !== null) {
    await trx
      .updateTable('bim.source_item')
      .set({ model_sync_failed_at: null })
      .where('id', '=', file.item_id)
      .execute();
  }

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
  // below it). A file whose source project now feeds ANOTHER Nexus project is not shown there, and it is said (Q609).
  if (known && known.project_id !== file.project_id) {
    say('model_file', 'model_in_other_project');
    return done();
  }
  let modelId: string;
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
    c.modelsInserted += 1;
    written += 1;
  } else {
    modelId = known.id;
    if (known.retired_at !== null || known.name !== name) {
      await trx
        .updateTable('bim.model')
        .set({ name, retired_at: null })
        .where('id', '=', modelId)
        .execute();
      if (known.retired_at !== null) c.modelsRevived += 1;
      written += 1;
    }
  }

  // ---- the versions ------------------------------------------------------------------------------------------
  // Newest first; two versions with one number in a fixed order (L1).
  const sourceVersions = (
    await sql<SourceVersionRow>`
      SELECT external_id, version_no, detail_read_at IS NOT NULL AS read, retired_at IS NOT NULL AS retired
        FROM bim.source_version WHERE source_item_id = ${file.item_id}
       ORDER BY version_no DESC, external_id COLLATE "C" DESC`.execute(trx)
  ).rows;
  const modelVersions = (
    await sql<ModelVersionRow>`
      SELECT id, source_version_id, version_no, status FROM bim.model_version WHERE model_id = ${modelId}`.execute(
      trx,
    )
  ).rows;
  const live = sourceVersions.filter((v) => !v.retired);
  const liveAtSource = new Set(live.map((v) => v.external_id));
  const rowOf = (externalId: string): ModelVersionRow | undefined =>
    modelVersions.find((v) => v.source_version_id === externalId);

  // A version the source no longer lists (the catalogue retired it after its N complete reads) is retired here.
  for (const version of modelVersions) {
    if (version.status === 'retired' || liveAtSource.has(version.source_version_id)) continue;
    await trx
      .updateTable('bim.model_version')
      .set({ status: 'retired', retired_at: at })
      .where('id', '=', version.id)
      .execute();
    version.status = 'retired';
    c.versionsRetired += 1;
    written += 1;
  }

  // Two live versions with one number: the source contradicts itself; the newest by id is the candidate (L1).
  const numbers = new Map<number, number>();
  for (const v of live) numbers.set(v.version_no, (numbers.get(v.version_no) ?? 0) + 1);
  if ([...numbers.values()].some((n) => n > 1)) say('model_version', 'duplicate_version_number');

  /** Shown before: its viewable is known to be finished, so it may be current again without a new read (Q612). */
  const shownBefore = (v: SourceVersionRow): boolean => {
    const status = rowOf(v.external_id)?.status;
    return status === 'ready' || status === 'superseded';
  };
  const newest = live[0];
  const wanted = live.find((v) => v.read || shownBefore(v));
  let current = modelVersions.find((v) => v.status === 'ready');
  if (wanted && current?.source_version_id !== wanted.external_id) {
    let row = rowOf(wanted.external_id);
    if (!row) {
      if (
        modelVersions.some(
          (v) => v.version_no === wanted.version_no && v.source_version_id !== wanted.external_id,
        )
      ) {
        // Another source version already holds this number in the model (a version's number is unique): no row,
        // so the step never fails on the same key at every run. The version that is current stays.
        say('model_version', 'duplicate_version_number');
      } else {
        const project: SourceModelProjectRef = {
          externalId: file.project_external_id,
          hubExternalId: file.hub_external_id,
          ...(file.region !== null ? { region: file.region } : {}),
        };
        // Where a viewer finds it: worked out by the connector, no request. None: this version cannot be shown.
        const ref = refs.viewableRef({ externalId: wanted.external_id, project });
        if (!ref) {
          say('model_version', 'viewable_unknown_region');
        } else {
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
          row = {
            id,
            source_version_id: wanted.external_id,
            version_no: wanted.version_no,
            status: 'syncing',
          };
          modelVersions.push(row);
          written += 1;
        }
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
        current.status = 'superseded';
        written += 1;
      }
      // `ready_at` says when THIS version became the current one, also when it becomes current a second time.
      await trx
        .updateTable('bim.model_version')
        .set({ status: 'ready', ready_at: at })
        .where('id', '=', row.id)
        .execute();
      row.status = 'ready';
      current = row;
      c.versionsMadeCurrent += 1;
      written += 1;
    }
  }
  // The newest version is not the one shown, and the source has not finished it (or the catalogue has not read
  // it to the end): it waits. (A newest version that was read and still is not shown has its reason above.)
  if (
    newest &&
    current?.source_version_id !== newest.external_id &&
    !newest.read &&
    !shownBefore(newest)
  ) {
    say('model_version', 'viewable_not_finished');
  }

  // ---- no version to show: the building and its levels are retired, and their plans (L3) --------------------
  if (!current) {
    if (known?.building_id) {
      const levels = await sql`
        UPDATE core.level SET retired_at = ${at}::timestamptz
         WHERE building_id = ${known.building_id} AND source_system = ${BIM} AND retired_at IS NULL`.execute(
        trx,
      );
      const retired = await sql`
        UPDATE core.building SET retired_at = ${at}::timestamptz
         WHERE id = ${known.building_id} AND source_system = ${BIM} AND retired_at IS NULL`.execute(
        trx,
      );
      c.levelsRetired += count(levels);
      c.buildingsRetired += count(retired);
      written += count(levels) + count(retired);
      const links = await linkFloorPlans(trx, sourceSystem, at, file.item_id);
      c.plansRetired += links.retired;
      written += links.retired;
    }
    return done();
  }

  // ---- the building ------------------------------------------------------------------------------------------
  let buildingId: string;
  const building = (
    await sql<{ id: string; project_id: string; name: string; retired_at: Date | null }>`
      SELECT id, project_id, name, retired_at FROM core.building
       WHERE source_system = ${BIM} AND external_id = ${file.external_id}`.execute(trx)
  ).rows[0];
  if (building && building.project_id !== file.project_id) {
    say('model_file', 'model_in_other_project');
    return done();
  }
  if (!building) {
    buildingId = randomUUID();
    await trx
      .insertInto('core.building')
      .values({
        id: buildingId,
        project_id: file.project_id,
        name: buildingName,
        source_system: BIM,
        external_id: file.external_id,
      })
      .execute();
    written += 1;
  } else {
    buildingId = building.id;
    if (building.retired_at !== null || building.name !== buildingName) {
      await trx
        .updateTable('core.building')
        .set({ name: buildingName, retired_at: null })
        .where('id', '=', buildingId)
        .execute();
      if (building.retired_at !== null) c.buildingsRevived += 1;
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

  // ---- the levels: only those of the version the viewer opens (M1) ------------------------------------------
  if (!newest || current.source_version_id !== newest.external_id || !newest.read) {
    // The catalogue's levels may be those of a newer version that is not shown (or read only in part), or not
    // read again yet: the floors and plans stay as they are.
    say('model_file', 'levels_pending_newer_version');
    return done();
  }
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
    const key = modelLevelKey(file.external_id, level.level_guid);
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
      c.levelsInserted += 1;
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
    if (stored.retired_at !== null) c.levelsRevived += 1;
    else c.levelsUpdated += 1;
    written += 1;
  }
  const gone = levels
    .filter((l) => l.retired_at === null && !wantedKeys.has(l.external_id))
    .map((l) => l.id);
  if (gone.length > 0) {
    await sql`UPDATE core.level SET retired_at = ${at}::timestamptz WHERE id = ANY(${gone}::uuid[])`.execute(
      trx,
    );
    c.levelsRetired += gone.length;
    written += gone.length;
  }

  // ---- the plans (the seam of P2-39): in this transaction, so a level and its plan appear together -------------
  const links = await linkFloorPlans(trx, sourceSystem, at, file.item_id);
  c.plansLinked += links.linked + links.revived;
  c.plansRetired += links.retired;
  written += links.linked + links.revived + links.retired;
  return done();
}

/**
 * Retires the model, the building and the levels of every file that is no longer shown: retired in the catalogue,
 * no longer tracked, or in a project that is no longer linked (or retired). The versions are left as they are.
 */
async function retireGone(
  trx: Transaction<DB>,
  sourceSystem: string,
  at: Date,
  summary: ModelSyncCounts,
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
    summary.buildingsRetired += count(retired);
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
 * What is not shown, and why, beyond the lines of each file: the FULL list as the catalogue and the registry stand
 * now, so the newest run alone is the whole picture. Names are the source's own. The job puts it in a fixed order
 * and cuts it to its limit.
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
  // A code that names two (a mistake an admin can fix) is one line each. A project whose code matches no Nexus
  // project is most of the hub (every project the service account sees that is not on Nexus): ONE counted line for
  // all of them, so they never push the lines of linked projects out of the list (Q703).
  let noMatch = 0;
  for (const row of projects.rows) {
    if (!row.several) {
      noMatch += 1;
      continue;
    }
    out.push({
      kind: 'source_project',
      projectId: null,
      name: row.name,
      reason: 'several_project_code_matches',
    });
  }
  if (noMatch > 0) {
    out.push({
      kind: 'source_project',
      projectId: null,
      name: null,
      reason: 'no_project_code_match',
      count: noMatch,
    });
  }
  // 2. The lines of each file (a version that waits, a region the connector does not know, two versions with one
  //    number, a model in another project, floors that wait for a newer version) are made by the file's own sync.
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
        ...emptyCounts(),
        failed: 0,
        backedOff: 0,
        notShown: 0,
      };
      let written = 0;
      const fileLines: SyncNotShownItem[] = [];
      const retryBefore = startedAt.getTime() - MODEL_SYNC_RETRY_MS;

      const files = await shortTx(db, run.signal, (trx) => filesToShow(trx, sourceSystem));
      summary.files = files.length;
      for (const file of files) {
        if (run.signal.aborted) return { read: files.length, written, cut: true };
        // Failed in the last day: not tried again yet (L4). What it showed before stays.
        if (file.failed_at !== null && file.failed_at.getTime() > retryBefore) {
          summary.backedOff += 1;
          continue;
        }
        try {
          const result = await shortTx(db, run.signal, (trx) =>
            syncFile(trx, file, sourceSystem, refs, startedAt, options.buildingName),
          );
          // Committed: only now do its counts and lines count (M3).
          addCounts(summary, result.counts);
          fileLines.push(...result.notShown);
          written += result.written;
        } catch (error) {
          // One file's rows were refused: its transaction is rolled back, what it showed before stays, and the
          // files after it go on. It is tried again after `MODEL_SYNC_RETRY_MS`.
          if (run.signal.aborted) throw error;
          summary.failed += 1;
          options.onError?.(error);
          try {
            await shortTx(db, run.signal, (trx) =>
              trx
                .updateTable('bim.source_item')
                .set({ model_sync_failed_at: startedAt })
                .where('id', '=', file.item_id)
                .execute(),
            );
          } catch (markError) {
            if (run.signal.aborted) throw markError;
            options.onError?.(markError);
          }
        }
      }
      const gone = emptyCounts();
      written += await shortTx(db, run.signal, (trx) =>
        retireGone(trx, sourceSystem, startedAt, gone),
      );
      addCounts(summary, gone);
      written += await shortTx(db, run.signal, (trx) =>
        writeModuleRows(trx, sourceSystem, startedAt),
      );
      const notShown = [
        ...fileLines,
        ...(await shortTx(db, run.signal, (trx) => readNotShown(trx, sourceSystem))),
      ];
      summary.notShown = notShown.length;
      // Files that fail are shown on integration health (M3): those of this run and those still backing off.
      const failing = summary.failed + summary.backedOff;
      const warnings: BimSourceSyncWarning[] =
        failing > 0 ? [{ code: 'model_files_failed', count: failing }] : [];
      options.onSummary?.(summary);
      return {
        read: files.length,
        written,
        notShown,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    },
  };
}
