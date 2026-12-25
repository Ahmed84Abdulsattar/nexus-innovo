import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  asDisplayFormat,
  asEnergyRole,
  LOCATION_KEY_MAX_CHARS,
  LOCATION_KEY_PREFIXES,
  LOCATION_KEY_SUBSTRINGS,
  LOCATION_KEY_TOKENS,
} from '@nexus/shared';
import type {
  DisplayStatus,
  EnergySummary,
  EnergyValues,
  EquipmentSummary,
  FreshnessCounts,
  LiveValue,
  ProjectAssetItem,
  ProjectAssetsQuery,
  StatusCount,
  TypeSummary,
} from '@nexus/shared';
import { type RawBuilder, sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { escapeLike } from '../projects/projects.repository.js';
import { type LiveSettings, loadLiveSettings } from './live-settings.js';

export const PROJECT_SUMMARY_REPOSITORY = Symbol('PROJECT_SUMMARY_REPOSITORY');

/** Caps of the Box 3 summary; the full list is GET .../energy/assets (paged). */
export const MAX_ENERGY_ASSETS = 200;
export const MAX_SITE_METRICS = 100;

export interface ProjectAssetPageResult {
  items: ProjectAssetItem[];
  /** Id of the last item when another page may follow. The name is looked up in the scoped query. */
  nextId: string | null;
}

export interface EnergyAssetPageResult {
  items: EnergyValues[];
  nextId: string | null;
}

/**
 * Live reads for the project page (S4-03). Every method returns null when the project does not exist,
 * is retired or is out of the caller's scope. Every query goes through withProjectScope. Equipment
 * is `kind = 'physical'`, not retired (ADR 0009); site-level values come from v_site_metric_live.
 */
export interface ProjectSummaryRepository {
  equipmentSummary(access: AccessContext, projectId: string): Promise<EquipmentSummary | null>;
  energySummary(access: AccessContext, projectId: string): Promise<EnergySummary | null>;
  energyAssets(
    access: AccessContext,
    projectId: string,
    limit: number,
    afterId: string | null,
  ): Promise<EnergyAssetPageResult | null>;
  assets(
    access: AccessContext,
    projectId: string,
    filters: Pick<ProjectAssetsQuery, 'type' | 'category' | 'status' | 'q'>,
    limit: number,
    afterId: string | null,
  ): Promise<ProjectAssetPageResult | null>;
}

export const MAX_TEXT = 500;
export const clip = (v: string | null): string | null => (v === null ? null : v.slice(0, MAX_TEXT));
export const iso = (v: Date | string | null): string | null =>
  v === null ? null : new Date(v).toISOString();
const DISPLAY: readonly string[] = ['running', 'idle', 'maintenance', 'off', 'unknown'];
export const asDisplay = (v: string | null): DisplayStatus =>
  v !== null && DISPLAY.includes(v) ? (v as DisplayStatus) : 'unknown';

/**
 * The time of the latest VALUES, `latest_packet.values_ts` (Q93, migration 0019): the newest reading that had values.
 * `ts` stays the newest reading of any kind ("last seen"). The live poll writes `values_ts` with every reading that has
 * values; a row written without it (a seed or test fixture) holds the values of the reading at `ts`, as before Q93, so
 * that time is used. No values = null. `lp` = latest_packet.
 *
 * History stays with its project (docs/08 section 4, Q93 security review M1): the last real values may have been read
 * before the asset moved to its current project, and after the move only empty readings may follow. With
 * `currentPeriod`, the time is kept only when the asset has an open `core.asset_project_period` and the values were
 * read since that period started, or that period is the asset's first (no closed period: no other project ever owned
 * a reading of it, and the first project also owns what the asset reported before it was assigned). Otherwise it is
 * null, and the caller returns no values (and no values time) while `ts` (last seen) is still returned. Every
 * project-scoped read uses it; only an all-projects admin on the device card, who may see the whole history (docs/08
 * section 4), reads without it. A caller must return no values when this is null.
 */
export function valuesTsSql(currentPeriod: boolean) {
  const raw = sql<Date | null>`coalesce(lp.values_ts, CASE WHEN lp.values <> '{}'::jsonb THEN lp.ts END)`;
  if (!currentPeriod) return raw;
  return sql<Date | null>`CASE WHEN EXISTS (
      SELECT 1 FROM core.asset_project_period cur
       WHERE cur.asset_id = lp.asset_id AND cur.valid_to IS NULL
         AND ${openPeriodOwnsSql('cur', raw)})
    THEN ${raw} END`;
}

/**
 * Whether the asset's OPEN period `period` (an alias of `core.asset_project_period`; the caller has checked that its
 * `valid_to` is null) owns a reading of the time `at`: the reading is from the period's start on, or the period is the
 * asset's first (no closed period), which also owns what the asset reported before it was assigned. The ONE place of
 * that rule: the screens (`valuesTsSql`) and the data issue reports (`reportableAsset`, Q143), so that a value a screen
 * shows can be reported with its own time.
 */
export function openPeriodOwnsSql(period: string, at: RawBuilder<unknown>) {
  const p = (column: string) => sql.ref(`${period}.${column}`);
  return sql<boolean>`(${at} >= ${p('valid_from')}
    OR NOT EXISTS (SELECT 1 FROM core.asset_project_period old
                    WHERE old.asset_id = ${p('asset_id')} AND old.valid_to IS NOT NULL))`;
}

/**
 * Whether the period `pp` (an alias of `core.asset_project_period`) may see the NAME of a parameter the asset reports
 * (Q70, docs/08 section 4): the asset reported it at some time from the period's start to its end. `ap` is the
 * `telemetry.asset_parameter` row and `p` its `telemetry.parameter` row. The ONE place of that rule: the parameter list
 * and the parameter check of a data issue report.
 *   - A closed period: not empty, first seen before its end, last seen from its start on. When neither of the two
 *     sightings lies inside it (first seen before it, last seen after it), they prove nothing about the time between,
 *     so the history must: a rollup with the key whose whole bucket lies inside the period. Without one the name is
 *     hidden; that includes every key that is never a number, because rollups hold numbers only. The Dubai days of the
 *     period are read from `rollup_1d` (built from the hours, so it has the same keys) and the hours of `rollup_1h`
 *     only near its two ends, where no whole day lies inside it or the day may not be combined yet: a name that was
 *     not reported needs every row, and the hours of 90 days took a second.
 *   - The open period: last seen since its start, or the asset's first period (`openPeriodOwnsSql`). `last_seen_at` is
 *     refreshed only daily, so right after a move the latest values decide: a key in them, read since the start, counts.
 */
export function parameterInPeriodSql() {
  // Two index ranges, not one with OR: as a filter it would run after the costly test of `stats`.
  const hourly = (nearAnEnd: RawBuilder<unknown>) => sql`EXISTS (SELECT 1 FROM telemetry.rollup_1h h
                    WHERE h.asset_id = ap.asset_id AND h.bucket >= pp.valid_from
                      AND h.bucket <= pp.valid_to - interval '1 hour' AND ${nearAnEnd} AND h.stats ? p.key)`;
  return sql<boolean>`(CASE WHEN pp.valid_to IS NOT NULL
    THEN pp.valid_to > pp.valid_from AND ap.first_seen_at < pp.valid_to AND ap.last_seen_at >= pp.valid_from
      AND (ap.first_seen_at >= pp.valid_from OR ap.last_seen_at < pp.valid_to
        OR EXISTS (SELECT 1 FROM telemetry.rollup_1d d
                    WHERE d.asset_id = ap.asset_id AND d.bucket >= pp.valid_from
                      AND d.bucket <= pp.valid_to - interval '1 day' AND d.stats ? p.key)
        OR ${hourly(sql`h.bucket < pp.valid_from + interval '1 day'`)}
        OR ${hourly(sql`h.bucket >= pp.valid_to - interval '2 days'`)})
    ELSE ${openPeriodOwnsSql('pp', sql`ap.last_seen_at`)}
      OR EXISTS (SELECT 1 FROM telemetry.latest_packet lp
                  WHERE lp.asset_id = ap.asset_id AND coalesce(lp.values_ts, lp.ts) >= pp.valid_from
                    AND lp.values ? p.key) END)`;
}

/** Raw SQL fragments of the ADR 0013 freshness labels. `lp` = latest_packet, `t` = asset_type. */
export function freshnessSql(s: LiveSettings) {
  const secs = (n: number) => sql`${n}::double precision`;
  const stale = sql<boolean>`(lp.ts IS NOT NULL AND lp.ts < now() - make_interval(secs => greatest(${secs(s.staleAfterSeconds)}, 2 * coalesce(t.poll_interval_seconds, ${secs(s.pollIntervalSeconds)}))))`;
  // Offline implies stale (ADR 0013 rule 3), also when a type's poll floor exceeds the offline limit.
  const offline = sql<boolean>`(${stale} AND lp.ts < now() - make_interval(secs => ${secs(s.offlineAfterSeconds)}))`;
  return { stale, offline };
}

/**
 * Whether the asset's position may be shown: the SQL copy of `isLocationShown` (@nexus/shared; Q55, Q71 "hide until
 * reviewed"). True only when both settings are readable, the asset's DATOMS category id is known, it is in
 * `privacy.location_reviewed_category_ids` and it is not in `privacy.location_withheld_category_ids` (exact,
 * case-sensitive match). An unreadable setting gives a constant false, so position keys are dropped.
 * `apps/api/test/location-rule-db.test.ts` runs one truth table through this and the TypeScript rule.
 */
export function locationShownSql(s: LiveSettings, typeId: RawBuilder<unknown>) {
  const withheld = s.withheldCategoryIds;
  const reviewed = s.reviewedCategoryIds;
  if (withheld === null || reviewed === null) return sql<boolean>`false`;
  return sql<boolean>`coalesce(${typeId} IS NOT NULL
    AND ${typeId} = ANY(${reviewed}::text[])
    AND NOT (${typeId} = ANY(${withheld}::text[])), false)`;
}

/** Any character outside ASCII (a PostgreSQL text value never holds U+0000). Bound as a parameter. */
const NON_ASCII_SQL_PATTERN = '[^\\x01-\\x7F]';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
/** `regexp_replace` replacements: `\1_` and `\1_\2` (back-references), bound as parameters (final review Low-2). */
const REPLACE_FIRST_THEN_UNDERSCORE = '\\1_';
const REPLACE_BOTH_WITH_UNDERSCORE = '\\1_\\2';

/**
 * The SQL copy of `isLocationKey` (@nexus/shared; Q71 security review M1, L1, L2): true when the jsonb key `key`
 * carries a position.
 *   - A key longer than LOCATION_KEY_MAX_CHARS (256) is a position key, unchecked (fail closed, final review Low-1).
 *   - Any non-ASCII character makes it a position key (fail closed; no dependency on the Unicode tables of the
 *     server or its encoding).
 *   - Otherwise only `[A-Za-z0-9_]` is kept and A-Z become a-z with `translate` (never `lower`, whose result depends
 *     on the collation, for example a Turkish one), the key is split on `_` and digits
 *     (`regexp_split_to_array(norm, '[_0-9]+')`), and it matches when a token or the whole key without `_` is one of
 *     LOCATION_KEY_TOKENS, or the `_`-less key starts with `gps` or `gnss` (`starts_with`), or the `_`-less key
 *     contains one of LOCATION_KEY_SUBSTRINGS (`strpos`; Q75);
 *   - and, like `locationKeyWords`, the raw key is split into words before anything is stripped or lower-cased
 *     (`regexp_replace` for the camelCase boundaries, `translate` for A-Z, then `regexp_split_to_array(.., '[^a-z]+')`),
 *     so `vehicleLat`, `lat-deg` and `geo.lat` match (second review round, M-1).
 * `location-rule-db.test.ts` compares the two on the same keys.
 *
 * Cost: it runs once per key of every hidden asset's values (15,000 keys for 500 DG sets), so the usual key, already
 * lower-case `[a-z0-9_]`, takes a fast branch that skips the normalisation (one anchored regex, one split, one
 * replace); for such a key the word split equals the split on `_` and digits, so the fast branch needs no extra
 * step. Only the rare key with other characters pays for `regexp_replace` and `translate`. The callers test whether
 * the location is shown first, so a shown asset never evaluates this.
 */
export function locationKeySql(key: RawBuilder<unknown>) {
  const tokens = [...LOCATION_KEY_TOKENS];
  // COLLATE "C" as well as `translate` (L1): neither the regex classes nor the case mapping depend on the database
  // collation (a Turkish one maps I and i differently).
  const raw = sql`((${key})::text COLLATE "C")`;
  const startsWithPrefix = (n: RawBuilder<unknown>) =>
    sql.join(
      LOCATION_KEY_PREFIXES.map((p) => sql`starts_with(${n}, ${p}::text)`),
      sql` OR `,
    );
  const containsWord = (n: RawBuilder<unknown>) =>
    sql.join(
      LOCATION_KEY_SUBSTRINGS.map((w) => sql`strpos(${n}, ${w}::text) > 0`),
      sql` OR `,
    );
  const test = (n: RawBuilder<unknown>) =>
    sql`(regexp_split_to_array(${n}, '[_0-9]+') && ${tokens}::text[]
      OR replace(${n}, '_', '') = ANY(${tokens}::text[])
      OR ${startsWithPrefix(sql`replace(${n}, '_', '')`)}
      OR ${containsWord(sql`replace(${n}, '_', '')`)})`;
  const norm = sql`translate(regexp_replace(${raw}, '[^A-Za-z0-9_]', '', 'g'), ${UPPER}, ${LOWER})`;
  // The camelCase split, linear like `locationKeyWords` (a single capital with a lookahead, final review Low-1). The
  // replacement strings are bound parameters, so `standard_conforming_strings` cannot change their backslashes (Low-2).
  const words = sql`regexp_split_to_array(translate(
      regexp_replace(regexp_replace(${raw}, '([A-Z])(?=[A-Z][a-z])', ${REPLACE_FIRST_THEN_UNDERSCORE}::text, 'g'),
                     '([a-z0-9])([A-Z])', ${REPLACE_BOTH_WITH_UNDERSCORE}::text, 'g'),
      ${UPPER}, ${LOWER}), '[^a-z]+')`;
  return sql<boolean>`(CASE
    WHEN char_length(${raw}) > ${LOCATION_KEY_MAX_CHARS}::int THEN true
    WHEN ${raw} ~ '^[a-z0-9_]*$' THEN ${test(raw)}
    WHEN ${raw} ~ ${NON_ASCII_SQL_PATTERN} THEN true
    ELSE (${test(norm)} OR ${words} && ${tokens}::text[]) END)`;
}

export function cleanValues(v: unknown): LiveValue[] {
  return (Array.isArray(v) ? (v as LiveValue[]) : []).map((x) => ({
    key: x.key.slice(0, 200),
    displayName: clip(x.displayName),
    unit: clip(x.unit),
    displayFormat: asDisplayFormat(x.displayFormat),
    energyRole: asEnergyRole(x.energyRole),
    value: typeof x.value === 'string' ? x.value.slice(0, MAX_TEXT) : x.value,
  }));
}

interface GroupRow {
  asset_type: string | null;
  display_name: string | null;
  category: string | null;
  source_value: string | null;
  display_status: string;
  n: number;
  no_data: number;
  stale: number;
  offline: number;
  newest: Date | null;
}

function foldStatuses(rows: GroupRow[]): StatusCount[] {
  const map = new Map<string, StatusCount>();
  for (const r of rows) {
    const key = `${r.source_value ?? '\u0000'}\u0001${r.display_status}`;
    const e = map.get(key);
    if (e) e.count += r.n;
    else
      map.set(key, {
        sourceValue: clip(r.source_value),
        display: asDisplay(r.display_status),
        count: r.n,
      });
  }
  return [...map.values()].sort(
    (a, b) =>
      (a.sourceValue ?? '\uFFFF').localeCompare(b.sourceValue ?? '\uFFFF') ||
      a.display.localeCompare(b.display),
  );
}

function foldFreshness(rows: GroupRow[]): FreshnessCounts {
  let newest: Date | null = null;
  for (const r of rows) if (r.newest && (!newest || r.newest > newest)) newest = r.newest;
  return {
    newestPacketAt: iso(newest),
    noData: rows.reduce((t, r) => t + r.no_data, 0),
    stale: rows.reduce((t, r) => t + r.stale, 0),
    offline: rows.reduce((t, r) => t + r.offline, 0),
  };
}

function foldGroups(rows: GroupRow[]): {
  total: number;
  byType: TypeSummary[];
  byStatus: StatusCount[];
  freshness: FreshnessCounts;
} {
  const types = new Map<string, GroupRow[]>();
  for (const r of rows) {
    const key = r.asset_type ?? '\u0000';
    types.set(key, [...(types.get(key) ?? []), r]);
  }
  const byType = [...types.values()]
    .map((group): TypeSummary => {
      const first = group[0] as GroupRow;
      return {
        assetType: clip(first.asset_type),
        displayName: clip(first.display_name),
        category: clip(first.category),
        count: group.reduce((t, r) => t + r.n, 0),
        byStatus: foldStatuses(group),
        freshness: foldFreshness(group),
      };
    })
    .sort((a, b) => (a.assetType ?? '\uFFFF').localeCompare(b.assetType ?? '\uFFFF'));
  return {
    total: rows.reduce((t, r) => t + r.n, 0),
    byType,
    byStatus: foldStatuses(rows),
    freshness: foldFreshness(rows),
  };
}

/** The project's physical, non-retired assets with type, status, status map and latest packet (ADR 0009). */
export function projectLiveAssets(db: Database, access: AccessContext, projectId: string) {
  return withProjectScope(
    db
      .selectFrom('core.asset as a')
      .leftJoin('core.asset_type as t', 't.id', 'a.asset_type_id')
      .leftJoin('telemetry.asset_status_current as s', 's.asset_id', 'a.id')
      .leftJoin('telemetry.status_map as m', (j) =>
        j
          .onRef('m.source_system', '=', 'a.source_system')
          .onRef('m.source_value', '=', 's.source_value'),
      )
      .leftJoin('telemetry.latest_packet as lp', 'lp.asset_id', 'a.id')
      .where('a.kind', '=', 'physical')
      .where('a.retired_at', 'is', null)
      .where('a.project_id', '=', projectId),
    access,
    'a.project_id',
  );
}

/** Whether the project exists, is not retired and is in the caller's scope. */
export async function projectInScope(
  db: Database,
  access: AccessContext,
  projectId: string,
): Promise<boolean> {
  const row = await withProjectScope(
    db
      .selectFrom('core.project as p')
      .select('p.id')
      .where('p.id', '=', projectId)
      .where('p.retired_at', 'is', null),
    access,
    'p.id',
  ).executeTakeFirst();
  return row !== undefined;
}

@Injectable()
export class PostgresProjectSummaryRepository implements ProjectSummaryRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  private projectInScope(access: AccessContext, projectId: string): Promise<boolean> {
    return projectInScope(this.db, access, projectId);
  }

  private liveAssets(access: AccessContext, projectId: string) {
    return projectLiveAssets(this.db, access, projectId);
  }

  private async groups(
    access: AccessContext,
    projectId: string,
    settings: LiveSettings,
    energy: boolean,
  ): Promise<GroupRow[]> {
    const { stale, offline } = freshnessSql(settings);
    const rows = await this.liveAssets(access, projectId)
      .where(
        energy
          ? sql<boolean>`t.category = 'energy'`
          : sql<boolean>`t.category IS DISTINCT FROM 'energy'`,
      )
      .select([
        't.code as asset_type',
        't.display_name',
        't.category',
        's.source_value',
        sql<string>`coalesce(m.display_status, 'unknown')`.as('display_status'),
        sql<number>`count(*)::int`.as('n'),
        sql<number>`(count(*) - count(lp.ts))::int`.as('no_data'),
        sql<number>`(count(*) FILTER (WHERE ${stale}))::int`.as('stale'),
        sql<number>`(count(*) FILTER (WHERE ${offline}))::int`.as('offline'),
        sql<Date | null>`max(lp.ts)`.as('newest'),
      ])
      .groupBy(['t.code', 't.display_name', 't.category', 's.source_value', 'm.display_status'])
      .execute();
    return rows;
  }

  async equipmentSummary(
    access: AccessContext,
    projectId: string,
  ): Promise<EquipmentSummary | null> {
    if (!(await this.projectInScope(access, projectId))) return null;
    const settings = await loadLiveSettings(this.db);
    const folded = foldGroups(await this.groups(access, projectId, settings, false));
    return {
      projectId,
      ...folded,
      thresholds: {
        staleAfterSeconds: settings.staleAfterSeconds,
        offlineAfterSeconds: settings.offlineAfterSeconds,
      },
    };
  }

  /** Energy assets of the project with the energy-category values, one extra row tells "truncated". */
  private async energyAssetRows(
    access: AccessContext,
    projectId: string,
    settings: LiveSettings,
    limit: number,
    afterId: string | null,
  ): Promise<EnergyValues[]> {
    const { stale, offline } = freshnessSql(settings);
    const cats = settings.energyParameterCategories;
    const shown = locationShownSql(settings, sql.raw('a.source_type_id'));

    let query = this.liveAssets(access, projectId).where(sql<boolean>`t.category = 'energy'`);
    if (afterId !== null) {
      query = query.where(
        sql<boolean>`(a.name, a.id) > (SELECT x.name, x.id FROM core.asset x WHERE x.id = ${afterId}::uuid AND x.project_id = ${projectId}::uuid)`,
      );
    }
    // Per energy asset: the values of the parameters an admin categorised as energy, with metadata
    // for the asset's own source type (ADR 0011). Filtered inside the database: only those keys leave.
    // Position keys are dropped unless this asset's location may be shown (Q55), even when an admin
    // put them in an energy category.
    const rows = await query
      .select([
        'a.id',
        'a.external_id',
        'a.name',
        't.code as asset_type',
        's.source_value',
        sql<string>`coalesce(m.display_status, 'unknown')`.as('display_status'),
        'lp.ts',
        'lp.received_at',
        valuesTsSql(true).as('values_ts'),
        sql<boolean>`${stale}`.as('is_stale'),
        sql<boolean>`${offline}`.as('is_offline'),
        cats.length === 0
          ? sql<LiveValue[]>`'[]'::jsonb`.as('params')
          : sql<LiveValue[]>`(
              SELECT coalesce(jsonb_agg(jsonb_build_object('key', p.key, 'displayName', p.display_name,
                                                           'unit', p.unit, 'displayFormat', p.display_format,
                                                           'energyRole', p.energy_role, 'value', e.value)
                                        ORDER BY coalesce(p.display_name, p.key), p.key), '[]'::jsonb)
                FROM jsonb_each(lp.values) e
                JOIN telemetry.parameter p
                  ON p.source_system = a.source_system
                 AND p.source_type_name IS NOT DISTINCT FROM a.source_type_name
                 AND p.key = e.key
               WHERE p.category = ANY(${cats}::text[])
                 AND NOT p.is_hidden
                 -- p.key equals e.key (inner join). Testing p.key lets PostgreSQL check each dictionary row once
                 -- instead of every key of every re-read jsonb_each (2,000 checks, not 60,000, per 200 assets).
                 AND (${shown} OR NOT ${locationKeySql(sql.raw('p.key'))})
                 AND jsonb_typeof(e.value) IN ('number', 'string', 'boolean'))`.as('params'),
      ])
      .orderBy('a.name')
      .orderBy('a.id')
      .limit(limit + 1)
      .execute();

    return rows.map((r) => ({
      assetId: r.id,
      externalId: r.external_id.slice(0, MAX_TEXT),
      name: r.name.slice(0, MAX_TEXT),
      assetType: clip(r.asset_type),
      statusSourceValue: clip(r.source_value),
      statusDisplay: asDisplay(r.display_status),
      ts: iso(r.ts),
      receivedAt: iso(r.received_at),
      valuesTs: iso(r.values_ts),
      stale: r.is_stale,
      offline: r.is_offline,
      // No values from before the asset joined this project (docs/08 section 4; valuesTsSql).
      values: r.values_ts === null ? [] : cleanValues(r.params),
    }));
  }

  async energySummary(access: AccessContext, projectId: string): Promise<EnergySummary | null> {
    if (!(await this.projectInScope(access, projectId))) return null;
    const settings = await loadLiveSettings(this.db);
    const folded = foldGroups(await this.groups(access, projectId, settings, true));
    const staleSecs = settings.staleAfterSeconds;
    const shown = locationShownSql(
      settings,
      sql.raw('(SELECT source_type_id FROM core.asset WHERE id = v.asset_id)'),
    );

    const assetRows = await this.energyAssetRows(
      access,
      projectId,
      settings,
      MAX_ENERGY_ASSETS,
      null,
    );

    const siteRows = await withProjectScope(
      this.db
        .selectFrom('core.v_site_metric_live as v')
        .select([
          'v.asset_id',
          'v.external_id',
          'v.name',
          'v.last_packet_at',
          sql<LiveValue[]>`(
            SELECT coalesce(jsonb_agg(jsonb_build_object('key', e.key, 'displayName', p.display_name,
                                                         'unit', p.unit, 'displayFormat', p.display_format,
                                                         'energyRole', p.energy_role, 'value', e.value)
                                      ORDER BY coalesce(p.display_name, e.key), e.key), '[]'::jsonb)
              FROM jsonb_each(v.latest_values) e
              LEFT JOIN telemetry.parameter p
                ON p.source_system = v.source_system
               AND p.source_type_name IS NOT DISTINCT FROM v.source_type_name
               AND p.key = e.key
             WHERE coalesce(p.is_hidden, false) = false
               AND (${shown} OR NOT ${locationKeySql(sql.raw('e.key'))})
               AND jsonb_typeof(e.value) IN ('number', 'string', 'boolean'))`.as('params'),
          sql<Date | null>`(SELECT received_at FROM telemetry.latest_packet WHERE asset_id = v.asset_id)`.as(
            'received_at',
          ),
          // The time of `latest_values` (Q93); the view's `last_packet_at` is the newest reading of any kind.
          sql<Date | null>`(SELECT ${valuesTsSql(true)} FROM telemetry.latest_packet lp WHERE lp.asset_id = v.asset_id)`.as(
            'values_ts',
          ),
          sql<boolean>`(v.last_packet_at IS NOT NULL AND v.last_packet_at < now() - make_interval(secs => greatest(${staleSecs}::double precision, 2 * ${settings.pollIntervalSeconds}::double precision)))`.as(
            'is_stale',
          ),
          sql<boolean>`(v.last_packet_at IS NOT NULL
            AND v.last_packet_at < now() - make_interval(secs => greatest(${staleSecs}::double precision, 2 * ${settings.pollIntervalSeconds}::double precision))
            AND v.last_packet_at < now() - make_interval(secs => ${settings.offlineAfterSeconds}::double precision))`.as(
            'is_offline',
          ),
        ])
        .where('v.project_id', '=', projectId),
      access,
      'v.project_id',
    )
      .orderBy('v.name')
      .orderBy('v.asset_id')
      .limit(MAX_SITE_METRICS + 1)
      .execute();

    const siteMetrics: EnergyValues[] = siteRows.slice(0, MAX_SITE_METRICS).map((r) => ({
      assetId: r.asset_id as string,
      externalId: (r.external_id as string).slice(0, MAX_TEXT),
      name: (r.name as string).slice(0, MAX_TEXT),
      assetType: null,
      statusSourceValue: null,
      statusDisplay: 'unknown',
      ts: iso(r.last_packet_at),
      receivedAt: iso(r.received_at),
      valuesTs: iso(r.values_ts),
      stale: r.is_stale,
      offline: r.is_offline,
      values: r.values_ts === null ? [] : cleanValues(r.params),
    }));

    return {
      projectId,
      equipment: {
        total: folded.total,
        byType: folded.byType,
        byStatus: folded.byStatus,
        freshness: folded.freshness,
      },
      parameterCategories: settings.energyParameterCategories,
      assets: assetRows.slice(0, MAX_ENERGY_ASSETS),
      assetsTruncated: assetRows.length > MAX_ENERGY_ASSETS,
      siteMetrics,
      siteMetricsTruncated: siteRows.length > MAX_SITE_METRICS,
      thresholds: {
        staleAfterSeconds: settings.staleAfterSeconds,
        offlineAfterSeconds: settings.offlineAfterSeconds,
      },
    };
  }

  async energyAssets(
    access: AccessContext,
    projectId: string,
    limit: number,
    afterId: string | null,
  ): Promise<EnergyAssetPageResult | null> {
    if (!(await this.projectInScope(access, projectId))) return null;
    const settings = await loadLiveSettings(this.db);
    const rows = await this.energyAssetRows(access, projectId, settings, limit, afterId);
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return { items, nextId: rows.length > limit && last ? last.assetId : null };
  }

  async assets(
    access: AccessContext,
    projectId: string,
    filters: Pick<ProjectAssetsQuery, 'type' | 'category' | 'status' | 'q'>,
    limit: number,
    afterId: string | null,
  ): Promise<ProjectAssetPageResult | null> {
    if (!(await this.projectInScope(access, projectId))) return null;
    const settings = await loadLiveSettings(this.db);
    const { stale, offline } = freshnessSql(settings);
    // Positions of withheld categories are never returned, even if stored earlier (Q55). Fail closed.
    const locationShown = locationShownSql(settings, sql.raw('a.source_type_id'));

    let query = this.liveAssets(access, projectId).leftJoin(
      'telemetry.asset_location_current as l',
      'l.asset_id',
      'a.id',
    );
    if (filters.type) query = query.where('t.code', '=', filters.type);
    if (filters.category) query = query.where('t.category', '=', filters.category);
    if (filters.status) query = query.where('s.source_value', '=', filters.status);
    if (filters.q) {
      query = query.where(sql<boolean>`a.name ILIKE ${`%${escapeLike(filters.q)}%`} ESCAPE '\\'`);
    }
    if (afterId !== null) {
      query = query.where(
        sql<boolean>`(a.name, a.id) > (SELECT x.name, x.id FROM core.asset x WHERE x.id = ${afterId}::uuid AND x.project_id = ${projectId}::uuid)`,
      );
    }
    const rows = await query
      .select([
        'a.id',
        'a.external_id',
        'a.name',
        'a.make',
        'a.model',
        't.code as asset_type',
        't.display_name as asset_type_name',
        't.icon',
        't.category',
        's.source_value',
        sql<string>`coalesce(m.display_status, 'unknown')`.as('display_status'),
        's.since',
        'lp.ts',
        sql<boolean>`${stale}`.as('is_stale'),
        sql<boolean>`${offline}`.as('is_offline'),
        sql<string | null>`CASE WHEN ${locationShown} THEN l.latitude::text END`.as('latitude'),
        sql<string | null>`CASE WHEN ${locationShown} THEN l.longitude::text END`.as('longitude'),
        sql<Date | null>`CASE WHEN ${locationShown} THEN l.observed_at END`.as('location_at'),
      ])
      .orderBy('a.name')
      .orderBy('a.id')
      .limit(limit + 1)
      .execute();

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const num = (v: string | null): number | null => (v === null ? null : Number(v));
    return {
      items: page.map((r) => ({
        id: r.id,
        externalId: r.external_id.slice(0, MAX_TEXT),
        name: r.name.slice(0, MAX_TEXT),
        assetType: clip(r.asset_type),
        assetTypeName: clip(r.asset_type_name),
        icon: clip(r.icon),
        category: clip(r.category),
        make: clip(r.make),
        model: clip(r.model),
        statusSourceValue: clip(r.source_value),
        statusDisplay: asDisplay(r.display_status),
        statusSince: iso(r.since),
        lastPacketAt: iso(r.ts),
        stale: r.is_stale,
        offline: r.is_offline,
        latitude: num(r.latitude),
        longitude: num(r.longitude),
        locationAt: iso(r.location_at),
      })),
      nextId: rows.length > limit && last ? last.id : null,
    };
  }
}
