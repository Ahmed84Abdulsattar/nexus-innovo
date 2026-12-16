import { Outlet } from 'react-router';
import { adminProjectsKey, useAccessCacheGuard } from '../../api/queries';
import { AccessProvider, accessOf, hasPermission, useAccess, useCurrentUser } from '../../auth';
import { DataIssueProvider } from '../../features/data-issues';
import { Header } from './Header';
import { MainNav } from './MainNav';

/** The admin project lists hold names outside a smaller scope, so they go with the access that read them. */
function AdminCacheGuard() {
  const access = useAccess();
  useAccessCacheGuard(
    adminProjectsKey,
    hasPermission(access, 'admin.projects.manage'),
    access.scopeKey,
  );
  return null;
}

/** App frame on every page. Pages render their own <main>. */
export function AppShell() {
  const session = useCurrentUser();
  return (
    <AccessProvider access={accessOf(session)}>
      <AdminCacheGuard />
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
