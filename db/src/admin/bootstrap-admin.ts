import type pg from 'pg';

/**
 * The first admin of a new environment (Q340, docs/runbooks/entra-app-registration.md section 6). A new database
 * has no row in access.group_role, so nobody is an admin and the admin screen cannot add the first mapping. The
 * migrate job adds it from this optional setting: the object id of the Entra group of the Nexus administrators.
 *
 * It only ever fills the gap. When an admin group mapping exists, or the group already has any mapping, nothing is
 * changed and a line says so. Later changes are made in Nexus (Admin, Users, Group mappings), where each one is audited.
 */
export const BOOTSTRAP_ADMIN_GROUP_ENV = 'NEXUS_BOOTSTRAP_ADMIN_GROUP_ID';

/** The permission that makes a role an admin role (docs/08 section 2a); no role code is hard-coded. */
const ADMIN_PERMISSION = 'admin.users.manage';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_GUID = '00000000-0000-0000-0000-000000000000';

/** Serialises two migrate runs that both want to add the first mapping. Taken inside the transaction. */
const BOOTSTRAP_ADMIN_LOCK = 7_241_865_325_823_966n;

export type BootstrapAdminOutcome =
  /** The mapping and its audit row were written. */
  | 'inserted'
  /** This group is already an admin group: nothing to do. */
  | 'already_mapped'
  /** Another admin group mapping exists: nothing changed. */
  | 'skipped_admin_exists'
  /** The group already has a mapping to another role: nothing changed. */
  | 'skipped_group_mapped';

/**
 * Returns the group id in small letters, or undefined when the setting is not set (empty counts as not set).
 * Throws for anything that is not a GUID, and for the all-zero GUID. The value is never put in the message.
 */
export function parseBootstrapAdminGroupId(raw: string | undefined): string | undefined {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return undefined;
  if (!GUID.test(value) || value === NIL_GUID) {
    throw new Error(
      `${BOOTSTRAP_ADMIN_GROUP_ENV} must be the object id of an Entra group: a GUID like ` +
        'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx (hex digits), without braces, and not all zeros. Nothing was changed.',
    );
  }
  return value;
}

/**
 * Adds the first admin group mapping when there is none. Runs as the current role of `client` (nexus_migrator in
 * migrate()), in one transaction with its audit row: both are written or neither.
 */
export async function bootstrapAdminGroup(
  client: pg.Client,
  groupId: string,
  log: (message: string) => void,
): Promise<BootstrapAdminOutcome> {
  const say = (message: string): void => log(`admin bootstrap: ${message}`);
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_ADMIN_LOCK.toString()]);
    const roles = await client.query<{ code: string }>(
      `SELECT r.code
         FROM access.role r
         JOIN access.role_permission rp ON rp.role_code = r.code
        WHERE rp.permission_key = $1 AND r.all_projects
        ORDER BY r.code`,
      [ADMIN_PERMISSION],
    );
    if (roles.rows.length !== 1) {
      throw new Error(
        `admin bootstrap: expected exactly one role with ${ADMIN_PERMISSION} and all projects, found ` +
          `${roles.rows.length}. Nothing was changed; map the admin group by hand.`,
      );
    }
    const roleCode = (roles.rows[0] as { code: string }).code;

    const existing = await client.query<{ entra_group_id: string; role_code: string }>(
      `SELECT entra_group_id::text AS entra_group_id, role_code
         FROM access.group_role
        WHERE role_code = $1 OR entra_group_id = $2::uuid
        ORDER BY role_code, entra_group_id`,
      [roleCode, groupId],
    );
    const adminGroups = existing.rows.filter((r) => r.role_code === roleCode);
    const ownRoles = existing.rows.filter((r) => r.entra_group_id === groupId);

    let outcome: BootstrapAdminOutcome;
    if (adminGroups.some((r) => r.entra_group_id === groupId)) {
      outcome = 'already_mapped';
      say(`group ${groupId} is already mapped to "${roleCode}". Nothing to do.`);
    } else if (adminGroups.length > 0) {
      outcome = 'skipped_admin_exists';
      say(
        `IGNORED. ${adminGroups.length} group mapping(s) to "${roleCode}" already exist, and group ${groupId} is not ` +
          `one of them. Nothing was changed. Change mappings in Nexus (Admin, Users, Group mappings) and remove ` +
          `${BOOTSTRAP_ADMIN_GROUP_ENV} from the deployment.`,
      );
    } else if (ownRoles.length > 0) {
      outcome = 'skipped_group_mapped';
      say(
        `IGNORED. Group ${groupId} is already mapped to "${ownRoles.map((r) => r.role_code).join('", "')}". An ` +
          `existing mapping is never changed here. Nothing was changed.`,
      );
    } else {
      await client.query(
        `INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1::uuid, $2, NULL)`,
        [groupId, roleCode],
      );
      // The same event the admin screen writes, marked as made by the deployment. No user: nobody is signed in.
      await client.query(
        `INSERT INTO audit.log (action, target_type, target_id, details)
         VALUES ('access.group_role_changed', 'group', $1, $2::jsonb)`,
        [
          groupId,
          JSON.stringify({
            change: 'added',
            groupId,
            roleCode,
            before: null,
            after: { roleCode, groupName: null },
            bootstrap: true,
            source: 'migrate-job',
          }),
        ],
      );
      outcome = 'inserted';
      say(
        `group ${groupId} is now mapped to "${roleCode}" (the first admin mapping), with an audit row. ` +
          `Check it with the read-back query of the runbook before anyone signs in.`,
      );
    }
    await client.query('COMMIT');
    return outcome;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
