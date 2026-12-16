import { useInfiniteQuery } from '@tanstack/react-query';
import { equipmentPageSchema, type EquipmentSort } from '@nexus/shared';
import { api } from '../client';
import { liveRefresh } from './refresh';
import { projectsQueryKey } from './useProjects';

/** Rows per request of GET /v1/projects/{id}/equipment ("Load more" asks for the next page). */
export const EQUIPMENT_PAGE_SIZE = 50;

/**
 * The equipment table view (S6-06). Every field is sent to the API as it is; '' means "not set".
 * `type` is the asset type code, `category` the Nexus type category, `status` a DATOMS label exactly
 * as stored, `q` a name search.
 */
export interface EquipmentFilters {
  type: string;
  category: string;
  status: string;
  q: string;
  sort: EquipmentSort;
}

export const NO_EQUIPMENT_FILTERS: EquipmentFilters = {
  type: '',
  category: '',
  status: '',
  q: '',
  sort: 'name',
};

/** Under the project's live key, so whatever refreshes a project's live data can reach it too. */
export const equipmentListKey = (projectId: string, filters: EquipmentFilters) =>
  [...projectsQueryKey, 'live', projectId, 'equipment-table', filters] as const;

/** One page of GET /v1/projects/{projectId}/equipment (`asset.read`, keyset paging). */
export async function fetchEquipmentPage(
  projectId: string,
  filters: EquipmentFilters,
  cursor?: string,
) {
  const { data } = await api.GET('/v1/projects/{projectId}/equipment', {
    params: {
      path: { projectId },
      query: {
        limit: EQUIPMENT_PAGE_SIZE,
        sort: filters.sort,
        ...(cursor ? { cursor } : {}),
        ...(filters.type ? { type: filters.type } : {}),
        ...(filters.category ? { category: filters.category } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.q ? { q: filters.q } : {}),
      },
    },
  });
  if (!data) throw new Error('GET equipment returned no body.');
  return equipmentPageSchema.parse(data);
}

/**
 * The project's equipment, one page at a time: the table asks for the next page only when the user
 * presses "Load more" (unlike the project map, which needs every pin). `refresh: true` asks for every
 * loaded page again every 60 s while the tab is visible (ADR 0017).
 */
export function useEquipmentList(
  projectId: string,
  filters: EquipmentFilters,
  options: { refresh?: boolean } = {},
) {
  return useInfiniteQuery({
    queryKey: equipmentListKey(projectId, filters),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => fetchEquipmentPage(projectId, filters, pageParam),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    ...liveRefresh(options.refresh),
  });
}
