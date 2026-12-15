import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  BUCKET_SECONDS,
  EXPLORER_MAX_SERIES_POINTS,
  HISTORY_TIMEZONE,
  isLocationShown,
  MAX_RANGE_SECONDS,
  asDisplayFormat,
  type HistoryPoint,
  type HistoryResolution,
  type ParameterDisplayFormat,
} from '@nexus/shared';
import { type AliasedRawBuilder, type RawBuilder, type SqlBool, sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { isAllProjectsAdmin, openableAssets } from '../device-card/device-card.repository.js';
import { type LiveSettings, loadLiveSettings } from '../project-summary/live-settings.js';

const MAX_TEXT = 500;
const clip = (v: string | null): string | null => (v === null ? null : v.slice(0, MAX_TEXT));

/** What a history read needs to know about one asset the caller may see. */
export interface VisibleAsset {
  id: string;
  name: string;
  sourceSystem: string;
  sourceTypeName: string | null;
  /** Position keys are returned only when this is true (Q55; unreadable setting = false, fail closed). */
  locationShown: boolean;
  /**
   * True only from `openAsset`, for an all-projects admin on an asset with no project now (Q112): the reads then do
   * not join the project periods (there may be none), like the admin's device card.
   */
  unassigned?: boolean;
}

/**
 * Retired projects are not readable through the history endpoints, except by an all-projects admin who may
 * manage projects (the same exemption as the device card).
 */
export function seesRetiredProjects(access: AccessContext): boolean {
  return access.allProjects && access.permissions.has('admin.projects.manage');
}

/**
 * Number of a jsonb value, or null when it is missing, not a number, or outside float8 (never 0, hard rule 1).
 * Both ends are guarded (S5-03 L-4): a magnitude of 1e300 or more overflows, and a non-zero magnitude of 1e-300
 * or less (for example `1e-400`) would make the numeric-to-float8 cast raise an underflow error, a 500. Such a
 * value is absent; a stored 0 stays 0.
 */
export const jsonNumber = (expr: RawBuilder<unknown>) =>
  sql<number | null>`(CASE WHEN jsonb_typeof(${expr}) = 'number' THEN
    CASE WHEN abs((${expr})::numeric) < 1e300
          AND ((${expr})::numeric = 0 OR abs((${expr})::numeric) > 1e-300)
         THEN (${expr})::numeric::float8 END END)`;

/**
 * A rollup's reading count (`n`) as a response count: a whole number in 0 .. 2^53-1 (S5-03 L-4), else null
 * (the bucket is then absent, never 0). A fraction is not a count and is never rounded into one (L5): null.
 */
export function boundedCount(n: number | null): number | null {
  if (n === null || !Number.isSafeInteger(n)) return null;
  if (n < 0) return null;
  return n === 0 ? 0 : n; // never -0
}

export interface ParameterMeta {
  displayName: string | null;
  unit: string | null;
  /** telemetry.parameter.display_format (Q84): how a client shows the value; never changes it. */
  displayFormat: ParameterDisplayFormat | null;
  isHidden: boolean;
}

export interface HistorySettings {
  /** retention.rollup_5m_days: 5-minute rollups exist only this far back (docs/06). */
  rollup5mDays: number;
  /** retention.packet_days: raw packets are kept this long. */
  packetDays: number;
  /** telemetry.expected_packets_per_minute (interim, Q12): only used for coverage. */
  expectedPacketsPerMinute: number;
}

export interface SeriesQuery {
  assetId: string;
  key: string;
  /** `VisibleAsset.unassigned` (Q112): the whole stored history, re-checked by the device card rule. */
  unassigned?: boolean | undefined;
}

/** The stored rows of one series (`r`), before the scope is applied. */
interface SeriesRows {
  /** The history table. */
  table: RawBuilder<{ asset_id: string }>;
  columns: readonly AliasedRawBuilder<unknown, string>[];
  /** When a row of `r` lies inside a project period `pp`. */
  inPeriod: RawBuilder<SqlBool>;
  /** Buckets only: no period of the asset `a` starts or ends inside the row (a move, Q69). */
  noMoveInside?: RawBuilder<SqlBool>;
  /** The time range and the key. */
  where: readonly RawBuilder<SqlBool>[];
  orderBy: RawBuilder<unknown>;
  limit: number;
}

/** A query is cancelled once this many rows would come back for one series (answered 422 by the callers). */
export class TooManyPointsError extends Error {
  constructor() {
    super('Too many points for one series.');
  }
}

const numberSetting = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

/**
 * Whether an asset's position may be shown in the history reads (Q55, Q71 "hide until reviewed"): the shared
 * `isLocationShown` (@nexus/shared) applied to the live settings. The category id must be reviewed and not withheld;
 * an unreadable setting (null), an unknown or unreviewed id hide it. The SQL copy is `locationShownSql`
 * (project-summary.repository.ts); `apps/api/test/location-rule-db.test.ts` runs the same truth table through both.
 */
export function locationShown(
  settings: Pick<LiveSettings, 'reviewedCategoryIds' | 'withheldCategoryIds'>,
  typeId: string | null,
): boolean {
  return isLocationShown(settings.reviewedCategoryIds, settings.withheldCategoryIds, typeId);
}

function toVisible(
  r: {
    id: string;
    name: string;
    source_system: string;
    source_type_name: string | null;
    source_type_id: string | null;
  },
  settings: LiveSettings,
): VisibleAsset {
  return {
    id: r.id,
    name: r.name.slice(0, MAX_TEXT),
    sourceSystem: r.source_system,
    sourceTypeName: r.source_type_name,
    locationShown: locationShown(settings, r.source_type_id),
  };
}

/**
 * Reads of Nexus's stored history (rollups and raw packets) for the trend and explorer endpoints.
 *
 * Scope (docs/08 section 4, ADR 0012): every read joins `core.asset_project_period` on the time of the
 * data and applies `withProjectScope` to the period's `project_id`, never the asset's current project.
 * A bucket belongs to a period only when the WHOLE bucket lies inside it, so a bucket that straddles a
 * move is shown to neither project (nothing taken after a move leaks to the old project, nor the
 * reverse); a raw reading belongs to the period that contains its `ts`. The one exception is an asset with no
 * project now, read by an all-projects admin (`openAsset`, Q112): its whole history, like the admin's device card,
 * except a bucket that straddles a move (Q69).
 */
@Injectable()
export class HistoryReader {
  /** Called before every statement; the export uses it to enforce its overall deadline (A-M2c). */
  guard: (() => Promise<void>) | undefined;

  constructor(@Inject(DB) private readonly db: Database) {}

  /** A reader on another connection (the export's transaction) with its own per-statement guard. */
  withDb(db: Database, guard?: () => Promise<void>): HistoryReader {
    const reader = new HistoryReader(db);
    reader.guard = guard;
    return reader;
  }

  async settings(): Promise<HistorySettings> {
    await this.guard?.();
    const rows = await this.db
      .selectFrom('core.setting')
      .select(['key', 'value'])
      .where('key', 'in', [
        'retention.rollup_5m_days',
        'retention.packet_days',
        'telemetry.expected_packets_per_minute',
      ])
      .execute();
    const by = new Map(rows.map((r) => [r.key, r.value]));
    return {
      rollup5mDays: numberSetting(by.get('retention.rollup_5m_days'), 60, 1, 3650),
      packetDays: numberSetting(by.get('retention.packet_days'), 90, 1, 3650),
      expectedPacketsPerMinute: numberSetting(
        by.get('telemetry.expected_packets_per_minute'),
        1,
        0.001,
        1000,
      ),
    };
  }

  /**
   * The assets (of `assetIds`) that have at least one period in the caller's scope, with what the
   * history reads need. An asset with no period, or only periods of other projects, is not returned.
   */
  async visibleAssets(
    access: AccessContext,
    assetIds: readonly string[],
  ): Promise<Map<string, VisibleAsset>> {
    if (assetIds.length === 0) return new Map();
    await this.guard?.();
    const rows = await withProjectScope(
      this.db
        .selectFrom('core.asset_project_period as pp')
        .innerJoin('core.asset as a', 'a.id', 'pp.asset_id')
        .innerJoin('core.project as pr', 'pr.id', 'pp.project_id')
        .select(['a.id', 'a.name', 'a.source_system', 'a.source_type_name', 'a.source_type_id'])
        .groupBy(['a.id', 'a.name', 'a.source_system', 'a.source_type_name', 'a.source_type_id'])
        .where('pp.asset_id', 'in', [...assetIds])
        .$if(!seesRetiredProjects(access), (q) => q.where('pr.retired_at', 'is', null)),
      access,
      'pp.project_id',
    ).execute();
    await this.guard?.();
    const settings = await loadLiveSettings(this.db);
    const out = new Map<string, VisibleAsset>();
    for (const r of rows) out.set(r.id, toVisible(r, settings));
    return out;
  }

  /**
   * The assets (of `assetIds`) whose history the caller may open; an id that is not in the map is a 404. As
   * `visibleAssets`, and an all-projects admin also gets an asset with no project now, with its whole history
   * (`unassigned`), by the device card's own rule (`openableAssets`: physical and not retired). Everyone else keeps
   * the 404. Used by `/trend` and `/parameters` (Q112) and by the explorer's query and export (Q160).
   */
  async openAssets(
    access: AccessContext,
    assetIds: readonly string[],
  ): Promise<Map<string, VisibleAsset>> {
    const out = await this.visibleAssets(access, assetIds);
    if (assetIds.length === 0 || !isAllProjectsAdmin(access)) return out;
    await this.guard?.();
    const rows = await openableAssets(this.db, access)
      .select(['a.id', 'a.name', 'a.source_system', 'a.source_type_name', 'a.source_type_id'])
      .where('a.id', 'in', [...assetIds])
      .where('a.project_id', 'is', null)
      .execute();
    if (rows.length === 0) return out;
    await this.guard?.();
    const settings = await loadLiveSettings(this.db);
    // Replaces the by-period entry of an asset that was taken out of a project.
    for (const r of rows) out.set(r.id, { ...toVisible(r, settings), unassigned: true });
    return out;
  }

  /** `openAssets` for one asset, or null (404). */
  async openAsset(access: AccessContext, assetId: string): Promise<VisibleAsset | null> {
    return (await this.openAssets(access, [assetId])).get(assetId) ?? null;
  }

  /** Metadata of the asset's own source type (ADR 0011), keyed `assetId|key`. No entry = raw key, no unit. */
  async parameterMeta(
    assets: readonly VisibleAsset[],
    keys: readonly string[],
  ): Promise<Map<string, ParameterMeta>> {
    const out = new Map<string, ParameterMeta>();
    if (assets.length === 0 || keys.length === 0) return out;
    await this.guard?.();
    const rows = await this.db
      .selectFrom('telemetry.parameter')
      .select([
        'source_system',
        'source_type_name',
        'key',
        'display_name',
        'unit',
        'display_format',
        'is_hidden',
      ])
      .where('key', 'in', [...keys])
      .where('source_system', 'in', [...new Set(assets.map((a) => a.sourceSystem))])
      .execute();
    for (const a of assets) {
      for (const r of rows) {
        if (
          r.source_system === a.sourceSystem &&
          (r.source_type_name ?? null) === (a.sourceTypeName ?? null)
        ) {
          out.set(`${a.id}|${r.key}`, {
            displayName: clip(r.display_name),
            unit: clip(r.unit),
            displayFormat: asDisplayFormat(r.display_format),
            isHidden: r.is_hidden,
          });
        }
      }
    }
    return out;
  }

  /**
   * Window of a trend range in UTC. Daily ranges are whole Asia/Dubai days: `to` is the next Dubai
   * midnight at or after `end` and `from` is `days` Dubai days before it (CLAUDE.md hard rule 9).
   */
  async dubaiDayWindow(end: Date, days: number): Promise<{ from: Date; to: Date }> {
    await this.guard?.();
    const { rows } = await sql<{ from_ts: Date; to_ts: Date }>`
      WITH w AS (
        SELECT (date_trunc('day', (${end.toISOString()}::timestamptz - interval '1 microsecond')
                                  AT TIME ZONE ${HISTORY_TIMEZONE}) + interval '1 day') AS local_to)
      SELECT ((local_to - make_interval(days => ${days}::int)) AT TIME ZONE ${HISTORY_TIMEZONE}) AS from_ts,
             (local_to AT TIME ZONE ${HISTORY_TIMEZONE}) AS to_ts
        FROM w`.execute(this.db);
    const row = rows[0] as { from_ts: Date; to_ts: Date };
    return { from: new Date(row.from_ts), to: new Date(row.to_ts) };
  }

  /**
   * Runs one series read with the scope on it: inside the caller's project periods, or (`q.unassigned`) the whole
   * history of an asset with no project, by the device card rule again (so it never depends on the caller's check).
   */
  private async scopedRows<R>(access: AccessContext, q: SeriesQuery, s: SeriesRows): Promise<R[]> {
    await this.guard?.();
    const table = s.table.as<'r'>('r');
    if (q.unassigned) {
      let whole = openableAssets(this.db, access)
        .innerJoin(table, (j) => j.onRef('r.asset_id', '=', 'a.id'))
        .select([...s.columns])
        .where('a.id', '=', q.assetId)
        .where('a.project_id', 'is', null);
      for (const w of s.where) whole = whole.where(w);
      if (s.noMoveInside) whole = whole.where(s.noMoveInside);
      return (await whole.orderBy(s.orderBy).limit(s.limit).execute()) as R[];
    }
    let rows = this.db
      .selectFrom('core.asset_project_period as pp')
      .innerJoin('core.project as pr', 'pr.id', 'pp.project_id')
      .innerJoin(table, (j) => j.onRef('r.asset_id', '=', 'pp.asset_id'))
      .select([...s.columns])
      .where('pp.asset_id', '=', q.assetId)
      .$if(!seesRetiredProjects(access), (qb) => qb.where('pr.retired_at', 'is', null));
    for (const w of s.where) rows = rows.where(w);
    return (await withProjectScope(
      rows.where(s.inPeriod).orderBy(s.orderBy).limit(s.limit),
      access,
      'pp.project_id',
    ).execute()) as R[];
  }

  /**
   * The buckets of one parameter of one asset that overlap [from, to) and lie inside a period of a project the
   * caller may see. Missing buckets are absent. Oldest first. Throws TooManyPointsError past the
   * per-series cap.
   */
  async points(
    access: AccessContext,
    q: SeriesQuery,
    resolution: HistoryResolution,
    from: Date,
    to: Date,
    settings: HistorySettings,
    maxPoints: number = EXPLORER_MAX_SERIES_POINTS,
  ): Promise<HistoryPoint[]> {
    const limit = maxPoints + 1;
    const width = BUCKET_SECONDS[resolution];
    if (resolution === 'packet') {
      const rows = await this.scopedRows<{ t: Date; v: number | null }>(access, q, {
        table: sql`telemetry.packet`,
        columns: [sql`r.ts`.as('t'), jsonNumber(sql`r.values -> ${q.key}::text`).as('v')],
        where: [
          sql`r.ts >= ${from.toISOString()}::timestamptz AND r.ts < ${to.toISOString()}::timestamptz`,
          sql`jsonb_typeof(r.values -> ${q.key}::text) = 'number'`,
        ],
        inPeriod: sql`r.ts >= pp.valid_from AND (pp.valid_to IS NULL OR r.ts < pp.valid_to)`,
        orderBy: sql`r.ts`,
        limit,
      });
      if (rows.length > maxPoints) throw new TooManyPointsError();
      // A value outside float8 is absent, not 0.
      return rows
        .filter((r) => r.v !== null)
        .map((r) => ({
          t: new Date(r.t).toISOString(),
          min: r.v as number,
          avg: r.v as number,
          max: r.v as number,
          last: r.v as number,
          count: 1,
          packets: 1,
          expectedPackets: null,
        }));
    }

    const table = sql.table(
      `telemetry.rollup_${resolution === '5m' ? '5m' : resolution === '1h' ? '1h' : '1d'}`,
    );
    const expected = Math.round((width / 60) * settings.expectedPacketsPerMinute * 1000) / 1000;
    const stat = (field: string) => jsonNumber(sql`r.stats -> ${q.key}::text -> ${field}::text`);
    const rows = await this.scopedRows<{
      t: Date;
      mn: number | null;
      av: number | null;
      mx: number | null;
      lst: number | null;
      n: number | null;
      packets: number;
    }>(access, q, {
      table: sql`${table}`,
      columns: [
        sql`r.bucket`.as('t'),
        stat('min').as('mn'),
        stat('avg').as('av'),
        stat('max').as('mx'),
        stat('last').as('lst'),
        stat('n').as('n'),
        sql`r.packets`.as('packets'),
      ],
      where: [
        sql`r.bucket > ${from.toISOString()}::timestamptz - make_interval(secs => ${width}::double precision) AND r.bucket < ${to.toISOString()}::timestamptz`,
        sql`jsonb_typeof(r.stats -> ${q.key}::text) = 'object'`,
      ],
      // A bucket that spans a move is hidden from every caller, the all-projects admin included (Q69).
      noMoveInside: sql`NOT EXISTS (SELECT 1 FROM core.asset_project_period pp
        WHERE pp.asset_id = a.id
          AND ((pp.valid_from > r.bucket AND pp.valid_from < r.bucket + make_interval(secs => ${width}::double precision))
            OR (pp.valid_to > r.bucket AND pp.valid_to < r.bucket + make_interval(secs => ${width}::double precision))))`,
      inPeriod: sql`r.bucket >= pp.valid_from AND (pp.valid_to IS NULL OR r.bucket + make_interval(secs => ${width}::double precision) <= pp.valid_to)`,
      orderBy: sql`r.bucket`,
      limit,
    });
    if (rows.length > maxPoints) throw new TooManyPointsError();
    // A bucket whose stats are missing, not numbers, outside float8 or (for `n`) not a count in 0 .. 2^53-1 is
    // absent: never Number(null) = 0, and never a 500 from the response check.
    const out: HistoryPoint[] = [];
    for (const r of rows) {
      const count = boundedCount(r.n);
      const packets = Number(r.packets);
      if (r.mn === null || r.av === null || r.mx === null || r.lst === null || count === null) {
        continue;
      }
      // A negative packet count is not a count (S5-03 L-4): the row is dropped. Checked here, not in SQL: a
      // `packets >= 0` predicate changed the plan of the rollup join and broke the 300 ms p95 (history-perf test).
      if (!Number.isSafeInteger(packets) || packets < 0) continue;
      out.push({
        t: new Date(r.t).toISOString(),
        min: r.mn,
        avg: r.av,
        max: r.mx,
        last: r.lst,
        count,
        packets,
        expectedPackets: expected,
      });
    }
    return out;
  }

  /** Resolution of a range when the client does not choose (docs/10 Time ranges). */
  static autoResolution(
    from: Date,
    to: Date,
    now: Date,
    settings: HistorySettings,
  ): HistoryResolution {
    const span = (to.getTime() - from.getTime()) / 1000;
    const within = (days: number): boolean => from.getTime() >= now.getTime() - days * 86_400_000;
    if (span <= MAX_RANGE_SECONDS.packet && within(settings.packetDays)) return 'packet';
    if (span <= MAX_RANGE_SECONDS['5m'] && within(settings.rollup5mDays)) return '5m';
    if (span <= MAX_RANGE_SECONDS['1h']) return '1h';
    return '1d';
  }
}
