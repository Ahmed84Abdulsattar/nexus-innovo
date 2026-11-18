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
import { ApiError } from '../api/client';
import { createPendingClient } from '../api/queries/pendingClient';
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
  /** True while who the user is, and so what they may open, is not known yet. */
  loading?: boolean;
};

const NO_SESSION: CurrentSession = { user: null, signOut: null };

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

  useEffect(() => {
    if (restoreStarted) return;
    restoreStarted = true;
    void restoreDevSession().then(() => queryClient.invalidateQueries());
  }, [queryClient]);

  const me = useQuery({
    queryKey: ['me', state.userKey],
    enabled: state.token !== null,
    retry: false,
    // GET /v1/me (S1-10). Typed through the pending client: the generated schema keeps the /v1 prefix in its paths.
    queryFn: async () => meResponseSchema.parse((await createPendingClient().GET('/me')).data),
  });

  const signOut = useCallback(() => {
    devSignOut();
    queryClient.clear();
  }, [queryClient]);

  // An expired (1 h) or foreign token: go back to signed out rather than show a broken page.
  useEffect(() => {
    if (me.error instanceof ApiError && me.error.status === 401) signOut();
  }, [me.error, signOut]);

  const signIn = useCallback(
    (userKey: string) => {
      setError(null);
      signInAs(userKey)
        .then(() => queryClient.invalidateQueries())
        .catch((error: unknown) => {
          setError(error instanceof Error ? error.message : 'Local sign-in failed.');
        });
    },
    [queryClient],
  );

  const name = me.data ? (me.data.name ?? me.data.email ?? 'Signed in') : null;
  return {
    user: name ? { name } : null,
    signOut: state.token ? signOut : null,
    permissions: me.data?.permissions,
    // A remembered demo user is signed in again after a reload; until then access is unknown.
    loading:
      state.token !== null ? me.isPending : sessionStorage.getItem(DEV_AUTH_STORAGE_KEY) !== null,
    devMenu: createElement(DevSignInItems, {
      devSignIn: { users: devUsers, current: state.userKey, signIn, error },
    }),
  };
}

// A constant per build: `import.meta.env.DEV` is false in a production build, so this picks
// useNoSession and the bundler drops useDevSession, devAuth.ts and the /dev/token URL (checkDist).
export const useCurrentUser: () => CurrentSession =
  import.meta.env.DEV && import.meta.env.VITE_AUTH_MODE === 'dev' ? useDevSession : useNoSession;
