import { Outlet } from 'react-router';
import type { PermissionKey } from '@nexus/shared';
import { hasAnyPermission, hasPermission, useAccess } from '../auth';
import { NotFound, PageLoading } from '../components/feedback';

/**
 * Route guard. Without the permission the page is the not-found page, the same as the API's
 * "out of scope gives 404", so a deep link reveals nothing. While `/v1/me` loads it shows the
 * loading state, so the page never flashes and is never hidden by mistake.
 * `allowSignedOut`: with nobody signed in there is no permission list to check, and the page
 * renders as before (its own API calls then fail with 401). Admin and other gated pages never do.
 */
export function RequirePermission({
  anyOf,
  allOf = [],
  allowSignedOut = false,
  allProjects = false,
}: {
  anyOf: readonly PermissionKey[];
  /** Also needs every one of these (a page that reads data under more than one key). */
  allOf?: readonly PermissionKey[];
  allowSignedOut?: boolean;
  /** Also needs a role with all projects. */
  allProjects?: boolean;
}) {
  const access = useAccess();
  if (access.status === 'loading') return <PageLoading />;
  if (access.status === 'signed-out' && allowSignedOut) return <Outlet />;
  return hasAnyPermission(access, anyOf) &&
    allOf.every((key) => hasPermission(access, key)) &&
    (!allProjects || access.allProjects) ? (
    <Outlet />
  ) : (
    <NotFound />
  );
}
