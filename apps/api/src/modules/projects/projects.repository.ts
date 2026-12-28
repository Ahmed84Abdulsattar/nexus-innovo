import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import type {
  ProjectDetail,
  ProjectListQuery,
  ProjectLiveDetail,
  ProjectLiveItem,
  ProjectSummary,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { clipOrNull, clipText } from '../../common/text/clip-text.js';
import { liveFields, parseFeeds, visibleFeeds } from '../modules/freshness.js';
import {
  loadModuleRules,
  moduleFeedsJson,
  type ModuleRules,
} from '../modules/modules.repository.js';

export const PROJECTS_REPOSITORY = Symbol('PROJECTS_REPOSITORY');

export type ProjectFilters = Pick<ProjectListQuery, 'state' | 'type' | 'district' | 'q'>;

export interface ProjectKeyset {
  /** The sort value of the last row of the previous page, as text. */
  value: string;
  id: string;
}

export interface ProjectPageResult {
  items: ProjectLiveItem[];
  /** The keyset of the last item when another page may follow, else null. */
  next: ProjectKeyset | null;
}

/**
 * Reads of core.project for the portfolio. Every query goes through withProjectScope (CLAUDE.md
 * rule 6, docs/08 step 5). Retired projects are never returned. No source id is returned (ADR 0012
 * section 6); the detail carries only the name and type of the project's own source sites (D21-06g).
 *
 * The live fields (phase 2, P2-03): `live`, `lastDataAt` and `liveSources` come from the project's live rows of
 * core.project_module (read by primary key in the same scoped statement; telemetry is not read) and are worked out
 * when the answer is built (`modules/freshness.ts`), only from the modules the caller may see.
 */
export interface ProjectsRepository {
  list(
    access: AccessContext,
    filters: ProjectFilters,
    sort: ProjectListQuery['sort'],
    limit: number,
    after: ProjectKeyset | null,
  ): Promise<ProjectPageResult>;
  /** null when the project does not exist, is retired or is out of the caller's scope. */
  find(access: AccessContext, id: string): Promise<ProjectLiveDetail | null>;
  summary(access: AccessContext): Promise<ProjectSummary>;
}

/** `%`, `_` and `\` typed by the user are literals in the search. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const SORT_COLUMNS: Record<string, string | undefined> = {
  name: 'p.name',
  state: 'p.state',
  updatedAt: 'p.updated_at',
} as const;

/** Longest text a response field takes (the schema bound), so one over-long stored value cannot fail the whole list. */
const clip = clipOrNull;

const num = (value: string | null): number | null => (value === null ? null : Number(value));

/** The project's live module rows that are not retired, as JSON (`parseFeeds` reads it). No telemetry is read. */
const LIVE_FEEDS = moduleFeedsJson(sql.ref('p.id'), true);

/** The live fields of one project row, from the feeds the caller may see. Source names are clipped like other text. */
function liveOf(raw: unknown, rules: ModuleRules, access: AccessContext) {
  const feeds = visibleFeeds(parseFeeds(raw), rules.flags, access.permissions);
  const fields = liveFields(feeds, rules.staleAfterSeconds);
  return { ...fields, liveSources: fields.liveSources.map((name) => clipText(name)) };
}

/** Equipment of one project: physical, not retired (ADR 0009). Uses asset_project_idx. */
const EQUIPMENT_COUNT = sql<number>`(
  SELECT count(*)::int FROM core.asset a
   WHERE a.project_id = p.id AND a.kind = 'physical' AND a.retired_at IS NULL)`;

@Injectable()
export class PostgresProjectsRepository implements ProjectsRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  /** core.project with its district, retired rows left out, inside the caller's project scope. */
  private scoped(access: AccessContext) {
    return withProjectScope(
      this.db
        .selectFrom('core.project as p')
        .leftJoin('core.district as d', 'd.id', 'p.district_id')
        .where('p.retired_at', 'is', null),
      access,
      'p.id',
    );
  }

  /**
   * The one statement of the project list (public for the plan check of `apps/api/test/modules-db.test.ts`: it
   * must read no telemetry table).
   */
  listQuery(
    access: AccessContext,
    filters: ProjectFilters,
    sort: ProjectListQuery['sort'],
    limit: number,
    after: ProjectKeyset | null,
  ) {
    const descending = sort.startsWith('-');
    const column = SORT_COLUMNS[descending ? sort.slice(1) : sort];
    // sql.raw below: never let an unknown sort reach it.
    if (column === undefined) throw new Error('Unknown sort.');
    const cmp = descending ? '<' : '>';
    const dir = descending ? 'desc' : 'asc';
    const castTo = column === 'p.updated_at' ? 'timestamptz' : 'text';

    let query = this.scoped(access);
    if (filters.state) query = query.where('p.state', '=', filters.state);
    if (filters.type) {
      query = query.where(sql<boolean>`lower(p.project_type) = lower(${filters.type})`);
    }
    if (filters.district) query = query.where('p.district_id', '=', filters.district);
    if (filters.q) {
      const pattern = `%${escapeLike(filters.q)}%`;
      query = query.where(
        sql<boolean>`(p.name ILIKE ${pattern} ESCAPE '\\' OR p.code ILIKE ${pattern} ESCAPE '\\')`,
      );
    }
    if (after) {
      query = query.where(
        sql<boolean>`(${sql.raw(column)}, p.id) ${sql.raw(cmp)} (${after.value}::${sql.raw(castTo)}, ${after.id}::uuid)`,
      );
    }

    return query
      .select([
        'p.id',
        'p.name',
        'p.code',
        'p.state',
        'p.project_type',
        'p.district_id',
        'd.name as district_name',
        'd.emirate',
        'p.latitude',
        'p.longitude',
        (column === 'p.updated_at'
          ? sql<string>`to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
          : sql<string>`${sql.raw(column)}::text`
        ).as('sort_value'),
        EQUIPMENT_COUNT.as('equipment_count'),
        LIVE_FEEDS.as('live_feeds'),
      ])
      .orderBy(sql.raw(column), dir)
      .orderBy('p.id', dir)
      .limit(limit + 1);
  }

  async list(
    access: AccessContext,
    filters: ProjectFilters,
    sort: ProjectListQuery['sort'],
    limit: number,
    after: ProjectKeyset | null,
  ): Promise<ProjectPageResult> {
    const [rules, rows] = await Promise.all([
      loadModuleRules(this.db),
      this.listQuery(access, filters, sort, limit, after).execute(),
    ]);

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        name: r.name,
        code: clip(r.code),
        state: r.state,
        type: clip(r.project_type),
        districtId: r.district_id,
        district: clip(r.district_name),
        emirate: clip(r.emirate),
        latitude: num(r.latitude),
        longitude: num(r.longitude),
        equipmentCount: r.equipment_count,
        ...liveOf(r.live_feeds, rules, access),
      })),
      next: rows.length > limit && last ? { value: last.sort_value, id: last.id } : null,
    };
  }

  async find(access: AccessContext, id: string): Promise<ProjectLiveDetail | null> {
    const r = await this.scoped(access)
      .where('p.id', '=', id)
      .select([
        'p.id',
        'p.name',
        'p.code',
        'p.state',
        'p.project_type',
        'p.district_id',
        'd.name as district_name',
        'd.emirate',
        'p.latitude',
        'p.longitude',
        'p.address',
        'p.timezone',
        'p.boundary',
        'p.client_name',
        'p.consultant_name',
        'p.manager_name',
        sql<string>`to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
          'updated_at_iso',
        ),
        EQUIPMENT_COUNT.as('equipment_count'),
        LIVE_FEEDS.as('live_feeds'),
      ])
      .executeTakeFirst();
    if (!r) return null;
    const rules = await loadModuleRules(this.db);
    return {
      id: r.id,
      name: r.name,
      code: clip(r.code),
      state: r.state,
      type: clip(r.project_type),
      districtId: r.district_id,
      district: clip(r.district_name),
      emirate: clip(r.emirate),
      latitude: num(r.latitude),
      longitude: num(r.longitude),
      equipmentCount: r.equipment_count,
      address: r.address,
      timezone: r.timezone,
      boundary: isGeoObject(r.boundary) ? r.boundary : null,
      // Clipped like the overview header's (P2-03), so the two routes never show a different name.
      clientName: clip(r.client_name),
      consultantName: clip(r.consultant_name),
      managerName: clip(r.manager_name),
      updatedAt: r.updated_at_iso,
      sourceSites: await this.sourceSites(access, r.id),
      ...liveOf(r.live_feeds, rules, access),
    };
  }

  /**
   * The project's own source sites (D21-06g): links in force and not retired, of any source, with the site as the
   * source last listed it (`core.source_site`; a link whose record is retired is left out). Name, site type and the
   * source's name (`core.source_system.name`, Q180) only, never an id, the source's code, a position or a link method (ADR 0012 section 6).
   *
   * Name: the site record's name when it has one, else the name the source's asset list reported for the link
   * (`core.project_source.source_name`; Q120 (b), Ahmed 2026-12-14: while the key may not read sites, Q77, there is
   * no record). The type comes only from the record (null without one). A link with neither name is skipped: a name
   * is never made up. The link names this project, so the Q67 condition (an active link to the project) holds by
   * construction; the read is scoped all the same (CLAUDE.md rule 6).
   */
  private async sourceSites(
    access: AccessContext,
    projectId: string,
  ): Promise<ProjectDetail['sourceSites']> {
    const name = sql<string | null>`coalesce(ss.name, l.source_name)`;
    const rows = await withProjectScope(
      this.db
        .selectFrom('core.project_source as l')
        .innerJoin('core.source_system as sys', 'sys.code', 'l.source_system')
        .leftJoin('core.source_site as ss', (join) =>
          join
            .onRef('ss.source_system', '=', 'l.source_system')
            .onRef('ss.external_id', '=', 'l.external_id'),
        )
        .select([name.as('name'), 'ss.site_type_name', 'sys.name as source_name'])
        .where('l.project_id', '=', projectId)
        .where('l.unlinked_at', 'is', null)
        .where('l.retired_at', 'is', null)
        .where('ss.retired_at', 'is', null)
        .where(sql<boolean>`${name} IS NOT NULL`),
      access,
      'l.project_id',
    )
      .orderBy(name)
      .orderBy(sql`ss.site_type_name ASC NULLS LAST`)
      .orderBy('l.id')
      .limit(100)
      .execute();
    return rows.map((s) => ({
      name: clip(s.name),
      siteTypeName: clip(s.site_type_name),
      sourceName: clip(s.source_name),
    }));
  }

  async summary(access: AccessContext): Promise<ProjectSummary> {
    // One statement, so one connection and one snapshot: the totals always add up. `g` is the
    // GROUPING() bitmask (state 16, district id 8, district name 4, emirate 2, type 1) that tells
    // the grouping sets apart.
    const rows = await this.scoped(access)
      .select([
        'p.state',
        'p.district_id',
        'd.name as district_name',
        'd.emirate',
        'p.project_type',
        sql<number>`grouping(p.state, p.district_id, d.name, d.emirate, p.project_type)`.as('g'),
        (eb) => eb.fn.countAll<string>().as('n'),
      ])
      .groupBy(
        sql`grouping sets ((p.state), (p.district_id, d.name, d.emirate), (p.project_type), ())`,
      )
      .execute();
    // pg returns count(*) as a bigint string.
    const n = (v: unknown): number => Number(v ?? 0);
    const set = (g: number) => rows.filter((r) => Number(r.g) === g);
    const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const districts = set(17);
    const types = set(30);
    return {
      total: n(set(31)[0]?.n),
      byState: set(15)
        .map((s) => ({ state: s.state as string, count: n(s.n) }))
        .sort((a, b) => byName(a.state, b.state)),
      byDistrict: districts
        .filter((d) => d.district_id !== null)
        .map((d) => ({
          districtId: d.district_id as string,
          district: d.district_name as string,
          emirate: d.emirate,
          count: n(d.n),
        }))
        .sort((a, b) => byName(a.district, b.district) || byName(a.districtId, b.districtId)),
      withoutDistrict: n(districts.find((d) => d.district_id === null)?.n),
      byType: types
        .filter((t) => t.project_type !== null)
        .map((t) => ({ type: t.project_type as string, count: n(t.n) }))
        .sort((a, b) => byName(a.type, b.type)),
      withoutType: n(types.find((t) => t.project_type === null)?.n),
    };
  }
}

function isGeoObject(value: unknown): value is { type: string; [key: string]: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}
