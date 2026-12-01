import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict } from '../../common/http/problem-code.js';
import type {
  AdminProjectAccess,
  AdminProjectAccessCreate,
  AdminProjectAccessListQuery,
} from '@nexus/shared';
import { sql, type RawBuilder } from 'kysely';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { DB } from '../../common/db/database.module.js';
import { AccessChangedBus } from './access-changed.js';
import { adminWrite } from '../../common/db/admin-write.js';
import { clip, decodeCursor, encodeCursor, isoTs, isUuid, usersSeenInGroup } from './support.js';

interface AccessRow {
  id: string;
  project_id: string;
  project_name: string;
  project_code: string | null;
  project_retired: boolean;
  user_id: string | null;
  user_display_name: string | null;
  user_email: string | null;
  group_id: string | null;
  group_name: string | null;
  granted_by: string | null;
  granted_at: string;
}

const COLUMNS = sql`
  pa.id, pa.project_id, p.name AS project_name, p.code AS project_code,
  (p.retired_at IS NOT NULL) AS project_retired,
  pa.user_id, u.display_name AS user_display_name, u.email AS user_email,
  pa.entra_group_id::text AS group_id,
  (SELECT min(gr.group_name) FROM access.group_role gr WHERE gr.entra_group_id = pa.entra_group_id)
    AS group_name,
  pa.granted_by, ${isoTs('pa.granted_at')} AS granted_at`;

const FROM = sql`access.project_access pa
  JOIN core.project p ON p.id = pa.project_id
  LEFT JOIN access.app_user u ON u.id = pa.user_id`;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function toItem(row: AccessRow): AdminProjectAccess {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name.slice(0, 600),
    projectCode: clip(row.project_code),
    projectRetired: row.project_retired,
    subjectType: row.user_id ? 'user' : 'group',
    userId: row.user_id,
    userDisplayName: clip(row.user_display_name),
    userEmail: clip(row.user_email),
    groupId: row.group_id,
    groupName: clip(row.group_name),
    grantedBy: row.granted_by,
    grantedAt: row.granted_at,
  };
}

/**
 * Project assignment: which projects a user or an Entra group may see (access.project_access, R-60).
 * Roles with `all_projects` see every project regardless. A grant needs a project that exists and is
 * not retired (404 otherwise); revoking one for a project that has since been retired is allowed.
 *
 * Admin-wide data (see AdminUsersRepository): withProjectScope does not apply.
 */
@Injectable()
export class AdminProjectAccessRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
    private readonly bus: AccessChangedBus,
  ) {}

  async list(
    query: Pick<
      AdminProjectAccessListQuery,
      'projectId' | 'userId' | 'groupId' | 'limit' | 'cursor'
    >,
  ): Promise<{ items: AdminProjectAccess[]; next: string | null }> {
    const where: RawBuilder<unknown>[] = [];
    if (query.projectId) where.push(sql`pa.project_id = ${query.projectId}::uuid`);
    if (query.userId) where.push(sql`pa.user_id = ${query.userId}::uuid`);
    if (query.groupId) where.push(sql`pa.entra_group_id = ${query.groupId}::uuid`);
    if (query.cursor) {
      const after = decodeCursor(query.cursor, {
        value: (v) => TIMESTAMP.test(v) && Number.isFinite(Date.parse(v)),
        id: isUuid,
      });
      where.push(sql`(pa.granted_at, pa.id) < (${after.value}::timestamptz, ${after.id}::uuid)`);
    }
    const condition = where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``;
    const { rows } = await sql<AccessRow>`
      SELECT ${COLUMNS} FROM ${FROM} ${condition}
      ORDER BY pa.granted_at DESC, pa.id DESC LIMIT ${query.limit + 1}`.execute(this.db);

    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toItem),
      next: rows.length > query.limit && last ? encodeCursor(last.granted_at, last.id) : null,
    };
  }

  private async find(id: string, executor: Database): Promise<AdminProjectAccess | null> {
    const { rows } = await sql<AccessRow>`
      SELECT ${COLUMNS} FROM ${FROM} WHERE pa.id = ${id}::uuid`.execute(executor);
    return rows[0] ? toItem(rows[0]) : null;
  }

  /** 404 for a missing or retired project or a missing user; 409 if the grant already exists. */
  async grant(
    input: AdminProjectAccessCreate,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminProjectAccess> {
    const groupId = input.groupId?.toLowerCase();
    const subjectType = input.userId ? 'user' : 'group';
    const subjectId = input.userId ?? groupId;
    if (!subjectId) throw new Error('a grant needs a user or a group'); // the zod schema prevents this

    const { item, userIds } = await adminWrite(
      this.db.transaction().execute(async (trx) => {
        const project = await trx
          .selectFrom('core.project')
          .select('id')
          .where('id', '=', input.projectId)
          .where('retired_at', 'is', null)
          // Shared lock: the project cannot be retired between this check and the insert.
          .forShare()
          .executeTakeFirst();
        if (!project) throw new NotFoundException();
        if (input.userId) {
          const user = await trx
            .selectFrom('access.app_user')
            .select('id')
            .where('id', '=', input.userId)
            .executeTakeFirst();
          if (!user) throw new NotFoundException();
        }
        // ON CONFLICT without a target covers both partial unique indexes (project+user, project+group).
        const inserted = await trx
          .insertInto('access.project_access')
          .values({
            project_id: input.projectId,
            user_id: input.userId ?? null,
            entra_group_id: groupId ?? null,
            granted_by: actorUserId,
          })
          .onConflict((oc) => oc.doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!inserted)
          throw conflict(
            'project_access_exists',
            'This project is already granted to the subject.',
          );
        await this.audit.record(
          {
            action: 'access.project_assignment_changed',
            target: { type: 'project', id: input.projectId },
            details: {
              change: 'granted',
              subjectType,
              subjectId,
              projectId: input.projectId,
              before: null,
              after: { accessId: inserted.id },
            },
          },
          ctx,
          trx,
        );
        const item = await this.find(inserted.id, trx);
        if (!item) throw new Error('grant vanished inside its own transaction');
        return {
          item,
          userIds: input.userId ? [input.userId] : await usersSeenInGroup(trx, subjectId),
        };
      }),
    );
    this.bus.emit({
      action: 'access.project_assignment_changed',
      userIds,
      projectIds: [input.projectId],
      ...(groupId ? { groupId } : {}),
    });
    return item;
  }

  /** 404 if there is no such grant. */
  async revoke(id: string, ctx: AuditContext): Promise<void> {
    const event = await adminWrite(
      this.db.transaction().execute(async (trx) => {
        const deleted = await trx
          .deleteFrom('access.project_access')
          .where('id', '=', id)
          .returning(['project_id', 'user_id', 'entra_group_id'])
          .executeTakeFirst();
        if (!deleted) throw new NotFoundException();
        const subjectType = deleted.user_id ? 'user' : 'group';
        const subjectId = deleted.user_id ?? deleted.entra_group_id;
        if (!subjectId) throw new Error('a grant has a user or a group'); // CHECK constraint
        await this.audit.record(
          {
            action: 'access.project_assignment_changed',
            target: { type: 'project', id: deleted.project_id },
            details: {
              change: 'revoked',
              subjectType,
              subjectId,
              projectId: deleted.project_id,
              before: { accessId: id },
              after: null,
            },
          },
          ctx,
          trx,
        );
        return {
          projectId: deleted.project_id,
          groupId: deleted.entra_group_id,
          userIds: deleted.user_id ? [deleted.user_id] : await usersSeenInGroup(trx, subjectId),
        };
      }),
    );
    this.bus.emit({
      action: 'access.project_assignment_changed',
      userIds: event.userIds,
      projectIds: [event.projectId],
      ...(event.groupId ? { groupId: event.groupId } : {}),
    });
  }
}
