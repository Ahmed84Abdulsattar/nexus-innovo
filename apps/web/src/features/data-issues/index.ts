import { type RouteObject } from 'react-router';

/**
 * "Report a data issue" (ADR 0016; DI-05): notes users write about data they saw. Not DATOMS events, and they change
 * no data. "My reports" is a lazy chunk behind `data_issue.report` in router.tsx; it has no nav item.
 */
export const dataIssueRoutes: RouteObject[] = [
  {
    path: 'data-issues/mine',
    lazy: async () => ({ Component: (await import('./MyReportsPage')).MyReportsPage }),
  },
];

/** The reports a recipient gets: a tab of the Notifications screen behind `data_issue.read` (DI-06). */
export const dataIssuesTabRoute: RouteObject = {
  path: 'notifications/data-issues',
  lazy: async () => ({ Component: (await import('./DataIssuesTab')).DataIssuesTab }),
};

/** What the header bell needs for its own reports badge (DI-07). */
export { NoteIcon } from './components/NoteIcon';
export { UNREAD_REPORTS_LINK } from './filters';

/** The dialog's host (app shell) and the button the other screens place. */
export { DataIssueProvider } from './DataIssueProvider';
export { ReportDataIssueButton } from './components/ReportDataIssueButton';
export { shownValuesTime, useCanReport, type ReportTarget } from './report';
