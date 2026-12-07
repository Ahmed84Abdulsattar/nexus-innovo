import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { isLocationKey, stripPositionKeys } from '@nexus/shared';
import type { EquipmentItem, EquipmentQuery, EquipmentSort } from '@nexus/shared';
import { type RawBuilder, sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { DB } from '../../common/db/database.module.js';
import { escapeLike } from '../projects/projects.repository.js';
import { type LiveSettings, loadLiveSettings } from '../project-summary/live-settings.js';
import {
  asDisplay,
  clip,
  freshnessSql,
  iso,
  locationKeySql,
  MAX_TEXT,
  projectInScope,
  projectLiveAssets,
} from '../project-summary/project-summary.repository.js';

export const EQUIPMENT_REPOSITORY = Symbol('EQUIPMENT_REPOSITORY');

export interface EquipmentPageResult {
  items: EquipmentItem[];
  /** Id of the last item when another page may follow. Its sort key is looked up in the scoped query. */
  nextId: string | null;
}

/**
 * The equipment table of one project (S6-01). Returns null when the project does not exist, is retired or is
 * out of the caller's scope. Physical, non-retired assets only (ADR 0009); every query goes through
 * withProjectScope (via projectLiveAssets).
 */
export interface EquipmentRepository {
  list(
    access: AccessContext,
    projectId: string,
    query: Pick<EquipmentQuery, 'type' | 'category' | 'status' | 'q' | 'sort'>,
    limit: number,
    afterId: string | null,
  ): Promise<EquipmentPageResult | null>;
}

interface SortKey {
  /** SQL of the sorted value; assets where it is null come last in both directions. */
  expr: RawBuilder<unknown>;
  /** What stands in for null inside the keyset comparison, and the type of the value. */
  sentinel: RawBuilder<unknown>;
  cast: 'text' | 'timestamptz';
  /** False for a column that is never null (the name): it sorts on itself, with no null flag and no coalesce. */
  nullable: boolean;
}

const SORT_KEYS: Record<string, SortKey> = {
  name: { expr: sql`a.name`, sentinel: sql`''`, cast: 'text', nullable: false },
  type: { expr: sql`t.code`, sentinel: sql`''`, cast: 'text', nullable: true },
  status: { expr: sql`s.source_value`, sentinel: sql`''`, cast: 'text', nullable: true },
  statusSince: {
    expr: sql`s.since`,
    sentinel: sql`'-infinity'::timestamptz`,
    cast: 'timestamptz',
    nullable: true,
  },
  lastPacket: {
    expr: sql`lp.ts`,
    sentinel: sql`'-infinity'::timestamptz`,
    cast: 'timestamptz',
    nullable: true,
  },
};

function parseSort(sort: EquipmentSort): { key: SortKey; desc: boolean } {
  const desc = sort.startsWith('-');
  return { key: SORT_KEYS[desc ? sort.slice(1) : sort] as SortKey, desc };
}

/** Numeric from the database (a string), as a number. */
export const num = (v: string | null): number | null => (v === null ? null : Number(v));

/** Bound of `nameplate.ratedKva` in the response schema. */
export const MAX_RATED_KVA = 1e12;
/**
 * `rated_kva` as written by the catalogue sync (exactly as DATOMS reports it, Q67). A value the response schema
 * cannot carry (beyond +/-1e12) is null here, so one odd nameplate cannot fail a whole page; the reported value is
 * still in `nameplate.info`.
 */
export const ratedKvaOf = (v: string | null): number | null => {
  const n = num(v);
  return n !== null && Number.isFinite(n) && Math.abs(n) <= MAX_RATED_KVA ? n : null;
};

/**
 * The asset's own DATOMS site name (`core.asset.source_site_name`, Q67), DEFAULT DENY (security review L1, `08` §4):
 * returned only when the reported site has an active `core.project_source` link (same source system, not unlinked)
 * to the asset's CURRENT project, or when the caller sees all projects. After an admin moves an asset to another
 * project, a scoped user of the new project would otherwise see the name of a site that belongs to a project they
 * may not see; then it is null. Reads `a` (core.asset) of the surrounding query; uses `project_source_active_uq`.
 */
export function siteNameSql(access: AccessContext): RawBuilder<string | null> {
  return sql<string | null>`CASE WHEN ${access.allProjects}::boolean OR EXISTS (
      SELECT 1 FROM core.project_source ps
       WHERE ps.source_system = a.source_system
         AND ps.external_id = a.source_site_id
         AND ps.project_id = a.project_id
         AND ps.unlinked_at IS NULL)
    THEN a.source_site_name END`;
}

/**
 * `asset_info` exactly as stored when it is an object; anything else (the column is NOT NULL, but a source could
 * have sent a non-object) becomes an empty object.
 */
export function infoOf(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** A source object (`asset_info`, status details) larger than this is not returned (`...Truncated: true`). */
export const MAX_INFO_BYTES = 8 * 1024;

function clipStrings(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return v.slice(0, MAX_TEXT);
  if (depth > 20) return null;
  if (Array.isArray(v)) return v.map((x) => clipStrings(x, depth + 1));
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k.slice(0, 200),
        clipStrings(x, depth + 1),
      ]),
    );
  }
  return v;
}

/** The `info` and `infoTruncated` fields of a nameplate. */
export function nameplateInfo(
  raw: unknown,
  stripPositions: boolean,
): { info: Record<string, unknown>; infoTruncated: boolean } {
  const { info, truncated } = boundedInfo(raw, stripPositions);
  return { info, infoTruncated: truncated };
}

/**
 * A source object as the response carries it: positions removed when `stripPositions` (Q55), strings clipped to
 * 500 characters, and dropped altogether (`info: {}`, `truncated: true`) when it is over 8 KiB serialised.
 */
export function boundedInfo(
  raw: unknown,
  stripPositions: boolean,
): { info: Record<string, unknown>; truncated: boolean } {
  const base = infoOf(raw);
  const clipped = clipStrings(stripPositions ? stripPositionKeys(base) : base, 0) as Record<
    string,
    unknown
  >;
  if (JSON.stringify(clipped).length > MAX_INFO_BYTES) return { info: {}, truncated: true };
  return { info: clipped, truncated: false };
}

/**
 * Labels and units of the asset's nameplate keys (Q85): the `core.nameplate_field` rows of the asset's own source
 * system and category name (`a.source_type_name`, like the parameter dictionary, ADR 0011), as
 * `{ units: { key: unit }, labels: { key: label } }`. A fixed `unit` is the reference's; a `unit_key` row takes the
 * unit from the asset's own `asset_info` value of that key, exactly as reported, and only when it is a non-empty
 * string (otherwise the key has no unit), never from a position key (security review L1) and clipped to
 * MAX_UNIT_CHARS like a fixed unit (L2). Reads `a` (core.asset) of the surrounding query.
 */
export function nameplateMetaSql(): RawBuilder<unknown> {
  return sql<unknown>`(
    SELECT jsonb_build_object(
             'units', coalesce(jsonb_object_agg(f.key, coalesce(f.unit, left(a.asset_info ->> f.unit_key, ${MAX_UNIT_CHARS}::int)))
                                 FILTER (WHERE f.unit IS NOT NULL
                                            OR (jsonb_typeof(a.asset_info -> f.unit_key) = 'string'
                                                AND a.asset_info ->> f.unit_key <> ''
                                                AND NOT ${locationKeySql(sql.raw('f.unit_key'))})), '{}'::jsonb),
             'labels', coalesce(jsonb_object_agg(f.key, f.label) FILTER (WHERE f.label IS NOT NULL), '{}'::jsonb))
      FROM core.nameplate_field f
     WHERE f.source_system = a.source_system
       AND f.source_type_name = a.source_type_name)`;
}

/** The longest unit returned, as `core.nameplate_field.unit` allows (`nameplate_field_unit_len_chk`). */
export const MAX_UNIT_CHARS = 50;

/** A `{ key: text }` object of `nameplateMetaSql` as the response carries it; position keys never (Q55). */
function textMap(v: unknown, maxChars: number): Record<string, string> {
  const out: Record<string, string> = {};
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof x !== 'string' || x === '' || isLocationKey(k)) continue;
    Object.defineProperty(out, k.slice(0, 200), {
      value: x.slice(0, maxChars),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * The `units` and `labels` fields of a nameplate from the `nameplateMetaSql` column. When `info` was dropped for
 * being over 8 KiB (`infoTruncated`), no units are returned either (security review L2): a unit may come from that
 * oversized object, and without `info` there is no value to read it with.
 */
export function nameplateMeta(
  raw: unknown,
  infoTruncated: boolean,
): {
  units: Record<string, string>;
  labels: Record<string, string>;
} {
  const m = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    units: infoTruncated ? {} : textMap(m['units'], MAX_UNIT_CHARS),
    labels: textMap(m['labels'], MAX_TEXT),
  };
}

/** The whole nameplate of a row: typed columns, the bounded `info`, and the units and labels (Q85). */
export function nameplateOf(
  r: {
    make: string | null;
    model: string | null;
    serial_no: string | null;
    rated_kva: string | null;
    capacity: string | null;
    asset_info: unknown;
    nameplate_meta: unknown;
  },
  stripPositions: boolean,
): EquipmentItem['nameplate'] {
  const info = nameplateInfo(r.asset_info, stripPositions);
  return {
    make: clip(r.make),
    model: clip(r.model),
    serialNo: clip(r.serial_no),
    ratedKva: ratedKvaOf(r.rated_kva),
    capacity: clip(r.capacity),
    ...info,
    ...nameplateMeta(r.nameplate_meta, info.infoTruncated),
  };
}

@Injectable()
export class PostgresEquipmentRepository implements EquipmentRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  async list(
    access: AccessContext,
    projectId: string,
    filters: Pick<EquipmentQuery, 'type' | 'category' | 'status' | 'q' | 'sort'>,
    limit: number,
    afterId: string | null,
  ): Promise<EquipmentPageResult | null> {
    if (!(await projectInScope(this.db, access, projectId))) return null;
    const settings = await loadLiveSettings(this.db);
    // One short transaction with parallel query off: sorting a few thousand rows takes milliseconds, while
    // starting a parallel worker can cost far more than the sort (measured: 190 ms on Windows, 5,000 assets).
    return this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL max_parallel_workers_per_gather = 0`.execute(trx);
      return this.page(trx, access, projectId, settings, filters, limit, afterId);
    });
  }

  private async page(
    db: Database,
    access: AccessContext,
    projectId: string,
    settings: LiveSettings,
    filters: Pick<EquipmentQuery, 'type' | 'category' | 'status' | 'q' | 'sort'>,
    limit: number,
    afterId: string | null,
  ): Promise<EquipmentPageResult> {
    const { stale, offline } = freshnessSql(settings);
    const { key, desc } = parseSort(filters.sort);
    const val = key.nullable ? sql`coalesce(${key.expr}, ${key.sentinel})` : key.expr;
    const isNull = key.nullable ? sql<boolean>`(${key.expr} IS NULL)` : sql<boolean>`false`;

    const filtered = () => {
      let q = projectLiveAssets(db, access, projectId);
      if (filters.type) q = q.where('t.code', '=', filters.type);
      if (filters.category) q = q.where('t.category', '=', filters.category);
      if (filters.status) q = q.where('s.source_value', '=', filters.status);
      if (filters.q) {
        q = q.where(sql<boolean>`a.name ILIKE ${`%${escapeLike(filters.q)}%`} ESCAPE '\\'`);
      }
      return q;
    };

    let query = filtered();
    if (afterId !== null) {
      // The sort key of the cursor row is read through the same scoped query, so a cursor never reaches
      // outside the caller's scope. A cursor whose asset is gone (moved, retired) gives an empty page.
      const cursor = await projectLiveAssets(db, access, projectId)
        .where('a.id', '=', afterId)
        .select([
          sql<boolean>`${isNull}`.as('is_null'),
          sql<string>`(${val})::text`.as('val'),
          'a.id',
        ])
        .executeTakeFirst();
      if (!cursor) return { items: [], nextId: null };
      const cmp = desc ? sql`<` : sql`>`;
      const castType = sql.raw(key.cast);
      query = query.where(
        sql<boolean>`(${isNull} > ${cursor.is_null}::boolean
          OR (${isNull} = ${cursor.is_null}::boolean
              AND (${val}, a.id) ${cmp} (${cursor.val}::${castType}, ${cursor.id}::uuid)))`,
      );
    }

    const rows = await query
      .select([
        'a.id',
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
        't.icon',
        't.category',
        's.source_value',
        sql<string>`coalesce(m.display_status, 'unknown')`.as('display_status'),
        's.since',
        'lp.ts',
        sql<boolean>`${stale}`.as('is_stale'),
        sql<boolean>`${offline}`.as('is_offline'),
      ])
      .$if(key.nullable, (q) => q.orderBy(isNull))
      .orderBy(val, desc ? 'desc' : 'asc')
      .orderBy('a.id', desc ? 'desc' : 'asc')
      .limit(limit + 1)
      .execute();

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r): EquipmentItem => ({
        id: r.id,
        externalId: r.external_id.slice(0, MAX_TEXT),
        name: r.name.slice(0, MAX_TEXT),
        assetType: clip(r.asset_type),
        assetTypeName: clip(r.asset_type_name),
        icon: clip(r.icon),
        category: clip(r.category),
        categoryName: clip(r.source_type_name),
        siteName: clip(r.source_site_name),
        lifecycleStatus: clip(r.source_lifecycle_status),
        createdAt: iso(r.source_created_at),
        nameplate: nameplateOf(r, true),
        statusSourceValue: clip(r.source_value),
        statusDisplay: asDisplay(r.display_status),
        statusSince: iso(r.since),
        lastPacketAt: iso(r.ts),
        stale: r.is_stale,
        offline: r.is_offline,
      })),
      nextId: rows.length > limit && last ? last.id : null,
    };
  }
}
