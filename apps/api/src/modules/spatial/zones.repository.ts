import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  MODULE_FEATURE_FLAGS,
  ZONE_BOUNDARY_TYPES,
  type Zone,
  type ZoneListQuery,
} from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { projectModuleIsOpen } from '../../common/db/project-gate.js';
import { clipOrNull } from '../../common/text/clip-text.js';

export const ZONES_REPOSITORY = Symbol('ZONES_REPOSITORY');

/**
 * Reads of `core.zone` for the site layout (P2-31; `05` section 7.2). The rows are a read copy that the worker
 * fills from the model's rooms and areas (ADR 0026, P2-51); the API only reads them. The query goes through
 * withProjectScope (CLAUDE.md rule 6). Retired rows are never returned.
 */
export interface ZonesRepository {
  /**
   * The live zones of a project, by name then id. A zone on a level is listed only while that level and its
   * building are live, so every `levelId` and `buildingId` is one the buildings answer lists (Q538).
   * `filter.scope`: `site` = only zones with no level; `level` = only zones of `filter.levelId`; `all` = both,
   * narrowed to `filter.levelId` when one is given. A level that is not a live level of this project matches no
   * zone: the answer is an empty list, never a 404 that would say whether the level exists elsewhere.
   * null when the project does not exist, is retired or is out of the caller's scope, or the site layout module
   * is off (the feature flag `project.bim`).
   */
  zones(access: AccessContext, projectId: string, filter: ZoneListQuery): Promise<Zone[] | null>;
}

/**
 * The stored boundary when it is what the contract names: a GeoJSON object of type Polygon or MultiPolygon.
 * Anything else is answered as "no outline", never passed on and never a 500. Since migration 0035 the column's
 * CHECK lets nothing else in; this stays as the second line. The geometry itself is the worker's to check before
 * it stores one (`cleanZoneBoundary`, P2-51).
 */
function boundaryOf(stored: unknown): Zone['boundary'] {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return null;
  const type = (stored as { type?: unknown }).type;
  return (ZONE_BOUNDARY_TYPES as readonly unknown[]).includes(type)
    ? (stored as NonNullable<Zone['boundary']>)
    : null;
}

@Injectable()
export class PostgresZonesRepository implements ZonesRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  async zones(
    access: AccessContext,
    projectId: string,
    filter: ZoneListQuery,
  ): Promise<Zone[] | null> {
    if (
      !(await projectModuleIsOpen(this.db, access, projectId, MODULE_FEATURE_FLAGS.site_layout))
    ) {
      return null;
    }
    // One query. The level and its building are joined only when they are live and of this project.
    let query = withProjectScope(
      this.db
        .selectFrom('core.zone as z')
        .leftJoin('core.level as l', (join) =>
          join.onRef('l.id', '=', 'z.level_id').on('l.retired_at', 'is', null),
        )
        .leftJoin('core.building as b', (join) =>
          join
            .onRef('b.id', '=', 'l.building_id')
            .onRef('b.project_id', '=', 'z.project_id')
            .on('b.retired_at', 'is', null),
        )
        .where('z.project_id', '=', projectId)
        .where('z.retired_at', 'is', null)
        // A zone with no level, or one whose level and building are live.
        .where((eb) => eb.or([eb('z.level_id', 'is', null), eb('b.id', 'is not', null)])),
      access,
      'z.project_id',
    );
    if (filter.scope === 'site') query = query.where('z.level_id', 'is', null);
    if (filter.levelId !== undefined) query = query.where('z.level_id', '=', filter.levelId);

    const rows = await query
      .select(['z.id', 'z.name', 'z.kind', 'z.level_id', 'b.id as building_id', 'z.boundary'])
      .orderBy('z.name')
      .orderBy('z.id')
      .execute();

    return rows.map((r): Zone => ({
      id: r.id,
      name: r.name,
      // Cut to the schema's bound, so one over-long stored word cannot fail the whole list.
      kind: clipOrNull(r.kind),
      levelId: r.level_id,
      buildingId: r.building_id,
      boundary: boundaryOf(r.boundary),
    }));
  }
}
