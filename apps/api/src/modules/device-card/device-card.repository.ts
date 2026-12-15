import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  asDisplayFormat,
  type DeviceCard,
  type DeviceValue,
  type TimelineSegment,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import {
  boundedInfo,
  nameplateMetaSql,
  nameplateOf,
  num,
  siteNameSql,
} from '../equipment/equipment.repository.js';
import { type LiveSettings, loadLiveSettings } from '../project-summary/live-settings.js';
import {
  asDisplay,
  clip,
  freshnessSql,
  iso,
  locationKeySql,
  locationShownSql,
  MAX_TEXT,
  valuesTsSql,
} from '../project-summary/project-summary.repository.js';

export const DEVICE_CARD_REPOSITORY = Symbol('DEVICE_CARD_REPOSITORY');

/**
 * The device card of one asset (S6-02). Returns null when the asset does not exist, is retired, is not a
 * physical asset, or its CURRENT project is out of the caller's scope. An asset with no project is visible only to
 * an all-projects admin (`admin.projects.manage` with all projects, Q66, docs/08 section 4).
 */
export interface DeviceCardRepository {
  card(
    access: AccessContext,
    assetId: string,
    date: string | undefined,
  ): Promise<DeviceCard | null>;
}

interface DayWindow {
  day: string;
  from: Date;
  to: Date;
}

interface SegmentRow {
  started_at: Date;
  /** `started_at` of the history row, to join the pieces of one row that a period boundary split. */
  row_started: Date;
  ended_at: Date | null;
  source_value: string;
  display_status: string | null;
}

/** `details` and `detailsTruncated` of the status: null when none is stored, else bounded like `asset_info`. */
function statusDetails(
  raw: unknown,
  stripPositions: boolean,
): { details: Record<string, unknown> | null; detailsTruncated: boolean } {
  if (raw === null || raw === undefined) return { details: null, detailsTruncated: false };
  const { info, truncated } = boundedInfo(raw, stripPositions);
  return { details: info, detailsTruncated: truncated };
}

/** An all-projects admin sees every asset, including those with no project, and all of their history. */
export function isAllProjectsAdmin(access: AccessContext): boolean {
  return access.allProjects && access.permissions.has('admin.projects.manage');
}

/**
 * `core.asset as a` (with `core.project as pr`, null for an unassigned asset) limited to the assets whose device card
 * the caller may open (Q66, docs/08 section 4): physical, not retired, current project in scope and not retired. An
 * all-projects admin also opens assets of a retired project and assets with no project. The ONE place of the rule: the
 * device card and the history of an unassigned asset (`/trend`, `/parameters` and the explorer: Q112, Q160,
 * `HistoryReader.openAssets`) start here.
 */
export function openableAssets(db: Database, access: AccessContext) {
  const allAdmin = isAllProjectsAdmin(access);
  return withProjectScope(
    db
      .selectFrom('core.asset as a')
      .leftJoin('core.project as pr', 'pr.id', 'a.project_id')
      .where('a.kind', '=', 'physical')
      .where('a.retired_at', 'is', null)
      // A retired project is 404 like GET /projects/{id}; only an all-projects admin still opens the card.
      .where(sql<boolean>`(${allAdmin}::boolean OR pr.retired_at IS NULL)`),
    access,
    'a.project_id',
    allAdmin ? { includeUnlinked: true } : {},
  );
}

function cleanValues(raw: unknown, ts: string): DeviceValue[] {
  type Raw = Omit<DeviceValue, 'ts'>;
  return (Array.isArray(raw) ? (raw as Raw[]) : []).map((x) => ({
    key: x.key.slice(0, 200),
    displayName: clip(x.displayName),
    unit: clip(x.unit),
    category: clip(x.category),
    dataType: clip(x.dataType),
    displayFormat: asDisplayFormat(x.displayFormat),
    value: typeof x.value === 'string' ? x.value.slice(0, MAX_TEXT) : x.value,
    ts,
  }));
}

@Injectable()
export class PostgresDeviceCardRepository implements DeviceCardRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  async card(
    access: AccessContext,
    assetId: string,
    date: string | undefined,
  ): Promise<DeviceCard | null> {
    const settings = await loadLiveSettings(this.db);
    const allAdmin = isAllProjectsAdmin(access);
    const { stale, offline } = freshnessSql(settings);
    // Position keys are dropped from the values, and the position itself is not returned, unless this asset's
    // location may be shown (Q55, Q71 "hide until reviewed", fail closed).
    const shown = locationShownSql(settings, sql.raw('a.source_type_id'));

    const row = await openableAssets(this.db, access)
      .leftJoin('core.asset_type as t', 't.id', 'a.asset_type_id')
      .leftJoin('telemetry.asset_status_current as s', 's.asset_id', 'a.id')
      .leftJoin('telemetry.status_map as m', (j) =>
        j
          .onRef('m.source_system', '=', 'a.source_system')
          .onRef('m.source_value', '=', 's.source_value'),
      )
      .leftJoin('telemetry.latest_packet as lp', 'lp.asset_id', 'a.id')
      .leftJoin('telemetry.asset_location_current as l', 'l.asset_id', 'a.id')
      .where('a.id', '=', assetId)
      .select([
        'a.id',
        'a.project_id',
        'a.source_system',
        'a.external_id',
        'a.name',
        'a.make',
        'a.model',
        'a.serial_no',
        sql<string | null>`a.rated_kva::text`.as('rated_kva'),
        'a.capacity',
        'a.asset_info',
        nameplateMetaSql().as('nameplate_meta'),
        'a.source_type_name',
        'a.source_lifecycle_status',
        'a.source_created_at',
        siteNameSql(access).as('source_site_name'),
        't.code as asset_type',
        't.display_name as asset_type_name',
        't.category',
        's.source_value',
        sql<string>`coalesce(m.display_status, 'unknown')`.as('display_status'),
        's.since',
        's.observed_at as status_observed_at',
        's.details as status_details',
        'lp.ts',
        'lp.received_at',
        // An all-projects admin sees the whole history (docs/08 section 4); everyone else only values read while
        // the asset was in its current project.
        valuesTsSql(!allAdmin).as('values_ts'),
        sql<boolean>`${stale}`.as('is_stale'),
        sql<boolean>`${offline}`.as('is_offline'),
        // Every non-hidden scalar value of the latest packet with the metadata of the asset's own source type
        // (ADR 0011); a key with no dictionary row keeps its raw key and has no name or unit.
        sql<unknown>`(
          SELECT coalesce(jsonb_agg(jsonb_build_object('key', e.key, 'displayName', p.display_name,
                                                       'unit', p.unit, 'category', p.category,
                                                       'dataType', p.data_type,
                                                       'displayFormat', p.display_format, 'value', e.value)
                                    ORDER BY coalesce(p.display_name, e.key), e.key), '[]'::jsonb)
            FROM jsonb_each(lp.values) e
            LEFT JOIN telemetry.parameter p
              ON p.source_system = a.source_system
             AND p.source_type_name IS NOT DISTINCT FROM a.source_type_name
             AND p.key = e.key
           WHERE coalesce(p.is_hidden, false) = false
             AND (${shown} OR (p.id IS NOT NULL AND NOT ${locationKeySql(sql.raw('e.key'))}))
             AND jsonb_typeof(e.value) IN ('number', 'string', 'boolean'))`.as('params'),
        sql<boolean>`${shown}`.as('loc_shown'),
        sql<string | null>`CASE WHEN ${shown} THEN l.latitude::text END`.as('latitude'),
        sql<string | null>`CASE WHEN ${shown} THEN l.longitude::text END`.as('longitude'),
        sql<string | null>`CASE WHEN ${shown} THEN l.altitude_m::text END`.as('altitude_m'),
        sql<string | null>`CASE WHEN ${shown} THEN l.heading_deg::text END`.as('heading_deg'),
        sql<Date | null>`CASE WHEN ${shown} THEN l.observed_at END`.as('location_at'),
      ])
      .executeTakeFirst();
    if (!row) return null;

    const window = await this.dayWindow(date);
    const segments = await this.timeline(access, allAdmin, row.id, row.source_system, window);
    const ts = iso(row.ts);
    // The last real values and their own time (Q93): newer readings with no values moved only `ts`.
    const valuesTs = iso(row.values_ts);

    return {
      id: row.id,
      externalId: row.external_id.slice(0, MAX_TEXT),
      name: row.name.slice(0, MAX_TEXT),
      projectId: row.project_id,
      assetType: clip(row.asset_type),
      assetTypeName: clip(row.asset_type_name),
      category: clip(row.category),
      categoryName: clip(row.source_type_name),
      siteName: clip(row.source_site_name),
      lifecycleStatus: clip(row.source_lifecycle_status),
      createdAt: iso(row.source_created_at),
      nameplate: nameplateOf(row, !row.loc_shown),
      status: {
        sourceValue: clip(row.source_value),
        display: asDisplay(row.display_status),
        since: iso(row.since),
        observedAt: iso(row.status_observed_at),
        ...statusDetails(row.status_details, !row.loc_shown),
      },
      latest: {
        ts,
        receivedAt: iso(row.received_at),
        valuesTs,
        stale: row.is_stale,
        offline: row.is_offline,
        values: valuesTs === null ? [] : cleanValues(row.params, valuesTs),
      },
      location:
        row.latitude === null || row.longitude === null || row.location_at === null
          ? null
          : {
              latitude: Number(row.latitude),
              longitude: Number(row.longitude),
              altitudeM: num(row.altitude_m),
              headingDeg: num(row.heading_deg),
              observedAt: new Date(row.location_at).toISOString(),
            },
      timeline: {
        origin: 'observed',
        timezone: 'Asia/Dubai',
        date: window.day,
        from: window.from.toISOString(),
        to: window.to.toISOString(),
        segments,
      },
      thresholds: thresholdsOf(settings),
    };
  }

  /** The Dubai calendar day (default today, Dubai) as UTC instants. Dubai has no daylight saving. */
  private async dayWindow(date: string | undefined): Promise<DayWindow> {
    const { rows } = await sql<{ day: string; from: Date; to: Date }>`
      SELECT d::text AS day,
             (d::timestamp AT TIME ZONE 'Asia/Dubai') AS "from",
             ((d + 1)::timestamp AT TIME ZONE 'Asia/Dubai') AS "to"
        FROM (SELECT coalesce(${date ?? null}::date, (now() AT TIME ZONE 'Asia/Dubai')::date) AS d) x`.execute(
      this.db,
    );
    return rows[0] as DayWindow;
  }

  /**
   * The status changes Nexus observed that were in force during the day: the segments that started inside it and
   * the one that was already in force at its start. For a caller who is not an all-projects admin each segment is
   * clipped to the periods of `asset_project_period` that belong to a project in the caller's scope (docs/08
   * section 4, ADR 0012): never the current `core.asset.project_id`, so an asset moved from A to B shows A's users
   * only A's part. The project id of a period is never returned.
   */
  private async timeline(
    access: AccessContext,
    allAdmin: boolean,
    assetId: string,
    sourceSystem: string,
    window: DayWindow,
  ): Promise<TimelineSegment[]> {
    const run = async (mode: 'window' | 'carry'): Promise<SegmentRow[]> => {
      let q = this.db
        .selectFrom('telemetry.asset_status_history as h')
        .leftJoin('telemetry.status_map as m', (j) =>
          j.on('m.source_system', '=', sourceSystem).onRef('m.source_value', '=', 'h.source_value'),
        )
        .where('h.asset_id', '=', assetId);
      q =
        mode === 'window'
          ? q.where('h.started_at', '>=', window.from).where('h.started_at', '<', window.to)
          : q
              .where(
                'h.started_at',
                '=',
                sql<Date>`(SELECT max(x.started_at) FROM telemetry.asset_status_history x
                            WHERE x.asset_id = ${assetId} AND x.started_at < ${window.from}::timestamptz)`,
              )
              .where(sql<boolean>`coalesce(h.ended_at, 'infinity') > ${window.from}::timestamptz`);

      if (allAdmin) {
        return q
          .select([
            'h.started_at',
            'h.started_at as row_started',
            'h.ended_at',
            'h.source_value',
            'm.display_status as display_status',
          ])
          .execute() as Promise<SegmentRow[]>;
      }
      const scoped = withProjectScope(
        q.innerJoin('core.asset_project_period as pp', (j) =>
          j.onRef('pp.asset_id', '=', 'h.asset_id'),
        ),
        access,
        'pp.project_id',
      )
        .where(
          sql<boolean>`h.started_at < coalesce(pp.valid_to, 'infinity')
                       AND coalesce(h.ended_at, 'infinity') > pp.valid_from`,
        )
        .where(
          sql<boolean>`greatest(h.started_at, pp.valid_from) < ${window.to}::timestamptz
                       AND least(coalesce(h.ended_at, 'infinity'), coalesce(pp.valid_to, 'infinity')) > ${window.from}::timestamptz`,
        );
      return scoped
        .select([
          sql<Date>`greatest(h.started_at, pp.valid_from)`.as('started_at'),
          sql<Date | null>`nullif(least(coalesce(h.ended_at, 'infinity'), coalesce(pp.valid_to, 'infinity')), 'infinity')`.as(
            'ended_at',
          ),
          'h.started_at as row_started',
          'h.source_value',
          'm.display_status as display_status',
        ])
        .execute() as Promise<SegmentRow[]>;
    };

    const [inWindow, carried] = await Promise.all([run('window'), run('carry')]);
    const sorted = [...carried, ...inWindow].sort(
      (a, b) => a.started_at.getTime() - b.started_at.getTime(),
    );
    // A status that spans two periods the caller may see, one right after the other (an asset that moved between
    // two projects of the caller), is one status: put the pieces of one history row back together.
    const merged: SegmentRow[] = [];
    for (const r of sorted) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        prev.row_started.getTime() === r.row_started.getTime() &&
        prev.ended_at !== null &&
        prev.ended_at.getTime() === r.started_at.getTime()
      ) {
        prev.ended_at = r.ended_at;
      } else {
        merged.push({ ...r });
      }
    }
    return merged.map((r) => ({
      sourceValue: r.source_value.slice(0, MAX_TEXT),
      display: asDisplay(r.display_status),
      startedAt: new Date(r.started_at).toISOString(),
      endedAt: iso(r.ended_at),
    }));
  }
}

function thresholdsOf(s: LiveSettings): { staleAfterSeconds: number; offlineAfterSeconds: number } {
  return { staleAfterSeconds: s.staleAfterSeconds, offlineAfterSeconds: s.offlineAfterSeconds };
}
