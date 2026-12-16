import { useCallback, useEffect, useMemo } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  adminLinkTodoConfirmResultSchema,
  adminLinkTodoPageSchema,
  adminLinkTodoSchema,
  type LinkTodoKind,
} from '@nexus/shared';
import { hasPermission, useAccess } from '../../auth';
import { api } from '../client';
import { integrationKey } from './useIntegrationHealth';
import { NO_PROJECT_FILTERS, fetchProjects, projectsQueryKey } from './useProjects';
import { sourceSitesKey } from './useSourceSites';

/** The linking to-do list (S3-05, docs/10 `/admin/link-todo`, `admin.integrations`, all-projects admins). */
export const linkTodoKey = ['admin', 'link-todo'] as const;
export const LINK_TODO_PAGE_SIZE = 25;

export interface LinkTodoFilters {
  status: 'open' | 'linked' | 'ignored' | 'all';
  /** '' = every entity type. */
  entityType: '' | LinkTodoKind;
  sourceSystem: string;
  /** '' = any. */
  hasSuggestion: '' | 'true' | 'false';
  q: string;
}

export const DEFAULT_LINK_TODO_FILTERS: LinkTodoFilters = {
  status: 'open',
  entityType: '',
  sourceSystem: '',
  hasSuggestion: '',
  q: '',
};

function required<T>(data: T | undefined, what: string): T {
  if (data === undefined) throw new Error(`${what} returned no body.`);
  return data;
}

/** Oldest first, "Load more" paging by cursor. Asked only while `enabled` (its tab is open). */
export function useLinkTodos(filters: LinkTodoFilters, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...linkTodoKey, 'list', filters],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET('/v1/admin/link-todo', {
        params: {
          query: {
            limit: LINK_TODO_PAGE_SIZE,
            status: filters.status,
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(filters.entityType ? { entityType: filters.entityType } : {}),
            ...(filters.sourceSystem ? { sourceSystem: filters.sourceSystem } : {}),
            ...(filters.hasSuggestion ? { hasSuggestion: filters.hasSuggestion } : {}),
            ...(filters.q ? { q: filters.q } : {}),
          },
        },
      });
      return adminLinkTodoPageSchema.parse(required(data, 'GET /v1/admin/link-todo'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/**
 * A write changes the item, the open counts on integration health and (for a confirm) the project's
 * sources, which the DATOMS sites tab and the project page show, so the lists are refetched rather than
 * patched: the API is the only place that knows the result.
 */
function useRefetchAfterWrite() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: linkTodoKey }),
      queryClient.invalidateQueries({ queryKey: integrationKey }),
      queryClient.invalidateQueries({ queryKey: sourceSitesKey }),
      queryClient.invalidateQueries({ queryKey: [...projectsQueryKey, 'detail'] }),
    ]);
}

/** POST /admin/link-todo/{id}/confirm: accept the suggested project of a site item. */
export function useConfirmLinkTodo() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (id: string) => {
      const { data } = await api.POST('/v1/admin/link-todo/{id}/confirm', {
        params: { path: { id } },
      });
      return adminLinkTodoConfirmResultSchema.parse(
        required(data, 'POST /v1/admin/link-todo/{id}/confirm'),
      );
    },
    onSettled: refetch,
  });
}

/** POST /admin/link-todo/{id}/dismiss: the item becomes `ignored` and automatic linking stops for it. */
export function useDismissLinkTodo() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: { id: string; reason?: string }) => {
      const { data } = await api.POST('/v1/admin/link-todo/{id}/dismiss', {
        params: { path: { id: v.id } },
        body: v.reason ? { reason: v.reason } : {},
      });
      return adminLinkTodoSchema.parse(required(data, 'POST /v1/admin/link-todo/{id}/dismiss'));
    },
    onSettled: refetch,
  });
}

/**
 * Project names by id, for the candidate list of an `ambiguous_name` item (the API gives ids only).
 * Reads GET /v1/projects (every page) only while `enabled`; an id it does not know stays an id.
 */
export function useProjectNames(wanted: boolean) {
  // GET /v1/projects needs portfolio.read; without it nobody asks, and the ids stay ids.
  const access = useAccess();
  const enabled = wanted && hasPermission(access, 'portfolio.read');
  const list = useInfiniteQuery({
    queryKey: [...projectsQueryKey, 'list', NO_PROJECT_FILTERS],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchProjects(NO_PROJECT_FILTERS, pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = list;
  const pages = list.data?.pages.length ?? 0;
  useEffect(() => {
    if (enabled && hasNextPage && !isFetching && !isFetchNextPageError) void fetchNextPage();
  }, [enabled, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, pages]);
  const names = useMemo(
    () =>
      new Map((list.data?.pages ?? []).flatMap((p) => p.items.map((i) => [i.id, i.name] as const))),
    [list.data],
  );
  const { refetch } = list;
  /** Reads every loaded page again (a project that was taken away is then gone). Nothing without `portfolio.read`. */
  const refresh = useCallback(() => {
    if (enabled) void refetch({ cancelRefetch: false });
  }, [enabled, refetch]);
  return {
    names,
    loading: enabled && (list.isPending || hasNextPage),
    error: list.isError,
    refresh,
  };
}
