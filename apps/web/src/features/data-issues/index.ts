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

/** The dialog's host (app shell) and the button the other screens place. */
export { DataIssueProvider } from './DataIssueProvider';
export { ReportDataIssueButton } from './components/ReportDataIssueButton';
export { energyReadingTime, useCanReport, type ReportTarget } from './report';
