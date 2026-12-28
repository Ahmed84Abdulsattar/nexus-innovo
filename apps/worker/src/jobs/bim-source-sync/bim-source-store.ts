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
 * `bim.source_item`, `bim.source_version`; migration 0031), as the role `nexus_worker` and by its column grants.
 *
 * - Every statement runs in a short transaction with its own lock and statement timeout (`shortTx`), so a stuck
 *   statement never holds a connection the 60-second poll needs (docs/07b section 5).
 * - `signal` is checked before every transaction: after the leader lock is lost no further write starts.
 * - Nothing is deleted. A row the source no longer lists gets `missed_reads + 1` after a COMPLETE read, and
 *   `retired_at` when the count reaches `retireAfter`. A row that is listed again is live again, with 0.
 * - A row that did not change is not written: the caller compares in memory and sends only the differences.
 */

export interface StoredSourceProject {
  id: string;
  external_id: string;
  hub_external_id: string;
  hub_name: string | null;
  name: string;
  region: string | null;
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

/** What the job remembers between runs (`integration.cursor`, job `bim_source_sync`). Bookkeeping only. */
export interface BimSourceCursor {
  /** The start (ISO) of the last run that read the project list to its last page. */
  projectsListedAt?: string;
  /** The tracked file (`bim.source_item.id`) the version poll finished last when it was cut: it goes on after it. */
  versionsAfter?: string;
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
    const { projectsListedAt, versionsAfter } = value as Record<string, unknown>;
    return {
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
   * After a COMPLETE, non-empty project list: every live project that was not in it missed one more read, and is
   * retired when that makes `retireAfter` in a row. Returns how many were retired.
   */
  async missProjects(seenIds: readonly string[], retireAfter: number, at: Date): Promise<number> {
    const result = await this.tx((trx) =>
      sql<{ retired: boolean }>`
        UPDATE bim.source_project
           SET missed_reads = missed_reads + 1,
               retired_at = CASE WHEN missed_reads + 1 >= ${retireAfter} THEN ${at}::timestamptz END
         WHERE source_system = ${this.sourceSystem}
           AND retired_at IS NULL
           AND NOT (id = ANY(${[...seenIds]}::uuid[]))
        RETURNING retired_at IS NOT NULL AS retired`.execute(trx),
    );
    return result.rows.filter((r) => r.retired).length;
  }

  /**
   * The live projects whose folder walk is due: one was asked for (`walk_requested_at`), none ran to its end yet,
   * or the last one started before the current daily slot. Asked-for walks first, then the longest waiting.
   */
  dueProjects(slot: Date): Promise<DueSourceProject[]> {
    return this.tx((trx) =>
      trx
        .selectFrom('bim.source_project')
        .select(['id', 'external_id', 'hub_external_id', 'region'])
        .where('source_system', '=', this.sourceSystem)
        .where('retired_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('walk_requested_at', 'is not', null),
            eb('last_walk_at', 'is', null),
            eb('last_walk_at', '<', slot),
          ]),
        )
        .orderBy(sql`walk_requested_at ASC NULLS LAST`)
        .orderBy(sql`last_walk_at ASC NULLS FIRST`)
        .orderBy('id')
        .execute(),
    );
  }

  /**
   * A walk ran to its end (complete or not). A request made before the walk started is answered by it; one made
   * while it ran stays, so the next run walks again.
   */
  async finishWalk(projectId: string, startedAt: Date, complete: boolean): Promise<void> {
    await this.tx((trx) =>
      sql`
        UPDATE bim.source_project
           SET last_walk_at = ${startedAt}::timestamptz,
               last_walk_complete = ${complete},
               walk_requested_at = CASE WHEN walk_requested_at <= ${startedAt}::timestamptz THEN NULL
                                        ELSE walk_requested_at END
         WHERE id = ${projectId}`.execute(trx),
    );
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
   * After a COMPLETE, non-empty walk of the whole project: every live item that was not in it missed one more read.
   * A file counts only among the file types the walk asked for (a walk says nothing about files of other types);
   * folders always count. Returns how many were retired.
   */
  async missItems(
    sourceProjectId: string,
    seenIds: readonly string[],
    fileTypes: readonly string[],
    retireAfter: number,
    at: Date,
  ): Promise<number> {
    const result = await this.tx((trx) =>
      sql<{ retired: boolean }>`
        UPDATE bim.source_item
           SET missed_reads = missed_reads + 1,
               retired_at = CASE WHEN missed_reads + 1 >= ${retireAfter} THEN ${at}::timestamptz END
         WHERE source_project_id = ${sourceProjectId}
           AND retired_at IS NULL
           AND NOT (id = ANY(${[...seenIds]}::uuid[]))
           AND (kind = 'folder' OR file_type = ANY(${[...fileTypes]}::text[]))
        RETURNING retired_at IS NOT NULL AS retired`.execute(trx),
    );
    return result.rows.filter((r) => r.retired).length;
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
