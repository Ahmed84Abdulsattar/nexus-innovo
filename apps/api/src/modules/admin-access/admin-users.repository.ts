import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict } from '../../common/http/problem-code.js';
import type { AdminUser, AdminUserDetail, AdminUserListQuery } from '@nexus/shared';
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
  isUuid,
  LOCKED_CHECK_ISOLATION,
  lockAdminGuard,
} from './support.js';

interface UserRow {
  id: string;
  entra_oid: string;
  display_name: string | null;
  email: string | null;
  job_title: string | null;
  is_active: boolean;
  last_seen_at: string | null;
  created_at: string;
  groups_seen_at: string | null;
  direct_roles: string[];
  roles: string[];
  groups: { groupId: string; groupName: string | null; roles: string[] }[];
  sort_name: string;
}

/** Everything the users list and detail show, from one row of access.app_user. */
const USER_COLUMNS = sql`
  u.id, u.entra_oid, u.display_name, u.email, u.job_title, u.is_active,
  ${isoTs('u.last_seen_at')} AS last_seen_at,
  ${isoTs('u.created_at')} AS created_at,
  ${isoTs('u.groups_seen_at')} AS groups_seen_at,
  ARRAY(SELECT ur.role_code FROM access.user_role ur WHERE ur.user_id = u.id ORDER BY ur.role_code)
    AS direct_roles,
  ARRAY(SELECT DISTINCT r FROM access.user_roles(u.id, u.last_group_ids) AS r ORDER BY r) AS roles,
  coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'groupId', g::text,
      'groupName', (SELECT min(gr.group_name) FROM access.group_role gr WHERE gr.entra_group_id = g),
      'roles', ARRAY(SELECT gr2.role_code FROM access.group_role gr2
                      WHERE gr2.entra_group_id = g ORDER BY gr2.role_code)
    ) ORDER BY g)
    FROM unnest(u.last_group_ids) AS g
  ), '[]'::jsonb) AS groups,
  lower(coalesce(u.display_name, u.email, '')) AS sort_name`;

function toUser(row: UserRow): AdminUser {
  return {
    id: row.id,
    entraOid: row.entra_oid,
    displayName: clip(row.display_name),
    email: clip(row.email),
    jobTitle: clip(row.job_title),
    isActive: row.is_active,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    directRoles: row.direct_roles,
    roles: row.roles,
    groups: row.groups.map((g) => ({
      groupId: g.groupId,
      groupName: clip(g.groupName),
      roles: g.roles,
    })),
    groupsSeenAt: row.groups_seen_at,
  };
}

/** What an admin change returns to the controller: the user as it is after the change. */
export interface UserChange {
  user: AdminUserDetail;
}

/**
 * Users, their direct roles and their active flag (R-60). Every change runs in ONE transaction with its
 * audit row (AuditWriter.record, which throws, so a failed audit write rolls the change back). The
 * database trigger sends NOTIFY nexus_access when the transaction commits, so every API instance drops
 * its cached access; the in-process signal for S4-02 is emitted after the commit.
 *
 * Admin-wide data: there is no project column and the only role that can call it sees every project,
 * so withProjectScope does not apply (the same as the audit log).
 */
@Injectable()
export class AdminUsersRepository {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly audit: AuditWriter,
    private readonly bus: AccessChangedBus,
  ) {}

  async list(
    query: Pick<AdminUserListQuery, 'q' | 'active' | 'limit' | 'cursor'>,
  ): Promise<{ items: AdminUser[]; next: string | null }> {
    const where: RawBuilder<unknown>[] = [];
    if (query.q) {
      const pattern = `%${escapeLike(query.q)}%`;
      where.push(
        sql`(u.display_name ILIKE ${pattern} ESCAPE '\\' OR u.email ILIKE ${pattern} ESCAPE '\\')`,
      );
    }
    if (query.active !== undefined) where.push(sql`u.is_active = ${query.active === 'true'}`);
    if (query.cursor) {
      const after = decodeCursor(query.cursor, { value: () => true, id: isUuid });
      where.push(
        sql`(lower(coalesce(u.display_name, u.email, '')), u.id) > (${after.value}::text, ${after.id}::uuid)`,
      );
    }
    const condition = where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``;
    const { rows } = await sql<UserRow>`
      SELECT ${USER_COLUMNS} FROM access.app_user u ${condition}
      ORDER BY sort_name, u.id LIMIT ${query.limit + 1}`.execute(this.db);

    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toUser),
      next: rows.length > query.limit && last ? encodeCursor(last.sort_name, last.id) : null,
    };
  }

  async find(userId: string, executor: Database = this.db): Promise<AdminUserDetail | null> {
    const { rows } = await sql<UserRow>`
      SELECT ${USER_COLUMNS} FROM access.app_user u WHERE u.id = ${userId}::uuid`.execute(executor);
    const row = rows[0];
    if (!row) return null;
    const grants = await executor
      .selectFrom('access.project_access as pa')
      .innerJoin('core.project as p', 'p.id', 'pa.project_id')
      .select([
        'pa.id',
        'pa.project_id',
        'p.name',
        'p.code',
        sql<boolean>`p.retired_at IS NOT NULL`.as('retired'),
        isoTs('pa.granted_at').as('granted_at'),
      ])
      .where('pa.user_id', '=', userId)
      .orderBy('p.name')
      .orderBy('pa.id')
      .execute();
    return {
      ...toUser(row),
      projectAccess: grants.map((g) => ({
        id: g.id,
        projectId: g.project_id,
        projectName: g.name.slice(0, 600),
        projectCode: clip(g.code),
        projectRetired: g.retired,
        grantedAt: g.granted_at,
      })),
    };
  }

  /** Activate or deactivate. A no-op (same value) writes nothing, audits nothing. */
  async setActive(
    userId: string,
    isActive: boolean,
    actor: AdminActor,
    ctx: AuditContext,
  ): Promise<UserChange> {
    const changed = await adminWrite(
      this.db
        .transaction()
        .setIsolationLevel(LOCKED_CHECK_ISOLATION)
        .execute(async (trx) => {
          await lockAdminGuard(trx);
          const current = await trx
            .selectFrom('access.app_user')
            .select(['id', 'is_active'])
            .where('id', '=', userId)
            .forUpdate()
            .executeTakeFirst();
          if (!current) throw new NotFoundException();
          if (current.is_active === isActive) return false;
          // Compared with the id the database returned, not the string from the URL (case, format).
          if (!isActive && current.id === actor.userId) {
            throw conflict('cannot_deactivate_self', 'You cannot deactivate your own account.');
          }
          await trx
            .updateTable('access.app_user')
            .set({ is_active: isActive })
            .where('id', '=', userId)
            .execute();
          if (!isActive && (await this.holdsAdminRoleDirectly(trx, userId))) {
            await assertAdminRemains(trx, false, actor);
          }
          await this.audit.record(
            {
              action: 'access.user_active_changed',
              target: { type: 'app_user', id: userId },
              details: {
                userId,
                before: { isActive: current.is_active },
                after: { isActive },
              },
            },
            ctx,
            trx,
          );
          return true;
        }),
    );
    if (changed) {
      this.bus.emit({ action: 'access.user_active_changed', userIds: [userId], projectIds: [] });
    }
    return { user: await this.require(userId) };
  }

  /** Grant a role to the user directly. 409 if they already hold it, 422 for an unknown role. */
  async grantRole(userId: string, roleCode: string, ctx: AuditContext): Promise<UserChange> {
    await adminWrite(
      this.db.transaction().execute(async (trx) => {
        await assertRoleExists(trx, roleCode);
        await this.requireUserRow(trx, userId); // locks the row: `before` cannot change under us
        const before = await this.directRoles(trx, userId);
        const inserted = await trx
          .insertInto('access.user_role')
          .values({ user_id: userId, role_code: roleCode })
          .onConflict((oc) => oc.doNothing())
          .returning('role_code')
          .executeTakeFirst();
        if (!inserted) throw conflict('role_already_held', 'The user already has this role.');
        await this.audit.record(
          {
            action: 'access.user_role_changed',
            target: { type: 'app_user', id: userId },
            details: {
              change: 'granted',
              userId,
              role: roleCode,
              before: { directRoles: before },
              after: { directRoles: [...before, roleCode].sort() },
            },
          },
          ctx,
          trx,
        );
      }),
    );
    this.bus.emit({ action: 'access.user_role_changed', userIds: [userId], projectIds: [] });
    return { user: await this.require(userId) };
  }

  /** Revoke a direct role. 404 if the user does not hold it; 409 if it would leave no admin. */
  async revokeRole(
    userId: string,
    roleCode: string,
    ctx: AuditContext,
    actor?: AdminActor,
  ): Promise<void> {
    await adminWrite(
      this.db
        .transaction()
        .setIsolationLevel(LOCKED_CHECK_ISOLATION)
        .execute(async (trx) => {
          await lockAdminGuard(trx);
          // Locks the user row (if there is one): `before` cannot change under us. A missing user gives 404 below.
          await trx
            .selectFrom('access.app_user')
            .select('id')
            .where('id', '=', userId)
            .forUpdate()
            .executeTakeFirst();
          const before = await this.directRoles(trx, userId);
          const deleted = await trx
            .deleteFrom('access.user_role')
            .where('user_id', '=', userId)
            .where('role_code', '=', roleCode)
            .returning('role_code')
            .executeTakeFirst();
          if (!deleted) throw new NotFoundException();
          if (await isAdminRole(trx, roleCode)) await assertAdminRemains(trx, false, actor);
          await this.audit.record(
            {
              action: 'access.user_role_changed',
              target: { type: 'app_user', id: userId },
              details: {
                change: 'revoked',
                userId,
                role: roleCode,
                before: { directRoles: before },
                after: { directRoles: before.filter((r) => r !== roleCode) },
              },
            },
            ctx,
            trx,
          );
        }),
    );
    this.bus.emit({ action: 'access.user_role_changed', userIds: [userId], projectIds: [] });
  }

  private async require(userId: string): Promise<AdminUserDetail> {
    const user = await this.find(userId);
    if (!user) throw new NotFoundException();
    return user;
  }

  private async requireUserRow(trx: Database, userId: string): Promise<void> {
    const row = await trx
      .selectFrom('access.app_user')
      .select('id')
      .where('id', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new NotFoundException();
  }

  private async directRoles(trx: Database, userId: string): Promise<string[]> {
    const rows = await trx
      .selectFrom('access.user_role')
      .select('role_code')
      .where('user_id', '=', userId)
      .orderBy('role_code')
      .execute();
    return rows.map((r) => r.role_code);
  }

  private async holdsAdminRoleDirectly(trx: Database, userId: string): Promise<boolean> {
    for (const role of await this.directRoles(trx, userId)) {
      if (await isAdminRole(trx, role)) return true;
    }
    return false;
  }
}
