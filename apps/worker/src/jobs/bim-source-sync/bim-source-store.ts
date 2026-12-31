import type {
  BimSourceItemWorkerInsert,
  BimSourceItemWorkerUpdate,
  BimSourceProjectWorkerInsert,
  BimSourceProjectWorkerUpdate,
  BimSourceVersionWorkerInsert,
  BimSourceVersionWorkerUpdate,
  Database,
  DB,
} from '@nexus/db';
import { BIM_SOURCE_SYNC_JOB, type BimSourceSyncDetails } from '@nexus/shared';
import { sql, type Transaction } from 'kysely';
import { shortTx } from '../../db/tx.js';

/**
 * The database side of `bim-source-sync`: reads and writes of the source catalogue (`bim.source_project`,
 * `bim.source_item`, `bim.source_version`; migration 0032), as the role `nexus_worker` and by its column grants.
 *
 * - Every statement runs in a short transaction with its own lock and statement timeout (`shortTx`), so a stuck
 *   statement never holds a connection the 60-second poll needs (docs/07b section 5).
 * - `signal` is checked before every transaction: after the leader lock is lost no further write starts.
 * - Nothing is deleted. A row the source no longer lists gets `missed_reads + 1` after a COMPLETE read, and
 *   `retired_at` when the count reaches `retireAfter`. A row that is listed again is live again, with 0.
 * - Retirement goes DOWN in the same transaction: a retired project retires its items, versions, views, levels and
 *   floor plan links; a retired folder or file retires what is below it. So `retired_at IS NULL` is true by itself.
 * - A row that did not change is not written: the caller compares in memory and sends only the differences.
 */

export interface StoredSourceProject {
  id: string;
  external_id: string;
  hub_external_id: string;
  hub_name: string | null;
  name: string;
  region: string | null;
  /** The project's own code as the source reports it (Q490); the link to a Nexus project is made by it (P2-50). */
  job_number: string | null;
  /** Complete lists in a row that reported another code, or none (review M2). */
  job_number_misses: number;
  missed_reads: number;
  retired_at: Date | null;
}

export interface StoredSourceItem {
  id: string;
  external_id: string;
  parent_id: string | null;
  kind: string;
  name: string;
  path: string;
  file_type: string | null;
  latest_version_no: number | null;
  missed_reads: number;
  retired_at: Date | null;
  /** The start of the walk (one that takes more than one run) that listed this item. */
  walk_seen_at: Date | null;
  /** Folders: the start of the walk that read this folder's own contents to the end. */
  walk_listed_at: Date | null;
}

export interface StoredSourceVersion {
  id: string;
  external_id: string;
  version_no: number;
  source_created_at: Date | null;
  /** bigint, as text. */
  size_bytes: string | null;
  authoring_version: string | null;
  has_derivative: boolean | null;
  missed_reads: number;
  retired_at: Date | null;
}

/** A live project whose folder walk is due. */
export interface DueSourceProject {
  id: string;
  external_id: string;
  hub_external_id: string;
  region: string | null;
  /** The start of a walk an earlier run could not finish; null when this run starts a new walk. */
  walk_started_at: Date | null;
  /** Runs in a row in which this walk failed on a passing fault. */
  walk_failed_runs: number;
}

/** A live, tracked file of a live project, with what the connector needs to ask for its versions. */
export interface TrackedSourceFile {
  id: string;
  external_id: string;
  latest_version_no: number | null;
  project_external_id: string;
  hub_external_id: string;
  region: string | null;
}

/** A hub the connector did not read, as the last project list named it (P2-50c, Q692). */
export interface BimSourceHubNotRead {
  /** The source's own hub id. */
  id: string;
  /** As reported; null when the source sends none. */
  name: string | null;
}

/** Most hubs not read that the cursor keeps; the `notShown[]` list holds at most 200 lines anyway. */
export const HUBS_NOT_READ_MAX = 200;
const HUB_ID_MAX = 500;
const HUB_NAME_MAX = 500;

/** What the job remembers between runs (`integration.cursor`, job `bim_source_sync`). Bookkeeping only. */
export interface BimSourceCursor {
  /** The start (ISO) of the last run that read the project list to its last page. */
  projectsListedAt?: string;
  /** The tracked file (`bim.source_item.id`) the version poll finished last when it was cut: it goes on after it. */
  versionsAfter?: string;
  /**
   * The hubs whose region the connector does not know, as the last project list that reached its last page named
   * them (P2-50c, Q692). The list is read once a day, so they are kept here and every run's `notShown[]` names them.
   * Absent when that list named none.
   */
  hubsNotRead?: BimSourceHubNotRead[];
}

/**
 * The stored hubs not read, or undefined when none is left (stored data, not trusted input; review L3). Not an array:
 * none. An entry that is not an object, or whose id is not text of 1 to 500 characters, or whose name is neither null
 * nor text of at most 500, is dropped. Each id once (the first wins). At most `HUBS_NOT_READ_MAX` kept.
 */
export function storedHubsNotRead(value: unknown): BimSourceHubNotRead[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: BimSourceHubNotRead[] = [];
  const seen = new Set<string>();
  for (const hub of value as unknown[]) {
    if (out.length >= HUBS_NOT_READ_MAX) break;
    if (typeof hub !== 'object' || hub === null || Array.isArray(hub)) continue;
    const { id, name } = hub as Record<string, unknown>;
    if (typeof id !== 'string' || id === '' || id.length > HUB_ID_MAX || seen.has(id)) continue;
    if (name !== null && (typeof name !== 'string' || name.length > HUB_NAME_MAX)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out.length > 0 ? out : undefined;
}

export interface UpdateOf<T> {
  id: string;
  set: T;
}

export interface BimSourceRunRecord {
  startedAt: Date;
  finishedAt: Date;
  status: 'ok' | 'partial' | 'failed';
  itemsRead: number;
  itemsWritten: number;
  apiCalls: number;
  details?: BimSourceSyncDetails;
  /** Cleaned text only (`sanitizeErrorText`). */
  error?: string;
}

const BUDGET_CURSOR_JOB = `${BIM_SOURCE_SYNC_JOB}:budget`;
/** Rows per INSERT statement: 9 columns each, far below the 65,535 parameter limit. */
const INSERT_CHUNK = 500;

function chunks<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/**
 * Retires what hangs on the given files and folders, in the caller's transaction: the versions, views and levels of
 * the files, and the floor plan links that name them. Nothing is deleted.
 */
async function retireBelowItems(
  trx: Transaction<DB>,
  itemIds: readonly string[],
  at: Date,
): Promise<void> {
  if (itemIds.length === 0) return;
  const ids = [...itemIds];
  // detail_read_at goes too: when the file comes back, the step of P2-39 reads its newest version again and makes
  // the views, levels and plan links live again (review N5).
  await sql`UPDATE bim.source_version SET retired_at = ${at}::timestamptz, detail_read_at = NULL, detail_tried_at = NULL
              WHERE source_item_id = ANY(${ids}::uuid[]) AND retired_at IS NULL`.execute(trx);
  await sql`UPDATE bim.source_view SET retired_at = ${at}::timestamptz
              WHERE source_item_id = ANY(${ids}::uuid[]) AND retired_at IS NULL`.execute(trx);
  await sql`UPDATE bim.source_level SET retired_at = ${at}::timestamptz
              WHERE source_item_id = ANY(${ids}::uuid[]) AND retired_at IS NULL`.execute(trx);
  await sql`UPDATE bim.floor_plan SET retired_at = ${at}::timestamptz
              WHERE source_item_id = ANY(${ids}::uuid[]) AND retired_at IS NULL`.execute(trx);
}

export class BimSourceStore {
  constructor(
    private readonly db: Database,
    private readonly sourceSystem: string,
    private readonly signal?: AbortSignal,
  ) {}

  /** The same store, bound to the run's signal. */
  withSignal(signal: AbortSignal): BimSourceStore {
    return new BimSourceStore(this.db, this.sourceSystem, signal);
  }

  private tx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return shortTx(this.db, this.signal, fn);
  }

  // ---- bookkeeping -------------------------------------------------------------------------------------------

  private async loadCursorValue(job: string): Promise<unknown> {
    const row = await this.tx((trx) =>
      trx
        .selectFrom('integration.cursor')
        .select('value')
        .where('source_system', '=', this.sourceSystem)
        .where('job', '=', job)
        .executeTakeFirst(),
    );
    return row?.value;
  }

  private async saveCursorValue(job: string, value: unknown, at: Date): Promise<void> {
    const json = JSON.stringify(value);
    await this.tx((trx) =>
      trx
        .insertInto('integration.cursor')
        .values({ source_system: this.sourceSystem, job, value: json, updated_at: at })
        .onConflict((oc) =>
          oc.columns(['source_system', 'job']).doUpdateSet({ value: json, updated_at: at }),
        )
        .execute(),
    );
  }

  /** Stored data, not trusted input: anything that is not the expected text is dropped. */
  async loadCursor(): Promise<BimSourceCursor> {
    const value = await this.loadCursorValue(BIM_SOURCE_SYNC_JOB);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
    const { projectsListedAt, versionsAfter, hubsNotRead } = value as Record<string, unknown>;
    const hubs = storedHubsNotRead(hubsNotRead);
    return {
      ...(hubs !== undefined ? { hubsNotRead: hubs } : {}),
      ...(typeof projectsListedAt === 'string' && !Number.isNaN(Date.parse(projectsListedAt))
        ? { projectsListedAt }
        : {}),
      ...(typeof versionsAfter === 'string' && /^[0-9a-f-]{36}$/.test(versionsAfter)
        ? { versionsAfter }
        : {}),
    };
  }

  saveCursor(cursor: BimSourceCursor, at: Date): Promise<void> {
    return this.saveCursorValue(BIM_SOURCE_SYNC_JOB, cursor, at);
  }

  /** The request budget's snapshot of the process before this one (docs/07b section 4). */
  loadBudgetSnapshot(): Promise<unknown> {
    return this.loadCursorValue(BUDGET_CURSOR_JOB);
  }

  saveBudgetSnapshot(snapshot: unknown, at: Date): Promise<void> {
    return this.saveCursorValue(BUDGET_CURSOR_JOB, snapshot, at);
  }

  /** One row per run, counts and codes only. The job name is the underscore form, as for the other jobs. */
  async writeSyncRun(run: BimSourceRunRecord): Promise<void> {
    await this.tx((trx) =>
      trx
        .insertInto('integration.sync_run')
        .values({
          source_system: this.sourceSystem,
          job: BIM_SOURCE_SYNC_JOB,
          started_at: run.startedAt,
          finished_at: run.finishedAt,
          status: run.status,
          items_read: run.itemsRead,
          items_written: run.itemsWritten,
          api_calls: run.apiCalls,
          details: run.details ? JSON.stringify(run.details) : null,
          error: run.error !== undefined ? JSON.stringify({ message: run.error }) : null,
        })
        .execute(),
    );
  }

  // ---- projects ----------------------------------------------------------------------------------------------

  /** Every project of the source, retired ones included (one that is listed again is live again). */
  loadProjects(): Promise<StoredSourceProject[]> {
    return this.tx((trx) =>
      trx
        .selectFrom('bim.source_project')
        .select([
          'id',
          'external_id',
          'hub_external_id',
          'hub_name',
          'name',
          'region',
          'job_number',
          'job_number_misses',
          'missed_reads',
          'retired_at',
        ])
        .where('source_system', '=', this.sourceSystem)
        .execute(),
    );
  }

  async writeProjects(
    inserts: readonly BimSourceProjectWorkerInsert[],
    updates: readonly UpdateOf<BimSourceProjectWorkerUpdate>[],
  ): Promise<void> {
    if (inserts.length === 0 && updates.length === 0) return;
    await this.tx(async (trx) => {
      for (const rows of chunks(inserts, INSERT_CHUNK)) {
        await trx.insertInto('bim.source_project').values(rows).execute();
      }
      for (const { id, set } of updates) {
        await trx.updateTable('bim.source_project').set(set).where('id', '=', id).execute();
      }
    });
  }

  /**
   * P2-50 (review M2): one complete project list reported, for each of these projects, another valid code than the
   * stored one, or none (`reported` null). The miss count goes up by one; at `retireAfter` misses in a row the
   * reported value is taken (which may unlink the project at the next link step) and the count starts again. One
   * bad read never changes a code. Returns how many codes changed.
   */
  async missJobNumbers(
    misses: ReadonlyMap<string, string | null>,
    retireAfter: number,
  ): Promise<number> {
    if (misses.size === 0) return 0;
    const ids = [...misses.keys()];
    const reported = ids.map((id) => misses.get(id) ?? null);
    return this.tx(async (trx) => {
      const result = await sql<{ changed: boolean }>`
        UPDATE bim.source_project sp
           SET job_number = CASE WHEN sp.job_number_misses + 1 >= ${retireAfter} THEN w.reported
                                 ELSE sp.job_number END,
               job_number_misses = CASE WHEN sp.job_number_misses + 1 >= ${retireAfter} THEN 0
                                        ELSE sp.job_number_misses + 1 END
          FROM unnest(${ids}::uuid[], ${reported}::text[]) AS w(id, reported)
         WHERE sp.id = w.id AND sp.source_system = ${this.sourceSystem}
        RETURNING sp.job_number_misses = 0 AS changed`.execute(trx);
      return result.rows.filter((r) => r.changed).length;
    });
  }

  /**
   * After a COMPLETE, non-empty project list: every live project that was not in it missed one more read, and is
   * retired when that makes `retireAfter` in a row. A project that is retired takes its items, versions, views,
   * levels and floor plan links with it, in the same transaction. Returns how many projects were retired.
   */
  async missProjects(seenIds: readonly string[], retireAfter: number, at: Date): Promise<number> {
    return this.tx(async (trx) => {
      const result = await sql<{ id: string; retired: boolean }>`
        UPDATE bim.source_project
           SET missed_reads = missed_reads + 1,
               retired_at = CASE WHEN missed_reads + 1 >= ${retireAfter} THEN ${at}::timestamptz END,
               walk_started_at = CASE WHEN missed_reads + 1 >= ${retireAfter} THEN NULL ELSE walk_started_at END
         WHERE source_system = ${this.sourceSystem}
           AND retired_at IS NULL
           AND NOT (id = ANY(${[...seenIds]}::uuid[]))
        RETURNING id, retired_at IS NOT NULL AS retired`.execute(trx);
      const retired = result.rows.filter((r) => r.retired).map((r) => r.id);
      if (retired.length > 0) {
        const items = await sql<{ id: string }>`
          SELECT id FROM bim.source_item WHERE source_project_id = ANY(${retired}::uuid[])`.execute(
          trx,
        );
        await sql`UPDATE bim.source_item SET retired_at = ${at}::timestamptz
                    WHERE source_project_id = ANY(${retired}::uuid[]) AND retired_at IS NULL`.execute(
          trx,
        );
        // Every item of the project, not only the ones retired now: nothing below a retired project stays live.
        await retireBelowItems(
          trx,
          items.rows.map((r) => r.id),
          at,
        );
      }
      return retired.length;
    });
  }

  /**
   * The live projects that FEED A NEXUS PROJECT (`project_id` set) and whose folder walk is due: one was asked for
   * (`walk_requested_at`), none ran to its end yet, one is in progress (an earlier run was cut), or the last one
   * FINISHED before `linkedBefore` (Q524) or before the current daily slot. The rhythm counts from the finish
   * (`last_walk_at`), so a walk that took several runs is not due again the moment it ends.
   *
   * A project that feeds no Nexus project is never walked (Q701): its link is made from the project list alone (its
   * project code, Q490), and no screen shows its files. Its rows stay as the last walk left them, and no miss is
   * counted for them; once it is linked, it is due at once (or goes on with the walk it had in progress).
   *
   * ORDER (fairness, H1): the project a run worked on longest ago comes first, one never worked on before all.
   * A walk that was cut has just been worked on, so it goes behind every other project that is due: one large
   * project cannot keep the others waiting.
   */
  dueProjects(slot: Date, linkedBefore: Date): Promise<DueSourceProject[]> {
    return this.tx((trx) =>
      trx
        .selectFrom('bim.source_project')
        .select([
          'id',
          'external_id',
          'hub_external_id',
          'region',
          'walk_started_at',
          'walk_failed_runs',
        ])
        .where('source_system', '=', this.sourceSystem)
        .where('retired_at', 'is', null)
        .where('project_id', 'is not', null)
        .where((eb) =>
          eb.or([
            eb('walk_requested_at', 'is not', null),
            eb('walk_started_at', 'is not', null),
            eb('last_walk_at', 'is', null),
            eb('last_walk_at', '<', slot),
            eb('last_walk_at', '<', linkedBefore),
          ]),
        )
        .orderBy(sql`last_walk_attempt_at ASC NULLS FIRST`)
        .orderBy(sql`walk_requested_at ASC NULLS LAST`)
        .orderBy('id')
        .execute(),
    );
  }

  /**
   * The deploy kill switch (Q717): `core.source_system.enabled` of this source. False, or no row: the run is skipped
   * before any call.
   */
  async sourceEnabled(): Promise<boolean> {
    const row = await this.tx((trx) =>
      trx
        .selectFrom('core.source_system')
        .select('enabled')
        .where('code', '=', this.sourceSystem)
        .executeTakeFirst(),
    );
    return row?.enabled === true;
  }

  /**
   * How far the folder walks are behind (Q702): the live linked projects whose last walk FINISHED before `before`,
   * and the finish of the oldest of them. A linked project never walked is not counted (it is walked first).
   */
  walkLag(before: Date): Promise<{ behind: number; oldest: Date | null }> {
    return this.tx(async (trx) => {
      const row = await trx
        .selectFrom('bim.source_project')
        .select((eb) => [
          eb.fn.countAll<string>().as('behind'),
          eb.fn.min('last_walk_at').as('oldest'),
        ])
        .where('source_system', '=', this.sourceSystem)
        .where('retired_at', 'is', null)
        .where('project_id', 'is not', null)
        .where('last_walk_at', '<', before)
        .executeTakeFirstOrThrow();
      return {
        behind: Number(row.behind),
        oldest: row.oldest === null ? null : new Date(row.oldest),
      };
    });
  }

  /**
   * A walk ran to its end (complete or not), or was given up: no walk is in progress any more. `last_walk_at` is
   * the FINISH (`at`). A request made before the walk started is answered by it; one made while it ran stays, so
   * the next run walks again.
   */
  async finishWalk(
    projectId: string,
    walkStartedAt: Date,
    complete: boolean,
    at: Date,
  ): Promise<void> {
    await this.tx((trx) =>
      sql`
        UPDATE bim.source_project
           SET last_walk_at = ${at}::timestamptz,
               last_walk_complete = ${complete},
               walk_started_at = NULL,
               walk_failed_runs = 0,
               last_walk_attempt_at = ${at}::timestamptz,
               walk_requested_at = CASE WHEN walk_requested_at <= ${walkStartedAt}::timestamptz THEN NULL
                                        ELSE walk_requested_at END
         WHERE id = ${projectId}`.execute(trx),
    );
  }

  /**
   * A walk was CUT (the budget or the run's time), or FAILED on a passing fault (`failed`): what this run did is
   * kept for the next one, in one transaction. A cut sets the count of failed runs back to 0; a failure adds one.
   * The items it listed and the folders it read to the end get the walk's start as their mark, and the project
   * says a walk is in progress and when it was last worked on. Rows that already carry the mark are not written.
   */
  async saveWalkProgress(
    projectId: string,
    walkStartedAt: Date,
    seenIds: readonly string[],
    listedIds: readonly string[],
    at: Date,
    failed = false,
  ): Promise<void> {
    await this.tx(async (trx) => {
      if (seenIds.length > 0) {
        await sql`UPDATE bim.source_item SET walk_seen_at = ${walkStartedAt}::timestamptz
                    WHERE id = ANY(${[...seenIds]}::uuid[])
                      AND walk_seen_at IS DISTINCT FROM ${walkStartedAt}::timestamptz`.execute(trx);
      }
      if (listedIds.length > 0) {
        await sql`UPDATE bim.source_item SET walk_listed_at = ${walkStartedAt}::timestamptz
                    WHERE id = ANY(${[...listedIds]}::uuid[])
                      AND walk_listed_at IS DISTINCT FROM ${walkStartedAt}::timestamptz`.execute(
          trx,
        );
      }
      await sql`UPDATE bim.source_project
                    SET walk_started_at = ${walkStartedAt}::timestamptz, last_walk_attempt_at = ${at}::timestamptz,
                        walk_failed_runs = CASE WHEN ${failed} THEN walk_failed_runs + 1 ELSE 0 END
                  WHERE id = ${projectId}`.execute(trx);
    });
  }

  // ---- folders and files -------------------------------------------------------------------------------------

  /** Every item of one project, retired ones included. */
  loadItems(sourceProjectId: string): Promise<StoredSourceItem[]> {
    return this.tx((trx) =>
      trx
        .selectFrom('bim.source_item')
        .select([
          'id',
          'external_id',
          'parent_id',
          'kind',
          'name',
          'path',
          'file_type',
          'latest_version_no',
          'missed_reads',
          'retired_at',
          'walk_seen_at',
          'walk_listed_at',
        ])
        .where('source_project_id', '=', sourceProjectId)
        .execute(),
    );
  }

  /** One page of a walk. Inserts first, in the order given: a parent is always before its children. */
  async writeItems(
    inserts: readonly BimSourceItemWorkerInsert[],
    updates: readonly UpdateOf<BimSourceItemWorkerUpdate>[],
  ): Promise<void> {
    if (inserts.length === 0 && updates.length === 0) return;
    await this.tx(async (trx) => {
      for (const rows of chunks(inserts, INSERT_CHUNK)) {
        await trx.insertInto('bim.source_item').values(rows).execute();
      }
      for (const { id, set } of updates) {
        await trx.updateTable('bim.source_item').set(set).where('id', '=', id).execute();
      }
    });
  }

  /**
   * After a COMPLETE, non-empty walk of the whole project: every live item that the walk did not list missed one
   * more read, a folder or a file of ANY type (a file whose type is unknown, or no longer among the types the walk
   * keeps, is not listed either). "Listed" is: by this run (`seenIds`), or by an earlier run of the same walk (the
   * mark `walk_seen_at` equals `resumedWalk`). An item that is retired takes everything below it with it in the
   * same transaction: the folders and files below a folder, and the versions, views, levels and floor plan links
   * of the files. Returns how many items the miss count itself retired.
   */
  async missItems(
    sourceProjectId: string,
    seenIds: readonly string[],
    resumedWalk: Date | null,
    retireAfter: number,
    at: Date,
  ): Promise<number> {
    return this.tx(async (trx) => {
      const result = await sql<{ id: string; retired: boolean }>`
        UPDATE bim.source_item
           SET missed_reads = missed_reads + 1,
               retired_at = CASE WHEN missed_reads + 1 >= ${retireAfter} THEN ${at}::timestamptz END
         WHERE source_project_id = ${sourceProjectId}
           AND retired_at IS NULL
           AND NOT (id = ANY(${[...seenIds]}::uuid[]))
           AND (${resumedWalk}::timestamptz IS NULL OR walk_seen_at IS DISTINCT FROM ${resumedWalk}::timestamptz)
        RETURNING id, retired_at IS NOT NULL AS retired`.execute(trx);
      const retired = result.rows.filter((r) => r.retired).map((r) => r.id);
      if (retired.length > 0) {
        // Everything below the retired folders, however deep. UNION (not ALL) ends even on bad data.
        const below = await sql<{ id: string }>`
          WITH RECURSIVE below(id) AS (
            SELECT i.id FROM bim.source_item i
             WHERE i.source_project_id = ${sourceProjectId} AND i.parent_id = ANY(${retired}::uuid[])
            UNION
            SELECT i.id FROM bim.source_item i JOIN below b ON i.parent_id = b.id
             WHERE i.source_project_id = ${sourceProjectId})
          SELECT id FROM below`.execute(trx);
        const belowIds = below.rows.map((r) => r.id);
        if (belowIds.length > 0) {
          await sql`UPDATE bim.source_item SET retired_at = ${at}::timestamptz
                      WHERE id = ANY(${belowIds}::uuid[]) AND retired_at IS NULL`.execute(trx);
        }
        await retireBelowItems(trx, [...retired, ...belowIds], at);
      }
      return retired.length;
    });
  }

  /** The live, tracked files of the live projects, in a fixed order (the version poll goes round in it). */
  trackedFiles(): Promise<TrackedSourceFile[]> {
    return this.tx((trx) =>
      trx
        .selectFrom('bim.source_item as i')
        .innerJoin('bim.source_project as p', 'p.id', 'i.source_project_id')
        .select([
          'i.id',
          'i.external_id',
          'i.latest_version_no',
          'p.external_id as project_external_id',
          'p.hub_external_id',
          'p.region',
        ])
        .where('p.source_system', '=', this.sourceSystem)
        .where('p.retired_at', 'is', null)
        .where('i.retired_at', 'is', null)
        .where('i.tracked', '=', true)
        .orderBy('i.id')
        .execute(),
    );
  }

  // ---- versions ----------------------------------------------------------------------------------------------

  loadVersions(sourceItemId: string): Promise<StoredSourceVersion[]> {
    return this.tx((trx) =>
      trx
        .selectFrom('bim.source_version')
        .select([
          'id',
          'external_id',
          'version_no',
          'source_created_at',
          'size_bytes',
          'authoring_version',
          'has_derivative',
          'missed_reads',
          'retired_at',
        ])
        .where('source_item_id', '=', sourceItemId)
        .execute(),
    );
  }

  /**
   * The version list of one file, in one transaction: new and changed versions, then (only when `miss` is given:
   * the list was clean and not empty) the miss count of the versions it no longer holds, and the newest version
   * number of the file. Returns how many versions were retired.
   */
  async writeVersions(
    sourceItemId: string,
    inserts: readonly BimSourceVersionWorkerInsert[],
    updates: readonly UpdateOf<BimSourceVersionWorkerUpdate>[],
    miss: { seenIds: readonly string[]; retireAfter: number; at: Date } | undefined,
    latestVersionNo: number | undefined,
  ): Promise<number> {
    if (
      inserts.length === 0 &&
      updates.length === 0 &&
      miss === undefined &&
      latestVersionNo === undefined
    ) {
      return 0;
    }
    return this.tx(async (trx) => {
      for (const rows of chunks(inserts, INSERT_CHUNK)) {
        await trx.insertInto('bim.source_version').values(rows).execute();
      }
      for (const { id, set } of updates) {
        await trx.updateTable('bim.source_version').set(set).where('id', '=', id).execute();
      }
      // P2-OSS review L1: a version that comes back (revived) or is numbered anew is a new upload of that content.
      // What its conversion bookkeeping says is of before: its converted copy may since be another content's (a
      // bucket object keeps its id). So it starts again: never ordered, never looked at, no tries. NULL and 0 on
      // every Forma version already, so this changes no Forma row.
      const restart = updates
        .filter(({ set }) => set.retired_at === null || set.version_no !== undefined)
        .map(({ id }) => id);
      if (restart.length > 0) {
        await sql`UPDATE bim.source_version
                     SET translate_requested_at = NULL, translate_checked_at = NULL, translate_result = NULL,
                         translate_source_state = NULL, translate_tries = 0
                   WHERE id = ANY(${restart}::uuid[])
                     AND (translate_requested_at IS NOT NULL OR translate_checked_at IS NOT NULL
                          OR translate_result IS NOT NULL OR translate_source_state IS NOT NULL
                          OR translate_tries <> 0)`.execute(trx);
      }
      let retired = 0;
      if (miss) {
        const result = await sql<{ retired: boolean }>`
          UPDATE bim.source_version
             SET missed_reads = missed_reads + 1,
                 retired_at = CASE WHEN missed_reads + 1 >= ${miss.retireAfter} THEN ${miss.at}::timestamptz END
           WHERE source_item_id = ${sourceItemId}
             AND retired_at IS NULL
             AND NOT (id = ANY(${[...miss.seenIds]}::uuid[]))
          RETURNING retired_at IS NOT NULL AS retired`.execute(trx);
        retired = result.rows.filter((r) => r.retired).length;
        if (retired > 0) {
          // A version is gone, so another one is the newest now, and the views and levels in the catalogue may be
          // those of the version that left. Every version of the file is "not read" again: the step of P2-39
          // reads the newest one at once (review L2). A version that is listed again later is read again too.
          await sql`UPDATE bim.source_version SET detail_read_at = NULL, detail_tried_at = NULL
                     WHERE source_item_id = ${sourceItemId}
                       AND (detail_read_at IS NOT NULL OR detail_tried_at IS NOT NULL)`.execute(
            trx,
          );
        }
      }
      if (latestVersionNo !== undefined) {
        await trx
          .updateTable('bim.source_item')
          .set({ latest_version_no: latestVersionNo })
          .where('id', '=', sourceItemId)
          .where((eb) =>
            eb.or([
              eb('latest_version_no', 'is', null),
              eb('latest_version_no', '<>', latestVersionNo),
            ]),
          )
          .execute();
      }
      return retired;
    });
  }
}
