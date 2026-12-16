import type { PermissionKey } from '@nexus/shared';
import { hasPermission, type Access } from '../auth';

/**
 * Every destination and the one permission key that opens it (docs/08 section 3). The nav and the
 * route guards in router.tsx both read this table, so a link is shown exactly when its page opens.
 * A screen with tabs (Notifications) opens with the key of any tab (`NavTabs`).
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
/** DATOMS Customer Events (ADR 0015; D21-04c). */
export const EVENTS_TAB: NavDestination = {
  to: '/notifications',
  label: 'DATOMS events',
  permission: 'events.read',
};
/** Reports people sent about data they saw (ADR 0016; DI-06). Never DATOMS events. */
export const DATA_ISSUES_TAB: NavDestination = {
  to: '/notifications/data-issues',
  label: 'Data issue reports',
  permission: 'data_issue.read',
};

/** One screen whose tabs each have their own route and key. It opens with the key of any of them. */
export type NavTabs = { label: string; tabs: readonly NavDestination[] };

/** The Notifications screen. The nav, the route guards, the tab strip and the bell all read this. */
export const NOTIFICATIONS: NavTabs = {
  label: 'Notifications',
  tabs: [EVENTS_TAB, DATA_ISSUES_TAB],
};
export const EXPLORER: NavDestination = {
  to: '/explorer',
  label: 'Data explorer',
  permission: 'explorer.use',
};

export type AdminPath = `/admin/${'users' | 'projects' | 'linking' | 'integrations'}`;
export type AdminDestination = NavDestination & {
  to: AdminPath;
  /** One line for the `/admin` landing page. */
  description: string;
};

export const ADMIN_DESTINATIONS: readonly AdminDestination[] = [
  {
    to: '/admin/users',
    label: 'Users',
    description: 'Who can sign in, their roles, and the projects they can see.',
    permission: 'admin.users.manage',
  },
  {
    to: '/admin/projects',
    label: 'Projects',
    description: 'Add and edit projects, their source sites and their equipment.',
    permission: 'admin.projects.manage',
  },
  {
    to: '/admin/linking',
    label: 'Linking',
    description: 'Equipment waiting for a project, and the sites the data source lists.',
    permission: 'admin.integrations',
    requiresAllProjects: true,
  },
  {
    to: '/admin/integrations',
    label: 'Integration health',
    description: 'Whether data is arriving: the sync jobs, their runs and the call budget.',
    permission: 'admin.integrations',
  },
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

export function visible<T extends NavDestination>(access: Access, items: readonly T[]): T[] {
  return items.filter(
    (item) =>
      hasPermission(access, item.permission) && (!item.requiresAllProjects || access.allProjects),
  );
}

/** The first tab this user may open, where the screen's nav item goes; undefined when they hold none. */
export function firstTab(access: Access, screen: NavTabs): NavDestination | undefined {
  return visible(access, screen.tabs)[0];
}

export function canOpenAdmin(access: Access): boolean {
  return visible(access, ADMIN_DESTINATIONS).length > 0;
}
