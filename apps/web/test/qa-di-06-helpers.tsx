import type { PermissionKey } from '@nexus/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { Header } from '../src/app/layout';
import { DATA_ISSUES_TAB, NOTIFICATIONS } from '../src/app/navigation';
import { RequirePermission } from '../src/app/RequirePermission';
import { DataIssuesTab } from '../src/features/data-issues/DataIssuesTab';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import { createReceivedFake, makeReceived, receivedHandlers } from '../src/test/dataIssues';
import { createEventsFake, eventsHandlers } from '../src/test/events';
import { server } from '../src/test/server';
import { renderWithDialog, signedIn } from './data-issue-helpers';

/** Set-up of the independent acceptance tests of DI-06 and DI-07: the two tabs, with or without the app's header. */
export const NOW = new Date('2026-12-15T08:30:00.000Z');
export const PATH = '/notifications/data-issues';
export const MANAGER: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
  'data_issue.report',
  'data_issue.read',
  'data_issue.resolve',
];
export const COLLEAGUE = { id: 'f1000000-0000-4000-8000-0000000000bb', displayName: 'Sara K' };

export const tabs = (
  <Routes>
    {NOTIFICATIONS.tabs.map((tab) => (
      <Route key={tab.to} element={<RequirePermission anyOf={[tab.permission]} />}>
        <Route
          path={tab.to}
          element={tab === DATA_ISSUES_TAB ? <DataIssuesTab /> : <NotificationsPage />}
        />
      </Route>
    ))}
  </Routes>
);
export const tabsWithHeader = (
  <>
    <Header session={{ user: { name: 'Sample User' }, signOut: () => {} }} />
    {tabs}
  </>
);

export function openTab(
  options: Parameters<typeof createReceivedFake>[0] = {},
  { path = PATH, access = signedIn(MANAGER), header = false } = {},
) {
  const fake = createReceivedFake(options);
  server.use(...receivedHandlers(fake), ...eventsHandlers(createEventsFake()));
  return { fake, ...renderWithDialog(header ? tabsWithHeader : tabs, { path, access }) };
}

export const many = (count: number) =>
  Array.from({ length: count }, (_, i) => makeReceived(i + 1, { description: `No. ${i + 1}.` }));
export const rows = async () =>
  within(await screen.findByRole('list', { name: 'Data issue reports' })).getAllByRole('article');
export const row = (text: string) => screen.getByText(text).closest('article')!;
export const url = () => screen.getByTestId('where').textContent;
export const press = (name: string | RegExp, scope: HTMLElement = document.body) =>
  userEvent.click(within(scope).getByRole('button', { name }));
export const noteBox = () => screen.getByRole('textbox', { name: 'Note (optional)' });
/** The page's own message line. */
export const said = () => document.querySelector('main > p[role="status"]')?.textContent;
