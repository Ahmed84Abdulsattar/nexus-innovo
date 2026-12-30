import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict, unprocessableWithCode } from '../../common/http/problem-code.js';
import {
  isSiteLinkSource,
  type AdminProjectSource,
  type AdminProjectSourceCreate,
  type AdminProjectSourceUnlink,
  type AdminProjectSourceUpdate,
} from '@nexus/shared';
import { sql } from 'kysely';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { adminWrite } from '../../common/db/admin-write.js';
import { isoTs } from '../admin-access/support.js';
import { assertNotRetired, lockProject, lockProjectIdentity } from './support.js';

/** The site name out of a to-do payload, or null. */
function payloadName(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const name = (payload as Record<string, unknown>)['name'];
  return typeof name === 'string' ? name.slice(0, 200) : null;
}

const clip = (value: string | null): string | null => (value === null ? null : value.slice(0, 600));

/**
 * Every link column, plus the site as the source last listed it (`ss`, D21-06), for comparison with the project. Only a
 * link in force gets the record: an unlinked (history) row says nothing about the site today, which may now belong to
 * another project (Q67 rule, docs/08 section 4; D21-06g security review M1), so its `sourceSite` is null.
 */
function sourceQuery(db: Database) {
  return db
    .selectFrom('core.project_source as s')
    .leftJoin('core.source_site as ss', (join) =>
      join
        .onRef('ss.source_system', '=', 's.source_system')
        .onRef('ss.external_id', '=', 's.external_id')
        .on('s.unlinked_at', 'is', null),
    )
    .select([
      's.id',
      's.project_id',
      's.source_system',
      's.external_id',
      's.link_method',
      's.feeds_fields',
      's.source_name',
      's.linked_by',
      's.unlinked_by',
      's.unlink_reason',
      isoTs('s.first_seen_at').as('first_seen_at'),
      isoTs('s.last_seen_at').as('last_seen_at'),
      isoTs('s.retired_at').as('retired_at'),
      isoTs('s.linked_at').as('linked_at'),
      isoTs('s.unlinked_at').as('unlinked_at'),
      'ss.id as site_id',
      'ss.name as site_name',
      'ss.site_type_name as site_type_name',
      sql<number | null>`ss.latitude::float8`.as('site_latitude'),
      sql<number | null>`ss.longitude::float8`.as('site_longitude'),
      isoTs('ss.retired_at').as('site_retired_at'),
    ]);
}

type SourceRow = Awaited<ReturnType<ReturnType<typeof sourceQuery>['executeTakeFirstOrThrow']>>;

function toSource(row: SourceRow): AdminProjectSource {
  return {
    id: row.id,
    projectId: row.project_id,
    sourceSystem: row.source_system,
    externalId: row.external_id,
    linkMethod: row.link_method as AdminProjectSource['linkMethod'],
    feedsFields: row.feeds_fields,
    sourceName: clip(row.source_name),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    retiredAt: row.retired_at,
    linkedAt: row.linked_at,
    linkedBy: row.linked_by,
    unlinkedAt: row.unlinked_at,
    unlinkedBy: row.unlinked_by,
    unlinkReason: clip(row.unlink_reason),
    active: row.unlinked_at === null,
    sourceSite: row.site_id === null ? null : toSourceSite(row),
  };
}

/** The site record as stored; the position is a pair or nothing (the table's CHECK, kept here too). */
function toSourceSite(row: SourceRow): NonNullable<AdminProjectSource['sourceSite']> {
  const latitude = row.site_latitude === null ? null : Number(row.site_latitude);
  const longitude = row.site_longitude === null ? null : Number(row.site_longitude);
  const pair = latitude !== null && longitude !== null;
  return {
    name: clip(row.site_name),
    siteTypeName: clip(row.site_type_name),
    latitude: pair ? latitude : null,
    longitude: pair ? longitude : null,
    retiredAt: row.site_retired_at,
  };
}

/**
 * Every link of a project, newest first, history included. `access` null: a read-back of a project this
 * transaction wrote (the guards checked scope); otherwise the project scope applies (CLAUDE.md rule 6).
 */
export async function sourcesOfProject(
  executor: Database,
  projectId: string,
  access: AccessContext | null,
): Promise<AdminProjectSource[]> {
  const base = sourceQuery(executor).where('s.project_id', '=', projectId);
  const scoped = access ? withProjectScope(base, access, 's.project_id') : base;
  const rows = await scoped.orderBy('s.linked_at', 'desc').orderBy('s.id', 'desc').execute();
  return rows.map(toSource);
}

/**
 * Source links of a project (ADR 0012, R-63): link a source site id, change `feeds_fields`, unlink. A link is
 * never deleted; unlinking sets unlinked_at, unlinked_by and the reason. Each change is audited in its own
 * transaction, and resolves or reopens the site's linking to-do item (integration.link_todo).
 * Links are never used for project scope (ADR 0012 section 6), so none of this touches the access cache.
 */
@Injectable()
export class AdminProjectSourcesRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
  ) {}

  /** null when the project does not exist or is out of scope. */
  async list(access: AccessContext, projectId: string): Promise<AdminProjectSource[] | null> {
    const project = await withProjectScope(
      this.db.selectFrom('core.project as p').select('p.id').where('p.id', '=', projectId),
      access,
      'p.id',
    ).executeTakeFirst();
    if (!project) return null;
    return sourcesOfProject(this.db, projectId, access);
  }

  private async find(trx: Database, linkId: string): Promise<AdminProjectSource> {
    return toSource(await sourceQuery(trx).where('s.id', '=', linkId).executeTakeFirstOrThrow());
  }

  /**
   * Link a source site id to a project (also before the source reports it). 404 unknown project; 409 for a
   * retired project, an id that is already actively linked (to this or any project) or a second feeding link;
   * 422 for an unknown or disabled source system, or a source of models (Q723).
   */
  async link(
    projectId: string,
    input: AdminProjectSourceCreate,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminProjectSource> {
    return adminWrite(
      this.db.transaction().execute((trx) => this.linkIn(trx, projectId, input, actorUserId, ctx)),
    );
  }

  /**
   * The body of `link`, inside the caller's transaction, so the insert, the to-do resolution and the audit row
   * live in one place. The linking to-do confirm (S3-02) calls it with `confirmedNameSuggestion`, which is
   * recorded in the audit row. `link_method` is not named: the column default is 'admin' (nexus_api has no
   * INSERT privilege on that column).
   *
   * The caller MUST pass validated input (`adminProjectSourceCreateSchema`, or values the worker wrote). It takes
   * the same advisory lock as the worker's match-or-create (taking it twice in a transaction is harmless), so a
   * link and a worker decision about one site never interleave.
   */
  async linkIn(
    trx: Database,
    projectId: string,
    input: AdminProjectSourceCreate,
    actorUserId: string,
    ctx: AuditContext,
    options: { confirmedNameSuggestion?: boolean } = {},
  ): Promise<AdminProjectSource> {
    {
      await lockProjectIdentity(trx);
      const project = await lockProject(trx, projectId);
      assertNotRetired(project);

      const system = await trx
        .selectFrom('core.source_system')
        .select(['code', 'enabled'])
        .where('code', '=', input.sourceSystem)
        .executeTakeFirst();
      if (!system || !system.enabled) {
        throw unprocessableWithCode(
          'source_system_unavailable',
          `The source system "${input.sourceSystem}" does not exist or is not enabled.`,
        );
      }
      // A source of models (the model registry, the model source) has no sites: nothing would ever read the link
      // (P2-50c F3, Q723). The model source's projects are linked by the project code.
      if (!isSiteLinkSource(system.code)) {
        throw unprocessableWithCode(
          'source_system_not_linkable',
          `The source system "${input.sourceSystem}" holds models, not sites: it is never linked to a project by hand.`,
        );
      }
      if (input.feedsFields) await this.assertNoOtherFeed(trx, projectId, null);

      // The worker may already have reported this site: its linking to-do item holds what it reported.
      const todo = await trx
        .selectFrom('integration.link_todo')
        .select(['id', 'payload', 'status', 'created_at'])
        .where('source_system', '=', input.sourceSystem)
        .where('entity_type', '=', 'site')
        .where('external_id', '=', input.externalId)
        .forUpdate()
        .executeTakeFirst();

      const inserted = await trx
        .insertInto('core.project_source')
        .values({
          project_id: projectId,
          source_system: input.sourceSystem,
          external_id: input.externalId,
          feeds_fields: input.feedsFields,
          linked_by: actorUserId,
          ...(todo
            ? {
                first_seen_at: todo.created_at,
                // Only the site as the worker reported it: id and name, nothing else of the to-do payload.
                source_payload: JSON.stringify({
                  externalId: input.externalId,
                  name: payloadName(todo.payload),
                }),
              }
            : {}),
        })
        // Only the "one active link per source id" index can conflict here (the feeding link was checked above).
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!inserted) {
        throw conflict(
          'source_already_linked',
          'This source id is already linked to a project. Unlink it first.',
        );
      }

      let resolvedTodo = false;
      if (todo && todo.status !== 'linked') {
        await trx
          .updateTable('integration.link_todo')
          .set({ status: 'linked', resolved_by: actorUserId, resolved_at: sql<Date>`now()` })
          .where('id', '=', todo.id)
          .execute();
        resolvedTodo = true;
      }

      const link = await this.find(trx, inserted.id);
      await this.audit.record(
        {
          action: 'admin.project_changed',
          target: { type: 'project', id: projectId },
          details: {
            change: 'source_linked',
            projectId,
            linkId: link.id,
            sourceSystem: link.sourceSystem,
            externalId: link.externalId,
            before: null,
            after: {
              feedsFields: link.feedsFields,
              linkMethod: link.linkMethod,
              resolvedLinkTodo: resolvedTodo,
              ...(options.confirmedNameSuggestion ? { confirmedNameSuggestion: true } : {}),
            },
          },
        },
        ctx,
        trx,
      );
      return link;
    }
  }

  /** 404 unknown project or link; 409 for an unlinked link or when another link of the project already feeds its fields. */
  async update(
    projectId: string,
    linkId: string,
    input: AdminProjectSourceUpdate,
    ctx: AuditContext,
  ): Promise<AdminProjectSource> {
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        await lockProject(trx, projectId);
        const current = await this.lockLink(trx, projectId, linkId);
        if (current.unlinked_at !== null) {
          throw conflict('source_link_unlinked', 'The link is already unlinked.');
        }
        if (current.feeds_fields === input.feedsFields) return this.find(trx, linkId);
        if (input.feedsFields) await this.assertNoOtherFeed(trx, projectId, linkId);

        await trx
          .updateTable('core.project_source')
          .set({ feeds_fields: input.feedsFields })
          .where('id', '=', linkId)
          .execute();
        await this.audit.record(
          {
            action: 'admin.project_changed',
            target: { type: 'project', id: projectId },
            details: {
              change: 'source_updated',
              projectId,
              linkId,
              sourceSystem: current.source_system,
              externalId: current.external_id,
              before: { feedsFields: current.feeds_fields },
              after: { feedsFields: input.feedsFields },
            },
          },
          ctx,
          trx,
        );
        return this.find(trx, linkId);
      }),
    );
  }

  /**
   * Unlink: sets unlinked_at / unlinked_by / the reason and `feeds_fields = false`; never deletes. The site's
   * linking to-do item goes back to `open`. Assets, events and history stay where they are (ADR 0012 section 4.3).
   * 404 unknown project or link; 409 when it is already unlinked.
   */
  async unlink(
    projectId: string,
    linkId: string,
    input: AdminProjectSourceUnlink,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminProjectSource> {
    return adminWrite(
      this.db.transaction().execute(async (trx) => {
        await lockProject(trx, projectId);
        const current = await this.lockLink(trx, projectId, linkId);
        if (current.unlinked_at !== null) {
          throw conflict('source_link_unlinked', 'The link is already unlinked.');
        }
        await trx
          .updateTable('core.project_source')
          .set({
            unlinked_at: sql<Date>`now()`,
            unlinked_by: actorUserId,
            unlink_reason: input.reason ?? null,
            feeds_fields: false,
          })
          .where('id', '=', linkId)
          .execute();
        const reopened = await trx
          .updateTable('integration.link_todo')
          .set({ status: 'open', resolved_by: null, resolved_at: null })
          .where('source_system', '=', current.source_system)
          .where('entity_type', '=', 'site')
          .where('external_id', '=', current.external_id)
          .where('status', '=', 'linked')
          .returning('id')
          .execute();
        await this.audit.record(
          {
            action: 'admin.project_changed',
            target: { type: 'project', id: projectId },
            details: {
              change: 'source_unlinked',
              projectId,
              linkId,
              sourceSystem: current.source_system,
              externalId: current.external_id,
              before: { active: true, feedsFields: current.feeds_fields },
              after: {
                active: false,
                reason: input.reason ?? null,
                reopenedLinkTodo: reopened.length > 0,
              },
            },
          },
          ctx,
          trx,
        );
        return this.find(trx, linkId);
      }),
    );
  }

  private async lockLink(trx: Database, projectId: string, linkId: string) {
    const link = await trx
      .selectFrom('core.project_source')
      .select(['id', 'source_system', 'external_id', 'feeds_fields', 'unlinked_at'])
      .where('id', '=', linkId)
      .where('project_id', '=', projectId)
      .forUpdate()
      .executeTakeFirst();
    if (!link) throw new NotFoundException('Source link not found.');
    return link;
  }

  /** 409 when another link of the project (in force) already feeds its fields: switch that one off first. */
  private async assertNoOtherFeed(
    trx: Database,
    projectId: string,
    exceptLinkId: string | null,
  ): Promise<void> {
    const other = await trx
      .selectFrom('core.project_source')
      .select('id')
      .where('project_id', '=', projectId)
      .where('feeds_fields', '=', true)
      .where(sql<boolean>`(${exceptLinkId}::uuid IS NULL OR id <> ${exceptLinkId}::uuid)`)
      .executeTakeFirst();
    if (other) {
      throw conflict(
        'source_feed_taken',
        'Another link of this project already feeds its fields. Switch that one off first.',
      );
    }
  }
}
