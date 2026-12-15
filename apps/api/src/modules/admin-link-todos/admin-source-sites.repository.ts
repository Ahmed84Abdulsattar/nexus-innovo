import { Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  type AdminSourceSite,
  type AdminSourceSiteLink,
  type AdminSourceSiteListQuery,
  hasNoControlCharacters,
  SOURCE_NAME_MAX_CHARS,
} from '@nexus/shared';
import { sql } from 'kysely';
import { z } from 'zod';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { isoTs } from '../admin-access/support.js';
import { escapeLike } from '../projects/projects.repository.js';

const clip = (value: string | null): string | null => (value === null ? null : value.slice(0, 600));
const num = (value: number | string | null): number | null =>
  value === null ? null : Number(value);

/**
 * The keyset of the list: the last row's name (null for a site without a name, sorted last) and its id. Opaque to
 * clients; anything that was not made by `encodeSiteCursor` is a 422. The name has
 * at most 512 characters in the database, so at most twice as many UTF-16 units here; the worker strips control
 * characters before it stores a name, and PostgreSQL refuses a NUL in a parameter.
 */
const cursorSchema = z.object({
  v: z
    .string()
    .max(SOURCE_NAME_MAX_CHARS * 2)
    .refine(hasNoControlCharacters)
    .nullable(),
  i: z.uuid(),
});

export function encodeSiteCursor(name: string | null, id: string): string {
  return Buffer.from(JSON.stringify({ v: name, i: id })).toString('base64url');
}

export function decodeSiteCursor(cursor: string): { name: string | null; id: string } {
  try {
    // The name is only ever a bound parameter of the keyset comparison.
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    return { name: parsed.v, id: parsed.i };
  } catch {
    // falls through to the same error
  }
  throw new UnprocessableEntityException('Invalid cursor.');
}

function siteQuery(db: Database) {
  return (
    db
      .selectFrom('core.source_site as s')
      // The link in force for the site id (at most one: project_source_active_uq). A retired link still holds it.
      .leftJoin('core.project_source as l', (join) =>
        join
          .onRef('l.source_system', '=', 's.source_system')
          .onRef('l.external_id', '=', 's.external_id')
          .on('l.unlinked_at', 'is', null),
      )
      // Physical, non-retired assets that report each site (ADR 0009): a count of records (ADR 0014 item 3). One
      // grouped pass over core.asset for the whole page, not one scan per site (there is no index on source_site_id,
      // 06 section 7; D21-06g security review L2).
      .leftJoin(
        (eb) =>
          eb
            .selectFrom('core.asset as a')
            .select(['a.source_system', 'a.source_site_id', sql<number>`count(*)::int`.as('n')])
            .where('a.kind', '=', 'physical')
            .where('a.retired_at', 'is', null)
            .where('a.source_site_id', 'is not', null)
            .groupBy(['a.source_system', 'a.source_site_id'])
            .as('ac'),
        (join) =>
          join
            .onRef('ac.source_system', '=', 's.source_system')
            .onRef('ac.source_site_id', '=', 's.external_id'),
      )
      .select([
        's.id',
        's.source_system',
        's.external_id',
        's.name',
        's.site_type_id',
        's.site_type_name',
        sql<number | null>`s.latitude::float8`.as('latitude'),
        sql<number | null>`s.longitude::float8`.as('longitude'),
        isoTs('s.first_seen_at').as('first_seen_at'),
        isoTs('s.last_seen_at').as('last_seen_at'),
        isoTs('s.retired_at').as('retired_at'),
        'l.project_id as link_project_id',
        'l.link_method as link_method',
        'l.feeds_fields as link_feeds_fields',
        isoTs('l.retired_at').as('link_retired_at'),
        sql<number>`coalesce(ac.n, 0)`.as('asset_count'),
      ])
  );
}

type SiteRow = Awaited<ReturnType<ReturnType<typeof siteQuery>['executeTakeFirstOrThrow']>>;

function toSite(row: SiteRow, projectNames: Map<string, string>): AdminSourceSite {
  const link: AdminSourceSiteLink | null =
    row.link_project_id === null
      ? null
      : {
          projectId: row.link_project_id,
          projectName: projectNames.get(row.link_project_id) ?? null,
          linkMethod: row.link_method as AdminSourceSiteLink['linkMethod'],
          feedsFields: row.link_feeds_fields === true,
          retiredAt: row.link_retired_at,
        };
  const latitude = num(row.latitude);
  const longitude = num(row.longitude);
  const pair = latitude !== null && longitude !== null;
  return {
    id: row.id,
    sourceSystem: row.source_system.slice(0, 100),
    externalId: row.external_id.slice(0, 300),
    name: clip(row.name),
    siteTypeId: row.site_type_id === null ? null : row.site_type_id.slice(0, 100),
    siteTypeName: clip(row.site_type_name),
    // The table keeps a pair (CHECK); the API never returns half of one either way.
    latitude: pair ? latitude : null,
    longitude: pair ? longitude : null,
    // isoTs of a NOT NULL column is never null.
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    retiredAt: row.retired_at,
    link,
    assetCount: row.asset_count,
  };
}

/**
 * The source's site list (`core.source_site`, D21-06): every site as the source last listed it, with its link in
 * force and the count of physical assets that report it. Read only. The route is for all-projects admins only (a
 * site id and its project are global admin information); the project names still come from one scoped read
 * (CLAUDE.md rule 6), like the linking to-do.
 */
@Injectable()
export class AdminSourceSitesRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  async list(
    access: AccessContext,
    query: AdminSourceSiteListQuery,
  ): Promise<{ items: AdminSourceSite[]; next: string | null }> {
    let qb = siteQuery(this.db);
    if (query.status === 'active') qb = qb.where('s.retired_at', 'is', null);
    if (query.status === 'retired') qb = qb.where('s.retired_at', 'is not', null);
    if (query.linked === 'true') qb = qb.where('l.id', 'is not', null);
    if (query.linked === 'false') qb = qb.where('l.id', 'is', null);
    if (query.q) {
      const like = `%${escapeLike(query.q)}%`;
      qb = qb.where(
        sql<boolean>`(s.external_id ILIKE ${like} ESCAPE '\\' OR s.name ILIKE ${like} ESCAPE '\\')`,
      );
    }
    if (query.cursor) {
      const after = decodeSiteCursor(query.cursor);
      // Sorted by name with the sites without a name last, then by id.
      qb = qb.where(
        after.name === null
          ? sql<boolean>`(s.name IS NULL AND s.id > ${after.id}::uuid)`
          : sql<boolean>`(s.name IS NULL OR (s.name, s.id) > (${after.name}::text, ${after.id}::uuid))`,
      );
    }
    const rows = await qb
      .orderBy(sql`s.name ASC NULLS LAST`)
      .orderBy('s.id')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: await this.withProjectNames(access, page),
      next: rows.length > query.limit && last ? encodeSiteCursor(last.name, last.id) : null,
    };
  }

  /** The names of the linked projects, in ONE read inside the caller's project scope. */
  private async withProjectNames(
    access: AccessContext,
    rows: SiteRow[],
  ): Promise<AdminSourceSite[]> {
    const ids = [
      ...new Set(rows.flatMap((r) => (r.link_project_id === null ? [] : [r.link_project_id]))),
    ];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const projects = await withProjectScope(
        this.db.selectFrom('core.project as p').select(['p.id', 'p.name']).where('p.id', 'in', ids),
        access,
        'p.id',
      ).execute();
      for (const p of projects) names.set(p.id, p.name.slice(0, 600));
    }
    return rows.map((r) => toSite(r, names));
  }
}
