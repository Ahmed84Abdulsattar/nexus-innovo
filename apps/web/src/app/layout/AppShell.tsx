import { Outlet } from 'react-router';
import {
  linkTodoKey,
  sourceSitesKey,
  useAccessCacheGuard,
  useAdminProjectsGuard,
} from '../../api/queries';
import { AccessProvider, accessOf, hasPermission, useAccess, useCurrentUser } from '../../auth';
import { SigningInScreen, ToastProvider } from '../../components/feedback';
import { PageTransition } from '../../components/motion';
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
        <ToastProvider>
          {/* While sign-in runs nothing under the "Signing you in…" screen can be focused or pressed. */}
          <div className="flex min-h-dvh flex-col" inert={session.signingIn === true || undefined}>
            {/* Named for the View Transitions API, so a page change never fades the header and nav. */}
            <div className="[view-transition-name:nexus-chrome]">
              <Header session={session} />
              <MainNav />
            </div>
            {/* The page enters with motion (docs/11 "Motion"); the header and nav keep still. */}
            <PageTransition>
              <Outlet />
            </PageTransition>
          </div>
          <SigningInScreen active={session.signingIn === true} />
        </ToastProvider>
      </DataIssueProvider>
    </AccessProvider>
  );
}
