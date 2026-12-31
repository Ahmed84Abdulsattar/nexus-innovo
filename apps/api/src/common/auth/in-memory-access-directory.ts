import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PERMISSION_KEYS, type PermissionKey, type RoleCode } from '@nexus/shared';
import type { AccessContext, AccessDirectory, SignedInIdentity } from './access-context.js';

/** Mirrors the seed in db/schema.sql (docs/08 section 3). Used by tests; the API binds PostgresAccessDirectory. */
const ROLE_PERMISSIONS: Record<RoleCode, readonly PermissionKey[]> = {
  admin: PERMISSION_KEYS,
  leadership: [
    'portfolio.read',
    'project.read',
    'asset.read',
    'telemetry.history',
    'events.read',
    'explorer.use',
    'explorer.export',
    'data_issue.report',
    'data_issue.read',
    'data_issue.resolve',
  ],
  project_manager: [
    'portfolio.read',
    'project.read',
    'asset.read',
    'telemetry.history',
    'events.read',
    'explorer.use',
    'explorer.export',
    'data_issue.report',
    'data_issue.read',
    'data_issue.resolve',
  ],
  site_user: [
    'portfolio.read',
    'project.read',
    'asset.read',
    'telemetry.history',
    'events.read',
    'data_issue.report',
  ],
  viewer: ['portfolio.read', 'project.read', 'asset.read', 'data_issue.report'],
};

/**
 * Roles with access.role.all_projects. Open visibility (ADR 0024, migration 0027): every role, as in the seed.
 * Before 0027 it was admin and leadership only; `setAllProjectRoles` puts a test back there.
 */
const SEEDED_ALL_PROJECT_ROLES: readonly RoleCode[] = Object.keys(ROLE_PERMISSIONS) as RoleCode[];

/** The role with access.role.is_default: what a signed-in user without a role gets (ADR 0024, migration 0027). */
const SEEDED_DEFAULT_ROLE: RoleCode | null = 'viewer';

interface UserRow {
  id: string;
  isActive: boolean;
}

/**
 * In-memory stand-in for the access schema, for tests. As in the seed (ADR 0024), a user without a role gets the
 * default role (viewer) and every role sees all projects; `setDefaultRole(null)` and `setAllProjectRoles` give a
 * test the per-project access of before. Tests seed it through the methods below.
 */
@Injectable()
export class InMemoryAccessDirectory implements AccessDirectory {
  private readonly users = new Map<string, UserRow>(); // by oid
  private readonly groupRoles = new Map<string, Set<RoleCode>>(); // by group id
  private readonly userRoles = new Map<string, Set<RoleCode>>(); // by user id
  private readonly userProjects = new Map<string, Set<string>>(); // by user id
  private readonly groupProjects = new Map<string, Set<string>>(); // by group id
  private allProjectRoles: ReadonlySet<RoleCode> = new Set(SEEDED_ALL_PROJECT_ROLES);
  private defaultRole: RoleCode | null = SEEDED_DEFAULT_ROLE;

  upsertUser(identity: SignedInIdentity): Promise<{ userId: string; isActive: boolean }> {
    const row = this.ensureUser(identity.oid);
    return Promise.resolve({ userId: row.id, isActive: row.isActive });
  }

  isUserActive(userId: string): Promise<boolean> {
    for (const row of this.users.values())
      if (row.id === userId) return Promise.resolve(row.isActive);
    return Promise.resolve(false);
  }

  loadAccess(userId: string, groupIds: string[]): Promise<AccessContext> {
    const groups = groupIds.map((g) => g.toLowerCase());
    const roles = new Set<RoleCode>(this.userRoles.get(userId));
    const projectIds = new Set<string>(this.userProjects.get(userId));
    for (const g of groups) {
      for (const r of this.groupRoles.get(g) ?? []) roles.add(r);
      for (const p of this.groupProjects.get(g) ?? []) projectIds.add(p);
    }
    // As access.user_roles(): the default role only when the user has no other role.
    if (roles.size === 0 && this.defaultRole) roles.add(this.defaultRole);
    const permissions = new Set<PermissionKey>();
    for (const r of roles) for (const k of ROLE_PERMISSIONS[r]) permissions.add(k);
    const allProjects = [...roles].some((r) => this.allProjectRoles.has(r));
    return Promise.resolve({
      userId,
      roles: [...roles],
      permissions,
      allProjects,
      projectIds: allProjects ? new Set() : projectIds,
    });
  }

  // --- seeding helpers (tests, local experiments) ---

  /** access.role.is_default: the role of a user without one; null means such a user has no permission. */
  setDefaultRole(role: RoleCode | null): void {
    this.defaultRole = role;
  }

  /** access.role.all_projects: the roles that see every project; the others see only granted projects. */
  setAllProjectRoles(roles: readonly RoleCode[]): void {
    this.allProjectRoles = new Set(roles);
  }

  /**
   * Per-project access as before migration 0027 (ADR 0024 "How to reverse"): only admin and leadership see all
   * projects, and a user without a role has no permission. For the tests of the scope mechanism.
   */
  usePerProjectAccess(): void {
    this.setAllProjectRoles(['admin', 'leadership']);
    this.setDefaultRole(null);
  }

  /** Back to the seed: every role sees all projects, and a user without a role is a viewer (ADR 0024). */
  useOpenVisibility(): void {
    this.setAllProjectRoles(SEEDED_ALL_PROJECT_ROLES);
    this.setDefaultRole(SEEDED_DEFAULT_ROLE);
  }

  /** Creates the user row if needed and returns its id. */
  ensureUser(oid: string): UserRow {
    const key = oid.toLowerCase();
    let row = this.users.get(key);
    if (!row) {
      row = { id: randomUUID(), isActive: true };
      this.users.set(key, row);
    }
    return row;
  }

  setActive(oid: string, isActive: boolean): void {
    this.ensureUser(oid).isActive = isActive;
  }

  assignGroupRole(groupId: string, role: RoleCode): void {
    add(this.groupRoles, groupId.toLowerCase(), role);
  }

  assignUserRole(oid: string, role: RoleCode): void {
    add(this.userRoles, this.ensureUser(oid).id, role);
  }

  grantProjectToUser(oid: string, projectId: string): void {
    add(this.userProjects, this.ensureUser(oid).id, projectId.toLowerCase());
  }

  grantProjectToGroup(groupId: string, projectId: string): void {
    add(this.groupProjects, groupId.toLowerCase(), projectId.toLowerCase());
  }
}

function add<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key) ?? new Set<V>();
  set.add(value);
  map.set(key, set);
}
