import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  adminAssetPageSchema,
  adminDistrictListSchema,
  adminProjectAssetsResultSchema,
  adminProjectPageSchema,
  adminProjectSchema,
  adminProjectSourceSchema,
  type AdminProject,
  type AdminProjectCreate,
  type AdminProjectSourceCreate,
  type AdminProjectUpdate,
  type ProjectStateKey,
} from '@nexus/shared';
import { api } from '../client';
import { integrationKey } from './useIntegrationHealth';
import { linkTodoKey } from './useLinkTodos';
import { projectsQueryKey } from './useProjects';
import { sourceSitesKey } from './useSourceSites';

/** The admin Projects screen (S3-09, docs/10 `/admin/projects*`, `admin.projects.manage`, project scoped). */
export const adminProjectsKey = ['admin', 'projects'] as const;
const detailKey = (projectId: string) => [...adminProjectsKey, 'detail', projectId] as const;

export const ADMIN_PROJECT_PAGE_SIZE = 25;
export const ADMIN_ASSET_PAGE_SIZE = 50;

export interface AdminProjectFilters {
  q: string;
  /** '' = any state. */
  state: '' | ProjectStateKey;
  status: 'active' | 'retired' | 'all';
  /** `true`: only projects with no site link in force; '' = any. */
  awaitingSource: '' | 'true' | 'false';
}

export interface AdminAssetFilters {
  q: string;
  /** Only the assets of this project. */
  projectId?: string;
  /** `true`: in no project; `false`: in one; '' = both. */
  unassigned: '' | 'true' | 'false';
  includeRetired: boolean;
}

function required<T>(data: T | undefined, what: string): T {
  if (data === undefined) throw new Error(`${what} returned no body.`);
  return data;
}

// ---- Reads ----

/** By name, "Load more" paging by cursor. */
export function useAdminProjects(filters: AdminProjectFilters) {
  return useInfiniteQuery({
    queryKey: [...adminProjectsKey, 'list', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET('/v1/admin/projects', {
        params: {
          query: {
            limit: ADMIN_PROJECT_PAGE_SIZE,
            status: filters.status,
            ...(filters.q ? { q: filters.q } : {}),
            ...(filters.state ? { state: filters.state } : {}),
            ...(filters.awaitingSource ? { awaitingSource: filters.awaitingSource } : {}),
            ...(pageParam ? { cursor: pageParam } : {}),
          },
        },
      });
      return adminProjectPageSchema.parse(required(data, 'GET /v1/admin/projects'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** One project with its boundary and every site link, history included. Retired projects too. */
export function useAdminProject(projectId: string) {
  return useQuery({
    queryKey: detailKey(projectId),
    queryFn: async () => {
      const { data } = await api.GET('/v1/admin/projects/{projectId}', {
        params: { path: { projectId } },
      });
      return adminProjectSchema.parse(required(data, 'GET /v1/admin/projects/{projectId}'));
    },
  });
}

/** Assets by name, also those in no project yet (the only list that has them). */
export function useAdminAssets(filters: AdminAssetFilters) {
  return useInfiniteQuery({
    queryKey: [...adminProjectsKey, 'assets', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET('/v1/admin/assets', {
        params: {
          query: {
            limit: ADMIN_ASSET_PAGE_SIZE,
            ...(filters.projectId ? { projectId: filters.projectId } : {}),
            ...(filters.unassigned ? { unassigned: filters.unassigned } : {}),
            ...(filters.q ? { q: filters.q } : {}),
            ...(filters.includeRetired ? { includeRetired: 'true' as const } : {}),
            ...(pageParam ? { cursor: pageParam } : {}),
          },
        },
      });
      return adminAssetPageSchema.parse(required(data, 'GET /v1/admin/assets'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Every district, for the project form. */
export function useAdminDistricts() {
  return useQuery({
    queryKey: [...adminProjectsKey, 'districts'],
    queryFn: async () => {
      const { data } = await api.GET('/v1/admin/districts');
      return adminDistrictListSchema.parse(required(data, 'GET /v1/admin/districts')).items;
    },
  });
}

// ---- Writes ----

/**
 * What every write does afterwards. A project answer goes into the cache under its own id, so a late answer never lands
 * on another project's page. Then everything a project change can touch is read again: these screens, the portfolio, the
 * linking lists and the open counts. A success waits for that (the dialog closes on fresh data); a refusal does not, so
 * its reason shows at once.
 */
function useAfterWrite() {
  const client = useQueryClient();
  const refetch = () =>
    Promise.all(
      [adminProjectsKey, projectsQueryKey, linkTodoKey, sourceSitesKey, integrationKey].map(
        (queryKey) => client.invalidateQueries({ queryKey }),
      ),
    );
  return {
    store: (project: AdminProject) => client.setQueryData(detailKey(project.id), project),
    onSettled: (_data: unknown, error: Error | null) => {
      const done = refetch();
      return error ? undefined : done;
    },
  };
}

export function useCreateProject() {
  const { store, onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (body: AdminProjectCreate) => {
      const { data } = await api.POST('/v1/admin/projects', { body });
      return adminProjectSchema.parse(required(data, 'POST /v1/admin/projects'));
    },
    onSuccess: store,
    onSettled,
  });
}

/** Fields (only the changed ones), or `{ retired }` on its own. */
export function useUpdateProject() {
  const { store, onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; body: AdminProjectUpdate }) => {
      const { data } = await api.PATCH('/v1/admin/projects/{projectId}', {
        params: { path: { projectId: v.projectId } },
        body: v.body,
      });
      return adminProjectSchema.parse(required(data, 'PATCH /v1/admin/projects/{projectId}'));
    },
    onSuccess: store,
    onSettled,
  });
}

export function useLinkSource() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; body: AdminProjectSourceCreate }) => {
      const { data } = await api.POST('/v1/admin/projects/{projectId}/sources', {
        params: { path: { projectId: v.projectId } },
        body: v.body,
      });
      return adminProjectSourceSchema.parse(
        required(data, 'POST /v1/admin/projects/{projectId}/sources'),
      );
    },
    onSettled,
  });
}

export function useSetFeedsFields() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; linkId: string; feedsFields: boolean }) => {
      const { data } = await api.PATCH('/v1/admin/projects/{projectId}/sources/{linkId}', {
        params: { path: { projectId: v.projectId, linkId: v.linkId } },
        body: { feedsFields: v.feedsFields },
      });
      return adminProjectSourceSchema.parse(
        required(data, 'PATCH /v1/admin/projects/{projectId}/sources/{linkId}'),
      );
    },
    onSettled,
  });
}

/** The link stays as history; nothing is deleted. */
export function useUnlinkSource() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; linkId: string; reason?: string }) => {
      const { data } = await api.POST('/v1/admin/projects/{projectId}/sources/{linkId}/unlink', {
        params: { path: { projectId: v.projectId, linkId: v.linkId } },
        body: v.reason ? { reason: v.reason } : {},
      });
      return adminProjectSourceSchema.parse(
        required(data, 'POST /v1/admin/projects/{projectId}/sources/{linkId}/unlink'),
      );
    },
    onSettled,
  });
}

/** Both are all or nothing: one refused asset changes none. */
export function useAssignAssets() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; assetIds: string[] }) => {
      const { data } = await api.POST('/v1/admin/projects/{projectId}/assets', {
        params: { path: { projectId: v.projectId } },
        body: { assetIds: v.assetIds },
      });
      return adminProjectAssetsResultSchema.parse(
        required(data, 'POST /v1/admin/projects/{projectId}/assets'),
      );
    },
    onSettled,
  });
}

export function useRemoveAssets() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; assetIds: string[] }) => {
      const { data } = await api.POST('/v1/admin/projects/{projectId}/assets/remove', {
        params: { path: { projectId: v.projectId } },
        body: { assetIds: v.assetIds },
      });
      return adminProjectAssetsResultSchema.parse(
        required(data, 'POST /v1/admin/projects/{projectId}/assets/remove'),
      );
    },
    onSettled,
  });
}
