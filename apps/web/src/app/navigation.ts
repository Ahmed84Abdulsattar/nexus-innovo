import type { PermissionKey } from '@nexus/shared';
import { hasPermission, type Access } from '../auth';

/**
 * Every destination and the one permission key that opens it (docs/08 section 3). The nav and the
 * route guards in router.tsx both read this table, so a link is shown exactly when its page opens.
 * Labels name screens, not data. Nothing here depends on a role name.
 */
export type NavDestination = {
  to: string;
  label: string;
  permission: PermissionKey;
  /** Also needs a role with all projects (`/v1/me` `projectScope.all`); the API refuses anyone else. */
  requiresAllProjects?: boolean;
};

export const PORTFOLIO: NavDestination = {
  to: '/',
  label: 'Portfolio',
  permission: 'portfolio.read',
};
/** DATOMS Customer Events (ADR 0015; D21-04c). The header bell opens the same page. */
export const NOTIFICATIONS: NavDestination = {
  to: '/notifications',
  label: 'Notifications',
  permission: 'events.read',
};
export const EXPLORER: NavDestination = {
  to: '/explorer',
  label: 'Data explorer',
  permission: 'explorer.use',
};

export const ADMIN_DESTINATIONS: readonly NavDestination[] = [
  { to: '/admin/users', label: 'Users', permission: 'admin.users.manage' },
  { to: '/admin/projects', label: 'Projects', permission: 'admin.projects.manage' },
  {
    to: '/admin/linking',
    label: 'Linking',
    permission: 'admin.integrations',
    requiresAllProjects: true,
  },
  { to: '/admin/integrations', label: 'Integration health', permission: 'admin.integrations' },
];

/** Opens `/admin` itself: any one admin screen is enough. */
export const ADMIN_PERMISSIONS: readonly PermissionKey[] = [
  ...new Set(ADMIN_DESTINATIONS.map((d) => d.permission)),
];

/** Project pages: shown only while a project is open. A project id comes from the portfolio. */
export function projectDestinations(projectId: string): readonly NavDestination[] {
  const base = `/projects/${encodeURIComponent(projectId)}`;
  return [
    { to: base, label: 'Project', permission: 'project.read' },
    { to: `${base}/equipment`, label: 'Equipment', permission: 'asset.read' },
    { to: `${base}/energy`, label: 'Energy', permission: 'asset.read' },
  ];
}

export function visible(access: Access, items: readonly NavDestination[]): NavDestination[] {
  return items.filter(
    (item) =>
      hasPermission(access, item.permission) && (!item.requiresAllProjects || access.allProjects),
  );
}

export function canOpenAdmin(access: Access): boolean {
  return visible(access, ADMIN_DESTINATIONS).length > 0;
}
