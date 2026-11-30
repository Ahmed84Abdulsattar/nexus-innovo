import { hasPermission, useAccess } from '../../auth';

/**
 * Whether to ask for the project's asset list (`asset.read`). Signed out, the call is still made and
 * the API answers 401 (the same as every page, docs/11); a signed-in user without the key gets no
 * request at all. While the user is being resolved nothing is requested yet.
 */
export function useAssetAccess(): { allowed: boolean; resolving: boolean } {
  const access = useAccess();
  return {
    allowed: access.status === 'signed-out' || hasPermission(access, 'asset.read'),
    resolving: access.status === 'loading',
  };
}
