import { Inject, Injectable } from '@nestjs/common';
import type { Database, DataIssueApiUpdate } from '@nexus/db';
import { DATA_ISSUE_MARK_ALL_MAX, DATA_ISSUE_UNREAD_COUNT_CAP } from '@nexus/shared';
import { type SqlBool, sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { DB } from '../../common/db/database.module.js';
import { visibleDataIssues } from './data-issue-scope.js';
import { type MyReportRow, utcText } from './data-issues.repository.js';

/** One report as a recipient sees it: the "mine" row plus the asset's external id, the people and the read state. */
export interface RecipientRow extends MyReportRow {
  asset_external_id: string | null;
  reporter_id: string;
  reporter_name: string | null;
  resolved_by: string | null;
  resolver_name: string | null;
  read: boolean;
}

export interface RecipientListFilters {
  /** Already checked visible by the service (404 otherwise). */
  projectId?: string | undefined;
  /** A filter on the stored `asset_id` only: it can narrow the visible set, never widen it. */
  assetId?: string | undefined;
  status: 'open' | 'resolved' | 'all';
  /** Only reports the caller has not read, reported within the unread window (days, the database clock). */
  unreadWindowDays?: number | undefined;
  /** Inclusive lower bound of `reported_at` (ISO). */
  from: string;
  /** Exclusive upper bound of `reported_at` (ISO). */
  to: string;
  /** Keyset: only reports older than this `(reported_at, id)` (newest first). */
  before?: { at: string; id: string } | undefined;
  limit: number;
}

/** What "unread" means for one caller (the count, the `unread` filter and "mark all read"). */
export interface UnreadScope {
  /** Already checked visible by the service (404 otherwise). */
  projectId?: string | undefined;
  /** `data_issue.unread_window_days`: only reports this recent, by the database clock. */
  windowDays: number;
}

/** The result of "mark all read": rows inserted by this call, and whether the 1,000 limit left some unread. */
export interface MarkAllResult {
  marked: number;
  more: boolean;
}

/** A report the PATCH changed: its project (for the audit details). */
export interface ChangedReport {
  id: string;
  project_id: string;
}

/**
 * The recipients' reads and writes of data issue reports (DI-04; ADR 0016). Every query starts from
 * `visibleDataIssues` (data-issue-scope.ts, `withProjectScope`): the report's STORED project in the caller's scope,
 * not retired (all-projects admin: retired too). `user_id` and `resolved_by` always come from the token.
 *
 * Writes:
 *   - `events.data_issue_read` (`user_id`, `data_issue_id`; `read_at` is the database's now()), always in
 *     `data_issue_id` order, so two overlapping calls of one user cannot deadlock (40P01; DI-02 QA note);
 *   - `events.data_issue` (`DataIssueApiUpdate`: status, resolved_by, resolution_note) by compare-and-set, so a racing
 *     second resolver matches no row and gets the same-status no-op instead of the resolution guard's 42501.
 *
 * Never reads or writes the DATOMS events tables or their read state (a test greps this folder for their names).
 */
@Injectable()
export class DataIssueRecipientsRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  /**
   * The recipient's select: visible reports with the project, the asset as stored by id (its CURRENT name, as the
   * source reports it now, even after it moved to a project the caller cannot see; docs/10, DI-03 review I2), the
   * parameter's name from the asset's own source type (ADR 0011), the reporter and the resolver, and `read`.
   * `read` is true for the caller's own reports (they are never counted as unread) and for reports with a read row.
   */
  private recipientSelect(db: Database, access: AccessContext, userId: string) {
    return visibleDataIssues(db, access)
      .leftJoin('core.asset as a', 'a.id', 'd.asset_id')
      .leftJoin('telemetry.parameter as p', (j) =>
        j
          .onRef('p.source_system', '=', 'a.source_system')
          .on(sql<SqlBool>`p.source_type_name IS NOT DISTINCT FROM a.source_type_name`)
          .onRef('p.key', '=', 'd.parameter_key'),
      )
      .innerJoin('access.app_user as ru', 'ru.id', 'd.reported_by')
      .leftJoin('access.app_user as rv', 'rv.id', 'd.resolved_by')
      .select([
        'd.id',
        utcText('d.reported_at').as('reported_at'),
        'd.project_id',
        'pr.name as project_name',
        'd.asset_id',
        'a.name as asset_name',
        'a.external_id as asset_external_id',
        'd.parameter_key',
        'p.display_name as parameter_display_name',
        'd.data_from',
        'd.data_to',
        'd.context',
        'd.description',
        'd.status',
        'd.resolved_at',
        'd.resolution_note',
        'd.reported_by as reporter_id',
        'ru.display_name as reporter_name',
        'd.resolved_by',
        'rv.display_name as resolver_name',
        // A scalar subquery, not EXISTS: the planner may turn an EXISTS in the select list into a hash of ALL the
        // caller's read rows; this is one primary-key probe per returned row (data-issues-perf.test.ts).
        sql<boolean>`(d.reported_by = ${userId}::uuid OR COALESCE((
          SELECT true FROM events.data_issue_read r WHERE r.user_id = ${userId}::uuid AND r.data_issue_id = d.id),
          false))`.as('read'),
      ]);
  }

  /** `GET /data-issues`: one page of visible reports, newest first (`reported_at`, then `id`). */
  async list(
    access: AccessContext,
    userId: string,
    f: RecipientListFilters,
  ): Promise<RecipientRow[]> {
    return serialRead(this.db, (trx) => this.listQuery(access, userId, f, trx).execute());
  }

  /** The statement of `list` (also compiled by apps/api/test/data-issues-perf.test.ts for EXPLAIN ANALYZE). */
  listQuery(
    access: AccessContext,
    userId: string,
    f: RecipientListFilters,
    db: Database = this.db,
  ) {
    let q = this.recipientSelect(db, access, userId)
      .where('d.reported_at', '>=', new Date(f.from))
      .where('d.reported_at', '<', new Date(f.to))
      .$if(f.projectId !== undefined, (b) => b.where('d.project_id', '=', f.projectId as string))
      .$if(f.assetId !== undefined, (b) => b.where('d.asset_id', '=', f.assetId as string))
      .$if(f.status !== 'all', (b) => b.where('d.status', '=', f.status));
    if (f.unreadWindowDays !== undefined) {
      q = q.where(unreadFor(userId, f.unreadWindowDays));
    }
    if (f.before !== undefined) {
      q = q.where(
        sql<SqlBool>`(d.reported_at, d.id) < (${f.before.at}::timestamptz, ${f.before.id}::uuid)`,
      );
    }
    return q.orderBy('d.reported_at', 'desc').orderBy('d.id', 'desc').limit(f.limit);
  }

  /** One visible report as a recipient sees it, or null (unknown and invisible look the same). */
  async item(
    db: Database,
    access: AccessContext,
    userId: string,
    id: string,
  ): Promise<RecipientRow | null> {
    const row = await this.recipientSelect(db, access, userId)
      .where('d.id', '=', id)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * `GET /data-issues/unread-count`: visible reports that are open, reported within the unread window (database
   * clock), not sent by the caller, with no read row of the caller; counted up to DATA_ISSUE_UNREAD_COUNT_CAP
   * (`SELECT count(*) FROM (... LIMIT 100)`, so many unread reports stop the scan early).
   */
  async unreadCount(access: AccessContext, userId: string, scope: UnreadScope): Promise<number> {
    const query = this.unreadCountQuery(access, userId, scope);
    const { rows } = await serialRead(this.db, (trx) => query.execute(trx));
    return rows[0]?.n ?? 0;
  }

  /** The statement of `unreadCount` (also compiled by apps/api/test/data-issues-perf.test.ts). */
  unreadCountQuery(access: AccessContext, userId: string, scope: UnreadScope) {
    const inner = this.unreadQuery(this.db, access, userId, scope)
      .select(sql`1`.as('one'))
      .limit(DATA_ISSUE_UNREAD_COUNT_CAP);
    return sql<{ n: number }>`SELECT count(*)::int AS n FROM (${inner}) x`;
  }

  /** The visible, open, unread reports of the unread window (the count and "mark all read"), without a select list. */
  private unreadQuery(db: Database, access: AccessContext, userId: string, scope: UnreadScope) {
    return visibleDataIssues(db, access)
      .where('d.status', '=', 'open')
      .where(unreadFor(userId, scope.windowDays))
      .$if(scope.projectId !== undefined, (b) =>
        b.where('d.project_id', '=', scope.projectId as string),
      );
  }

  /**
   * `POST /data-issues/read` with `ids`: inserts the caller's read rows for those of `ids` the caller can see, in id
   * order (no deadlock between two overlapping calls), `ON CONFLICT DO NOTHING`. Invisible or unknown ids are ignored
   * silently. Returns how many rows this call inserted.
   */
  async markIds(access: AccessContext, userId: string, ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return shortWrite(this.db, (trx) => this.insertIds(trx, access, userId, ids));
  }

  /**
   * Inside the PATCH transaction, after `setStatus` changed this report: the caller's own read row (Q210: whoever
   * changes the status has read the report). Nothing when they had read it already; nobody else's row is touched.
   */
  async markChangedRead(
    trx: Database,
    access: AccessContext,
    userId: string,
    id: string,
  ): Promise<void> {
    await this.insertIds(trx, access, userId, [id]);
  }

  private async insertIds(
    db: Database,
    access: AccessContext,
    userId: string,
    ids: readonly string[],
  ): Promise<number> {
    const visible = visibleDataIssues(db, access)
      .select('d.id')
      .where('d.id', 'in', [...ids])
      .orderBy('d.id');
    const { rows } = await sql<{ marked: number }>`
      WITH ins AS (
        INSERT INTO events.data_issue_read (user_id, data_issue_id)
        SELECT ${userId}::uuid, v.id FROM (${visible}) v ORDER BY v.id
        ON CONFLICT DO NOTHING
        RETURNING 1)
      SELECT count(*)::int AS marked FROM ins`.execute(db);
    return rows[0]?.marked ?? 0;
  }

  /**
   * `POST /data-issues/read` with `all`: the visible, open, unread reports of the unread window (one project or all),
   * at most DATA_ISSUE_MARK_ALL_MAX per call, inserted in id order. `more`: some were left for the next call.
   */
  async markAll(access: AccessContext, userId: string, scope: UnreadScope): Promise<MarkAllResult> {
    return shortWrite(this.db, (trx) => this.insertAll(trx, access, userId, scope));
  }

  private async insertAll(
    db: Database,
    access: AccessContext,
    userId: string,
    scope: UnreadScope,
  ): Promise<MarkAllResult> {
    const candidates = this.unreadQuery(db, access, userId, scope)
      .select('d.id')
      .orderBy('d.id')
      .limit(DATA_ISSUE_MARK_ALL_MAX + 1);
    const { rows } = await sql<{ marked: number; more: boolean }>`
      WITH c AS MATERIALIZED (${candidates}),
      ins AS (
        INSERT INTO events.data_issue_read (user_id, data_issue_id)
        SELECT ${userId}::uuid, c.id FROM c ORDER BY c.id LIMIT ${DATA_ISSUE_MARK_ALL_MAX}
        ON CONFLICT DO NOTHING
        RETURNING 1)
      SELECT (SELECT count(*) FROM ins)::int AS marked,
             (SELECT count(*) FROM c) > ${DATA_ISSUE_MARK_ALL_MAX} AS more`.execute(db);
    const row = rows[0];
    return { marked: row?.marked ?? 0, more: row?.more === true };
  }

  /**
   * `PATCH /data-issues/{id}`: one short UPDATE, the first data statement of its transaction (only `writeSettings`
   * runs before it), because the CHECK data_issue_resolved_after_report_chk compares the trigger's
   * `resolved_at = now()`, the transaction start, with `reported_at`. Compare-and-set: only a
   * visible report whose status differs from the new one matches, so a second resolver racing the first waits for
   * its row lock, re-checks `status <> 'resolved'`, matches nothing and gets the no-op. The trigger
   * data_issue_resolution_guard stamps `resolved_at` on resolve and clears the resolution on reopen.
   * Returns the changed report, or null (unknown, invisible or already in that status).
   */
  async setStatus(
    trx: Database,
    access: AccessContext,
    id: string,
    change: DataIssueApiUpdate & { status: 'open' | 'resolved' },
  ): Promise<ChangedReport | null> {
    const visible = visibleDataIssues(trx, access).select('d.id').where('d.id', '=', id);
    const row = await trx
      .updateTable('events.data_issue')
      .set(change)
      .where('id', '=', id)
      .where('status', '<>', change.status)
      .where('id', 'in', visible)
      .returning(['id', 'project_id'])
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * The settings of every data issue write transaction (one statement, nothing slow): `lock_timeout` 1 s, so a write
   * waits at most 1 s for a row or key another transaction holds (then 55P03, which adminWrite answers 409
   * data_busy), and parallel query off for the reads inside it (the PATCH's re-read, the mark-read selects).
   */
  async writeSettings(trx: Database): Promise<void> {
    await writeSettings(trx);
  }
}

async function writeSettings(trx: Database): Promise<void> {
  await sql`SELECT set_config('lock_timeout', '1s', true), set_config('max_parallel_workers_per_gather', '0', true)`.execute(
    trx,
  );
}

/** A short write transaction with `writeSettings` (security review I3). */
async function shortWrite<T>(db: Database, fn: (trx: Database) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await writeSettings(trx as Database);
    return fn(trx as Database);
  });
}

/**
 * Runs a read with parallel query off (`SET LOCAL max_parallel_workers_per_gather = 0`, in its own short
 * transaction), as the events reads do: the work of these statements is a few milliseconds, and starting a parallel
 * worker cost about 300 ms on the benchmark machine (apps/api/test/data-issues-perf.test.ts).
 */
async function serialRead<T>(db: Database, fn: (trx: Database) => Promise<T>): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`SET LOCAL max_parallel_workers_per_gather = 0`.execute(trx);
    return fn(trx as Database);
  });
}

/** Not sent by the caller, not read by the caller, and reported within the last `windowDays` (database clock). */
function unreadFor(userId: string, windowDays: number) {
  return sql<SqlBool>`(d.reported_by <> ${userId}::uuid
    AND d.reported_at >= now() - make_interval(days => ${windowDays}::int)
    AND NOT EXISTS (SELECT 1 FROM events.data_issue_read r
                     WHERE r.user_id = ${userId}::uuid AND r.data_issue_id = d.id))`;
}
