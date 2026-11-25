import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { hasNoControlCharacters } from '@nexus/shared';
import { sql } from 'kysely';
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

/** True when `roleCode` is a role that holds the admin permission (data, from access.role_permission). */
export async function isAdminRole(trx: Database, roleCode: string): Promise<boolean> {
  const row = await trx
    .selectFrom('access.role_permission')
    .select('role_code')
    .where('role_code', '=', roleCode)
    .where('permission_key', '=', ADMIN_PERMISSION)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * After a change inside the lock: is there still a way to be an admin?
 *  - `groupMappings`: mappings of an Entra group to an admin role (how admins normally sign in);
 *  - `directAdmins`: active users who hold an admin role directly (break-glass).
 * `needGroupMapping` is the D6 rule for removing a group mapping: the last admin group mapping is never
 * removed, even if a direct admin exists. Every other change only needs one source of either kind.
 */
export async function assertAdminRemains(trx: Database, needGroupMapping: boolean): Promise<void> {
  const { rows } = await sql<{ group_mappings: number; direct_admins: number }>`
    WITH admin_roles AS (
      SELECT role_code FROM access.role_permission WHERE permission_key = ${ADMIN_PERMISSION}
    )
    SELECT
      (SELECT count(*) FROM access.group_role WHERE role_code IN (SELECT role_code FROM admin_roles))::int
        AS group_mappings,
      (SELECT count(*) FROM access.user_role ur JOIN access.app_user u ON u.id = ur.user_id
        WHERE u.is_active AND ur.role_code IN (SELECT role_code FROM admin_roles))::int
        AS direct_admins`.execute(trx);
  const groupMappings = rows[0]?.group_mappings ?? 0;
  const directAdmins = rows[0]?.direct_admins ?? 0;
  if (needGroupMapping ? groupMappings === 0 : groupMappings + directAdmins === 0) {
    throw new ConflictException(
      needGroupMapping
        ? 'This is the last mapping that gives the admin role. Map another group to it first.'
        : 'This would leave Nexus without an admin. Give the admin role to another user or group first.',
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
  if (!row) throw new UnprocessableEntityException(`Unknown role "${roleCode}".`);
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
