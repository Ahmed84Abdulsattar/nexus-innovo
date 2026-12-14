/**
 * Permission keys: the single source of truth for the API decorators and the frontend <Can>
 * component (docs/08 section 3). A migration adds any new key to access.permission.
 */
export const PERMISSION_KEYS = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'telemetry.history',
  'events.read',
  'explorer.use',
  'explorer.export',
  'admin.users.manage',
  'admin.projects.manage',
  'admin.integrations',
  'admin.settings',
  'audit.read',
  // Data issue reports (ADR 0016, migration 0021; Q64, Q95). Recipients are the holders of data_issue.read whose
  // project scope includes the report's project; no role is named in code.
  'data_issue.report',
  'data_issue.read',
  'data_issue.resolve',
  // Reserved for later phases (seeded, no endpoints yet).
  'cctv.view',
  'media.read',
  'bim.view',
] as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export function isPermissionKey(value: string): value is PermissionKey {
  return (PERMISSION_KEYS as readonly string[]).includes(value);
}

/**
 * Admin-wide keys (Q115, docs/08 section 3): their routes are not project-scoped, so only a role with all projects
 * may hold them. The database refuses anything else (migration 0022, access.admin_wide_permission_keys(), which a
 * test keeps equal to this list), and the API drops these keys from a user without all projects as a backstop.
 */
export const ADMIN_WIDE_PERMISSION_KEYS = [
  'admin.integrations',
  'admin.settings',
  'admin.users.manage',
  'audit.read',
] as const satisfies readonly PermissionKey[];

export function isAdminWidePermissionKey(value: string): boolean {
  return (ADMIN_WIDE_PERMISSION_KEYS as readonly string[]).includes(value);
}

/** Role codes seeded in db/schema.sql (open question Q17 may change the list). */
export const ROLE_CODES = [
  'admin',
  'leadership',
  'project_manager',
  'site_user',
  'viewer',
] as const;

export type RoleCode = (typeof ROLE_CODES)[number];
