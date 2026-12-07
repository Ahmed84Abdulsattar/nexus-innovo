import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { PermissionKey } from '@nexus/shared';
import type { CurrentSession } from './useCurrentUser';

/**
 * What the UI knows about access: only the permission keys `GET /v1/me` returned (docs/08).
 * This hides navigation and stops a deep link rendering; the API is still the real check.
 * - `loading`: the user is being resolved. No gated link is shown and no gated page renders.
 * - `signed-out`: nobody is signed in (or `/v1/me` failed). Nothing is gated by permission.
 * - `signed-in`: `permissions` is known.
 */
export type AccessStatus = 'loading' | 'signed-out' | 'signed-in';

export type Access = {
  status: AccessStatus;
  permissions: readonly PermissionKey[];
  /** `GET /v1/me` `projectScope.all`: a role with all projects. False while unknown. */
  allProjects: boolean;
  /** `GET /v1/me` `projectScope` as one comparable string (`projectScopeKey`); absent while unknown. */
  scopeKey?: string;
};

export function accessOf(session: CurrentSession): Access {
  if (session.loading) return { status: 'loading', permissions: [], allProjects: false };
  if (session.permissions)
    return {
      status: 'signed-in',
      permissions: session.permissions,
      allProjects: session.allProjects === true,
      ...(session.projectScopeKey === undefined ? {} : { scopeKey: session.projectScopeKey }),
    };
  return { status: 'signed-out', permissions: [], allProjects: false };
}

/** True when signed in and holding the key. Never true while loading or signed out. */
export function hasPermission(access: Access, key: PermissionKey): boolean {
  return access.status === 'signed-in' && access.permissions.includes(key);
}

export function hasAnyPermission(access: Access, keys: readonly PermissionKey[]): boolean {
  return keys.some((key) => hasPermission(access, key));
}

const AccessContext = createContext<Access>({
  status: 'signed-out',
  permissions: [],
  allProjects: false,
});

/** Provided once by the app shell, so the nav and the route guards read one answer. */
export function AccessProvider({ access, children }: { access: Access; children: ReactNode }) {
  return createElement(AccessContext.Provider, { value: access }, children);
}

export function useAccess(): Access {
  return useContext(AccessContext);
}
