import { type RouteObject } from 'react-router';

/**
 * Notifications (ADR 0015; D21-04c to D21-04e): DATOMS Customer Events as Nexus stores them. The page
 * is a lazy chunk behind `events.read` in router.tsx.
 */
export const notificationsRoutes: RouteObject[] = [
  {
    path: 'notifications',
    lazy: async () => ({ Component: (await import('./NotificationsPage')).NotificationsPage }),
  },
];
