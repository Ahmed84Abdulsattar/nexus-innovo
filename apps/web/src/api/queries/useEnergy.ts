import { useInfiniteQuery, useQueries, type UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  energyAssetPageSchema,
  trendResponseSchema,
  type TrendRange,
  type TrendResponse,
} from '@nexus/shared';
import { api } from '../client';
import { nextCursor } from './paging';
import { LIVE_REFRESH, LIVE_REFRESH_MS } from './refresh';
import { projectsQueryKey } from './useProjects';

/** Rows per request of GET /v1/projects/{id}/energy/assets. The API allows 500. */
export const ENERGY_ASSET_PAGE_SIZE = 500;

/**
 * How often the energy page asks again while it is open (the 60 s refresh of ADR 0017, docs/11
 * "Live updates"). Reads Nexus's database only, never DATOMS (hard rule 4).
 */
export const ENERGY_REFRESH_MS = LIVE_REFRESH_MS;

/** One page of GET /v1/projects/{projectId}/energy/assets (`asset.read`, keyset paging by name). */
export async function fetchEnergyAssets(projectId: string, cursor?: string) {
  const { data } = await api.GET('/v1/projects/{projectId}/energy/assets', {
    params: {
      path: { projectId },
      query: { limit: ENERGY_ASSET_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    },
  });
  if (!data) throw new Error('GET energy/assets returned no body.');
  return energyAssetPageSchema.parse(data);
}

/**
 * Every energy asset of the project with its approved energy values as reported (S5-07). The hook
 * keeps asking for the next page until the API has no more, because sorting and filtering happen on
 * the whole list (the endpoint sorts by name only). A failed page stops the loop
 * (`isFetchNextPageError`) and the page offers a retry. `enabled: false` makes no request.
 */
export function useEnergyAssets(projectId: string, enabled = true) {
  const query = useInfiniteQuery({
    queryKey: [...projectsQueryKey, 'live', projectId, 'energy-assets'],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchEnergyAssets(projectId, pageParam),
    // At most MAX_AUTO_PAGES pages, and never a cursor the API already gave (no endless loop).
    getNextPageParam: nextCursor,
    ...LIVE_REFRESH,
  });
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  // The page count is a dependency on purpose (see useProjectAssets): a fast page can finish inside
  // one render, so the flags alone would look unchanged and the loop would stall.
  const pageCount = query.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, pageCount]);
  return query;
}

/** GET /v1/assets/{assetId}/trend (`telemetry.history`): rollup buckets of one parameter. */
export async function fetchAssetTrend(assetId: string, parameter: string, range: TrendRange) {
  const { data } = await api.GET('/v1/assets/{assetId}/trend', {
    params: { path: { assetId }, query: { parameter, range } },
  });
  if (!data) throw new Error('GET trend returned no body.');
  return trendResponseSchema.parse(data);
}

export const assetTrendKey = (assetId: string, parameter: string, range: TrendRange) =>
  ['assets', assetId, 'trend', parameter, range] as const;

type TrendResult = UseQueryResult<TrendResponse>;

/** What a chart needs from its trend requests. Module level, so useQueries can keep the result stable. */
function combineTrends(results: TrendResult[]) {
  const ok = results.every((result) => result.isSuccess);
  return {
    /** Every response, in the order asked, once all of them have arrived. */
    data: ok ? results.map((result) => result.data as TrendResponse) : undefined,
    error: results.find((result) => result.isError)?.error,
    fetching: results.some((result) => result.isFetching),
    /** Asks again for the requests that failed. */
    retry: () =>
      results.filter((result) => result.isError).forEach((result) => void result.refetch()),
  };
}

/**
 * One trend request per (asset, parameter) for one range. Each series is fetched on its own: the API
 * never combines assets (ADR 0014), and the chart overlays them. `enabled: false` (no
 * `telemetry.history`) makes no request at all.
 */
export function useAssetTrends(
  series: readonly { assetId: string; parameter: string }[],
  range: TrendRange,
  enabled = true,
) {
  return useQueries({
    queries: series.map(({ assetId, parameter }) => ({
      queryKey: assetTrendKey(assetId, parameter, range),
      queryFn: () => fetchAssetTrend(assetId, parameter, range),
      enabled,
    })),
    combine: combineTrends,
  });
}
