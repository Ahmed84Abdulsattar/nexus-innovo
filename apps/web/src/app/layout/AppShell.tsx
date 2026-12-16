import { Outlet } from 'react-router';
import {
  linkTodoKey,
  sourceSitesKey,
  useAccessCacheGuard,
  useAdminProjectsGuard,
} from '../../api/queries';
import { AccessProvider, accessOf, hasPermission, useAccess, useCurrentUser } from '../../auth';
import { DataIssueProvider } from '../../features/data-issues';
import { Header } from './Header';
import { MainNav } from './MainNav';

/**
 * The admin lists hold names outside a smaller scope, so they go with the access that read them. The linking lists are
 * for `admin.integrations` with all projects only, as in the API.
 */
function AdminCacheGuard() {
  const access = useAccess();
  useAdminProjectsGuard();
  const linking = access.allProjects && hasPermission(access, 'admin.integrations');
  useAccessCacheGuard(sourceSitesKey, linking, access.scopeKey);
  useAccessCacheGuard(linkTodoKey, linking, access.scopeKey);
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
