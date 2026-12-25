import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { adminSourceSitePageSchema } from '@nexus/shared';
import { api } from '../client';

/**
 * The source's site list (D21-06h, docs/10 `/admin/source-sites`, `admin.integrations`, all-projects admins): the
 * DATOMS sites as Nexus last stored them. Read from Nexus's own API, which never calls the source for it.
 */
export const sourceSitesKey = ['admin', 'source-sites'] as const;
export const SOURCE_SITE_PAGE_SIZE = 25;

export interface SourceSiteFilters {
  /** `active`: not retired in Nexus; `missing`: those of them the source no longer lists (`retirable`); `retired`; `all`. */
  status: 'active' | 'missing' | 'retired' | 'all';
  /** '' = any. */
  linked: '' | 'true' | 'false';
  q: string;
}

async function fetchSourceSites(query: {
  limit: number;
  status: SourceSiteFilters['status'];
  linked?: 'true' | 'false';
  q?: string;
  cursor?: string;
}) {
  const { data } = await api.GET('/v1/admin/source-sites', { params: { query } });
  if (data === undefined) throw new Error('GET /v1/admin/source-sites returned no body.');
  return adminSourceSitePageSchema.parse(data);
}

/** By name (sites without a name last), "Load more" paging by cursor. */
export function useSourceSites(filters: SourceSiteFilters, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [...sourceSitesKey, 'list', filters],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      fetchSourceSites({
        limit: SOURCE_SITE_PAGE_SIZE,
        status: filters.status,
        ...(filters.linked ? { linked: filters.linked } : {}),
        ...(filters.q ? { q: filters.q } : {}),
        ...(pageParam ? { cursor: pageParam } : {}),
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Whether Nexus holds any site of the source, retired ones included: without one the tab has nothing to show. */
export function useHasSourceSites() {
  return useQuery({
    queryKey: [...sourceSitesKey, 'any'],
    queryFn: async () => (await fetchSourceSites({ limit: 1, status: 'all' })).items.length > 0,
  });
}
