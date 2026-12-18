import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { loadSiteRetireBaseline, type Database } from '@nexus/db';
import {
  type AdminSourceSite,
  type AdminSourceSiteLink,
  type AdminSourceSiteListQuery,
  type AdminSourceSiteRetire,
  RETIRE_PROJECT_AFTER_HOURS_RANGE,
  hasNoControlCharacters,
  SOURCE_NAME_MAX_CHARS,
} from '@nexus/shared';
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { adminWrite } from '../../common/db/admin-write.js';
import { DB } from '../../common/db/database.module.js';
import { invalidCursor } from '../../common/http/field-error.js';
import { conflict } from '../../common/http/problem-code.js';
import { isoTs } from '../admin-access/support.js';
import { lockProjectIdentity } from '../admin-projects/support.js';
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
  throw invalidCursor();
}

/** For each source system, the moment a site must have been last listed before to be missing (absent: none is). */
type MissingBefore = ReadonlyMap<string, Date>;

const RETIRE_AFTER_MISSES_KEY = 'catalogue.retire_after_misses';

/**
 * The site list must have been read within the shortest wait before a project retires (24 hours, D21-06f). A list that is
 * no longer read (the key lost the permission, or `catalogue.sites_enabled` is off) could never bring a site back that
 * was retired by mistake. The fixed lower bound, not the stored setting: a longer wait must not allow an older list.
 */
const NEWEST_WALK_MAX_AGE_MS = RETIRE_PROJECT_AFTER_HOURS_RANGE.min * 60 * 60_000;

/**
 * The worker's own miss rule (docs/07 section 6), read after its last run: a site is missing when its last sighting is
 * before the start of the oldest of the last `catalogue.retire_after_misses` complete, non-empty site walks. The worker
 * refuses to run on an invalid setting, so no site is missing then. Stricter than the worker in one point: no site of a
 * source is missing while the newest of those walks is older than `NEWEST_WALK_MAX_AGE_MS`.
 */
async function loadMissingBefore(
  db: Database,
  sourceSystems: readonly string[],
): Promise<MissingBefore> {
  const out = new Map<string, Date>();
  const setting = await db
    .selectFrom('core.setting')
    .select('value')
    .where('key', '=', RETIRE_AFTER_MISSES_KEY)
    .executeTakeFirst();
  const misses = z.number().int().min(1).safeParse(setting?.value);
  if (!misses.success) return out;
  for (const system of new Set(sourceSystems)) {
    const newest = await loadSiteRetireBaseline(db, system, 1);
    if (!newest || Date.now() - newest.getTime() > NEWEST_WALK_MAX_AGE_MS) continue;
    const before = await loadSiteRetireBaseline(db, system, misses.data);
    if (before) out.set(system, before);
  }
  return out;
}

/**
 * The one form of the rule on a site `s`, for the `retirable` field, the filter `status=missing` and the POST: not
 * retired, and last listed before its source system's moment. False for every site when no system has one.
 */
function isRetirable(missingBefore: MissingBefore): RawBuilder<boolean> {
  const missing = [...missingBefore].map(
    ([system, before]) => sql`(s.source_system = ${system} AND s.last_seen_at < ${before})`,
  );
  return missing.length === 0
    ? sql<boolean>`false`
    : sql<boolean>`(s.retired_at IS NULL AND (${sql.join(missing, sql` OR `)}))`;
}

function siteQuery(db: Database, missingBefore: MissingBefore) {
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
        isRetirable(missingBefore).as('retirable'),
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
    retirable: row.retirable,
  };
}

/**
 * The source's site list (`core.source_site`, D21-06): every site as the source last listed it, with its link in
 * force and the count of physical assets that report it. The one write is `retire` (D21-06j). The routes are for
 * all-projects admins only (a site id and its project are global admin information); the project names still come from
 * one scoped read (CLAUDE.md rule 6), like the linking to-do.
 */
@Injectable()
export class AdminSourceSitesRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
  ) {}

  async list(
    access: AccessContext,
    query: AdminSourceSiteListQuery,
  ): Promise<{ items: AdminSourceSite[]; next: string | null }> {
    // Read before the list and used for the filter and the field alike, so the two always agree.
    const systems = await this.db
      .selectFrom('core.source_site')
      .select('source_system')
      .distinct()
      .where('retired_at', 'is', null)
      .execute();
    const missingBefore = await loadMissingBefore(
      this.db,
      systems.map((r) => r.source_system),
    );
    let qb = siteQuery(this.db, missingBefore);
    if (query.status === 'missing') qb = qb.where(isRetirable(missingBefore));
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
      items: await this.toItems(this.db, access, page),
      next: rows.length > query.limit && last ? encodeSiteCursor(last.name, last.id) : null,
    };
  }

  /**
   * The admin action "retire this site" (Q123, D21-06j): what the catalogue sync does when it retires a site by itself
   * (`retireSites` in apps/worker/src/catalogue/kysely-catalogue.repository.ts), for one site that a safety stop keeps
   * from retiring: the record and its active link get `retired_at` (the database's now(), stamped by the trigger of
   * migration 0023). Everything that follows a retired record is the next catalogue run's, as after its own
   * retirement: the to-do item when an asset still names the site, and the project once the wait is over.
   *
   * 404 unknown site; 409 when the site is not missing, because the next run would bring it back or the source may
   * still have it (or when the site list is no longer read, see NEWEST_WALK_MAX_AGE_MS). A record that is already
   * retired is answered as it is: nothing is written or audited.
   *
   * `expectedProjectId` (Q330) is compared with the link in force as `list` shows it: not unlinked, and a retired link
   * counts, because it still holds the site id. It is read after the locks, so a link made, removed or moved while this
   * call waits is seen. Another project than expected is a 409 that names nothing, the same for an unknown project id.
   */
  async retire(
    access: AccessContext,
    id: string,
    { reason, expectedProjectId }: AdminSourceSiteRetire,
    ctx: AuditContext,
  ): Promise<AdminSourceSite> {
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        // The lock of every admin link first: a link of this site is made before this (and retired) or after it. Then
        // the record and the link, the worker's order.
        await lockProjectIdentity(trx);
        const site = await trx
          .selectFrom('core.source_site')
          .select(['id', 'source_system', 'external_id', 'last_seen_at', 'retired_at'])
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!site) throw new NotFoundException('Source site not found.');
        if (site.retired_at !== null) return this.find(trx, access, id);
        const missingBefore = await loadMissingBefore(trx, [site.source_system]);
        const { retirable } = await trx
          .selectFrom('core.source_site as s')
          .select(isRetirable(missingBefore).as('retirable'))
          .where('s.id', '=', id)
          .executeTakeFirstOrThrow();
        if (!retirable) {
          throw conflict(
            'source_site_not_missing',
            'The source still lists this site, it has not been missing from enough complete site lists yet, or no complete site list was read in the last 24 hours.',
          );
        }
        if (expectedProjectId !== undefined) {
          const inForce = await trx
            .selectFrom('core.project_source')
            .select('project_id')
            .where('source_system', '=', site.source_system)
            .where('external_id', '=', site.external_id)
            .where('unlinked_at', 'is', null)
            .forUpdate()
            .executeTakeFirst();
          if ((inForce?.project_id ?? null) !== expectedProjectId) {
            throw conflict(
              'source_site_project_changed',
              'The site is no longer linked as expected. Nothing was changed.',
            );
          }
        }

        await trx
          .updateTable('core.source_site')
          .set({ retired_at: sql<Date>`now()` })
          .where('id', '=', id)
          .execute();
        const link = await trx
          .updateTable('core.project_source')
          .set({ retired_at: sql<Date>`now()` })
          .where('source_system', '=', site.source_system)
          .where('external_id', '=', site.external_id)
          .where('unlinked_at', 'is', null)
          .where('retired_at', 'is', null)
          .returning(['id', 'project_id'])
          .executeTakeFirst();
        await this.audit.record(
          {
            action: 'admin.catalogue_changed',
            target: { type: 'source_site', id },
            details: {
              kind: 'source_site',
              change: 'retired',
              ...(link ? { projectId: link.project_id } : {}),
              before: { retired: false, lastSeenAt: site.last_seen_at.toISOString() },
              after: {
                retired: true,
                sourceSystem: site.source_system,
                externalId: site.external_id,
                retiredLinkId: link?.id ?? null,
                reason: reason ?? null,
              },
            },
          },
          ctx,
          trx,
        );
        return this.find(trx, access, id);
      }),
    );
  }

  /** A retired site as a list item: never retirable, so the miss rule is not read. */
  private async find(trx: Database, access: AccessContext, id: string): Promise<AdminSourceSite> {
    const row = await siteQuery(trx, new Map()).where('s.id', '=', id).executeTakeFirstOrThrow();
    return (await this.toItems(trx, access, [row]))[0]!;
  }

  /** The items, with the names of the linked projects in ONE read inside the caller's project scope. */
  private async toItems(
    db: Database,
    access: AccessContext,
    rows: SiteRow[],
  ): Promise<AdminSourceSite[]> {
    const ids = [
      ...new Set(rows.flatMap((r) => (r.link_project_id === null ? [] : [r.link_project_id]))),
    ];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const projects = await withProjectScope(
        db.selectFrom('core.project as p').select(['p.id', 'p.name']).where('p.id', 'in', ids),
        access,
        'p.id',
      ).execute();
      for (const p of projects) names.set(p.id, p.name.slice(0, 600));
    }
    return rows.map((r) => toSite(r, names));
  }
}
