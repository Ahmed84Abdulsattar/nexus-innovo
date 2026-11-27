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

/** The users and roles screen (S3-07), at `/admin/users`. */
export const adminUsersRoute: RouteObject = {
  path: 'admin/users/*',
  lazy: async () => ({
    Component: (await import('./users/UsersAdminPage')).UsersAdminPage,
  }),
};
