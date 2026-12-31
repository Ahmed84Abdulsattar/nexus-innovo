import { createBrowserRouter, createMemoryRouter, type RouteObject } from 'react-router';
import { NotFound, PageLoading, RouteError } from '../components/feedback';
import { withViewTransitions } from '../components/motion';
import {
  adminIntegrationsRoute,
  adminLinkingRoute,
  adminPageRoute,
  adminProjectsRoute,
  adminUsersRoute,
} from '../features/admin';
import { dataIssueRoutes, dataIssuesTabRoute } from '../features/data-issues';
import { devRoutes } from '../features/dev';
import { energyRoutes } from '../features/energy';
import { equipmentRoutes } from '../features/equipment';
import { explorerRoutes } from '../features/explorer';
import { notificationsRoute } from '../features/notifications';
import { portfolioRoutes } from '../features/portfolio';
import { projectRoutes } from '../features/project';
import { AppShell } from './layout';
import {
  ADMIN_DESTINATIONS,
  ADMIN_PERMISSIONS,
  DATA_ISSUES_TAB,
  EXPLORER,
  NOTIFICATIONS,
  PORTFOLIO,
  type AdminPath,
} from './navigation';
import { RequirePermission } from './RequirePermission';

/** The route of every admin screen in navigation.ts. */
const ADMIN_ROUTES: Record<AdminPath, RouteObject> = {
  '/admin/users': adminUsersRoute,
  '/admin/projects': adminProjectsRoute,
  '/admin/linking': adminLinkingRoute,
  '/admin/integrations': adminIntegrationsRoute,
};

/**
 * Routes (docs/05). Every page sits behind a permission guard that uses the same table as the nav
 * (navigation.ts): a deep link without the permission is the not-found page.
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
            element: <RequirePermission anyOf={['asset.read']} allOf={['project.read']} />,
            children: [...equipmentRoutes, ...energyRoutes],
          },
          // Each tab behind its own key: the nav item opens with any of them (navigation.ts).
          ...NOTIFICATIONS.tabs.map((tab): RouteObject => ({
            element: <RequirePermission anyOf={[tab.permission]} />,
            children: [tab === DATA_ISSUES_TAB ? dataIssuesTabRoute : notificationsRoute],
          })),
          {
            // "My reports": no nav item (plan DI-05 step 3), reached from the report dialog.
            element: <RequirePermission anyOf={['data_issue.report']} />,
            children: dataIssueRoutes,
          },
          {
            element: <RequirePermission anyOf={[EXPLORER.permission]} />,
            children: explorerRoutes,
          },
          {
            element: <RequirePermission anyOf={ADMIN_PERMISSIONS} />,
            children: [adminPageRoute],
          },
          ...ADMIN_DESTINATIONS.map((item): RouteObject => ({
            element: (
              <RequirePermission
                anyOf={[item.permission]}
                allProjects={item.requiresAllProjects === true}
              />
            ),
            children: [ADMIN_ROUTES[item.to]],
          })),
          ...(import.meta.env.DEV ? devRoutes : []),
          { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
];

/** The app's router. A navigation to another page uses the View Transitions API where it can (docs/11 "Motion"). */
export const createAppRouter = () => withViewTransitions(createBrowserRouter(routes));
export const createTestRouter = (path: string) =>
  createMemoryRouter(routes, { initialEntries: [path] });
