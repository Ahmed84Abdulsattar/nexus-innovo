import { EQUIPMENT_SORTS, type EquipmentSort } from '@nexus/shared';
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { NO_EQUIPMENT_FILTERS, type EquipmentFilters } from '../../api/queries';

/** Longest search text (the API's limit for `q`, docs/10). */
export const MAX_SEARCH_LENGTH = 100;

/** The sorts the UI offers; the labels are plain words, the values are the API's `sort`. */
export const SORT_OPTIONS: { value: EquipmentSort; label: string }[] = [
  { value: 'name', label: 'Name A to Z' },
  { value: '-name', label: 'Name Z to A' },
  { value: 'type', label: 'Type A to Z' },
  { value: '-type', label: 'Type Z to A' },
  { value: 'status', label: 'DATOMS status A to Z' },
  { value: '-status', label: 'DATOMS status Z to A' },
  { value: '-statusSince', label: 'Status since, newest first' },
  { value: 'statusSince', label: 'Status since, oldest first' },
  { value: '-lastPacket', label: 'Last data, newest first' },
  { value: 'lastPacket', label: 'Last data, oldest first' },
];

const isSort = (value: string | null): value is EquipmentSort =>
  (EQUIPMENT_SORTS as readonly (string | null)[]).includes(value);

/**
 * Reads the table view from the URL (`q`, `type`, `category`, `status`, `sort`), so a link
 * reproduces it. A malformed value is ignored (the default view), never sent to the API.
 */
export function parseFilters(params: URLSearchParams): EquipmentFilters {
  const sort = params.get('sort');
  return {
    q: (params.get('q') ?? '').trim().slice(0, MAX_SEARCH_LENGTH),
    type: (params.get('type') ?? '').slice(0, 100),
    category: (params.get('category') ?? '').slice(0, 40),
    status: (params.get('status') ?? '').slice(0, 100),
    sort: isSort(sort) ? sort : NO_EQUIPMENT_FILTERS.sort,
  };
}

/** Writes only what differs from the default, so the default view has a clean URL. */
export function toSearchParams(filters: EquipmentFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.type) params.set('type', filters.type);
  if (filters.category) params.set('category', filters.category);
  if (filters.status) params.set('status', filters.status);
  if (filters.sort !== NO_EQUIPMENT_FILTERS.sort) params.set('sort', filters.sort);
  return params;
}

/** True when any filter or search is set (the sort alone is not a filter). */
export function hasActiveFilters(filters: EquipmentFilters): boolean {
  return Boolean(filters.q || filters.type || filters.category || filters.status);
}

/** The equipment filters held in the URL. Changes replace the history entry (typing is not a step). */
export function useEquipmentFilters() {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => parseFilters(params), [params]);
  const update = useCallback(
    (patch: Partial<EquipmentFilters>) => {
      setParams((current) => toSearchParams({ ...parseFilters(current), ...patch }), {
        replace: true,
      });
    },
    [setParams],
  );
  const clear = useCallback(() => update({ q: '', type: '', category: '', status: '' }), [update]);
  return { filters, search: params.toString(), update, clear };
}
