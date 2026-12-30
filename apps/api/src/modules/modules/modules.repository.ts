import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { MODULE_FEATURE_FLAGS } from '@nexus/shared';
import { sql, type RawBuilder } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { CURRENT_VERSION_DELIVERIES, CURRENT_VERSION_STATUS } from '../bim/current-version.js';
import { loadLiveSettings } from '../project-summary/live-settings.js';
import { parseFeeds, type ModuleFeed } from './freshness.js';

export const MODULES_REPOSITORY = Symbol('MODULES_REPOSITORY');

/**
 * The rows of `core.project_module` of one project as one JSON value, for a select list: `projectId` is the outer
 * query's project id column (for example `sql.ref('p.id')`). The outer query is the one that goes through
 * `withProjectScope`; this subquery reads only the rows of that one project, by the table's primary key, so the
 * project list never scans telemetry (the worker's freshness step stores the times).
 *
 * Retired rows are left out. `a` is the age of the data by the database's clock; `freshness.ts` decides stale and
 * live from it. Read back with `parseFeeds`.
 */
export function moduleFeedsJson(projectId: RawBuilder<unknown>, liveOnly: boolean) {
  return sql<unknown>`(
    SELECT coalesce(jsonb_agg(jsonb_build_object(
             'k', m.module_key, 'c', m.source_system, 'n', sys.name, 'f', m.feed_kind,
             'p', m.poll_interval_seconds,
             't', to_char(m.last_data_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'a', extract(epoch FROM (now() - m.last_data_at))::double precision)
           ORDER BY m.module_key, sys.name, m.source_system), '[]'::jsonb)
      FROM core.project_module m
      JOIN core.source_system sys ON sys.code = m.source_system
     WHERE m.project_id = ${projectId} AND m.retired_at IS NULL
       ${liveOnly ? sql`AND m.feed_kind = 'live'` : sql``})`;
}

/** What decides which feeds count, read once per request (a few rows; no cache, so a flag change applies at once). */
export interface ModuleRules {
  /** `core.feature_flag` of the module flags. A flag with no row is not in the map (off). */
  flags: ReadonlyMap<string, boolean>;
  /** `display.stale_after_seconds`, with the fallback of `loadLiveSettings` (ADR 0013). */
  staleAfterSeconds: number;
}

const FLAG_KEYS = [
  ...new Set(
    Object.values(MODULE_FEATURE_FLAGS).filter((f): f is NonNullable<typeof f> => f !== null),
  ),
];

/** Settings and flags, not project data, so no `withProjectScope`. */
export async function loadModuleRules(db: Database): Promise<ModuleRules> {
  const [flagRows, settings] = await Promise.all([
    db
      .selectFrom('core.feature_flag')
      .select(['key', 'enabled'])
      .where('key', 'in', FLAG_KEYS)
      .execute(),
    loadLiveSettings(db),
  ]);
  return {
    flags: new Map(flagRows.map((r) => [r.key, r.enabled])),
    staleAfterSeconds: settings.staleAfterSeconds,
  };
}

/** One status label as the source reported it, with the number of assets that carry it now. */
export interface StatusLine {
  label: string;
  count: number;
}

export interface AssetCounts {
  total: number;
  /** Assets by stored status label. An asset with no stored status is in `total` only: it has no label. */
  byStatus: StatusLine[];
}

/** The two asset counts of the overview, from one statement. */
export interface ProjectAssetCounts {
  /** Every physical asset that is not retired (ADR 0009): the `equipment` module. Energy assets are in it too. */
  equipment: AssetCounts;
  /** Those whose asset type has category `energy`: the `energy` module. */
  energy: AssetCounts;
}

/**
 * What the site layout box counts (P2-INTEG-A, Q710): the rows the site layout routes list for the project now,
 * each by the same rule as its route, so a box and its tab never disagree.
 */
export interface SiteLayoutCounts {
  /** Live models with a current version: the items of `GET …/models`. */
  models: number;
  /** Live buildings: the items of `GET …/buildings`. */
  buildings: number;
  /** Live levels of live buildings: the levels of `GET …/buildings`. */
  levels: number;
  /** Live zones with no level, or on a live level of a live building: the items of `GET …/zones` (Q538). */
  zones: number;
}

/** The project fields of the overview header, as stored (the service clips the text). */
export interface OverviewHeaderRow {
  id: string;
  name: string;
  code: string | null;
  state: string;
  /** `core.project.project_type` as stored. */
  type: string | null;
  districtId: string | null;
  district: string | null;
  emirate: string | null;
  clientName: string | null;
  consultantName: string | null;
  managerName: string | null;
  latitude: number | null;
  longitude: number | null;
  equipmentCount: number;
}

export interface OverviewRead {
  header: OverviewHeaderRow;
  /** The project's module rows that are not retired. */
  feeds: ModuleFeed[];
}

/**
 * Reads of `core.project_module` and of the small figures of the overview. The API only reads this table (ADR 0026:
 * the worker writes it). Every query goes through `withProjectScope` (CLAUDE.md rule 6).
 */
export interface ModulesRepository {
  rules(): Promise<ModuleRules>;
  /** The project's module rows that are not retired; null when the project does not exist, is retired or is out of scope. */
  feeds(access: AccessContext, projectId: string): Promise<ModuleFeed[] | null>;
  /**
   * The header of the overview and the project's module rows in ONE statement: only what the header shows (no
   * source sites, no boundary), so the overview does not pay for the project detail. Null as `feeds`.
   */
  overview(access: AccessContext, projectId: string): Promise<OverviewRead | null>;
  /**
   * The project's physical assets that are not retired (ADR 0009), counted by stored status label, in ONE
   * statement for both modules: all of them (`equipment`) and those whose type has category `energy` (`energy`).
   * These are the two definitions of the worker's freshness step (docs/06 section 3 item 20), so a module and its
   * figure are about the same assets.
   */
  assetCounts(access: AccessContext, projectId: string): Promise<ProjectAssetCounts>;
  /**
   * The counts of the site layout box, in ONE statement (Q710). All zero when the project is out of the caller's
   * scope: the overview has already answered 404 for such a project, and this is the second line.
   */
  siteLayoutCounts(access: AccessContext, projectId: string): Promise<SiteLayoutCounts>;
}

const num = (value: string | null): number | null => (value === null ? null : Number(value));

@Injectable()
export class PostgresModulesRepository implements ModulesRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  rules(): Promise<ModuleRules> {
    return loadModuleRules(this.db);
  }

  async feeds(access: AccessContext, projectId: string): Promise<ModuleFeed[] | null> {
    const row = await withProjectScope(
      this.db
        .selectFrom('core.project as p')
        .where('p.id', '=', projectId)
        .where('p.retired_at', 'is', null),
      access,
      'p.id',
    )
      .select(moduleFeedsJson(sql.ref('p.id'), false).as('feeds'))
      .executeTakeFirst();
    return row ? parseFeeds(row.feeds) : null;
  }

  async overview(access: AccessContext, projectId: string): Promise<OverviewRead | null> {
    const r = await withProjectScope(
      this.db
        .selectFrom('core.project as p')
        .leftJoin('core.district as d', 'd.id', 'p.district_id')
        .where('p.id', '=', projectId)
        .where('p.retired_at', 'is', null),
      access,
      'p.id',
    )
      .select([
        'p.id',
        'p.name',
        'p.code',
        'p.state',
        'p.project_type',
        'p.district_id',
        'd.name as district_name',
        'd.emirate',
        'p.client_name',
        'p.consultant_name',
        'p.manager_name',
        'p.latitude',
        'p.longitude',
        // The same count as the project list and detail (`projects.repository.ts`): physical, not retired (ADR 0009).
        sql<number>`(
          SELECT count(*)::int FROM core.asset a
           WHERE a.project_id = p.id AND a.kind = 'physical' AND a.retired_at IS NULL)`.as(
          'equipment_count',
        ),
        moduleFeedsJson(sql.ref('p.id'), false).as('feeds'),
      ])
      .executeTakeFirst();
    if (!r) return null;
    return {
      header: {
        id: r.id,
        name: r.name,
        code: r.code,
        state: r.state,
        type: r.project_type,
        districtId: r.district_id,
        district: r.district_name,
        emirate: r.emirate,
        clientName: r.client_name,
        consultantName: r.consultant_name,
        managerName: r.manager_name,
        latitude: num(r.latitude),
        longitude: num(r.longitude),
        equipmentCount: r.equipment_count,
      },
      feeds: parseFeeds(r.feeds),
    };
  }

  async assetCounts(access: AccessContext, projectId: string): Promise<ProjectAssetCounts> {
    const isEnergy = sql<boolean>`coalesce(t.category = 'energy', false)`;
    const rows = await withProjectScope(
      this.db
        .selectFrom('core.asset as a')
        .leftJoin('core.asset_type as t', 't.id', 'a.asset_type_id')
        .leftJoin('telemetry.asset_status_current as s', 's.asset_id', 'a.id')
        .where('a.project_id', '=', projectId)
        .where('a.kind', '=', 'physical')
        .where('a.retired_at', 'is', null),
      access,
      'a.project_id',
    )
      .select([isEnergy.as('is_energy'), 's.source_value', sql<number>`count(*)::int`.as('n')])
      .groupBy([isEnergy, 's.source_value'])
      .execute();

    const counts = (keep: (r: (typeof rows)[number]) => boolean): AssetCounts => {
      const byLabel = new Map<string, number>();
      let total = 0;
      for (const r of rows) {
        if (!keep(r)) continue;
        total += r.n;
        if (r.source_value !== null) {
          byLabel.set(r.source_value, (byLabel.get(r.source_value) ?? 0) + r.n);
        }
      }
      return { total, byStatus: [...byLabel].map(([label, count]) => ({ label, count })) };
    };
    return { equipment: counts(() => true), energy: counts((r) => r.is_energy) };
  }

  async siteLayoutCounts(access: AccessContext, projectId: string): Promise<SiteLayoutCounts> {
    // One statement: the project row through withProjectScope, and one count per kind of row below it, each by
    // the rule of its own route (models.repository.ts, buildings.repository.ts, zones.repository.ts).
    const row = await withProjectScope(
      this.db
        .selectFrom('core.project as p')
        .where('p.id', '=', projectId)
        .where('p.retired_at', 'is', null),
      access,
      'p.id',
    )
      .select([
        sql<number>`(
          SELECT count(*)::int FROM bim.model m
           WHERE m.project_id = p.id AND m.retired_at IS NULL
             AND EXISTS (SELECT 1 FROM bim.model_version v
                          WHERE v.model_id = m.id AND v.status = ${CURRENT_VERSION_STATUS}
                            AND v.delivery = ANY (${CURRENT_VERSION_DELIVERIES}::text[])))`.as(
          'models',
        ),
        sql<number>`(
          SELECT count(*)::int FROM core.building b
           WHERE b.project_id = p.id AND b.retired_at IS NULL)`.as('buildings'),
        sql<number>`(
          SELECT count(*)::int FROM core.level l
            JOIN core.building b ON b.id = l.building_id
           WHERE b.project_id = p.id AND b.retired_at IS NULL AND l.retired_at IS NULL)`.as(
          'levels',
        ),
        sql<number>`(
          SELECT count(*)::int FROM core.zone z
            LEFT JOIN core.level l ON l.id = z.level_id AND l.retired_at IS NULL
            LEFT JOIN core.building b
                   ON b.id = l.building_id AND b.project_id = z.project_id AND b.retired_at IS NULL
           WHERE z.project_id = p.id AND z.retired_at IS NULL
             AND (z.level_id IS NULL OR b.id IS NOT NULL))`.as('zones'),
      ])
      .executeTakeFirst();
    return row
      ? { models: row.models, buildings: row.buildings, levels: row.levels, zones: row.zones }
      : { models: 0, buildings: 0, levels: 0, zones: 0 };
  }
}
