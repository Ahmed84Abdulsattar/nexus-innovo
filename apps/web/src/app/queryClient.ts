import { QueryCache, QueryClient, type Query } from '@tanstack/react-query';
import { isAccessError, retryDelay, shouldRetry } from '../api/errors';

/**
 * The two rules every query follows after a failed request. They live here, in the cache itself, so no screen can
 * forget them (docs/11 "Live updates"):
 * - **Access ended (403 or 404): the cached data of that query is dropped**, so no later state can show it again (a
 *   500 at the next refresh would otherwise read as "could not refresh" over the old data). The error then stays until
 *   a request succeeds: TanStack Query sets a query without data back to "loading" at every refresh, which would
 *   flicker, and would draw the previous filter's rows as a placeholder.
 * - **A failed "Load more" is not a failed refresh**: its error ends when the next refresh starts, so that refresh does
 *   not show "Could not refresh" while it runs.
 * Other queries are never touched: one asset's 404 says nothing about another asset.
 */
function createQueryCache(): QueryCache {
  type AnyQuery = Query<unknown, unknown, unknown>;
  /** The last error of each query whose access ended and that has not succeeded since. */
  const refused = new WeakMap<AnyQuery, Error>();
  const pageFailed = new WeakSet<AnyQuery>();
  const cache = new QueryCache({
    onError: (error, query) => {
      pageFailed.delete(query);
      if (isAccessError(error)) {
        // `fetchMeta`: a refused "Load more" is the error of the whole list, not of one page.
        query.setState({ data: undefined, dataUpdatedAt: 0, fetchMeta: null });
        refused.set(query, error);
      } else if (refused.has(query)) {
        refused.set(query, error);
      } else if (query.state.fetchMeta?.fetchMore) {
        pageFailed.add(query);
      }
    },
    onSuccess: (_data, query) => {
      refused.delete(query);
      pageFailed.delete(query);
    },
  });
  cache.subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'fetch') return;
    const { query } = event;
    const { data, errorUpdateCount, status, fetchMeta } = query.state;
    const error = refused.get(query);
    // `errorUpdateCount` is 0 after a reset (the project scope changed): that is a first load again.
    if (error && data === undefined && errorUpdateCount > 0) {
      query.setState({ status: 'error', error });
    } else if (pageFailed.has(query) && status === 'error' && !fetchMeta?.fetchMore) {
      query.setState({ status: 'success', error: null });
    }
  });
  return cache;
}

/** `retry: false` is for tests, where back-off delays would only slow things down. */
export function createQueryClient(overrides: { retry?: boolean } = {}): QueryClient {
  return new QueryClient({
    queryCache: createQueryCache(),
    defaultOptions: {
      queries: {
        retry: overrides.retry === false ? false : shouldRetry,
        retryDelay,
        refetchOnWindowFocus: false,
      },
    },
  });
}
