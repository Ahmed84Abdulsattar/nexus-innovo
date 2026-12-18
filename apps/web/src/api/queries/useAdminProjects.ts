import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import {
  ADMIN_ASSET_IDS_MAX,
  adminAssetPageSchema,
  adminDistrictListSchema,
  adminProjectAssetsResultSchema,
  adminProjectPageSchema,
  adminProjectSchema,
  adminProjectSourceSchema,
  type AdminAsset,
  type AdminProject,
  type AdminProjectCreate,
  type AdminProjectSourceCreate,
  type AdminProjectUpdate,
  type ProjectStateKey,
} from '@nexus/shared';
import { useEffect } from 'react';
import { hasPermission, useAccess } from '../../auth';
import { api } from '../client';
import { useAccessCacheGuard } from './useAccessCacheGuard';
import { integrationKey } from './useIntegrationHealth';
import { linkTodoKey } from './useLinkTodos';
import { projectsQueryKey } from './useProjects';
import { sourceSitesKey } from './useSourceSites';

/** The admin Projects screen (S3-09, docs/10 `/admin/projects*`, `admin.projects.manage`, project scoped). */
export const adminProjectsKey = ['admin', 'projects'] as const;

/**
 * The person's own place in the cache: who they are and their project scope are part of every key, so what one person or
 * scope read is never drawn for another, not even for one frame.
 */
function useOwnKey() {
  const { userId, scopeKey } = useAccess();
  return [...adminProjectsKey, userId ?? null, scopeKey ?? null] as const;
}

/** Whose place is the current one, per cache; null without the permission. Kept by `useAdminProjectsGuard`. */
const currentPlace = new WeakMap<QueryClient, string | null>();

/** For the app shell, on every page: these lists go with the access that read them, late write answers included. */
export function useAdminProjectsGuard() {
  const client = useQueryClient();
  const access = useAccess();
  const key = useOwnKey();
  const allowed = hasPermission(access, 'admin.projects.manage');
  useAccessCacheGuard(adminProjectsKey, allowed, access.scopeKey);
  const place = allowed ? JSON.stringify(key) : null;
  useEffect(() => {
    currentPlace.set(client, place);
  }, [client, place]);
}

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
  const key = useOwnKey();
  return useInfiniteQuery({
    queryKey: [...key, 'list', filters],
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
  const key = useOwnKey();
  return useQuery({
    queryKey: [...key, 'detail', projectId],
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
  const key = useOwnKey();
  return useInfiniteQuery({
    queryKey: [...key, 'assets', filters],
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
  const key = useOwnKey();
  return useQuery({
    queryKey: [...key, 'districts'],
    queryFn: async () => {
      const { data } = await api.GET('/v1/admin/districts');
      return adminDistrictListSchema.parse(required(data, 'GET /v1/admin/districts')).items;
    },
  });
}

// ---- Writes ----

/**
 * What every write does afterwards. A project answer goes into the cache under its own id, so a late answer never lands
 * on another project's page, and only in the place of the person and scope that sent the change (fixed when it was sent),
 * while that is still the current one: after a sign-out or a scope change it is dropped. Then everything a project change can touch is read again: these screens, the portfolio, the
 * linking lists and the open counts. A success waits for that (the dialog closes on fresh data); a refusal does not, so
 * its reason shows at once.
 */
function useAfterWrite() {
  const client = useQueryClient();
  const key = useOwnKey();
  const refetch = () =>
    Promise.all(
      [adminProjectsKey, projectsQueryKey, linkTodoKey, sourceSitesKey, integrationKey].map(
        (queryKey) => client.invalidateQueries({ queryKey }),
      ),
    );
  return {
    onMutate: () => key,
    store: (project: AdminProject, _sent: unknown, sentFrom: QueryKey) => {
      if (currentPlace.get(client) !== JSON.stringify(sentFrom)) return;
      client.setQueryData([...sentFrom, 'detail', project.id], project);
    },
    onSettled: (_data: unknown, error: Error | null) => {
      const done = refetch();
      return error ? undefined : done;
    },
  };
}

export function useCreateProject() {
  const { onMutate, store, onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (body: AdminProjectCreate) => {
      const { data } = await api.POST('/v1/admin/projects', { body });
      return adminProjectSchema.parse(required(data, 'POST /v1/admin/projects'));
    },
    onMutate,
    onSuccess: store,
    onSettled,
  });
}

/** Fields (only the changed ones), or `{ retired }` on its own. */
export function useUpdateProject() {
  const { onMutate, store, onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; body: AdminProjectUpdate }) => {
      const { data } = await api.PATCH('/v1/admin/projects/{projectId}', {
        params: { path: { projectId: v.projectId } },
        body: v.body,
      });
      return adminProjectSchema.parse(required(data, 'PATCH /v1/admin/projects/{projectId}'));
    },
    onMutate,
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

/**
 * "Retire this site" (D21-06j): the site record and its link in force get `retired_at`; nothing is deleted. The answer is
 * not kept, so one that comes after a change of user or scope leaves nothing behind: the lists are read again instead.
 * `expectedProjectId` is the project of the link the person was shown (null: none); the API refuses
 * (`source_site_project_changed`) when the link is another one by now.
 */
export function useRetireSourceSite() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: {
      siteId: string;
      expectedProjectId: string | null;
      reason?: string;
    }) => {
      await api.POST('/v1/admin/source-sites/{id}/retire', {
        params: { path: { id: v.siteId } },
        body: {
          expectedProjectId: v.expectedProjectId,
          ...(v.reason ? { reason: v.reason } : {}),
        },
      });
    },
    onSettled,
  });
}

/**
 * All or nothing: one refused asset changes none. The API compares where the person was shown each asset with where it
 * is now, and refuses (`asset_project_changed`) when one differs.
 */
export function useAssignAssets() {
  const { onSettled } = useAfterWrite();
  return useMutation({
    mutationFn: async (v: { projectId: string; assets: readonly AdminAsset[] }) => {
      const { data } = await api.POST('/v1/admin/projects/{projectId}/assets', {
        params: { path: { projectId: v.projectId } },
        body: {
          assetIds: v.assets.map((asset) => asset.id),
          expectedProjects: v.assets.map((asset) => ({
            assetId: asset.id,
            projectId: asset.projectId,
          })),
        },
      });
      return adminProjectAssetsResultSchema.parse(
        required(data, 'POST /v1/admin/projects/{projectId}/assets'),
      );
    },
    onSettled,
  });
}

/**
 * Where the given assets are now, after a refusal: read by id, as many at a time as the API takes. One that is missing
 * from the answer is retired or no longer visible.
 */
export function useReadAssetsAgain() {
  return useMutation({
    mutationFn: async (assets: readonly AdminAsset[]) => {
      const found = new Map<string, AdminAsset>();
      for (let from = 0; from < assets.length; from += ADMIN_ASSET_IDS_MAX) {
        const ids = assets.slice(from, from + ADMIN_ASSET_IDS_MAX).map((asset) => asset.id);
        const { data } = await api.GET('/v1/admin/assets', {
          params: { query: { ids: ids.join(','), limit: ADMIN_ASSET_IDS_MAX } },
        });
        const page = adminAssetPageSchema.parse(required(data, 'GET /v1/admin/assets'));
        for (const asset of page.items) found.set(asset.id, asset);
      }
      return found;
    },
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
