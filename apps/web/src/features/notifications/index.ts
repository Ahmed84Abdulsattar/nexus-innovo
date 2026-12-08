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

/**
 * The recent-events lists other screens show (D21-04e): the device card, the asset side panel and the
 * project page. Each renders nothing and asks nothing without `events.read`.
 */
export { AssetRecentEvents, ProjectRecentEvents } from './components/RecentEvents';

/** Where the header bell goes when it shows an unread count (Q101): the unread events of the whole unread window. */
export { unreadNotificationsLink } from './filters';
