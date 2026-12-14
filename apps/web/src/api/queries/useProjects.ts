import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  projectDetailSchema,
  projectPageSchema,
  projectSummarySchema,
  type ProjectSort,
} from '@nexus/shared';
import { api } from '../client';
import { liveRefresh } from './refresh';

export const projectsQueryKey = ['projects'] as const;

/** Rows per request. The API allows 500; 100 keeps the first paint quick (N-04). */
export const PROJECT_PAGE_SIZE = 100;

/** The filters and sort of GET /v1/projects. An empty string means "not set". */
export interface ProjectListFilters {
  q: string;
  state: string;
  type: string;
  /** A district id from /v1/projects/summary. */
  district: string;
  sort: ProjectSort;
}

export const NO_PROJECT_FILTERS: ProjectListFilters = {
  q: '',
  state: '',
  type: '',
  district: '',
  sort: 'name',
};

/** One page of GET /v1/projects (keyset paging: `cursor` is the previous page's `nextCursor`). */
export async function fetchProjects(
  filters: ProjectListFilters = NO_PROJECT_FILTERS,
  cursor?: string,
  limit: number = PROJECT_PAGE_SIZE,
) {
  const { data } = await api.GET('/v1/projects', {
    params: {
      query: {
        limit,
        sort: filters.sort,
        ...(cursor ? { cursor } : {}),
        ...(filters.q ? { q: filters.q } : {}),
        ...(filters.state ? { state: filters.state } : {}),
        ...(filters.type ? { type: filters.type } : {}),
        ...(filters.district ? { district: filters.district } : {}),
      },
    },
  });
  if (!data) throw new Error('GET /v1/projects returned no body.');
  return projectPageSchema.parse(data);
}

/**
 * The project list for the portfolio: every page the API has for these filters, loaded with
 * `fetchNextPage` (the page keeps calling it until `hasNextPage` is false, so the map pins are the
 * whole filtered list). While a new filter loads, the previous result stays on screen.
 * `refresh: true` (the portfolio map) asks for every loaded page again every 60 s while the tab is
 * visible (ADR 0017); other pickers read the list once.
 */
export function useProjectList(filters: ProjectListFilters, options: { refresh?: boolean } = {}) {
  return useInfiniteQuery({
    queryKey: [...projectsQueryKey, 'list', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchProjects(filters, pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    ...liveRefresh(options.refresh),
  });
}

/** GET /v1/projects/summary: counts by state, district and type over the caller's projects. */
export async function fetchProjectsSummary() {
  const { data } = await api.GET('/v1/projects/summary');
  if (!data) throw new Error('GET /v1/projects/summary returned no body.');
  return projectSummarySchema.parse(data);
}

/** `refresh: true` asks again every 60 s while the tab is visible (ADR 0017; one observer only). */
export function useProjectsSummary(options: { refresh?: boolean } = {}) {
  return useQuery({
    queryKey: [...projectsQueryKey, 'summary'],
    queryFn: fetchProjectsSummary,
    ...liveRefresh(options.refresh),
  });
}

/** GET /v1/projects/{projectId}: the list item plus the details only the project page needs. */
export async function fetchProject(projectId: string) {
  const { data } = await api.GET('/v1/projects/{projectId}', {
    params: { path: { projectId } },
  });
  if (!data) throw new Error('GET /v1/projects/{projectId} returned no body.');
  return projectDetailSchema.parse(data);
}

/** `refresh: true` (the project page header) asks again every 60 s while the tab is visible. */
export function useProject(projectId: string, options: { refresh?: boolean } = {}) {
  return useQuery({
    queryKey: [...projectsQueryKey, 'detail', projectId],
    queryFn: () => fetchProject(projectId),
    ...liveRefresh(options.refresh),
  });
}
