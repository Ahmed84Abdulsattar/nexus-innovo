import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  integrationHealthSchema,
  integrationRunPageSchema,
  type SyncRunJob,
  type SyncRunStatus,
} from '@nexus/shared';
import { api } from '../client';
import { LIVE_REFRESH_MS } from './refresh';

/** Integration health (S3-06, docs/10 `admin.integrations`). Everything comes from Nexus's own API. */
export const integrationKey = ['admin', 'integrations'] as const;

/** The page re-reads Nexus's API every minute; the API reads Nexus's database only (hard rule 4). */
export const INTEGRATION_REFRESH_MS = LIVE_REFRESH_MS;
export const RUN_PAGE_SIZE = 10;

export const RUN_RANGES = [
  { value: '24h', label: 'Last 24 hours', hours: 24 },
  { value: '7d', label: 'Last 7 days', hours: 7 * 24 },
  { value: '30d', label: 'Last 30 days', hours: 30 * 24 },
  { value: '90d', label: 'Last 90 days', hours: 90 * 24 },
] as const;
export type RunRange = (typeof RUN_RANGES)[number]['value'];

export interface RunFilters {
  status: '' | SyncRunStatus;
  range: RunRange;
}

function required<T>(data: T | undefined, what: string): T {
  if (data === undefined) throw new Error(`${what} returned no body.`);
  return data;
}

export function useIntegrationHealth() {
  return useQuery({
    queryKey: [...integrationKey, 'health'],
    refetchInterval: INTEGRATION_REFRESH_MS,
    // A failed refresh keeps the last numbers on screen next to the error (QueryState shows the error first).
    queryFn: async () => {
      const { data } = await api.GET('/v1/admin/integrations/health');
      return integrationHealthSchema.parse(required(data, 'GET /v1/admin/integrations/health'));
    },
  });
}

/** One job's run history, newest first. Only fetched while `enabled` (the history is opened). */
export function useIntegrationRuns(job: SyncRunJob, filters: RunFilters, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [...integrationKey, 'runs', job, filters],
    enabled,
    initialPageParam: undefined as string | undefined,
    // Stop the minute refresh once more than one page is loaded: refetching refetches every page.
    refetchInterval: (query: { state: { data: { pages: unknown[] } | undefined } }) => {
      const loaded = query.state.data?.pages.length ?? 0;
      return loaded > 1 ? false : INTEGRATION_REFRESH_MS;
    },
    placeholderData: keepPreviousData,
    queryFn: async ({ pageParam }) => {
      // The first page resolves the range from now; the cursor carries the bounds, so later pages do not slide.
      const hours = RUN_RANGES.find((r) => r.value === filters.range)?.hours ?? 24;
      const from = new Date(Date.now() - hours * 3_600_000).toISOString();
      const { data } = await api.GET('/v1/admin/integrations/runs', {
        params: {
          query: {
            job,
            limit: RUN_PAGE_SIZE,
            ...(filters.status ? { status: filters.status } : {}),
            ...(pageParam ? { cursor: pageParam } : { from }),
          },
        },
      });
      return integrationRunPageSchema.parse(required(data, 'GET /v1/admin/integrations/runs'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
