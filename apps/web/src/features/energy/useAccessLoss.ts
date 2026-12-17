import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { describeError } from '../../api/errors';
import { projectsQueryKey } from '../../api/queries';

/**
 * Access that ends while the page is open (a grant revoked, a role changed). The page polls, so the
 * next answer says so:
 * - 404 (the project left the caller's scope) or 403: the cached trends of this page's assets are
 *   dropped, so nothing the caller may no longer see stays in memory;
 * - 404 also drops every cached live list of the project, asks for the project again (which then
 *   answers 404 too) and calls `onGone`, so the page shows not-found at once.
 * Returns whether access was lost (403 or 404), so the page stops drawing data.
 */
export function useAccessLoss({
  projectId,
  errors,
  assetIds,
  onGone,
}: {
  projectId: string;
  errors: readonly unknown[];
  /** The asset ids this page has shown (their trend keys are dropped). */
  assetIds: readonly string[];
  onGone: () => void;
}): boolean {
  const client = useQueryClient();
  const kinds = errors.map((error) => (error ? describeError(error).kind : null));
  const notFound = kinds.includes('not-found');
  const lost = notFound || kinds.includes('forbidden');
  // The ids and the callback are read when access is lost, not tracked as triggers. A refused list has no data any
  // more (`app/queryClient.ts`), so the ids it last showed are kept.
  const latest = useRef({ assetIds, onGone });
  latest.current = { assetIds: assetIds.length > 0 ? assetIds : latest.current.assetIds, onGone };

  useEffect(() => {
    if (!lost) return;
    const ids = new Set(latest.current.assetIds);
    client.removeQueries({
      predicate: (query) =>
        query.queryKey[0] === 'assets' &&
        query.queryKey[2] === 'trend' &&
        ids.has(String(query.queryKey[1])),
    });
    if (notFound) {
      latest.current.onGone();
      client.removeQueries({ queryKey: [...projectsQueryKey, 'live', projectId] });
      void client.invalidateQueries({ queryKey: [...projectsQueryKey, 'detail', projectId] });
    }
  }, [client, lost, notFound, projectId]);

  return lost;
}
