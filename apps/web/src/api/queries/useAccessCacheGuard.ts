import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

/**
 * Cached data must not outlive the access that fetched it (docs/11; security review D21-04 L2):
 * - when the permission goes (`allowed` false), every query under `key` is dropped;
 * - when the project scope of `/v1/me` changes (a project granted or revoked), every query under `key` is
 *   dropped too: unused ones are removed and the ones on screen are reset, so they show nothing old
 *   and ask the API again under the new scope.
 * `key` must be a constant (module scope).
 */
export function useAccessCacheGuard(key: QueryKey, allowed: boolean, scopeKey: string | undefined) {
  const client = useQueryClient();
  const previous = useRef(scopeKey);
  useEffect(() => {
    if (!allowed) client.removeQueries({ queryKey: key });
  }, [allowed, client, key]);
  useEffect(() => {
    if (previous.current === scopeKey) return;
    previous.current = scopeKey;
    client.removeQueries({ queryKey: key, type: 'inactive' });
    void client.resetQueries({ queryKey: key, type: 'active' });
  }, [scopeKey, client, key]);
}
