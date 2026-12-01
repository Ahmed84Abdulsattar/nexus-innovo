import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict } from '../../common/http/problem-code.js';
import type { AdminGroupRole, AdminGroupRoleCreate, AdminGroupRoleListQuery } from '@nexus/shared';
import { sql, type RawBuilder } from 'kysely';
import { AuditWriter } from '../../common/audit/audit-writer.js';
import type { AuditContext } from '../../common/audit/audit-context.js';
import { DB } from '../../common/db/database.module.js';
import { escapeLike } from '../projects/projects.repository.js';
import { AccessChangedBus } from './access-changed.js';
import { adminWrite } from '../../common/db/admin-write.js';
import {
  type AdminActor,
  assertAdminRemains,
  assertRoleExists,
  clip,
  decodeCursor,
  encodeCursor,
  isAdminRole,
  isoTs,
  LOCKED_CHECK_ISOLATION,
  lockAdminGuard,
  usersSeenInGroup,
} from './support.js';

interface GroupRoleRow {
  group_id: string;
  role_code: string;
  group_name: string | null;
  created_at: string;
  created_by: string | null;
  created_by_name: string | null;
  seen_user_count: number;
  sort_name: string;
  sort_id: string;
}

const COLUMNS = sql`
  gr.entra_group_id::text AS group_id, gr.role_code, gr.group_name,
  ${isoTs('gr.created_at')} AS created_at, gr.created_by, cu.display_name AS created_by_name,
  (SELECT count(*) FROM access.app_user u WHERE u.last_group_ids @> ARRAY[gr.entra_group_id])::int
    AS seen_user_count,
  lower(coalesce(gr.group_name, '')) AS sort_name,
  gr.entra_group_id::text || ':' || gr.role_code AS sort_id`;

const FROM = sql`access.group_role gr LEFT JOIN access.app_user cu ON cu.id = gr.created_by`;

const SORT_ID = /^[0-9a-f-]{36}:[a-z][a-z0-9_]{0,49}$/;

function toItem(row: GroupRoleRow): AdminGroupRole {
  return {
    groupId: row.group_id,
    roleCode: row.role_code,
    groupName: clip(row.group_name),
    createdAt: row.created_at,
    createdBy: row.created_by
      ? { userId: row.created_by, displayName: clip(row.created_by_name) }
      : null,
    seenInToken: row.seen_user_count > 0,
    seenUserCount: row.seen_user_count,
  };
}

/**
 * Entra group to role mappings (access.group_role, R-60). The admin types the group id (from Entra) and
 * an optional name: Nexus has no Graph access to look groups up (ADR 0008). `seenInToken` tells the
 * admin whether any user's last token carried the group, so a group that was never assigned to the
 * application (and so never appears in a token) is visible.
 *
 * Removing the last mapping that gives an admin role is refused with 409 (decision D6), and no change
 * here may leave Nexus without an admin: those changes take the admin-guard lock first (see support.ts).
 */
@Injectable()
export class AdminGroupRolesRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
    private readonly bus: AccessChangedBus,
  ) {}

  async list(
    query: Pick<AdminGroupRoleListQuery, 'q' | 'roleCode' | 'unseen' | 'limit' | 'cursor'>,
  ): Promise<{ items: AdminGroupRole[]; next: string | null }> {
    const where: RawBuilder<unknown>[] = [];
    if (query.q) {
      const pattern = `%${escapeLike(query.q)}%`;
      where.push(
        sql`(gr.group_name ILIKE ${pattern} ESCAPE '\\' OR gr.entra_group_id::text ILIKE ${pattern} ESCAPE '\\')`,
      );
    }
    if (query.roleCode) where.push(sql`gr.role_code = ${query.roleCode}`);
    if (query.unseen !== undefined) {
      const seen = sql`EXISTS (SELECT 1 FROM access.app_user u WHERE u.last_group_ids @> ARRAY[gr.entra_group_id])`;
      where.push(query.unseen === 'true' ? sql`NOT ${seen}` : seen);
    }
    if (query.cursor) {
      const after = decodeCursor(query.cursor, { value: () => true, id: (i) => SORT_ID.test(i) });
      where.push(
        sql`(lower(coalesce(gr.group_name, '')), gr.entra_group_id::text || ':' || gr.role_code) > (${after.value}::text, ${after.id}::text)`,
      );
    }
    const condition = where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``;
    const { rows } = await sql<GroupRoleRow>`
      SELECT ${COLUMNS} FROM ${FROM} ${condition}
      ORDER BY sort_name, sort_id LIMIT ${query.limit + 1}`.execute(this.db);

    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toItem),
      next: rows.length > query.limit && last ? encodeCursor(last.sort_name, last.sort_id) : null,
    };
  }

  async find(
    groupId: string,
    roleCode: string,
    executor: Database = this.db,
  ): Promise<AdminGroupRole | null> {
    const { rows } = await sql<GroupRoleRow>`
      SELECT ${COLUMNS} FROM ${FROM}
      WHERE gr.entra_group_id = ${groupId}::uuid AND gr.role_code = ${roleCode}`.execute(executor);
    return rows[0] ? toItem(rows[0]) : null;
  }

  /** 409 if the mapping exists, 422 for an unknown role. */
  async add(
    input: AdminGroupRoleCreate,
    actorUserId: string,
    ctx: AuditContext,
  ): Promise<AdminGroupRole> {
    const groupId = input.groupId.toLowerCase();
    const { item, userIds } = await adminWrite(
      this.db.transaction().execute(async (trx) => {
        await assertRoleExists(trx, input.roleCode);
        // A second role for a group keeps the name an admin already typed for it.
        const existing = await trx
          .selectFrom('access.group_role')
          .select('group_name')
          .where('entra_group_id', '=', groupId)
          .where('group_name', 'is not', null)
          .orderBy('role_code')
          .executeTakeFirst();
        const groupName = input.groupName ?? existing?.group_name ?? null;
        const inserted = await trx
          .insertInto('access.group_role')
          .values({
            entra_group_id: groupId,
            role_code: input.roleCode,
            group_name: groupName,
            created_by: actorUserId,
          })
          .onConflict((oc) => oc.doNothing())
          .returning('role_code')
          .executeTakeFirst();
        if (!inserted) throw conflict('group_role_exists', 'This group already has this role.');
        await this.audit.record(
          {
            action: 'access.group_role_changed',
            target: { type: 'group', id: groupId },
            details: {
              change: 'added',
              groupId,
              roleCode: input.roleCode,
              before: null,
              after: { roleCode: input.roleCode, groupName },
            },
          },
          ctx,
          trx,
        );
        const item = await this.find(groupId, input.roleCode, trx);
        if (!item) throw new Error('group mapping vanished inside its own transaction');
        return { item, userIds: await usersSeenInGroup(trx, groupId) };
      }),
    );
    this.bus.emit({ action: 'access.group_role_changed', userIds, projectIds: [], groupId });
    return item;
  }

  /** 404 if there is no such mapping; 409 if it is the last mapping that gives an admin role. */
  async remove(
    rawGroupId: string,
    roleCode: string,
    ctx: AuditContext,
    actor?: AdminActor,
  ): Promise<void> {
    const groupId = rawGroupId.toLowerCase();
    const userIds = await adminWrite(
      this.db
        .transaction()
        .setIsolationLevel(LOCKED_CHECK_ISOLATION)
        .execute(async (trx) => {
          await lockAdminGuard(trx);
          const deleted = await trx
            .deleteFrom('access.group_role')
            .where('entra_group_id', '=', groupId)
            .where('role_code', '=', roleCode)
            .returning('group_name')
            .executeTakeFirst();
          if (!deleted) throw new NotFoundException();
          if (await isAdminRole(trx, roleCode)) await assertAdminRemains(trx, true, actor);
          await this.audit.record(
            {
              action: 'access.group_role_changed',
              target: { type: 'group', id: groupId },
              details: {
                change: 'removed',
                groupId,
                roleCode,
                before: { roleCode, groupName: deleted.group_name },
                after: null,
              },
            },
            ctx,
            trx,
          );
          return usersSeenInGroup(trx, groupId);
        }),
    );
    this.bus.emit({ action: 'access.group_role_changed', userIds, projectIds: [], groupId });
  }
}
