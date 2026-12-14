import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { energySummarySchema, equipmentSummarySchema, projectAssetPageSchema } from '@nexus/shared';
import { api } from '../client';
import { nextCursor } from './paging';
import { liveRefresh } from './refresh';
import { projectsQueryKey } from './useProjects';

/** Rows per request of GET /v1/projects/{id}/assets. The API allows 500. */
export const PROJECT_ASSET_PAGE_SIZE = 500;

const liveKey = (projectId: string) => [...projectsQueryKey, 'live', projectId] as const;

/**
 * `refresh: true` asks again every 60 s while the tab is visible (ADR 0017, `LIVE_REFRESH`). The
 * project page sets it on one observer per query (the map's asset list and the two boxes); other
 * readers of the same query (the asset panel's latest values) get the new data through the cache.
 */
export interface LiveOptions {
  refresh?: boolean;
}

/** GET /v1/projects/{projectId}/equipment/summary (Box 2, `project.read`). */
export async function fetchEquipmentSummary(projectId: string) {
  const { data } = await api.GET('/v1/projects/{projectId}/equipment/summary', {
    params: { path: { projectId } },
  });
  if (!data) throw new Error('GET equipment/summary returned no body.');
  return equipmentSummarySchema.parse(data);
}

export function useEquipmentSummary(projectId: string, options: LiveOptions = {}) {
  return useQuery({
    queryKey: [...liveKey(projectId), 'equipment'],
    queryFn: () => fetchEquipmentSummary(projectId),
    ...liveRefresh(options.refresh),
  });
}

/** GET /v1/projects/{projectId}/energy/summary (Box 3, `project.read`). */
export async function fetchEnergySummary(projectId: string) {
  const { data } = await api.GET('/v1/projects/{projectId}/energy/summary', {
    params: { path: { projectId } },
  });
  if (!data) throw new Error('GET energy/summary returned no body.');
  return energySummarySchema.parse(data);
}

export function useEnergySummary(projectId: string, options: LiveOptions = {}) {
  return useQuery({
    queryKey: [...liveKey(projectId), 'energy'],
    queryFn: () => fetchEnergySummary(projectId),
    ...liveRefresh(options.refresh),
  });
}

/** One page of GET /v1/projects/{projectId}/assets (`asset.read`, keyset paging). */
export async function fetchProjectAssets(projectId: string, cursor?: string) {
  const { data } = await api.GET('/v1/projects/{projectId}/assets', {
    params: {
      path: { projectId },
      query: { limit: PROJECT_ASSET_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    },
  });
  if (!data) throw new Error('GET assets returned no body.');
  return projectAssetPageSchema.parse(data);
}

/**
 * Every asset of the project: the hook keeps asking for the next page until the API has no more, so
 * the map pins and the list are the whole project. A failed page stops the loop (`isFetchNextPageError`)
 * and the page shows a retry. `enabled: false` makes no request (the user has no `asset.read`).
 * With `refresh`, each refresh asks for every loaded page again (status and position of every pin).
 */
export function useProjectAssets(projectId: string, enabled = true, options: LiveOptions = {}) {
  const query = useInfiniteQuery({
    queryKey: [...liveKey(projectId), 'assets'],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchProjectAssets(projectId, pageParam),
    // At most MAX_AUTO_PAGES pages, and never a cursor the API already gave (no endless loop).
    getNextPageParam: nextCursor,
    ...liveRefresh(options.refresh),
  });
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  // The page count is a dependency on purpose: a fast page can finish inside one render, so the
  // flags alone would look unchanged and the loop would stall.
  const pageCount = query.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, pageCount]);
  return query;
}
