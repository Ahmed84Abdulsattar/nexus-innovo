import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Database } from '@nexus/db';
import {
  LEVEL_PLAN_KINDS,
  LEVEL_PLAN_NAME_MAX,
  VIEWABLE_GUID_MAX,
  type LevelPlan,
} from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { OncePerInterval } from '../../common/logging/once-per-interval.js';
import { CURRENT_VERSION_DELIVERIES, CURRENT_VERSION_STATUS } from '../bim/current-version.js';
import type { PlanLinkReader, PlanLinks } from './level-plan.js';

/**
 * The view of a link was last seen in the version the current model version shows, or in a live version of the file
 * with a strictly greater number (Q673). A version with the same number that is not the shown one does not count
 * (Q615), and a retired version never does (after a rollback, Q612, the version taken away is retired).
 */
export const seenInCurrentOrNewer = (row: {
  current_id: string | null;
  current_no: number | null;
  seen_id: string | null;
  seen_no: number | null;
}): boolean =>
  row.current_id !== null &&
  row.current_no !== null &&
  row.seen_id !== null &&
  row.seen_no !== null &&
  (row.seen_id === row.current_id || row.seen_no > row.current_no);

const isPlanKind = (value: string | null): value is LevelPlan['kind'] =>
  (LEVEL_PLAN_KINDS as readonly (string | null)[]).includes(value);

/**
 * The plan links the worker wrote (`bim.floor_plan`, P2-39 and P2-50), for the buildings answer (P2-50b, Q616). One
 * statement per project, inside the caller's project scope, never one per level. The API reads the catalogue only
 * through the views it is granted (`bim.api_source_item`, `bim.api_source_view`) and `bim.source_version`.
 *
 * For each live model of the project with a current version (`ready`):
 * - **read**: the source version of that current version (`bim.source_version` of the model's file, by its external
 *   id) has `detail_read_at`: P2-39 read its views and levels to the end. Only then can "no 2D view" be said. A
 *   version the source took away and gave back (Q612) has it cleared, so its floors say `not_read_yet` until it is
 *   read again.
 * - **the links**: the live links of the model's live file, to a 2D view of it. A link belongs to the current version
 *   when the view's last-seen version is live and is that version or one of the file with a strictly greater number
 *   (`seenInCurrentOrNewer`): the worker makes and keeps links only from the version the viewer opens (Q614), and a
 *   newer version that is read in part moves `last_seen_version_id` on before it becomes current (review M1). A view
 *   last seen only in an older version, in a retired one or in another one with the same number is not in this one.
 *   The view's own `retired_at` is not a condition (P2-50b review L1): the link's own `retired_at` and the version
 *   the view was last seen in decide.
 *
 * A link whose stored view the contract cannot carry as stored (no `kind`, Q501 and Q591; a guid over 100 or a name
 * over 255 characters) is left out and logged, at most once an hour per level (Q673): one bad row must not fail the
 * whole list. The level then answers like a level with no link.
 */
@Injectable()
export class PostgresPlanLinkReader implements PlanLinkReader {
  private readonly logger = new Logger(PostgresPlanLinkReader.name);
  private readonly warnings = new OncePerInterval();

  constructor(@Inject(DB) private readonly db: Database) {}

  async plansOfProject(access: AccessContext, projectId: string): Promise<PlanLinks> {
    const rows = await withProjectScope(
      this.db
        .selectFrom('bim.model as m')
        .innerJoin('bim.model_version as mv', (join) =>
          join
            .onRef('mv.model_id', '=', 'm.id')
            .on('mv.status', '=', CURRENT_VERSION_STATUS)
            .on('mv.delivery', 'in', CURRENT_VERSION_DELIVERIES),
        )
        // The model's file, as far as the API may see it: a file of the same Nexus project with the model's id. The
        // project is also given as a value, here and on the views below: the two views are security barriers, and
        // only a condition on a value (uuid `=` is leakproof) is pushed into them, so they read the project's
        // files by index and not the whole catalogue (P2-50b review L4).
        .leftJoin('bim.api_source_item as i', (join) =>
          join
            .on('i.project_id', '=', projectId)
            .onRef('i.project_id', '=', 'm.project_id')
            .onRef('i.external_id', '=', 'm.external_id')
            .on('i.retired_at', 'is', null),
        )
        // The source version that the current version shows.
        .leftJoin('bim.source_version as cur', (join) =>
          join
            .onRef('cur.source_item_id', '=', 'i.id')
            .onRef('cur.external_id', '=', 'mv.source_version_id'),
        )
        .leftJoin('bim.floor_plan as f', (join) =>
          join
            .onRef('f.project_id', '=', 'm.project_id')
            .onRef('f.source_item_id', '=', 'cur.source_item_id')
            .on('f.retired_at', 'is', null),
        )
        .leftJoin('bim.api_source_view as v', (join) =>
          join
            .onRef('v.id', '=', 'f.source_view_id')
            .onRef('v.source_item_id', '=', 'f.source_item_id')
            .onRef('v.project_id', '=', 'f.project_id')
            .on('v.project_id', '=', projectId)
            .on('v.dimension', '=', '2d'),
        )
        .leftJoin('bim.source_version as seen', (join) =>
          join
            .onRef('seen.id', '=', 'v.last_seen_version_id')
            .onRef('seen.source_item_id', '=', 'v.source_item_id')
            .on('seen.retired_at', 'is', null),
        )
        .where('m.project_id', '=', projectId)
        .where('m.retired_at', 'is', null)
        .where('m.building_id', 'is not', null),
      access,
      'm.project_id',
    )
      .select([
        'm.id as model_id',
        'mv.id as version_id',
        'cur.id as current_id',
        'cur.version_no as current_no',
        'cur.detail_read_at as read_at',
        'f.level_id',
        'v.external_id as viewable_guid',
        'v.name as view_name',
        'v.kind as view_kind',
        'seen.id as seen_id',
        'seen.version_no as seen_no',
      ])
      .orderBy('f.level_id')
      .execute();

    const readVersionIds = new Set<string>();
    const byLevelId = new Map<string, LevelPlan>();
    for (const row of rows) {
      if (row.read_at !== null) readVersionIds.add(row.version_id);
      if (
        row.level_id === null ||
        row.viewable_guid === null ||
        row.view_name === null ||
        !seenInCurrentOrNewer(row)
      ) {
        continue;
      }
      if (
        !isPlanKind(row.view_kind) ||
        row.viewable_guid.length < 1 ||
        row.viewable_guid.length > VIEWABLE_GUID_MAX ||
        row.view_name.length > LEVEL_PLAN_NAME_MAX
      ) {
        if (this.warnings.allow(row.level_id)) {
          // The level id and the names of the fields only, never a value.
          this.logger.warn(
            `Level ${row.level_id}: plan link not answered, its view does not fit the contract (kind, viewableGuid or name)`,
          );
        }
        continue;
      }
      // One live link per level (floor_plan_level_live_uq), so the first is the only one.
      if (byLevelId.has(row.level_id)) continue;
      byLevelId.set(row.level_id, {
        modelId: row.model_id,
        versionId: row.version_id,
        viewableGuid: row.viewable_guid,
        name: row.view_name,
        role: '2d',
        kind: row.view_kind,
      });
    }
    return { readVersionIds, byLevelId };
  }
}
