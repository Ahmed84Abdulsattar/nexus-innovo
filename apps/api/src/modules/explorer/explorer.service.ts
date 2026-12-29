import { Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  BUCKET_SECONDS,
  EXPLORER_MAX_EXPORT_ROWS,
  EXPLORER_MAX_POINTS,
  EXPLORER_MAX_SERIES_POINTS,
  HISTORY_MIN_TIME,
  HISTORY_TIMEZONE,
  isLocationKey,
  MAX_RANGE_SECONDS,
  type AssetParametersResponse,
  type ExplorerQuery,
  type ExplorerResponse,
  type ExplorerSeries,
  asDisplayFormat,
  type HistoryPoint,
  type HistoryResolution,
  type ParameterDisplayFormat,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { DB } from '../../common/db/database.module.js';
import { fieldError } from '../../common/http/field-error.js';
import {
  HistoryReader,
  seesRetiredProjects,
  TooManyPointsError,
  type HistorySettings,
  type VisibleAsset,
} from '../trends/history-reader.js';
import { openableAssets } from '../device-card/device-card.repository.js';
import {
  openPeriodOwnsSql,
  parameterInPeriodSql,
} from '../project-summary/project-summary.repository.js';
import { CSV_BOM, csvNumber, csvRow, csvText, dubaiLocal } from './csv.js';

/**
 * An export may run longer than the pool's 5 s default: it has an overall deadline, and before each
 * statement `SET LOCAL statement_timeout` is set to the time that is left (A-M2c).
 */
export const EXPORT_DEADLINE_MS = 60_000;
/** Reads of one request that run at the same time (A-M2a). */
const READ_CONCURRENCY = 2;

/**
 * Runs `tasks` with at most `limit` at a time; the results keep the order of the tasks.
 *
 * After the first failure no new task is started (`failed`), and the call settles only when every task that
 * already started has finished (`Promise.allSettled` over the workers): no read outlives the call, so the
 * request's connection or transaction is never used by a read the caller no longer waits for (S5-03 L-2).
 * Then the first error is thrown.
 */
export async function mapLimit<T>(
  tasks: readonly (() => Promise<T>)[],
  limit: number,
): Promise<T[]> {
  // A limit below 1 would start no worker and return holes for every task (L4): a programming error.
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`mapLimit needs a whole limit of at least 1, got ${String(limit)}.`);
  }
  const results = new Array<T>(tasks.length);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (!failed && next < tasks.length) {
      const i = next++;
      try {
        results[i] = await (tasks[i] as () => Promise<T>)();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  if (failed) throw firstError;
  return results;
}

const DAY_MS = 86_400_000;
const MAX_TEXT = 500;

export interface ExplorerPlan {
  from: Date;
  to: Date;
  resolution: HistoryResolution;
  /** Compare window, a whole number of buckets before `from`; null when not asked for. */
  compare: { from: Date; to: Date; shiftSeconds: number } | null;
}

/** A series with its data, before it is shaped for JSON or CSV. */
interface LoadedSeries {
  asset: VisibleAsset;
  key: string;
  displayName: string | null;
  unit: string | null;
  displayFormat: ParameterDisplayFormat | null;
  withheld: boolean;
  points: HistoryPoint[];
  compare: { points: HistoryPoint[] } | null;
}

/** 422 texts (Q114): fixed, so no setting's value or input is in them. The limits are in docs/10. */
const RANGE_TOO_LONG: Record<HistoryResolution, string> = {
  packet: `The range is too long for raw readings (at most ${MAX_RANGE_SECONDS.packet / 3_600} hours).`,
  '5m': `The range is too long for 5-minute data (at most ${MAX_RANGE_SECONDS['5m'] / 86_400} days).`,
  '1h': `The range is too long for hourly data (at most ${MAX_RANGE_SECONDS['1h'] / 86_400} days).`,
  '1d': `The range is too long for daily data (at most ${MAX_RANGE_SECONDS['1d'] / 86_400} days).`,
};

/** Reads and exports of Nexus's stored history for any asset and parameter (S7-01, R-50). */
@Injectable()
export class ExplorerService {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(HistoryReader) private readonly reader: HistoryReader,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  /**
   * Checks the request against the bounds and picks the resolution (docs/10 Time ranges). Every limit
   * answers 422: the time range per resolution, 5-minute data only within `retention.rollup_5m_days`,
   * raw readings only within `retention.packet_days`, and the number of points a response may hold.
   */
  plan(
    body: ExplorerQuery,
    now: Date,
    settings: HistorySettings,
    maxPoints: number = EXPLORER_MAX_POINTS,
  ): ExplorerPlan {
    const from = new Date(body.from);
    const to = new Date(body.to);
    const span = (to.getTime() - from.getTime()) / 1000;
    const resolution = body.resolution ?? HistoryReader.autoResolution(from, to, now, settings);
    if (span > MAX_RANGE_SECONDS[resolution]) throw fieldError('to', RANGE_TOO_LONG[resolution]);
    const age = (days: number): boolean => from.getTime() >= now.getTime() - days * DAY_MS;
    if (resolution === '5m' && !age(settings.rollup5mDays)) {
      throw fieldError('resolution', '5-minute data is not kept this far back; use 1h or 1d.');
    }
    if (resolution === 'packet' && !age(settings.packetDays)) {
      throw fieldError(
        'resolution',
        'Raw readings are not kept this far back; use a coarser resolution.',
      );
    }
    const width = BUCKET_SECONDS[resolution];
    const compareFactor = body.compare ? 2 : 1;
    if (width > 0 && body.series.length * compareFactor * Math.ceil(span / width) > maxPoints) {
      throw fieldError(
        'series',
        'Too many points: choose fewer series, a shorter range or a coarser resolution.',
      );
    }
    let compare: ExplorerPlan['compare'] = null;
    if (body.compare) {
      // A whole number of buckets, so the compare buckets line up with the main ones (Dubai days for 1d).
      const shiftSeconds = width > 0 ? Math.ceil(span / width) * width : Math.ceil(span);
      compare = {
        from: new Date(from.getTime() - shiftSeconds * 1000),
        to: new Date(to.getTime() - shiftSeconds * 1000),
        shiftSeconds,
      };
      if (compare.from.getTime() < HISTORY_MIN_TIME) {
        throw fieldError('compare', 'The compare range would start before 2000-01-01.');
      }
    }
    return { from, to, resolution, compare };
  }

  /** Per-series row cap: the response cap shared by every series and its compare (A-M2d), also for raw readings. */
  static seriesCap(body: ExplorerQuery, maxRows: number, perSeriesMax: number): number {
    return Math.min(
      perSeriesMax,
      Math.max(1, Math.floor(maxRows / (body.series.length * (body.compare ? 2 : 1)))),
    );
  }

  /**
   * 404 (one body, no partial answer) when any asset is unknown or out of the caller's scope. An asset with no
   * project opens for an all-projects admin only (Q160, `HistoryReader.openAssets`).
   */
  private async loadSeries(
    reader: HistoryReader,
    access: AccessContext,
    body: ExplorerQuery,
    plan: ExplorerPlan,
    settings: HistorySettings,
    maxPoints: number,
    // The export reads on one transaction connection, where parallel reads gain nothing and would let a
    // statement run on a stale remaining-time timeout; it passes 1 so the overall deadline holds.
    concurrency: number = READ_CONCURRENCY,
  ): Promise<LoadedSeries[]> {
    const ids = [...new Set(body.series.map((s) => s.assetId.toLowerCase()))];
    const visible = await reader.openAssets(access, ids);
    if (ids.some((id) => !visible.has(id))) throw new NotFoundException('Asset not found.');
    const meta = await reader.parameterMeta(
      [...visible.values()],
      [...new Set(body.series.map((s) => s.parameter))],
    );
    // One flat list of reads (a series and, when asked for, its compare), at most READ_CONCURRENCY at a time.
    const loaded = body.series.map((s) => {
      const asset = visible.get(s.assetId.toLowerCase()) as VisibleAsset;
      const m = meta.get(`${asset.id}|${s.parameter}`);
      const withheld = isLocationKey(s.parameter) && !asset.locationShown;
      const series: LoadedSeries = {
        asset,
        key: s.parameter,
        displayName: m?.displayName ?? null,
        unit: m?.unit ?? null,
        displayFormat: m?.displayFormat ?? null,
        withheld,
        points: [],
        compare: null,
      };
      // A position of a withheld category, or a parameter an admin hid, has no points (Q55).
      return { series, read: !withheld && !m?.isHidden };
    });
    const tasks: (() => Promise<void>)[] = [];
    for (const { series, read } of loaded) {
      if (!read) continue;
      const q = {
        assetId: series.asset.id,
        key: series.key,
        unassigned: series.asset.unassigned,
      };
      tasks.push(async () => {
        series.points = await reader.points(
          access,
          q,
          plan.resolution,
          plan.from,
          plan.to,
          settings,
          maxPoints,
        );
      });
      const c = plan.compare;
      if (c) {
        tasks.push(async () => {
          series.compare = {
            points: await reader.points(
              access,
              q,
              plan.resolution,
              c.from,
              c.to,
              settings,
              maxPoints,
            ),
          };
        });
      }
    }
    try {
      await mapLimit(tasks, concurrency);
      return loaded.map((l) => l.series);
    } catch (error) {
      if (error instanceof TooManyPointsError) {
        throw fieldError(
          'series',
          'Too many points: choose a shorter range or a coarser resolution.',
        );
      }
      throw error;
    }
  }

  async query(access: AccessContext, body: ExplorerQuery): Promise<ExplorerResponse> {
    const now = new Date();
    const settings = await this.reader.settings();
    const plan = this.plan(body, now, settings);
    const loaded = await this.loadSeries(
      this.reader,
      access,
      body,
      plan,
      settings,
      ExplorerService.seriesCap(body, EXPLORER_MAX_POINTS, EXPLORER_MAX_SERIES_POINTS),
    );
    const series: ExplorerSeries[] = loaded.map((s) => ({
      assetId: s.asset.id,
      assetName: s.asset.name,
      parameter: s.key,
      displayName: s.displayName,
      unit: s.unit,
      displayFormat: s.displayFormat,
      withheld: s.withheld,
      points: s.points,
      compare:
        s.compare && plan.compare
          ? {
              from: plan.compare.from.toISOString(),
              to: plan.compare.to.toISOString(),
              shiftSeconds: plan.compare.shiftSeconds,
              points: s.compare.points,
            }
          : null,
    }));
    return {
      resolution: plan.resolution,
      bucketSeconds: BUCKET_SECONDS[plan.resolution],
      timezone: HISTORY_TIMEZONE,
      from: plan.from.toISOString(),
      to: plan.to.toISOString(),
      series,
    };
  }

  /**
   * The CSV of the same body. Reads and audit happen in ONE transaction with its own statement timeout:
   * the `export.explorer_csv` row (with the row count) is written before a byte is sent, and a failed
   * audit write cancels the export. The (bounded) rows are then streamed to the client.
   *
   * `notAfter` is the time (epoch ms) at which the whole request is cut (export-send-limit.ts): the read stops at
   * EXPORT_DEADLINE_MS or at that time, whichever comes first. It is read again before every statement, because
   * it moves earlier when the API is stopping.
   */
  async exportCsv(
    access: AccessContext,
    body: ExplorerQuery,
    context: AuditContext,
    notAfter: () => number = () => Infinity,
  ): Promise<{ lines: Iterable<string>; rows: number }> {
    const now = new Date();
    const own = Date.now() + EXPORT_DEADLINE_MS;
    const deadline = (): number => Math.min(own, notAfter());
    const expired = (): ServiceUnavailableException =>
      new ServiceUnavailableException('The export took too long.');
    try {
      return await this.runExport(access, body, context, now, deadline, expired);
    } catch (error) {
      // 57014 = the server cancelled a statement at the time left; never a partial CSV.
      if ((error as { code?: string } | null)?.code === '57014') throw expired();
      throw error;
    }
  }

  private async runExport(
    access: AccessContext,
    body: ExplorerQuery,
    context: AuditContext,
    now: Date,
    deadline: () => number,
    expired: () => Error,
  ): Promise<{ lines: Iterable<string>; rows: number }> {
    const lines = await this.db.transaction().execute(async (trx) => {
      // Before every statement: the time that is left becomes its statement_timeout.
      const guard = async (): Promise<void> => {
        const left = deadline() - Date.now();
        if (left <= 0) throw expired();
        await sql`SET LOCAL statement_timeout = ${sql.lit(`${Math.ceil(left)}ms`)}`.execute(trx);
      };
      const reader = this.reader.withDb(trx as Database, guard);
      const settings = await reader.settings();
      const plan = this.plan(body, now, settings, EXPLORER_MAX_EXPORT_ROWS);
      const loaded = await this.loadSeries(
        reader,
        access,
        body,
        plan,
        settings,
        ExplorerService.seriesCap(body, EXPLORER_MAX_EXPORT_ROWS, EXPLORER_MAX_EXPORT_ROWS),
        1,
      );

      const out: string[] = [
        // The byte order mark first, so Excel reads the file as UTF-8 (csv.ts).
        CSV_BOM,
        csvRow([
          'asset_id',
          'asset_name',
          'parameter',
          'display_name',
          'unit',
          'range',
          'bucket_start_utc',
          'bucket_start_dubai',
          'resolution',
          'min',
          'avg',
          'max',
          'last',
          'count',
          'packets',
          'expected_packets',
        ]),
      ];
      let rows = 0;
      const add = (s: LoadedSeries, range: string, points: HistoryPoint[]): void => {
        for (const p of points) {
          rows += 1;
          if (rows > EXPLORER_MAX_EXPORT_ROWS) {
            throw fieldError(
              'series',
              `The export would have more than ${EXPLORER_MAX_EXPORT_ROWS} rows: narrow it.`,
            );
          }
          out.push(
            csvRow([
              csvText(s.asset.id),
              csvText(s.asset.name),
              csvText(s.key),
              csvText(s.displayName),
              csvText(s.unit),
              csvText(range),
              p.t,
              csvText(dubaiLocal(p.t)),
              plan.resolution,
              csvNumber(p.min),
              csvNumber(p.avg),
              csvNumber(p.max),
              csvNumber(p.last),
              csvNumber(p.count),
              csvNumber(p.packets),
              csvNumber(p.expectedPackets),
            ]),
          );
        }
      };
      for (const s of loaded) {
        add(s, 'selected', s.points);
        if (s.compare) add(s, 'previous_period', s.compare.points);
      }

      const first = body.series[0];
      await guard();
      await this.audit.record(
        {
          action: 'export.explorer_csv',
          target: { type: 'asset', id: (first?.assetId ?? '').toLowerCase() },
          details: {
            assetIds: [...new Set(body.series.map((s) => s.assetId.toLowerCase()))],
            parameters: [...new Set(body.series.map((s) => s.parameter))],
            from: plan.from.toISOString(),
            to: plan.to.toISOString(),
            resolution: plan.resolution,
            rows,
          },
        },
        context,
        trx as Database,
      );
      return { out, rows };
    });
    return { lines: lines.out, rows: lines.rows };
  }

  /** Whether the CSV export is switched on (core.feature_flag `explorer.csv_export`; a missing row means off). */
  async exportEnabled(): Promise<boolean> {
    const row = await this.db
      .selectFrom('core.feature_flag')
      .select('enabled')
      .where('key', '=', 'explorer.csv_export')
      .executeTakeFirst();
    return row?.enabled === true;
  }

  /**
   * Parameters one asset reports (telemetry.asset_parameter) with the metadata of its own source type
   * (ADR 0011). Hidden parameters and, for a withheld category, position keys are left out. Null when
   * the asset is unknown or out of the caller's scope. An asset with no project: an all-projects admin only (Q112).
   *
   * A key is listed only when the asset reported it during one of the caller's in-scope (and, unless they may see
   * retired projects, non-retired) periods: `parameterInPeriodSql` (Q70, docs/08 section 4), so neither a key first
   * seen after the asset left nor one last seen before it came is named. `lastSeenAt` is computed per row over those
   * periods (S5-03 L-3). A period is `[valid_from, valid_to)` and gives the stored `last_seen_at` only when it owns
   * that time; otherwise it gives nothing (L1): the end of a period is never returned as a sighting, because the key
   * was not necessarily seen then. So `lastSeenAt` is the stored time when it lies in one of the caller's periods,
   * else null. An all-projects admin (who sees every period, retired ones too) gets every key, the time unclamped.
   */
  async parameters(
    access: AccessContext,
    assetId: string,
  ): Promise<AssetParametersResponse | null> {
    const asset = await this.reader.openAsset(access, assetId);
    if (!asset) return null;
    if (asset.unassigned) return this.unassignedParameters(access, asset);
    const unclamped = seesRetiredProjects(access);
    const lastSeen = unclamped
      ? sql<Date | null>`max(ap.last_seen_at)`
      : sql<Date | null>`max(CASE WHEN CASE WHEN pp.valid_to IS NULL
                                         THEN ${openPeriodOwnsSql('pp', sql`ap.last_seen_at`)}
                                         ELSE ap.last_seen_at < pp.valid_to END
                                  THEN ap.last_seen_at END)`;
    const rows = await withProjectScope(
      this.db
        .selectFrom('telemetry.asset_parameter as ap')
        .innerJoin('telemetry.parameter as p', 'p.id', 'ap.parameter_id')
        .innerJoin('core.asset_project_period as pp', 'pp.asset_id', 'ap.asset_id')
        .innerJoin('core.project as pr', 'pr.id', 'pp.project_id')
        .$if(!unclamped, (q) => q.where('pr.retired_at', 'is', null).where(parameterInPeriodSql()))
        .select([
          'p.key',
          'p.display_name',
          'p.unit',
          'p.display_format',
          'p.data_type',
          'p.category',
          lastSeen.as('last_seen_at'),
        ])
        .where('ap.asset_id', '=', assetId)
        .where('p.is_hidden', '=', false)
        .groupBy([
          'p.id',
          'p.key',
          'p.display_name',
          'p.unit',
          'p.display_format',
          'p.data_type',
          'p.category',
        ])
        .orderBy('p.key')
        .limit(1_000),
      access,
      'pp.project_id',
    ).execute();
    return toParametersResponse(asset, rows);
  }

  /**
   * The parameters of an asset with no project, for an all-projects admin (Q112): every non-hidden key the asset
   * reports, with the stored `last_seen_at`. No period is joined (there may be none); the device card rule is applied
   * again here.
   */
  private async unassignedParameters(
    access: AccessContext,
    asset: VisibleAsset,
  ): Promise<AssetParametersResponse> {
    const rows = await openableAssets(this.db, access)
      .innerJoin('telemetry.asset_parameter as ap', 'ap.asset_id', 'a.id')
      .innerJoin('telemetry.parameter as p', 'p.id', 'ap.parameter_id')
      .select([
        'p.key',
        'p.display_name',
        'p.unit',
        'p.display_format',
        'p.data_type',
        'p.category',
        'ap.last_seen_at',
      ])
      .where('a.id', '=', asset.id)
      .where('a.project_id', 'is', null)
      .where('p.is_hidden', '=', false)
      .orderBy('p.key')
      .limit(1_000)
      .execute();
    return toParametersResponse(asset, rows);
  }
}

interface ParameterRow {
  key: string;
  display_name: string | null;
  unit: string | null;
  display_format: string | null;
  data_type: string;
  category: string | null;
  last_seen_at: Date | null;
}

function toParametersResponse(
  asset: VisibleAsset,
  rows: readonly ParameterRow[],
): AssetParametersResponse {
  return {
    assetId: asset.id,
    items: rows
      .filter((r) => asset.locationShown || !isLocationKey(r.key))
      .map((r) => ({
        key: r.key.slice(0, 200),
        displayName: r.display_name === null ? null : r.display_name.slice(0, MAX_TEXT),
        unit: r.unit === null ? null : r.unit.slice(0, MAX_TEXT),
        displayFormat: asDisplayFormat(r.display_format),
        dataType: r.data_type as AssetParametersResponse['items'][number]['dataType'],
        category: r.category === null ? null : r.category.slice(0, MAX_TEXT),
        // The stored time only when it lies in one of the caller's periods, else null (A-M3, L-3, L1).
        lastSeenAt: r.last_seen_at === null ? null : new Date(r.last_seen_at).toISOString(),
      })),
  };
}
