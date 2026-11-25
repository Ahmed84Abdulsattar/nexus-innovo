import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  adminGroupRolePageSchema,
  adminGroupRoleSchema,
  adminProjectAccessPageSchema,
  adminProjectAccessSchema,
  adminUserDetailSchema,
  adminUserPageSchema,
  type AdminProjectAccessCreate,
} from '@nexus/shared';
import { api } from '../client';

/** Users, group-to-role mappings and project grants (docs/10, all `admin.users.manage`). */
export const adminAccessKey = ['admin', 'access'] as const;

export const ADMIN_PAGE_SIZE = 25;

export interface AdminUserFilters {
  q: string;
  /** '' = every user. */
  active: '' | 'true' | 'false';
}

function required<T>(data: T | undefined, what: string): T {
  if (data === undefined) throw new Error(`${what} returned no body.`);
  return data;
}

// ---- Users ----

export function useAdminUsers(filters: AdminUserFilters) {
  return useInfiniteQuery({
    queryKey: [...adminAccessKey, 'users', filters],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET('/v1/admin/users', {
        params: {
          query: {
            limit: ADMIN_PAGE_SIZE,
            ...(pageParam ? { cursor: pageParam } : {}),
            ...(filters.q ? { q: filters.q } : {}),
            ...(filters.active ? { active: filters.active } : {}),
          },
        },
      });
      return adminUserPageSchema.parse(required(data, 'GET /v1/admin/users'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useAdminUser(userId: string | undefined) {
  return useQuery({
    queryKey: [...adminAccessKey, 'user', userId],
    enabled: userId !== undefined,
    queryFn: async () => {
      const { data } = await api.GET('/v1/admin/users/{userId}', {
        params: { path: { userId: userId! } },
      });
      return adminUserDetailSchema.parse(required(data, 'GET /v1/admin/users/{userId}'));
    },
  });
}

/**
 * Every admin write refetches the lists and the open user instead of patching the cache: one
 * change to a role or a mapping alters `roles` on many users at once, and the API is the only
 * place that knows the result (docs/08 section 2a).
 */
function useRefetchAfterWrite() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: adminAccessKey });
}

export function useSetUserActive() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: { userId: string; isActive: boolean }) => {
      const { data } = await api.PATCH('/v1/admin/users/{userId}', {
        params: { path: { userId: v.userId } },
        body: { isActive: v.isActive },
      });
      return adminUserDetailSchema.parse(required(data, 'PATCH /v1/admin/users/{userId}'));
    },
    onSettled: refetch,
  });
}

export function useGrantUserRole() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: { userId: string; roleCode: string }) => {
      const { data } = await api.POST('/v1/admin/users/{userId}/roles', {
        params: { path: { userId: v.userId } },
        body: { roleCode: v.roleCode },
      });
      return adminUserDetailSchema.parse(required(data, 'POST /v1/admin/users/{userId}/roles'));
    },
    onSettled: refetch,
  });
}

export function useRevokeUserRole() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: { userId: string; roleCode: string }) => {
      await api.DELETE('/v1/admin/users/{userId}/roles/{roleCode}', { params: { path: v } });
    },
    onSettled: refetch,
  });
}

// ---- Group mappings ----

export function useGroupRoles() {
  return useInfiniteQuery({
    queryKey: [...adminAccessKey, 'group-roles'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET('/v1/admin/group-roles', {
        params: { query: { limit: ADMIN_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) } },
      });
      return adminGroupRolePageSchema.parse(required(data, 'GET /v1/admin/group-roles'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useAddGroupRole() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: { groupId: string; roleCode: string; groupName?: string }) => {
      const { data } = await api.POST('/v1/admin/group-roles', { body: v });
      return adminGroupRoleSchema.parse(required(data, 'POST /v1/admin/group-roles'));
    },
    onSettled: refetch,
  });
}

export function useRemoveGroupRole() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: { groupId: string; roleCode: string }) => {
      await api.DELETE('/v1/admin/group-roles/{groupId}/{roleCode}', { params: { path: v } });
    },
    onSettled: refetch,
  });
}

// ---- Project access ----

export function useProjectAccess() {
  return useInfiniteQuery({
    queryKey: [...adminAccessKey, 'project-access'],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const { data } = await api.GET('/v1/admin/project-access', {
        params: { query: { limit: ADMIN_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) } },
      });
      return adminProjectAccessPageSchema.parse(required(data, 'GET /v1/admin/project-access'));
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useGrantProjectAccess() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (v: AdminProjectAccessCreate) => {
      const { data } = await api.POST('/v1/admin/project-access', { body: v });
      return adminProjectAccessSchema.parse(required(data, 'POST /v1/admin/project-access'));
    },
    onSettled: refetch,
  });
}

export function useRevokeProjectAccess() {
  const refetch = useRefetchAfterWrite();
  return useMutation({
    mutationFn: async (id: string) => {
      await api.DELETE('/v1/admin/project-access/{id}', { params: { path: { id } } });
    },
    onSettled: refetch,
  });
}
