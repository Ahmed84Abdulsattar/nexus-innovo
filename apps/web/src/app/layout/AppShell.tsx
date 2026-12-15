import { Outlet } from 'react-router';
import { AccessProvider, accessOf, useCurrentUser } from '../../auth';
import { DataIssueProvider } from '../../features/data-issues';
import { Header } from './Header';
import { MainNav } from './MainNav';

/** App frame on every page. Pages render their own <main>. */
export function AppShell() {
  const session = useCurrentUser();
  return (
    <AccessProvider access={accessOf(session)}>
      <DataIssueProvider>
        <div className="flex min-h-dvh flex-col">
          <Header session={session} />
          <MainNav />
          <Outlet />
        </div>
      </DataIssueProvider>
    </AccessProvider>
  );
}
