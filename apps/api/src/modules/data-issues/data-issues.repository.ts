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
import { openPeriodOwnsSql } from '../project-summary/project-summary.repository.js';
import { reportableProjects, visibleDataIssues } from './data-issue-scope.js';

/** UTC with microseconds (`2026-12-14T08:01:00.123456Z`): exact, so a keyset cursor never skips or repeats a row. */
export const utcText = (column: string) =>
  sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A timestamp value as ISO text for a bound parameter (null stays null). */
const toIso = (v: Date | string | null | undefined): string | null =>
  v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : v;

/** A stored report as the create endpoint answers it. */
export interface StoredReport {
  id: string;
  reported_at: string;
  status: string;
}

/**
 * What the asset check returns: enough for the location rule and the time bound of the parameter check.
 * `rule`: `current` when the asset is in the reported project now (the device card rule), `period` when it is
 * reportable only through a past period of that project (the history rule; the asset is in another project now).
 * `period_from`: the start of the matched period (`period` only), the lower bound of the parameter's last sighting.
 */
export interface ReportableAsset {
  id: string;
  source_type_id: string | null;
  rule: 'current' | 'period';
  period_from: string | null;
}

/** The time the reporter looked at: one reading (`to` null) or a chart range `[from, to)`. */
export interface DataRange {
  from: string;
  to: string | null;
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
   * list). Null otherwise. Rules (Q110, answered by Ahmed 2026-12-14):
   *   - A retired asset and an asset with no project now are never reportable, under any rule.
   *   - No time (`range` null): the asset's current project is `projectId` (the device card rule, docs/08 section 4).
   *   - A time: it must lie inside ONE non-empty `core.asset_project_period` of `projectId` for this asset
   *     (`valid_from <= from`, and `from < valid_to` for a reading or `to <= valid_to` for a range; an open period has
   *     no end). So a moved asset is reportable by the new project's users only from the move on.
   *   - A time before that period began (Q143): only while the asset is in its first project, because that project also
   *     owns what the asset reported before it was assigned. It is the rule by which the screens show those values
   *     (`openPeriodOwnsSql`): the period is open and the asset has no closed one. Once the asset has left a project,
   *     also when it came back, no project may name such a time, as no screen shows it.
   *   - `pastPeriods` false (the caller lacks `telemetry.history`, QA O1): only the current-project rule, with a time
   *     inside the current (open) period. A past period would tell where the asset was.
   * The project is re-checked in scope (`reportableProjects`), so the query never answers for another project.
   * Accepted one-bit leak (Q110): with a time in an old period, a history holder can tell "now unassigned or
   * retired" (404) from "now active in another project" (passes). Accepted too (Q110): a caller without history
   * can find when an asset joined their own project by varying `dataFrom` with a bad parameter key (422 vs 404;
   * nothing stored, no limit used). Since Q143 an asset still in its first project passes for every time, so the same
   * probe tells such a caller whether the asset was ever taken out of a project (accepted residual, Q161).
   */
  async reportableAsset(
    trx: Database,
    access: AccessContext,
    projectId: string,
    assetId: string,
    range: DataRange | null,
    pastPeriods: boolean,
  ): Promise<ReportableAsset | null> {
    const rule = sql<
      'current' | 'period'
    >`CASE WHEN a.project_id = pr.id THEN 'current' ELSE 'period' END`;
    const base = reportableProjects(trx, access)
      .innerJoin('core.asset as a', (j) => j.on('a.id', '=', assetId))
      .where('pr.id', '=', projectId)
      .where('a.project_id', 'is not', null)
      .where('a.retired_at', 'is', null);
    if (range === null) {
      const row = await base
        .select([
          'a.id',
          'a.source_type_id',
          rule.as('rule'),
          sql<string | null>`NULL::text`.as('period_from'),
        ])
        .where(sql<SqlBool>`a.project_id = pr.id`)
        .executeTakeFirst();
      return row ?? null;
    }
    const from = sql`${range.from}::timestamptz`;
    const end =
      range.to === null
        ? sql<SqlBool>`${from} < pp.valid_to`
        : sql<SqlBool>`${range.to}::timestamptz <= pp.valid_to`;
    const row = await base
      .innerJoin('core.asset_project_period as pp', (j) =>
        j.onRef('pp.asset_id', '=', 'a.id').onRef('pp.project_id', '=', 'pr.id'),
      )
      .$if(!pastPeriods, (q) =>
        q.where(sql<SqlBool>`a.project_id = pr.id`).where('pp.valid_to', 'is', null),
      )
      .select([
        'a.id',
        'a.source_type_id',
        rule.as('rule'),
        sql<string | null>`CASE WHEN a.project_id = pr.id THEN NULL
          ELSE to_char(pp.valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`.as(
          'period_from',
        ),
      ])
      .where(
        sql<SqlBool>`CASE WHEN pp.valid_to IS NULL THEN ${openPeriodOwnsSql('pp', from)}
          ELSE pp.valid_to > pp.valid_from AND pp.valid_from <= ${from} AND ${end} END`,
      )
      .orderBy('pp.valid_from', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row ?? null;
  }

  /**
   * Step 3: does the asset report this key (a `telemetry.asset_parameter` row, never a hard-coded list) whose
   * dictionary row is not hidden? The key is matched exactly as stored. `seenSince` (an asset reportable only
   * through a past period): the key must have been seen since that period began (`last_seen_at >= valid_from`, the
   * explorer's parameters() rule; security review L2), so a key first reported elsewhere later is not named.
   */
  async parameterReported(
    trx: Database,
    assetId: string,
    key: string,
    seenSince: string | null,
  ): Promise<boolean> {
    const row = await trx
      .selectFrom('telemetry.asset_parameter as ap')
      .innerJoin('telemetry.parameter as p', 'p.id', 'ap.parameter_id')
      .select('ap.asset_id')
      .where('ap.asset_id', '=', assetId)
      .where('p.key', '=', key)
      .where('p.is_hidden', '=', false)
      .$if(seenSince !== null, (b) =>
        b.where(sql<SqlBool>`ap.last_seen_at >= ${seenSince}::timestamptz`),
      )
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Step 4: serialises the reports of one user until the transaction ends, so two requests at the limit cannot
   * both pass the count. The key is a hash of a fixed prefix and the user id (no other lock uses the prefix).
   */
  async lockUser(trx: Database, userId: string): Promise<void> {
    // A burst from one user waits at most 1 s here (then 55P03, which adminWrite turns into 409 data_busy), so it
    // cannot hold pool connections for long (security review L3). Local to this short transaction.
    await sql`SET LOCAL lock_timeout = '1s'`.execute(trx);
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
   * The duplicate guard: the same report from the same user within 60 seconds (a double click or a retry): same
   * project, asset, parameter, data times, context and cleaned description (a report about another time is a new
   * report; security review I4, QA O2). Only reports the caller can still see. The newest one, or null.
   */
  async recentDuplicate(
    trx: Database,
    access: AccessContext,
    report: Pick<
      DataIssueApiInsert,
      | 'project_id'
      | 'asset_id'
      | 'parameter_key'
      | 'data_from'
      | 'data_to'
      | 'context'
      | 'description'
      | 'reported_by'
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
      .where(sql<SqlBool>`d.data_from IS NOT DISTINCT FROM ${toIso(report.data_from)}::timestamptz`)
      .where(sql<SqlBool>`d.data_to IS NOT DISTINCT FROM ${toIso(report.data_to)}::timestamptz`)
      .where('d.context', '=', report.context)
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
   * The database clock, rounded up to the next millisecond: the default end of the "mine" window. `reported_at` is
   * the database's clock, so the API's clock must not decide whether a report sent a moment ago is listed (QA D1).
   */
  async databaseNow(): Promise<Date> {
    const { rows } = await sql<{
      t: Date;
    }>`SELECT date_trunc('milliseconds', now()) + interval '1 millisecond' AS t`.execute(this.db);
    const t = rows[0]?.t;
    if (!t) throw new Error('no database time');
    return t;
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
