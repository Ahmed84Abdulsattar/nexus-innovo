import { PROJECT_SORTS, PROJECT_TYPE_FILTER_MAX, type ProjectSort } from '@nexus/shared';
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { NO_PROJECT_FILTERS, type ProjectListFilters } from '../../api/queries';

/** Longest search text (the API's limit for `q`, docs/10). */
export const MAX_SEARCH_LENGTH = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The sorts the UI offers; the labels are plain words, the values are the API's `sort`. */
export const SORT_OPTIONS: { value: ProjectSort; label: string }[] = [
  { value: 'name', label: 'Name A to Z' },
  { value: '-name', label: 'Name Z to A' },
  { value: 'state', label: 'State' },
  { value: '-updatedAt', label: 'Recently updated' },
];

/**
 * Reads the portfolio view from the URL query string (`q`, `state`, `type`, `district`, `sort`), so
 * a link reproduces the view. Anything malformed is ignored rather than sent to the API: a bad link
 * shows the default view, not an error.
 */
export function parseFilters(params: URLSearchParams): ProjectListFilters {
  const sort = params.get('sort');
  const district = params.get('district') ?? '';
  return {
    q: (params.get('q') ?? '').trim().slice(0, MAX_SEARCH_LENGTH),
    state: (params.get('state') ?? '').slice(0, 40),
    type: (params.get('type') ?? '').slice(0, PROJECT_TYPE_FILTER_MAX),
    district: UUID.test(district) ? district : '',
    sort: (PROJECT_SORTS as readonly string[]).includes(sort ?? '')
      ? (sort as ProjectSort)
      : NO_PROJECT_FILTERS.sort,
  };
}

/** Writes only what differs from the default, so the default view has a clean URL. */
export function toSearchParams(filters: ProjectListFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.state) params.set('state', filters.state);
  if (filters.type) params.set('type', filters.type);
  if (filters.district) params.set('district', filters.district);
  if (filters.sort !== NO_PROJECT_FILTERS.sort) params.set('sort', filters.sort);
  return params;
}

/** True when any filter or search is set (the sort alone is not a filter). */
export function hasActiveFilters(filters: ProjectListFilters): boolean {
  return Boolean(filters.q || filters.state || filters.type || filters.district);
}

/** The query-string key of the selected project, so a link reproduces the open map card. */
export const PROJECT_PARAM = 'project';

/** The selected project id from the URL, or undefined when there is none or it is not an id. */
export function parseSelectedProject(params: URLSearchParams): string | undefined {
  const id = params.get(PROJECT_PARAM) ?? '';
  return UUID.test(id) ? id : undefined;
}

/** The filters plus the selected project (if any), as the portfolio's query string. */
function withSelection(filters: ProjectListFilters, project: string | undefined): URLSearchParams {
  const params = toSearchParams(filters);
  if (project) params.set(PROJECT_PARAM, project);
  return params;
}

/**
 * The portfolio filters and the selected project, held in the URL. Changes replace the history
 * entry (typing or picking a project is not a step). A filter change keeps the selection.
 */
export function usePortfolioFilters() {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => parseFilters(params), [params]);
  const selectedId = parseSelectedProject(params);
  const update = useCallback(
    (patch: Partial<ProjectListFilters>) => {
      setParams(
        (current) =>
          withSelection({ ...parseFilters(current), ...patch }, parseSelectedProject(current)),
        { replace: true },
      );
    },
    [setParams],
  );
  const clear = useCallback(() => update({ q: '', state: '', type: '', district: '' }), [update]);
  const setSelectedId = useCallback(
    (id: string | undefined) => {
      setParams((current) => withSelection(parseFilters(current), id), { replace: true });
    },
    [setParams],
  );
  return { filters, update, clear, selectedId, setSelectedId };
}
