import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import type { ProjectDetail, ProjectItem, ProjectListQuery, ProjectSummary } from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';

export const PROJECTS_REPOSITORY = Symbol('PROJECTS_REPOSITORY');

export type ProjectFilters = Pick<ProjectListQuery, 'state' | 'type' | 'district' | 'q'>;

export interface ProjectKeyset {
  /** The sort value of the last row of the previous page, as text. */
  value: string;
  id: string;
}

export interface ProjectPageResult {
  items: ProjectItem[];
  /** The keyset of the last item when another page may follow, else null. */
  next: ProjectKeyset | null;
}

/**
 * Reads of core.project for the portfolio. Every query goes through withProjectScope (CLAUDE.md
 * rule 6, docs/08 step 5). Retired projects are never returned. No source column is read (ADR 0012).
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
  find(access: AccessContext, id: string): Promise<ProjectDetail | null>;
  summary(access: AccessContext): Promise<ProjectSummary>;
}

/** `%`, `_` and `\` typed by the user are literals in the search. */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const SORT_COLUMNS = {
  name: 'p.name',
  state: 'p.state',
  updatedAt: 'p.updated_at',
} as const;

const num = (value: string | null): number | null => (value === null ? null : Number(value));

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

  async list(
    access: AccessContext,
    filters: ProjectFilters,
    sort: ProjectListQuery['sort'],
    limit: number,
    after: ProjectKeyset | null,
  ): Promise<ProjectPageResult> {
    const descending = sort.startsWith('-');
    const column = SORT_COLUMNS[(descending ? sort.slice(1) : sort) as keyof typeof SORT_COLUMNS];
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

    const rows = await query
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
        sql<string>`${sql.raw(column)}::text`.as('sort_value'),
        EQUIPMENT_COUNT.as('equipment_count'),
      ])
      .orderBy(sql.raw(column), dir)
      .orderBy('p.id', dir)
      .limit(limit + 1)
      .execute();

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        name: r.name,
        code: r.code,
        state: r.state,
        type: r.project_type,
        districtId: r.district_id,
        district: r.district_name,
        emirate: r.emirate,
        latitude: num(r.latitude),
        longitude: num(r.longitude),
        equipmentCount: r.equipment_count,
      })),
      next: rows.length > limit && last ? { value: last.sort_value, id: last.id } : null,
    };
  }

  async find(access: AccessContext, id: string): Promise<ProjectDetail | null> {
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
      ])
      .executeTakeFirst();
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      code: r.code,
      state: r.state,
      type: r.project_type,
      districtId: r.district_id,
      district: r.district_name,
      emirate: r.emirate,
      latitude: num(r.latitude),
      longitude: num(r.longitude),
      equipmentCount: r.equipment_count,
      address: r.address,
      timezone: r.timezone,
      boundary: isGeoObject(r.boundary) ? r.boundary : null,
      clientName: r.client_name,
      consultantName: r.consultant_name,
      managerName: r.manager_name,
      updatedAt: r.updated_at_iso,
    };
  }

  async summary(access: AccessContext): Promise<ProjectSummary> {
    const [states, districts, types, noDistrict, noType] = await Promise.all([
      this.scoped(access)
        .select(['p.state', (eb) => eb.fn.countAll<string>().as('n')])
        .groupBy('p.state')
        .orderBy('p.state')
        .execute(),
      this.scoped(access)
        .where('p.district_id', 'is not', null)
        .select([
          'p.district_id',
          'd.name as district_name',
          'd.emirate',
          (eb) => eb.fn.countAll<string>().as('n'),
        ])
        .groupBy(['p.district_id', 'd.name', 'd.emirate'])
        .orderBy('d.name')
        .orderBy('p.district_id')
        .execute(),
      this.scoped(access)
        .where('p.project_type', 'is not', null)
        .select(['p.project_type', (eb) => eb.fn.countAll<string>().as('n')])
        .groupBy('p.project_type')
        .orderBy('p.project_type')
        .execute(),
      this.scoped(access)
        .where('p.district_id', 'is', null)
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirst(),
      this.scoped(access)
        .where('p.project_type', 'is', null)
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirst(),
    ]);
    // pg returns count(*) as a bigint string.
    const n = (v: unknown): number => Number(v ?? 0);
    return {
      total: states.reduce((sum, s) => sum + n(s.n), 0),
      byState: states.map((s) => ({ state: s.state, count: n(s.n) })),
      byDistrict: districts.map((d) => ({
        districtId: d.district_id as string,
        district: d.district_name as string,
        emirate: d.emirate,
        count: n(d.n),
      })),
      withoutDistrict: n(noDistrict?.n),
      byType: types.map((t) => ({ type: t.project_type as string, count: n(t.n) })),
      withoutType: n(noType?.n),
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
