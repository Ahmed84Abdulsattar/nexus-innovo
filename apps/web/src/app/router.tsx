import { createBrowserRouter, createMemoryRouter, type RouteObject } from 'react-router';
import { NotFound, PageLoading, RouteError } from '../components/feedback';
import { adminIntegrationsRoute, adminPageRoute, adminUsersRoute } from '../features/admin';
import { ComingLaterPage } from '../features/coming-later/ComingLaterPage';
import { devRoutes } from '../features/dev';
import { portfolioRoutes } from '../features/portfolio';
import { projectRoutes } from '../features/project';
import { AppShell } from './layout';
import {
  ADMIN_DESTINATIONS,
  ADMIN_PERMISSIONS,
  EXPLORER,
  NOTIFICATIONS,
  PORTFOLIO,
} from './navigation';
import { RequirePermission } from './RequirePermission';

/**
 * Routes (docs/05). Every page sits behind a permission guard that uses the same table as the nav
 * (navigation.ts): a deep link without the permission is the not-found page. Screens a later task
 * builds are placeholders, so the guard and the nav are real now.
 */
export const routes: RouteObject[] = [
  {
    element: <AppShell />,
    hydrateFallbackElement: <PageLoading />,
    children: [
      {
        // Inside the shell, so the header stays visible when a page fails.
        errorElement: <RouteError />,
        children: [
          {
            element: <RequirePermission anyOf={[PORTFOLIO.permission]} allowSignedOut />,
            children: portfolioRoutes,
          },
          {
            element: <RequirePermission anyOf={['project.read']} allowSignedOut />,
            children: projectRoutes,
          },
          {
            element: <RequirePermission anyOf={['asset.read']} />,
            children: [
              {
                path: 'projects/:projectId/equipment',
                element: <ComingLaterPage eyebrow="Project" title="Equipment" />,
              },
              {
                path: 'projects/:projectId/energy',
                element: <ComingLaterPage eyebrow="Project" title="Energy" />,
              },
            ],
          },
          {
            element: <RequirePermission anyOf={[NOTIFICATIONS.permission]} />,
            children: [
              {
                path: 'notifications',
                element: <ComingLaterPage eyebrow="Alerts" title="Notifications" />,
              },
            ],
          },
          {
            element: <RequirePermission anyOf={[EXPLORER.permission]} />,
            children: [
              {
                path: 'explorer',
                element: <ComingLaterPage eyebrow="Data" title="Data explorer" />,
              },
            ],
          },
          {
            element: <RequirePermission anyOf={ADMIN_PERMISSIONS} />,
            children: [adminPageRoute('admin')],
          },
          ...ADMIN_DESTINATIONS.map((item): RouteObject => ({
            element: <RequirePermission anyOf={[item.permission]} />,
            children: [
              item.to === '/admin/users'
                ? adminUsersRoute
                : item.to === '/admin/integrations'
                  ? adminIntegrationsRoute
                  : adminPageRoute(item.to.slice(1)),
            ],
          })),
          ...(import.meta.env.DEV ? devRoutes : []),
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
];

export const createAppRouter = () => createBrowserRouter(routes);
export const createTestRouter = (path: string) =>
  createMemoryRouter(routes, { initialEntries: [path] });
