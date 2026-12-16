import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict } from '../../common/http/problem-code.js';
import {
  parseAssetIdsFilter,
  type AdminAsset,
  type AdminAssetListQuery,
  type AdminDistrict,
  type AdminProjectAssetsAssign,
  type AdminProjectAssetsResult,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { adminWrite } from '../../common/db/admin-write.js';
import { AccessChangedBus } from '../admin-access/access-changed.js';
import { decodeCursor, encodeCursor, isUuid } from '../admin-access/support.js';
import { escapeLike } from '../projects/projects.repository.js';
import { assertNotRetired, lockProject } from './support.js';

const clip = (value: string | null): string | null => (value === null ? null : value.slice(0, 600));

/**
 * The assets of the admin assignment screen (R-63) and the assign / unassign changes.
 *
 * An asset is assigned by setting `core.asset.project_id`. Its building, level and zone belong to the project it
 * was in (composite foreign keys), so a move clears them. A source never overwrites the assignment silently
 * (ADR 0012 section 4.2). The linking to-do items of the assets (entity_type `asset`) are resolved when an asset
 * is assigned and reopened when it is unassigned. Every query goes through withProjectScope with
 * `includeUnlinked`, the one place that may see assets without a project (docs/06 decision 8).
 */
@Injectable()
export class AdminProjectAssetsRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
    private readonly bus: AccessChangedBus,
  ) {}

  async listAssets(
    access: AccessContext,
    query: AdminAssetListQuery,
  ): Promise<{ items: AdminAsset[]; next: string | null }> {
    let qb = withProjectScope(
      this.db
        .selectFrom('core.asset as a')
        .leftJoin('core.project as p', 'p.id', 'a.project_id')
        .select([
          'a.id',
          'a.name',
          'a.kind',
          'a.source_system',
          'a.external_id',
          'a.source_type_name',
          'a.project_id',
          'p.name as project_name',
          sql<boolean>`(a.retired_at IS NOT NULL)`.as('retired'),
        ]),
      access,
      'a.project_id',
      { includeUnlinked: true },
    );
    if (query.ids) qb = qb.where('a.id', 'in', parseAssetIdsFilter(query.ids) ?? []);
    if (query.projectId) qb = qb.where('a.project_id', '=', query.projectId);
    if (query.unassigned === 'true') qb = qb.where('a.project_id', 'is', null);
    if (query.unassigned === 'false') qb = qb.where('a.project_id', 'is not', null);
    if (query.kind) qb = qb.where('a.kind', '=', query.kind);
    if (query.includeRetired !== 'true') qb = qb.where('a.retired_at', 'is', null);
    if (query.q) {
      qb = qb.where(sql<boolean>`a.name ILIKE ${`%${escapeLike(query.q)}%`} ESCAPE '\\'`);
    }
    if (query.cursor) {
      const after = decodeCursor(query.cursor, { value: () => true, id: isUuid });
      qb = qb.where(sql<boolean>`(a.name, a.id) > (${after.value}::text, ${after.id}::uuid)`);
    }
    const rows = await qb
      .orderBy('a.name')
      .orderBy('a.id')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        name: r.name.slice(0, 600),
        kind: r.kind as AdminAsset['kind'],
        sourceSystem: r.source_system,
        externalId: r.external_id,
        sourceTypeName: clip(r.source_type_name),
        projectId: r.project_id,
        projectName: clip(r.project_name),
        retired: r.retired,
      })),
      next: rows.length > query.limit && last ? encodeCursor(last.name, last.id) : null,
    };
  }

  async listDistricts(): Promise<AdminDistrict[]> {
    const rows = await this.db
      .selectFrom('core.district')
      .select(['id', 'name', 'emirate'])
      .orderBy('name')
      .orderBy('emirate')
      .orderBy('id')
      .execute();
    return rows.map((r) => ({ id: r.id, name: r.name.slice(0, 600), emirate: clip(r.emirate) }));
  }

  /** The assets by id inside the caller's scope (unassigned ones included), locked; 404 when any id is not found. */
  private async lockAssets(trx: Database, access: AccessContext, assetIds: string[]) {
    const rows = await withProjectScope(
      trx
        .selectFrom('core.asset as a')
        .select([
          'a.id',
          'a.project_id',
          'a.building_id',
          'a.level_id',
          'a.zone_id',
          sql<boolean>`(a.retired_at IS NOT NULL)`.as('retired'),
        ])
        .where('a.id', 'in', assetIds)
        // One lock order for every caller (by id), so two overlapping calls cannot deadlock on each other.
        .orderBy('a.id')
        .forUpdate(),
      access,
      'a.project_id',
      { includeUnlinked: true },
    ).execute();
    if (rows.length !== assetIds.length) throw new NotFoundException('Asset not found.');
    return rows;
  }

  /**
   * Assign assets to the project. All or nothing: 404 when any id is unknown or out of scope, 409 for a retired
   * project or a retired asset. Assets already in the project are reported as unchanged and not audited.
   *
   * `expectedProjects` is compared with the locked rows, so a move that commits while this call waits for the lock is
   * seen. It comes after the 404, and the 409 names nothing, so it tells only about assets the caller can see.
   */
  async assign(
    access: AccessContext,
    projectId: string,
    { assetIds, expectedProjects = [] }: AdminProjectAssetsAssign,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminProjectAssetsResult> {
    const outcome = await this.inTransaction(async (trx) => {
      assertNotRetired(await lockProject(trx, projectId));
      const rows = await this.lockAssets(trx, access, assetIds);
      const toChange = rows.filter((r) => r.project_id !== projectId);
      if (toChange.some((r) => r.retired)) {
        throw conflict('asset_retired', 'A retired asset cannot be assigned to a project.');
      }
      const expected = new Map(expectedProjects.map((e) => [e.assetId, e.projectId]));
      if (toChange.some((r) => expected.has(r.id) && expected.get(r.id) !== r.project_id)) {
        throw conflict(
          'asset_project_changed',
          'At least one asset is no longer in the expected project. Nothing was changed.',
        );
      }
      const changed = toChange.map((r) => r.id);
      const unchanged = rows.filter((r) => r.project_id === projectId).map((r) => r.id);
      if (changed.length === 0) return { result: { changed, unchanged }, projects: [] };

      await trx
        .updateTable('core.asset')
        .set({ project_id: projectId, building_id: null, level_id: null, zone_id: null })
        .where('id', 'in', changed)
        .execute();
      const resolved = await sql<{ id: string }>`
        UPDATE integration.link_todo t
           SET status = 'linked', resolved_by = ${actorUserId}::uuid, resolved_at = now()
          FROM core.asset a
         WHERE a.id = ANY (${changed}::uuid[])
           AND t.entity_type = 'asset' AND t.source_system = a.source_system
           AND t.external_id = a.external_id AND t.status = 'open'
        RETURNING t.id`.execute(trx);

      const fromProjects = [
        ...new Set(toChange.map((r) => r.project_id).filter((id): id is string => id !== null)),
      ];
      await this.audit.record(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: projectId },
          details: {
            change: 'assets_assigned',
            projectId,
            assetIds: changed,
            before: {
              fromProjectIds: fromProjects,
              withoutProject: toChange.filter((r) => r.project_id === null).length,
              placements: placementsOf(toChange),
            },
            after: { projectId, count: changed.length, resolvedLinkTodos: resolved.rows.length },
          },
        },
        ctx,
        trx,
      );
      return { result: { changed, unchanged }, projects: [projectId, ...fromProjects] };
    });
    this.notify(outcome.projects);
    return outcome.result;
  }

  /**
   * Runs one change; a deadlock with another admin call (40P01), a statement timeout (57014) or a lock that was not
   * available (55P03) is a 409 the client can retry (adminWrite).
   */
  private async inTransaction<T>(work: (trx: Database) => Promise<T>): Promise<T> {
    return adminWrite(this.db.transaction().execute(work));
  }

  /** After commit: the live groups of the projects an asset left or joined must be re-evaluated (docs/08 section 4). */
  private notify(projectIds: string[]): void {
    if (projectIds.length > 0) {
      this.bus.emit({ action: 'admin.project_changed', userIds: [], projectIds });
    }
  }

  /**
   * Take assets out of the project (their project becomes null; they are not deleted). 404 when any id is unknown
   * or out of scope; assets that are not in this project are reported as unchanged.
   */
  async unassign(
    access: AccessContext,
    projectId: string,
    assetIds: string[],
    ctx: AuditContext,
  ): Promise<AdminProjectAssetsResult> {
    const outcome = await this.inTransaction(async (trx) => {
      await lockProject(trx, projectId);
      const rows = await this.lockAssets(trx, access, assetIds);
      const changed = rows.filter((r) => r.project_id === projectId).map((r) => r.id);
      const unchanged = rows.filter((r) => r.project_id !== projectId).map((r) => r.id);
      if (changed.length === 0) return { result: { changed, unchanged }, projects: [] };

      await trx
        .updateTable('core.asset')
        .set({ project_id: null, building_id: null, level_id: null, zone_id: null })
        .where('id', 'in', changed)
        .execute();
      const reopened = await sql<{ id: string }>`
        UPDATE integration.link_todo t
           SET status = 'open', resolved_by = NULL, resolved_at = NULL
          FROM core.asset a
         WHERE a.id = ANY (${changed}::uuid[])
           AND t.entity_type = 'asset' AND t.source_system = a.source_system
           AND t.external_id = a.external_id AND t.status = 'linked'
        RETURNING t.id`.execute(trx);
      await this.audit.record(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: projectId },
          details: {
            change: 'assets_unassigned',
            projectId,
            assetIds: changed,
            before: {
              projectId,
              count: changed.length,
              placements: placementsOf(rows.filter((r) => r.project_id === projectId)),
            },
            after: { projectId: null, reopenedLinkTodos: reopened.rows.length },
          },
        },
        ctx,
        trx,
      );
      return { result: { changed, unchanged }, projects: [projectId] };
    });
    this.notify(outcome.projects);
    return outcome.result;
  }
}

/** The building, level and zone the rows had: a move clears them by design (docs/06), so the audit keeps them. */
function placementsOf(
  rows: {
    id: string;
    building_id: string | null;
    level_id: string | null;
    zone_id: string | null;
  }[],
) {
  return rows
    .filter((r) => r.building_id || r.level_id || r.zone_id)
    .map((r) => ({
      assetId: r.id,
      buildingId: r.building_id,
      levelId: r.level_id,
      zoneId: r.zone_id,
    }));
}
