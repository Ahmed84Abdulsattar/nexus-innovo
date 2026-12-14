import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database, DataIssueApiInsert } from '@nexus/db';
import {
  DATA_ISSUE_SETTING_KEYS,
  parseDataIssueSettings,
  type DataIssueSettings,
} from '@nexus/shared';
import { type SqlBool, sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { DB } from '../../common/db/database.module.js';
import { reportableProjects, visibleDataIssues } from './data-issue-scope.js';

/** UTC with microseconds (`2026-12-14T08:01:00.123456Z`): exact, so a keyset cursor never skips or repeats a row. */
const utcText = (column: string) =>
  sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A stored report as the create endpoint answers it. */
export interface StoredReport {
  id: string;
  reported_at: string;
  status: string;
}

/** What the asset check returns: enough for the location rule of the parameter check. */
export interface ReportableAsset {
  id: string;
  source_type_id: string | null;
}

/** The time the reporter looked at: `[from, to]` (`to` = `from` for a single reading). */
export interface DataRange {
  from: string;
  to: string;
}

/** Reports of the caller in the two rolling windows (the per-user limits). */
export interface RecentCounts {
  hour: number;
  day: number;
}

/** One row of `GET /data-issues/mine`. */
export interface MyReportRow {
  id: string;
  reported_at: string;
  project_id: string;
  project_name: string;
  asset_id: string | null;
  asset_name: string | null;
  parameter_key: string | null;
  parameter_display_name: string | null;
  data_from: Date | null;
  data_to: Date | null;
  context: string;
  description: string;
  status: string;
  resolved_at: Date | null;
  resolution_note: string | null;
}

export interface MineFilters {
  /** Inclusive lower bound of `reported_at` (ISO). */
  from: string;
  /** Exclusive upper bound of `reported_at` (ISO). */
  to: string;
  /** Keyset: only reports older than this `(reported_at, id)` (newest first). */
  before?: { at: string; id: string } | undefined;
  limit: number;
}

const logger = new Logger('DataIssueSettings');

/** What was last warned about, so a bad value is logged once per change, never per request. Key names only. */
const warned = new Map<string, string>();

/**
 * Reads the `data_issue.*` settings (deploy-only, migration 0021) on every request: three rows, no cache, so a deploy
 * changes them at once. Never throws: an invalid value falls back to its default (`parseDataIssueSettings`; the
 * cross-field rule lowers the hourly limit to the daily one, open question Q109), and the key name is logged once.
 */
export async function loadDataIssueSettings(db: Database): Promise<DataIssueSettings> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [...DATA_ISSUE_SETTING_KEYS])
    .execute();
  const values: Record<string, unknown> = {};
  for (const r of rows) values[r.key] = r.value as unknown;
  const parsed = parseDataIssueSettings(values);
  for (const key of DATA_ISSUE_SETTING_KEYS) {
    if (parsed.invalid.includes(key)) {
      const signature = JSON.stringify(values[key] ?? null);
      if (warned.get(key) !== signature) {
        warned.set(key, signature);
        logger.warn(`${key} is invalid; using a fallback`);
      }
    } else warned.delete(key);
  }
  return parsed.settings;
}

/**
 * The reads and the one write of data issue reports for DI-03 (ADR 0016). Every query that returns project data goes
 * through `data-issue-scope.ts` (`withProjectScope`). The write uses `DataIssueApiInsert`, the columns the API role
 * may insert (migration 0021 grants); `reported_by` is always the caller from the token.
 *
 * Never reads or writes the DATOMS events tables (the event, its per-user read rows or the read markers; a test greps
 * this folder for their names).
 */
@Injectable()
export class DataIssuesRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  /**
   * Step 1: is the project in the caller's scope and not retired (an all-projects admin may report on a retired
   * project, the `/trend` rule)? An unknown and an out-of-scope id give the same answer.
   */
  async projectReportable(
    trx: Database,
    access: AccessContext,
    projectId: string,
  ): Promise<boolean> {
    const row = await reportableProjects(trx, access)
      .select('pr.id')
      .where('pr.id', '=', projectId)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Step 2: the asset, when it may be reported for this project (either `kind`, ADR 0009: this is not an equipment
   * list). Null otherwise. The asset must have a project now (an unassigned asset is never reportable, Q66), and
   *   (a) its current project is `projectId` and it is not retired (the device card rule, docs/08 section 4); or
   *   (b) `range` is given and a non-empty `core.asset_project_period` of `projectId` overlaps `[range.from,
   *       range.to]` (the history rule: the explorer and history after a move).
   * The project itself is re-checked in scope (`reportableProjects`), so the query never answers for another
   * project.
   */
  async reportableAsset(
    trx: Database,
    access: AccessContext,
    projectId: string,
    assetId: string,
    range: DataRange | null,
  ): Promise<ReportableAsset | null> {
    const current = sql<SqlBool>`(a.project_id = pr.id AND a.retired_at IS NULL)`;
    const period =
      range === null
        ? sql<SqlBool>`false`
        : sql<SqlBool>`EXISTS (SELECT 1 FROM core.asset_project_period pp
             WHERE pp.asset_id = a.id AND pp.project_id = pr.id
               AND (pp.valid_to IS NULL OR pp.valid_to > pp.valid_from)
               AND pp.valid_from <= ${range.to}::timestamptz
               AND (pp.valid_to IS NULL OR pp.valid_to > ${range.from}::timestamptz))`;
    const row = await reportableProjects(trx, access)
      .innerJoin('core.asset as a', (j) => j.on('a.id', '=', assetId))
      .select(['a.id', 'a.source_type_id'])
      .where('pr.id', '=', projectId)
      .where('a.project_id', 'is not', null)
      .where(sql<SqlBool>`(${current} OR ${period})`)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * Step 3: does the asset report this key (a `telemetry.asset_parameter` row, never a hard-coded list) whose
   * dictionary row is not hidden? The key is matched exactly as stored.
   */
  async parameterReported(trx: Database, assetId: string, key: string): Promise<boolean> {
    const row = await trx
      .selectFrom('telemetry.asset_parameter as ap')
      .innerJoin('telemetry.parameter as p', 'p.id', 'ap.parameter_id')
      .select('ap.asset_id')
      .where('ap.asset_id', '=', assetId)
      .where('p.key', '=', key)
      .where('p.is_hidden', '=', false)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Step 4: serialises the reports of one user until the transaction ends, so two requests at the limit cannot
   * both pass the count. The key is a hash of a fixed prefix and the user id (no other lock uses the prefix).
   */
  async lockUser(trx: Database, userId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`nexus.data_issue.user:${userId}`}::text, 0))`.execute(
      trx,
    );
  }

  /** The caller's reports in the last hour and the last 24 hours (rolling, by the transaction's clock). */
  async recentCounts(trx: Database, userId: string): Promise<RecentCounts> {
    const row = await trx
      .selectFrom('events.data_issue as d')
      .select([
        sql<number>`count(*) FILTER (WHERE d.reported_at > now() - interval '1 hour')::int`.as(
          'hour',
        ),
        sql<number>`count(*)::int`.as('day'),
      ])
      .where('d.reported_by', '=', userId)
      .where(sql<SqlBool>`d.reported_at > now() - interval '24 hours'`)
      .executeTakeFirstOrThrow();
    return { hour: row.hour, day: row.day };
  }

  /**
   * Whole seconds until the caller is under `limit` again in the window: until the report that must leave the window
   * (the `count - limit + 1`-th oldest in it) is older than the window. At least 1.
   */
  async secondsUntilUnder(
    trx: Database,
    userId: string,
    window: 'hour' | 'day',
    count: number,
    limit: number,
  ): Promise<number> {
    const length = window === 'hour' ? sql`interval '1 hour'` : sql`interval '24 hours'`;
    const row = await trx
      .selectFrom('events.data_issue as d')
      .select(
        sql<number>`greatest(1, ceil(extract(epoch FROM d.reported_at + ${length} - now())))::int`.as(
          'seconds',
        ),
      )
      .where('d.reported_by', '=', userId)
      .where(sql<SqlBool>`d.reported_at > now() - ${length}`)
      .orderBy('d.reported_at')
      .orderBy('d.id')
      .offset(Math.max(0, count - limit))
      .limit(1)
      .executeTakeFirst();
    return row?.seconds ?? 1;
  }

  /**
   * Step 5: the same report from the same user within 60 seconds (a double click or a retry): same project, asset,
   * parameter and cleaned description. The newest one, or null.
   */
  async recentDuplicate(
    trx: Database,
    access: AccessContext,
    report: Pick<
      DataIssueApiInsert,
      'project_id' | 'asset_id' | 'parameter_key' | 'description' | 'reported_by'
    >,
  ): Promise<StoredReport | null> {
    const row = await visibleDataIssues(trx, access)
      .select(['d.id', utcText('d.reported_at').as('reported_at'), 'd.status'])
      .where('d.reported_by', '=', report.reported_by)
      .where('d.project_id', '=', report.project_id)
      .where(sql<SqlBool>`d.asset_id IS NOT DISTINCT FROM ${report.asset_id ?? null}::uuid`)
      .where(
        sql<SqlBool>`d.parameter_key IS NOT DISTINCT FROM ${report.parameter_key ?? null}::text`,
      )
      .where('d.description', '=', report.description)
      .where(sql<SqlBool>`d.reported_at > now() - interval '60 seconds'`)
      .orderBy('d.reported_at', 'desc')
      .orderBy('d.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row ?? null;
  }

  /** Step 6: stores the report (the columns of `DataIssueApiInsert` only). */
  async insert(trx: Database, report: DataIssueApiInsert): Promise<StoredReport> {
    return trx
      .insertInto('events.data_issue')
      .values(report)
      .returning(['id', utcText('reported_at').as('reported_at'), 'status'])
      .executeTakeFirstOrThrow();
  }

  /**
   * `GET /data-issues/mine`: the caller's own reports whose project they can still see, newest first. The parameter
   * name comes from the asset's own source type (ADR 0011); the resolver is never selected.
   */
  async mine(access: AccessContext, userId: string, f: MineFilters): Promise<MyReportRow[]> {
    let q = visibleDataIssues(this.db, access)
      .leftJoin('core.asset as a', 'a.id', 'd.asset_id')
      .leftJoin('telemetry.parameter as p', (j) =>
        j
          .onRef('p.source_system', '=', 'a.source_system')
          .on(sql<SqlBool>`p.source_type_name IS NOT DISTINCT FROM a.source_type_name`)
          .onRef('p.key', '=', 'd.parameter_key'),
      )
      .select([
        'd.id',
        utcText('d.reported_at').as('reported_at'),
        'd.project_id',
        'pr.name as project_name',
        'd.asset_id',
        'a.name as asset_name',
        'd.parameter_key',
        'p.display_name as parameter_display_name',
        'd.data_from',
        'd.data_to',
        'd.context',
        'd.description',
        'd.status',
        'd.resolved_at',
        'd.resolution_note',
      ])
      .where('d.reported_by', '=', userId)
      .where('d.reported_at', '>=', new Date(f.from))
      .where('d.reported_at', '<', new Date(f.to));
    if (f.before !== undefined) {
      q = q.where(
        sql<SqlBool>`(d.reported_at, d.id) < (${f.before.at}::timestamptz, ${f.before.id}::uuid)`,
      );
    }
    return q.orderBy('d.reported_at', 'desc').orderBy('d.id', 'desc').limit(f.limit).execute();
  }
}
