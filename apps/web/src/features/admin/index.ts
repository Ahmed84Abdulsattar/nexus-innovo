import { type RouteObject } from 'react-router';

/**
 * The admin placeholder page (a lazy chunk). router.tsx mounts it at `/admin` and at each admin
 * screen that is not built yet, behind the permission guards.
 */
const lazyPage: Pick<RouteObject, 'lazy'> = {
  lazy: async () => ({ Component: (await import('./AdminPage')).AdminPage }),
};

/** `path` as a screen root: it also matches nested paths (`admin/users/42/edit`), all guarded. */
export const adminPageRoute = (path: string): RouteObject => ({ path: `${path}/*`, ...lazyPage });

/** Integration health (S3-06), at `/admin/integrations`. */
export const adminIntegrationsRoute: RouteObject = {
  path: 'admin/integrations/*',
  lazy: async () => ({
    Component: (await import('./integrations/IntegrationsPage')).IntegrationsPage,
  }),
};

/** Device linking to-do list (S3-05), at `/admin/linking`. */
export const adminLinkingRoute: RouteObject = {
  path: 'admin/linking/*',
  lazy: async () => ({
    Component: (await import('./linking/LinkingPage')).LinkingPage,
  }),
};

/** The admin Projects screen (S3-09): the list, a new project, and one project with its sites and equipment. */
const projectsPage = (
  name: 'ProjectsListPage' | 'NewProjectPage' | 'ProjectDetailPage',
): Pick<RouteObject, 'lazy'> => ({
  lazy: async () => ({ Component: (await import('./projects'))[name] }),
});
export const adminProjectsRoute: RouteObject = {
  path: 'admin/projects',
  children: [
    { index: true, ...projectsPage('ProjectsListPage') },
    { path: 'new', ...projectsPage('NewProjectPage') },
    { path: ':projectId', ...projectsPage('ProjectDetailPage') },
  ],
};

/** The users and roles screen (S3-07), at `/admin/users`. */
export const adminUsersRoute: RouteObject = {
  path: 'admin/users/*',
  lazy: async () => ({
    Component: (await import('./users/UsersAdminPage')).UsersAdminPage,
  }),
};
