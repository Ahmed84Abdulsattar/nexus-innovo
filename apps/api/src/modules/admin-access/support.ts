import { UnprocessableEntityException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { conflict, unprocessableWithCode } from '../../common/http/problem-code.js';
import { hasNoControlCharacters } from '@nexus/shared';
import { sql } from 'kysely';
import { normalizeGroupIds } from '../../common/auth/postgres-access-directory.js';
import { z } from 'zod';

/** The permission that makes a role an admin role: no role code is hard-coded (CLAUDE.md rule 3). */
export const ADMIN_PERMISSION = 'admin.users.manage';

const GUARD_LOCK_NAME = 'nexus.access.admin_guard';

/** Longest text stored in a response field (the zod schemas bound it the same way). */
export const clip = (value: string | null): string | null =>
  value === null ? null : value.slice(0, 600);

/** timestamptz as ISO text with microseconds, UTC: stable for keysets and accepted by z.iso.datetime(). */
export const isoTs = (column: string) =>
  sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Serialises every change that can remove an admin (deleting an admin group mapping, revoking an admin
 * role, deactivating a user), for the length of the transaction. Without it, two admins who each remove
 * "the other" admin mapping would both see one left and both succeed (write skew under READ COMMITTED).
 * Take it BEFORE the change, check AFTER it: the check then sees every earlier committed change.
 * An advisory lock is used because the API role may not lock `access.role` rows (it has no UPDATE on them).
 */
export async function lockAdminGuard(trx: Database): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${GUARD_LOCK_NAME}, 0))`.execute(trx);
}

/**
 * Pins the isolation level of a lock-then-check transaction. The check after the lock relies on READ COMMITTED:
 * each statement sees what the previous lock holder committed. Under REPEATABLE READ or SERIALIZABLE the
 * snapshot would be taken before the lock was won and the check would be blind to it, so a changed database
 * default must not silently break the guarantee.
 */
export const LOCKED_CHECK_ISOLATION = 'read committed' as const;

/**
 * True when `roleCode` is a role that holds the admin permission AND sees all projects (data, from
 * access.role_permission and access.role). A role without all projects is never an admin (Q115): the database
 * refuses it the key, and if a trigger was disabled the access backstop drops the key, so counting it here would
 * let the last real admin be removed.
 */
export async function isAdminRole(trx: Database, roleCode: string): Promise<boolean> {
  const row = await trx
    .selectFrom('access.role_permission as rp')
    .innerJoin('access.role as r', 'r.code', 'rp.role_code')
    .select('rp.role_code')
    .where('rp.role_code', '=', roleCode)
    .where('rp.permission_key', '=', ADMIN_PERMISSION)
    .where('r.all_projects', '=', true)
    .executeTakeFirst();
  return row !== undefined;
}

/** The caller of an admin change: their id and the group ids of the token they called with. */
export interface AdminActor {
  userId: string;
  groupIds: string[];
}

/** The caller as the last-admin check needs them (the token's groups come from the request). */
export function actorOf(auth: { userId: string; groupIds?: string[] }): AdminActor {
  return { userId: auth.userId, groupIds: auth.groupIds ?? [] };
}

/**
 * After a change inside the lock: is there still an EFFECTIVE admin? A mapping row alone is not enough: an
 * admin could map a made-up group GUID to the admin role (nobody holds it) and then remove the real one.
 * At least one of these must hold:
 *  (a) an active user holds an admin role directly;
 *  (b) an active user, seen in a token within `access.admin_check_recent_days` (default 7), whose last token
 *      carried a group that is mapped to an admin role (older group lists may be stale: nothing syncs
 *      departed Entra users);
 *  (c) the caller is still ACTIVE and still an admin by their own token (`access.user_roles(actor, token
 *      groups)`), so they can repair things on their next request. A caller deactivated by a concurrent
 *      request does not count.
 * `needGroupMapping` is the D6 rule for removing a group mapping, kept on top: at least one admin group
 * mapping must remain, even when a direct admin exists.
 * Run it inside the transaction after the change and after lockAdminGuard (see there), at READ COMMITTED.
 */
export async function assertAdminRemains(
  trx: Database,
  needGroupMapping: boolean,
  actor?: AdminActor,
): Promise<void> {
  const groups = actor ? normalizeGroupIds(actor.groupIds) : [];
  const actorId = actor?.userId ?? null;
  const { rows } = await sql<{ group_mappings: number; effective: boolean }>`
    WITH admin_roles AS (
      -- Only roles with all projects are admins (Q115; see isAdminRole).
      SELECT rp.role_code FROM access.role_permission rp
        JOIN access.role r ON r.code = rp.role_code AND r.all_projects
       WHERE rp.permission_key = ${ADMIN_PERMISSION}
    ), recent AS (
      SELECT greatest(1, ceil(coalesce(
        (SELECT (value #>> '{}')::numeric FROM core.setting
          WHERE key = 'access.admin_check_recent_days' AND jsonb_typeof(value) = 'number'),
        7)))::int AS days
    )
    SELECT
      (SELECT count(*) FROM access.group_role WHERE role_code IN (SELECT role_code FROM admin_roles))::int
        AS group_mappings,
      (
        EXISTS (SELECT 1 FROM access.user_role ur JOIN access.app_user u ON u.id = ur.user_id
                 WHERE u.is_active AND ur.role_code IN (SELECT role_code FROM admin_roles))
        OR EXISTS (SELECT 1 FROM access.app_user u
                    JOIN access.group_role gr ON gr.entra_group_id = ANY (u.last_group_ids)
                   WHERE u.is_active
                     AND u.last_seen_at > now() - make_interval(days => (SELECT days FROM recent))
                     AND gr.role_code IN (SELECT role_code FROM admin_roles))
        OR (${actorId}::uuid IS NOT NULL
            AND EXISTS (SELECT 1 FROM access.app_user a WHERE a.id = ${actorId}::uuid AND a.is_active)
            AND EXISTS (
              SELECT 1 FROM access.user_roles(${actorId}::uuid, ${groups}::uuid[]) AS r
               WHERE r IN (SELECT role_code FROM admin_roles)))
      ) AS effective`.execute(trx);
  const groupMappings = rows[0]?.group_mappings ?? 0;
  const effective = rows[0]?.effective === true;
  if (!effective || (needGroupMapping && groupMappings === 0)) {
    throw conflict(
      needGroupMapping && groupMappings === 0 ? 'last_admin_group_mapping' : 'last_admin',
      needGroupMapping && groupMappings === 0
        ? 'This is the last mapping that gives the admin role. Map another group to it first.'
        : 'This would leave Nexus without an admin that anyone holds. Give the admin role to a user or a group with members first.',
    );
  }
}

/** 422 unless the role exists (roles are data in access.role; a migration adds one). */
export async function assertRoleExists(db: Database, roleCode: string): Promise<void> {
  const row = await db
    .selectFrom('access.role')
    .select('code')
    .where('code', '=', roleCode)
    .executeTakeFirst();
  if (!row) throw unprocessableWithCode('unknown_role', `Unknown role "${roleCode}".`);
}

/** Ids of users whose last token carried the group (for the access-changed signal). */
export async function usersSeenInGroup(db: Database, groupId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM access.app_user WHERE last_group_ids @> ARRAY[${groupId}]::uuid[]`.execute(db);
  return rows.map((r) => r.id);
}

// ---- Cursors ----

const cursorSchema = z.object({ v: z.string().max(700), i: z.string().max(100) });

/** Opaque keyset cursor: a text value plus a tiebreak id. */
export function encodeCursor(value: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: value, i: id })).toString('base64url');
}

/** @throws UnprocessableEntityException for anything that was not made by encodeCursor. */
export function decodeCursor(
  cursor: string,
  checks: { value: (v: string) => boolean; id: (i: string) => boolean },
): { value: string; id: string } {
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    if (hasNoControlCharacters(parsed.v) && checks.value(parsed.v) && checks.id(parsed.i)) {
      return { value: parsed.v, id: parsed.i };
    }
  } catch {
    // falls through to the same error
  }
  throw new UnprocessableEntityException('Invalid cursor.');
}

export const isUuid = (v: string): boolean => z.uuid().safeParse(v).success;
