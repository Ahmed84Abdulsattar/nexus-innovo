import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { energySummarySchema, equipmentSummarySchema, projectAssetPageSchema } from '@nexus/shared';
import { api } from '../client';
import { projectsQueryKey } from './useProjects';

/** Rows per request of GET /v1/projects/{id}/assets. The API allows 500. */
export const PROJECT_ASSET_PAGE_SIZE = 500;

const liveKey = (projectId: string) => [...projectsQueryKey, 'live', projectId] as const;

/** GET /v1/projects/{projectId}/equipment/summary (Box 2, `project.read`). */
export async function fetchEquipmentSummary(projectId: string) {
  const { data } = await api.GET('/v1/projects/{projectId}/equipment/summary', {
    params: { path: { projectId } },
  });
  if (!data) throw new Error('GET equipment/summary returned no body.');
  return equipmentSummarySchema.parse(data);
}

export function useEquipmentSummary(projectId: string) {
  return useQuery({
    queryKey: [...liveKey(projectId), 'equipment'],
    queryFn: () => fetchEquipmentSummary(projectId),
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

/** `refetchInterval` (ms) asks again while the page is open; the project page leaves it off. */
export function useEnergySummary(projectId: string, options: { refetchInterval?: number } = {}) {
  return useQuery({
    queryKey: [...liveKey(projectId), 'energy'],
    queryFn: () => fetchEnergySummary(projectId),
    ...(options.refetchInterval ? { refetchInterval: options.refetchInterval } : {}),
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
 * `refetchInterval` (ms) asks again while a page is open; the project page leaves it off.
 */
export function useProjectAssets(
  projectId: string,
  enabled = true,
  options: { refetchInterval?: number } = {},
) {
  const query = useInfiniteQuery({
    queryKey: [...liveKey(projectId), 'assets'],
    enabled,
    ...(options.refetchInterval ? { refetchInterval: options.refetchInterval } : {}),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchProjectAssets(projectId, pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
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
