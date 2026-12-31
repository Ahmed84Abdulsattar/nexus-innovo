import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createElement,
  useCallback,
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { meResponseSchema, type PermissionKey } from '@nexus/shared';
import { api, ApiError } from '../api/client';
import { useBusyAction } from '../components/ui/useBusyAction';
import { DevSignInItems } from './DevSignInItems';
import {
  DEV_AUTH_STORAGE_KEY,
  devAuthStore,
  devSignOut,
  devUsers,
  restoreDevSession,
  signInAs,
} from './devAuth';

/** The signed-in person, as the API reports it (`GET /v1/me`, docs/10). Display only: the UI never decides access. */
export type CurrentUser = {
  name: string;
};

export type CurrentSession = {
  user: CurrentUser | null;
  /** `null` while nobody is signed in. */
  signOut: (() => void) | null;
  /** Extra user-menu items. Set only by the local dev sign-in (VITE_AUTH_MODE=dev), never in a build. */
  devMenu?: ReactNode;
  /**
   * Permission keys from `GET /v1/me`. Absent until they are known (signed out, or still loading).
   * Navigation and route guards read this, never a role name (docs/08).
   */
  permissions?: readonly PermissionKey[];
  /** `id` from `GET /v1/me`: tells one person from the next (data issue drafts, Q150). Absent until known. */
  userId?: string;
  /** How often someone signed out on purpose. A session that only ended does not count. */
  signOuts?: number;
  /** `projectScope.all` from `GET /v1/me`. Absent until known. */
  allProjects?: boolean;
  /**
   * `projectScope` from `GET /v1/me` as one string ("all", or the sorted project ids), so a screen can drop cached
   * project data when the scope changes (security review D21-04 L2). Absent until known.
   */
  projectScopeKey?: string;
  /** True while who the user is, and so what they may open, is not known yet. */
  loading?: boolean;
  /** True while a sign-in the person started is running: the app shows "Signing you in…" (docs/11 "Loading"). */
  signingIn?: boolean;
};

const NO_SESSION: CurrentSession = { user: null, signOut: null };

/** "all" for a role with all projects, else the sorted project ids: equal exactly when the scope is the same. */
export function projectScopeKey(scope: { all: boolean; projectIds: readonly string[] }): string {
  return scope.all ? 'all' : [...scope.projectIds].sort().join(',');
}

/** Until MSAL sign-in lands (S0-08, blocked on Entra) nobody is signed in. Never invent a name. */
export function useNoSession(): CurrentSession {
  return NO_SESSION;
}

let restoreStarted = false;

/**
 * Local development sign-in: the token comes from POST /v1/dev/token, the name from GET /v1/me.
 * The picker is a hook per build, not a runtime branch: `useCurrentUser` is bound once below.
 */
export function useDevSession(): CurrentSession {
  const state = useSyncExternalStore(devAuthStore.subscribe, devAuthStore.getSnapshot);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  // clear() drops queries that mounted observers still point at; a new epoch makes them ask again.
  const [epoch, setEpoch] = useState(0);
  const resetCache = useCallback(() => {
    queryClient.clear();
    setEpoch((e) => e + 1);
  }, [queryClient]);

  useEffect(() => {
    if (restoreStarted) return;
    restoreStarted = true;
    // clear(), not invalidate: the previous user's cached data must never render for the next one.
    void restoreDevSession().then(resetCache);
  }, [resetCache]);

  const me = useQuery({
    queryKey: ['me', state.userKey, epoch],
    enabled: state.token !== null,
    retry: false,
    queryFn: async () => {
      const { data } = await api.GET('/v1/me');
      if (!data) throw new Error('GET /v1/me returned no body.');
      return meResponseSchema.parse(data);
    },
  });

  const endSession = useCallback(() => {
    devSignOut();
    resetCache();
  }, [resetCache]);
  const [signOuts, setSignOuts] = useState(0);
  const signOut = useCallback(() => {
    setSignOuts((n) => n + 1);
    endSession();
  }, [endSession]);

  // An expired (1 h) or foreign token: go back to signed out rather than show a broken page.
  useEffect(() => {
    if (me.error instanceof ApiError && me.error.status === 401) endSession();
  }, [me.error, endSession]);

  // One sign-in at a time (docs/11 "Busy buttons"): a second pick while one runs starts nothing.
  const signingIn = useBusyAction(async (userKey: string) => {
    setError(null);
    try {
      await signInAs(userKey);
      resetCache();
    } catch (error: unknown) {
      setError(error instanceof Error ? error.message : 'Local sign-in failed.');
    }
  });
  const runSignIn = signingIn.run;
  const signIn = useCallback((userKey: string) => void runSignIn(userKey), [runSignIn]);

  const name = me.data ? (me.data.name ?? me.data.email ?? 'Signed in') : null;
  return {
    user: name ? { name } : null,
    signOut: state.token ? signOut : null,
    signOuts,
    permissions: me.data?.permissions,
    ...(me.data
      ? {
          userId: me.data.id,
          allProjects: me.data.projectScope.all,
          projectScopeKey: projectScopeKey(me.data.projectScope),
        }
      : {}),
    // A remembered demo user is signed in again after a reload; until then access is unknown.
    loading:
      state.token !== null ? me.isPending : sessionStorage.getItem(DEV_AUTH_STORAGE_KEY) !== null,
    signingIn: signingIn.busy,
    devMenu: createElement(DevSignInItems, {
      devSignIn: { users: devUsers, current: state.userKey, signIn, error, busy: signingIn.busy },
    }),
  };
}

// A constant per build: `import.meta.env.DEV` is false in a production build, so this picks
// useNoSession and the bundler drops useDevSession, devAuth.ts and the /dev/token URL (checkDist).
export const useCurrentUser: () => CurrentSession =
  import.meta.env.DEV && import.meta.env.VITE_AUTH_MODE === 'dev' ? useDevSession : useNoSession;
