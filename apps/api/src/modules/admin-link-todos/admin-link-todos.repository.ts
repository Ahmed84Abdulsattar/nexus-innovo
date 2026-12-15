import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict, unprocessableWithCode } from '../../common/http/problem-code.js';
import type {
  AdminLinkTodo,
  AdminLinkTodoConfirmResult,
  AdminLinkTodoListQuery,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { decodeCursor, encodeCursor, isoTs } from '../admin-access/support.js';
import { escapeLike } from '../projects/projects.repository.js';
import { assertNotRetired, lockProject, lockProjectIdentity } from '../admin-projects/support.js';
import { adminWrite } from '../../common/db/admin-write.js';
import { AdminProjectSourcesRepository } from '../admin-projects/admin-project-sources.repository.js';

const clip = (value: string | null): string | null => (value === null ? null : value.slice(0, 600));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function todoQuery(db: Database) {
  return db
    .selectFrom('integration.link_todo as t')
    .select([
      't.id',
      't.source_system',
      't.entity_type',
      't.external_id',
      't.status',
      't.suggested_project_id',
      't.resolved_by',
      't.payload',
      isoTs('t.created_at').as('created_at'),
      isoTs('t.resolved_at').as('resolved_at'),
    ]);
}

type TodoRow = Awaited<ReturnType<ReturnType<typeof todoQuery>['executeTakeFirstOrThrow']>>;

function payloadText(payload: unknown, key: string): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'string' ? clip(value) : null;
}

function payloadNumber(payload: unknown, key: string, min: number, max: number): number | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const value = (payload as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : null;
}

/**
 * The site's position as the worker's payload holds it (D21-06f writes `latitude` and `longitude` as reported). Both
 * or neither: a lone or out-of-range coordinate gives null for both, never half a position.
 */
function payloadPosition(payload: unknown): { latitude: number | null; longitude: number | null } {
  const latitude = payloadNumber(payload, 'latitude', -90, 90);
  const longitude = payloadNumber(payload, 'longitude', -180, 180);
  return latitude === null || longitude === null
    ? { latitude: null, longitude: null }
    : { latitude, longitude };
}

/** True only for the JSON value `true`: a missing or malformed flag is false, so it never fails the list. */
function payloadFlag(payload: unknown, key: string): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as Record<string, unknown>)[key] === true
  );
}

function toTodo(row: TodoRow): AdminLinkTodo {
  const candidates =
    typeof row.payload === 'object' && row.payload !== null
      ? (row.payload as Record<string, unknown>)['candidateProjectIds']
      : undefined;
  // Type, position and recordRetired belong to sites only (the other kinds never carry them, whatever their payload
  // holds).
  const isSite = row.entity_type === 'site';
  const position = isSite ? payloadPosition(row.payload) : { latitude: null, longitude: null };
  return {
    id: row.id,
    sourceSystem: row.source_system.slice(0, 600),
    entityType: row.entity_type as AdminLinkTodo['entityType'],
    externalId: row.external_id.slice(0, 600),
    reason: payloadText(row.payload, 'reason'),
    name: payloadText(row.payload, 'name'),
    suggestedProjectId: row.suggested_project_id,
    // Filled by withProjectNames through the scoped read (L6), like candidateProjects.
    suggestedProjectName: null,
    candidateProjectIds: Array.isArray(candidates)
      ? candidates.filter((c): c is string => typeof c === 'string' && UUID.test(c)).slice(0, 20)
      : [],
    siteTypeName: isSite ? payloadText(row.payload, 'siteTypeName') : null,
    latitude: position.latitude,
    longitude: position.longitude,
    recordRetired: isSite && payloadFlag(row.payload, 'recordRetired'),
    status: row.status as AdminLinkTodo['status'],
    resolvedBy: row.resolved_by,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
  };
}

/**
 * The linking to-do (S3-02, ADR 0012 section 4.3): list the items the worker could not link, confirm a suggested
 * exact-name match, or dismiss an item. Every change is audited in the same transaction. Nothing is deleted.
 *
 * Confirming links through the same rules as `POST /admin/projects/{id}/sources` (link_method `admin`,
 * `feeds_fields` false, the site's source payload kept, the same audit row), inside the SAME advisory lock the
 * worker takes around match-or-create, so a confirm and a worker run cannot both decide about one site.
 * Assets of the site are placed by the worker's next catalogue run (it resolves the site by identity): an asset's
 * site is only known to the source, not stored on the asset.
 */
@Injectable()
export class AdminLinkTodosRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
    private readonly sources: AdminProjectSourcesRepository,
  ) {}

  /**
   * Adds `suggestedProjectName` and `candidateProjects` (id, name and `retired`, in the order of
   * `candidateProjectIds`) to the items, with ONE scoped read of every project they name (L6). The routes are for
   * all-projects admins only, so the scope never hides a project in practice; it is applied anyway (CLAUDE.md
   * rule 6). A candidate id that names no project (or none in scope) is left out; such a suggestion has no name.
   */
  private async withProjectNames(
    executor: Database,
    access: AccessContext,
    items: AdminLinkTodo[],
  ): Promise<AdminLinkTodo[]> {
    const ids = [
      ...new Set(
        items.flatMap((i) =>
          i.suggestedProjectId === null
            ? i.candidateProjectIds
            : [i.suggestedProjectId, ...i.candidateProjectIds],
        ),
      ),
    ];
    const projects = new Map<string, { name: string; retired: boolean }>();
    if (ids.length > 0) {
      const rows = await withProjectScope(
        executor
          .selectFrom('core.project as p')
          .select(['p.id', 'p.name', sql<boolean>`(p.retired_at IS NOT NULL)`.as('retired')])
          .where('p.id', 'in', ids),
        access,
        'p.id',
      ).execute();
      for (const r of rows) {
        projects.set(r.id, { name: r.name.slice(0, 600), retired: r.retired });
      }
    }
    return items.map((i) => ({
      ...i,
      suggestedProjectName:
        i.suggestedProjectId === null ? null : (projects.get(i.suggestedProjectId)?.name ?? null),
      candidateProjects: i.candidateProjectIds.flatMap((id) => {
        const p = projects.get(id);
        return p === undefined ? [] : [{ id, name: p.name, retired: p.retired }];
      }),
    }));
  }

  async list(
    access: AccessContext,
    query: AdminLinkTodoListQuery,
  ): Promise<{ items: AdminLinkTodo[]; next: string | null }> {
    let qb = todoQuery(this.db);
    if (query.status !== 'all') qb = qb.where('t.status', '=', query.status);
    if (query.entityType) qb = qb.where('t.entity_type', '=', query.entityType);
    if (query.sourceSystem) qb = qb.where('t.source_system', '=', query.sourceSystem);
    if (query.hasSuggestion === 'true') qb = qb.where('t.suggested_project_id', 'is not', null);
    if (query.hasSuggestion === 'false') qb = qb.where('t.suggested_project_id', 'is', null);
    if (query.q) {
      const like = `%${escapeLike(query.q)}%`;
      qb = qb.where(
        sql<boolean>`(t.external_id ILIKE ${like} ESCAPE '\\' OR t.payload->>'name' ILIKE ${like} ESCAPE '\\')`,
      );
    }
    if (query.cursor) {
      const after = decodeCursor(query.cursor, {
        value: (v) => !Number.isNaN(Date.parse(v)),
        id: (i) => UUID.test(i),
      });
      qb = qb.where(
        sql<boolean>`(t.created_at, t.id) > (${after.value}::timestamptz, ${after.id}::uuid)`,
      );
    }
    const rows = await qb
      .orderBy('t.created_at')
      .orderBy('t.id')
      .limit(query.limit + 1)
      .execute();
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: await this.withProjectNames(this.db, access, page.map(toTodo)),
      next: rows.length > query.limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  }

  private async find(trx: Database, access: AccessContext, id: string): Promise<AdminLinkTodo> {
    const item = toTodo(await todoQuery(trx).where('t.id', '=', id).executeTakeFirstOrThrow());
    return (await this.withProjectNames(trx, access, [item]))[0] as AdminLinkTodo;
  }

  /**
   * Accept the suggestion of a `site` item: link the site id to the suggested project as an admin link. 404 for an
   * unknown item; 409 when the item is not open, has no suggestion, the suggestion is no longer usable (the project
   * was retired, renamed, joined by a second project of that name, or already has a link from this source) or the
   * site id was linked meanwhile; 422 for a non-site item or a disabled source system.
   */
  async confirm(
    access: AccessContext,
    id: string,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminLinkTodoConfirmResult> {
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        // The worker's lock: the name candidates below are read after it, so they are what the last holder committed.
        await lockProjectIdentity(trx);
        const todo = await trx
          .selectFrom('integration.link_todo')
          .select([
            'id',
            'source_system',
            'entity_type',
            'external_id',
            'status',
            'payload',
            'suggested_project_id',
            'created_at',
          ])
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!todo) throw new NotFoundException('Link to-do item not found.');
        if (todo.entity_type !== 'site') {
          throw unprocessableWithCode('link_todo_not_site', 'Only a site item can be confirmed.');
        }
        if (todo.status !== 'open') throw conflict('link_todo_not_open', 'The item is not open.');
        const projectId = todo.suggested_project_id;
        if (projectId === null)
          throw conflict('link_todo_no_suggestion', 'The item has no suggested project.');

        const project = await lockProject(trx, projectId);
        assertNotRetired(project);
        await this.assertSuggestionUsable(trx, todo, projectId);

        // The same code path as POST /admin/projects/{id}/sources: system check, insert (link_method defaults to
        // 'admin'; feeds_fields false: a confirmed name match never overwrites an admin's entries), to-do
        // resolution and the source_linked audit row.
        const link = await this.sources.linkIn(
          trx,
          projectId,
          { sourceSystem: todo.source_system, externalId: todo.external_id, feedsFields: false },
          actorUserId,
          ctx,
          { confirmedNameSuggestion: true },
        );
        await this.audit.record(
          {
            action: 'admin.catalogue_changed',
            target: { type: 'link_todo', id },
            details: {
              kind: 'link_todo',
              change: 'resolved',
              before: { status: 'open', suggestedProjectId: projectId },
              after: {
                status: 'linked',
                confirmedNameSuggestion: true,
                projectId,
                linkId: link.id,
                sourceSystem: todo.source_system,
                externalId: todo.external_id,
              },
            },
          },
          ctx,
          trx,
        );
        return { item: await this.find(trx, access, id), link };
      }),
    );
  }

  /**
   * ADR 0012 section 4.1 rule 2 again, under the lock: the suggested project is still the ONLY active project
   * with the site's exact (normalised) name, and it has no active link from this source.
   */
  private async assertSuggestionUsable(
    trx: Database,
    todo: { source_system: string; payload: unknown },
    projectId: string,
  ): Promise<void> {
    const name = payloadText(todo.payload, 'name')?.trim();
    if (!name)
      throw conflict(
        'link_todo_suggestion_stale',
        'The suggestion is no longer valid: the site has no name.',
      );
    const { rows } = await sql<{ id: string; blocked: boolean }>`
      SELECT p.id,
             EXISTS (SELECT 1 FROM core.project_source s
                      WHERE s.project_id = p.id AND s.source_system = ${todo.source_system}
                        AND s.unlinked_at IS NULL) AS blocked
        FROM core.project p
       WHERE p.retired_at IS NULL
         AND core.normalise_name(p.name) = core.normalise_name(${name})`.execute(trx);
    const only = rows.length === 1 ? rows[0] : undefined;
    if (!only || only.id !== projectId || only.blocked) {
      throw conflict(
        'link_todo_suggestion_stale',
        'The suggestion is no longer valid: the exact-name match changed. Link the site from the project instead.',
      );
    }
  }

  /**
   * Dismiss an item (status `ignored`). It blocks automatic linking and creation for the site. The worker reopens
   * it only when the site's link points at a project that was retired, and not again once it was dismissed with
   * that reason. 404 unknown; 409 when it was already linked; dismissing an ignored item again changes nothing.
   */
  async dismiss(
    access: AccessContext,
    id: string,
    reason: string | undefined,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminLinkTodo> {
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        // The worker's lock first: a dismissal and a worker decision about the same site never interleave.
        await lockProjectIdentity(trx);
        const todo = await trx
          .selectFrom('integration.link_todo')
          .select(['id', 'source_system', 'entity_type', 'external_id', 'status'])
          .where('id', '=', id)
          .forUpdate()
          .executeTakeFirst();
        if (!todo) throw new NotFoundException('Link to-do item not found.');
        if (todo.status === 'ignored') return this.find(trx, access, id);
        if (todo.status === 'linked')
          throw conflict('link_todo_already_linked', 'The item is already linked.');
        await trx
          .updateTable('integration.link_todo')
          .set({ status: 'ignored', resolved_by: actorUserId, resolved_at: sql<Date>`now()` })
          .where('id', '=', id)
          .execute();
        await this.audit.record(
          {
            action: 'admin.catalogue_changed',
            target: { type: 'link_todo', id },
            details: {
              kind: 'link_todo',
              change: 'ignored',
              before: { status: 'open' },
              after: {
                status: 'ignored',
                entityType: todo.entity_type,
                sourceSystem: todo.source_system,
                externalId: todo.external_id,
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
}
